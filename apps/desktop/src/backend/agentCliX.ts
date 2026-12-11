import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, constants, statSync } from 'node:fs'
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import type { SshTarget } from '../shared/backendApi'
import { parseAgentCliXPeer } from './targetInput'

const execute = promisify(execFile)
const LOOPBACK = '127.0.0.1'

export type AgentCliXRoute =
  | { kind: 'relay'; executable: string; peer: string; bundled: boolean }
  | { kind: 'disabled' | 'missing' | 'no-peer' | 'peers-unavailable' }

export class AgentCliXFingerprintError extends Error {
  constructor() { super('Agent CLI X peer 证书指纹有变化，请在 Agent CLI X 中核对。') }
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/** 通过桌面启动时，进程 PATH 可能还未包含用户的安装目录。 */
export function findAgentCliX(resourcesPath: string, {
  platform = process.platform, home = homedir(), pathValue = process.env['PATH'] ?? '', localAppData = process.env['LOCALAPPDATA'],
} = {}, exists = isExecutable): { executable: string; bundled: boolean } | undefined {
  const path = platform === 'win32' ? win32 : posix
  const name = platform === 'win32' ? 'agent-cli-x.exe' : 'agent-cli-x'
  const directories = [
    ...pathValue.split(path.delimiter).map((part) => part.trim().replace(/^"|"$/g, '')),
    path.join(home, '.local', 'bin'), path.join(home, 'bin'),
    ...(platform === 'win32' && localAppData ? [path.join(localAppData, 'Programs', 'agent-cli-x')] : []),
    ...(platform !== 'win32' ? ['/usr/local/bin', '/opt/homebrew/bin'] : []),
  ]
  const bundled = resourcesPath ? path.join(resourcesPath, 'agent-cli-x', name) : ''
  const installed = directories.filter(path.isAbsolute).map((dir) => path.join(dir, name)).find(exists)
  if (installed) return { executable: installed, bundled: false }
  if (bundled && exists(bundled)) return { executable: bundled, bundled: true }
}

export async function resolveAgentCliXRoute(target: SshTarget, resourcesPath: string, signal?: AbortSignal): Promise<AgentCliXRoute> {
  if (target.agentCliXPeer === false) return { kind: 'disabled' }
  signal?.throwIfAborted()
  const client = findAgentCliX(resourcesPath)
  if (!client) return { kind: 'missing' }
  if (target.agentCliXPeer) return { kind: 'relay', ...client, peer: target.agentCliXPeer }
  try {
    const { stdout } = await execute(client.executable, ['peer', 'list', '--json'], { timeout: 2000, maxBuffer: 256 * 1024, windowsHide: true, signal })
    const peers: unknown = JSON.parse(stdout)
    if (!Array.isArray(peers)) return { kind: 'peers-unavailable' }
    const host = target.host.toLowerCase().replace(/^\[|\]$/g, '')
    const matches = new Set<string>()
    for (const peer of peers) {
      if (typeof peer?.addr !== 'string') continue
      const address = /^(\[[^\]]+\]|[^:]+):\d+$/.exec(peer.addr)?.[1]?.toLowerCase().replace(/^\[|\]$/g, '')
      const alias = parseAgentCliXPeer(peer.name)
      if (address === host && alias) matches.add(alias)
    }
    const [peer] = matches
    return peer && matches.size === 1 ? { kind: 'relay', ...client, peer } : { kind: 'no-peer' }
  } catch (error) {
    signal?.throwIfAborted()
    // `peer list` 以 1 表示当前没有匹配的登记记录。
    return { kind: (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? 'missing'
      : (error as { code?: unknown } | undefined)?.code === 1 ? 'no-peer' : 'peers-unavailable' }
  }
}

/** 只绑定环回地址，拿到 SSH 服务的首段数据后才把 socket 交给 ssh2。 */
export async function openAgentCliXSocket({ executable, peer }: Extract<AgentCliXRoute, { kind: 'relay' }>, port: number, signal?: AbortSignal): Promise<Socket> {
  signal?.throwIfAborted()
  const reservation = createServer()
  const listening = once(reservation, 'listening')
  reservation.listen(0, LOOPBACK)
  await listening
  const local = (reservation.address() as AddressInfo).port
  await new Promise<void>((resolve) => reservation.close(() => resolve()))
  signal?.throwIfAborted()

  const child = spawn(executable, ['forward', peer, `${local}:${port}`, '--json'], {
    stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  })
  return new Promise((resolve, reject) => {
    let socket: Socket | undefined
    let connected = false
    let failed = false
    let output = ''
    const timer = setTimeout(() => fail(new Error('Agent CLI X 连接超时。')), 5000)
    const abort = () => fail(signal?.reason)
    const clear = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    const fail = (error: unknown) => {
      if (failed) return
      failed = true
      clear()
      socket?.destroy()
      child.kill()
      reject(error)
    }
    child.once('error', fail)
    child.once('exit', (code) => {
      if (connected) socket?.destroy()
      else fail(code === 106 ? new AgentCliXFingerprintError() : new Error('Agent CLI X 中转不可用。'))
    })
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (failed || socket) return
      output += chunk
      if (output.length > 8192) return fail(new Error('Agent CLI X 返回无效的端口信息。'))
      const end = output.indexOf('\n')
      if (end < 0) return
      try {
        const ready = JSON.parse(output.slice(0, end))
        if (ready?.forward?.[0]?.local !== local || ready.forward[0].remote !== port) throw new Error()
      } catch {
        fail(new Error('Agent CLI X 返回无效的端口信息。'))
        return
      }
      socket = createConnection(local, LOOPBACK)
      socket.once('close', () => {
        if (!connected) fail(new Error('Agent CLI X 中转未能连接到远端 SSH。'))
        else child.kill()
      })
      socket.on('error', (error) => { if (!connected) fail(error) })
      socket.once('data', (data: Buffer) => {
        socket!.pause()
        socket!.unshift(data)
        connected = true
        clear()
        resolve(socket!)
      })
    })
  })
}
