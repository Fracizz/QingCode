import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createWriteStream, type WriteStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { sshNodeInstallCommand } from '../shared/sshNodeInstall'
import { buildProbeCommand, buildWindowsFallbackProbeCommand, SSH_NODE_RUNTIME_DIR } from './remoteCommands'
import { installSshNode, selectNodeRelease } from './sshNodeInstall'
import { connectSshTarget, testSshTarget } from './sshTarget'
import { ServerClient } from './serverClient'

let home: string
let connectError: Error | undefined
let windowsWithoutNode = false
const uploads: string[] = []
const remoteCommands: string[] = []
let onUpload: (() => void) | undefined
const exec = promisify(execFile)
type Channel = EventEmitter & { stderr: EventEmitter }
type Done = (error?: unknown) => void
type Sftp = EventEmitter & {
  end(): void
  fastPut(local: string, remote: string, options: object, done: Done): void
  createWriteStream(remote: string): WriteStream
}

vi.mock('ssh2', () => ({
  Client: class extends EventEmitter {
    connect() {
      queueMicrotask(() => {
        if (connectError) this.emit('error', connectError)
        else this.emit('ready')
      })
    }
    end() {}
    exec(command: string, cb: (error: null, channel: Channel) => void) {
      remoteCommands.push(command)
      const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close() {} })
      cb(null, channel)
      if (windowsWithoutNode) {
        const identified = command === buildWindowsFallbackProbeCommand()
        queueMicrotask(() => {
          if (identified) channel.emit('data', 'QN_OS=win32\nQN_HOME=C:/Users/u\nQN_ARCH=AMD64\n')
          channel.emit('exit', identified ? 0 : 1)
          channel.emit('close')
        })
        return
      }
      const run = command === buildProbeCommand()
        ? Promise.resolve({ stdout: `QN_OS=Linux\nQN_HOME=${home}\nQN_ARCH=x86_64\nQN_SHA256SUM=sha256sum` })
        : exec('/bin/sh', ['-c', command], { env: { ...process.env, HOME: home } })
      void run.then(({ stdout }) => {
        channel.emit('data', stdout)
        channel.emit('exit', 0)
      }, () => channel.emit('exit', 1)).finally(() => channel.emit('close'))
    }
    sftp(cb: (error: null, sftp: Sftp) => void) {
      const events = new EventEmitter()
      const sftp: Sftp = Object.assign(events, {
        end() { events.emit('close') },
        fastPut(local: string, remote: string, _options: object, done: Done) {
          uploads.push(local)
          void copyFile(local, remote).then(() => done(), done)
        },
        createWriteStream(remote: string) {
          const stream = createWriteStream(remote)
          if (onUpload) stream.once('open', onUpload)
          return stream
        },
      })
      cb(null, sftp)
    }
    openssh_forwardOutStreamLocal(_path: string, cb: (error: null, channel: { stderr: EventEmitter; close(): void }) => void) {
      cb(null, { stderr: new EventEmitter(), close() {} })
    }
  },
}))

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

it('Windows 默认使用与目标架构匹配的官网可执行文件和校验值', () => {
  const zipHash = '1'.repeat(64)
  const nodeHash = '2'.repeat(64)
  const checksums = `${zipHash}  node-v24.23.0-win-arm64.zip\n${nodeHash}  win-arm64/node.exe\n`
  expect(selectNodeRelease(checksums, 'win-arm64')).toEqual({
    version: 'v24.23.0', file: 'win-arm64/node.exe', sha256: nodeHash,
  })
  expect(() => selectNodeRelease(checksums, 'win-x64')).toThrow('未提供适用于此主机')
})

it.skipIf(process.platform !== 'linux').each(['installed', 'cancelled'])(
  '经 SSH 准备 Node.js 运行时（%s）',
  async (outcome) => {
    home = await mkdtemp(join(tmpdir(), 'qn-node-install-test-'))
    const context = {
      target: { id: 'test', kind: 'ssh', name: '测试主机', host: 'host.invalid', port: 22, username: 'u', auth: { kind: 'password' } },
      credentials: { password: 'test' }, gate: { verify: async () => true }, resourcesPath: home,
    } as const
    const version = 'v24.23.0'
    const archiveRoot = `node-${version}-linux-x64`
    const controller = new AbortController()
    const progress = vi.fn()
    try {
      const bin = join(home, archiveRoot, 'bin')
      await mkdir(bin, { recursive: true })
      await writeFile(join(bin, 'node'), `#!/bin/sh\n[ "$1" = "--version" ] && echo '${version}'\nexit 0\n`)
      const archiveFile = `${archiveRoot}.tar.gz`
      await exec('tar', ['-czf', archiveFile, archiveRoot], { cwd: home })
      const archive = await readFile(join(home, archiveFile))
      const fetch = vi.fn(async (url: string) => url.endsWith('SHASUMS256.txt')
        ? new Response(`${sha(archive)}  ${archiveFile}\n`)
        : new Response(new Uint8Array(archive)))
      vi.stubGlobal('fetch', fetch)
      if (outcome === 'cancelled') onUpload = () => controller.abort()
      const installation = installSshNode(context, controller.signal, progress)
      const runtime = join(home, SSH_NODE_RUNTIME_DIR)
      if (outcome === 'cancelled') {
        await expect(installation).rejects.toMatchObject({ name: 'AbortError' })
        expect(await readdir(runtime)).toEqual([])
        expect(progress).not.toHaveBeenCalledWith('finishing')
      } else {
        await expect(installation).resolves.toEqual({ nodeVersion: version, os: 'Linux' })
        expect(await readdir(runtime)).toEqual(['node'])
        expect(progress.mock.calls.flat()).toEqual(['connecting', 'downloading', 'uploading', 'verifying', 'finishing'])
      }
      expect(fetch.mock.calls.at(-1)?.[0]).toBe(`https://nodejs.org/download/release/${version}/${archiveFile}`)
    } finally {
      onUpload = undefined
      vi.unstubAllGlobals()
      await rm(home, { recursive: true, force: true })
    }
  },
)

it.each([
  { error: new Error('Timed out while waiting for handshake'), hint: 'SSH 握手超时' },
  { error: new Error('Host denied (verification failed)'), hint: 'SSH 主机指纹未通过验证' },
  { error: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), hint: 'SSH 连接被拒绝' },
  { error: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }), hint: '无法解析 SSH 主机名' },
])('SSH 握手失败提示 $hint', async ({ error, hint }) => {
  connectError = error
  try {
    await expect(testSshTarget({
      resourcesPath: '',
      target: { id: 'test', kind: 'ssh', name: '测试主机', host: 'host.invalid', port: 22, username: 'u', auth: { kind: 'password' } },
      credentials: { password: 'test' }, gate: { verify: async () => true },
    })).rejects.toThrow(hint)
  } finally {
    connectError = undefined
  }
})

it.each([
  { os: 'Linux', install: 'nvm install --lts && node -v' },
  { os: 'Windows', install: 'winget install --id OpenJS.NodeJS.LTS --exact' },
])('$os 缺少可用运行时时，试连和正式连接都给出同一条安装命令', async ({ os, install }) => {
  home = await mkdtemp(join(tmpdir(), 'qn-ssh-node-hint-'))
  windowsWithoutNode = os === 'Windows'
  try {
    const server = join(home, 'server')
    const script = 'server fixture'
    await mkdir(server)
    await writeFile(join(server, 'qn-server.cjs'), script)
    await writeFile(join(server, 'qn-server.json'), JSON.stringify({ version: '1', sha256: sha(script) }))
    const context = {
      resourcesPath: home, userData: home, appVersion: '1',
      target: { id: 't', kind: 'ssh', name: 'test', host: 'host', port: 22, username: 'u', auth: { kind: 'password' } },
      credentials: { password: 'test' }, gate: { verify: async () => true },
      hooks: { onState: vi.fn(), onClose: vi.fn(), onEvent: vi.fn(), onCodexRecv: vi.fn() },
    } as const
    uploads.length = 0
    const error = await testSshTarget(context).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(Error)
    expect(sshNodeInstallCommand((error as Error).message)).toContain(install)
    await expect(connectSshTarget(context)).rejects.toThrow((error as Error).message)
    expect(uploads).toEqual([])
  } finally {
    windowsWithoutNode = false
    await rm(home, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'linux').each(['node-runtime', 'server/node-runtime'])(
  '默认 SSH 在缺少系统 Node 时，从 %s 试连、部署并复用已校验的运行时',
  async (layout) => {
    home = await mkdtemp(join(tmpdir(), 'qn-ssh-runtime-'))
    const resourcesPath = join(home, 'resources')
    const runtime = join(resourcesPath, layout)
    const server = join(resourcesPath, 'server')
    const script = 'console.log(JSON.stringify({token:"0".repeat(64),endpoint:"/tmp/qn.sock"}))'
    const node = `#!/bin/sh\nexec "${process.execPath}" "$@"\n`
    const handshake = vi.spyOn(ServerClient, 'connect').mockResolvedValue({ close() {} } as ServerClient)
    try {
      await mkdir(runtime, { recursive: true })
      await mkdir(server, { recursive: true })
      await writeFile(join(runtime, 'node'), node)
      await writeFile(join(runtime, 'manifest.json'), JSON.stringify({
        version: process.version, targets: { 'linux-x64': { file: 'node', sha256: sha(node) } },
      }))
      await writeFile(join(server, 'qn-server.cjs'), script)
      await writeFile(join(server, 'qn-server.json'), JSON.stringify({ version: '1', sha256: sha(script) }))
      const context = {
        resourcesPath, userData: home, appVersion: '1',
        target: { kind: 'ssh', id: 't', name: 'test', host: 'host', port: 22, username: 'u', auth: { kind: 'password' } },
        credentials: { password: 'test' }, gate: { verify: async () => true },
        hooks: { onState: vi.fn(), onClose: vi.fn(), onEvent: vi.fn(), onCodexRecv: vi.fn() },
      } as const
      uploads.length = 0
      expect((await testSshTarget(context)).nodeVersion).toBe(`内置 ${process.version}（连接时推送）`)
      expect(uploads).toEqual([])
      const first = await connectSshTarget(context)
      first.close()
      remoteCommands.length = 0
      const reconnected = await connectSshTarget(context)
      reconnected.close()
      expect(remoteCommands).toHaveLength(5)
      expect(remoteCommands.filter((command) => command.includes('mkdir') && command.includes('sha256sum'))).toHaveLength(2)
      expect(handshake).toHaveBeenCalledTimes(2)
      expect(uploads).toEqual([join(runtime, 'node'), expect.stringMatching(/qn-server\.cjs\.br$/)])
    } finally {
      handshake.mockRestore()
      await rm(home, { recursive: true, force: true })
    }
  },
)
