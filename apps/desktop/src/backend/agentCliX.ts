import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net'
import { promisify } from 'node:util'
import type { SshTarget } from '../shared/backendApi'
import { parseAgentCliXPeer } from './targetInput'

const execute = promisify(execFile)
const LOOPBACK = '127.0.0.1'
const CLI = 'agent-cli-x'

export class AgentCliXFingerprintError extends Error {
  constructor() { super('Agent CLI X peer 证书指纹有变化，请在 Agent CLI X 中核对。') }
}

export async function resolveAgentCliXPeer(target: SshTarget, signal?: AbortSignal): Promise<string | undefined> {
  if (target.agentCliXPeer === false) return
  if (target.agentCliXPeer) return target.agentCliXPeer
  try {
    const { stdout } = await execute(CLI, ['peer', 'list', '--json'], { timeout: 2000, maxBuffer: 256 * 1024, windowsHide: true, signal })
    const peers: unknown = JSON.parse(stdout)
    if (!Array.isArray(peers)) return
    const host = target.host.toLowerCase().replace(/^\[|\]$/g, '')
    const matches = new Set<string>()
    for (const peer of peers) {
      if (typeof peer?.addr !== 'string') continue
      const address = /^(\[[^\]]+\]|[^:]+):\d+$/.exec(peer.addr)?.[1]?.toLowerCase().replace(/^\[|\]$/g, '')
      const alias = parseAgentCliXPeer(peer.name)
      if (address === host && alias) matches.add(alias)
    }
    return matches.size === 1 ? [...matches][0] : undefined
  } catch {
    signal?.throwIfAborted()
    // CLI 未安装、无 peer 或旧版未提供 JSON 时，继续走现有连接方式。
  }
}

/** 只绑定环回地址，拿到 SSH 服务的首段数据后才把 socket 交给 ssh2。 */
export async function openAgentCliXSocket(peer: string, port: number, signal?: AbortSignal): Promise<Socket> {
  signal?.throwIfAborted()
  const reservation = createServer()
  const listening = once(reservation, 'listening')
  reservation.listen(0, LOOPBACK)
  await listening
  const local = (reservation.address() as AddressInfo).port
  await new Promise<void>((resolve) => reservation.close(() => resolve()))
  signal?.throwIfAborted()

  const child = spawn(CLI, ['forward', peer, `${local}:${port}`, '--json'], {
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
