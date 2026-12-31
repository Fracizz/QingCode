import { EventEmitter } from 'node:events'
import type { Client } from 'ssh2'
import { expect, it, vi } from 'vitest'
import { ServerClient, ServerClientError, type ServerClientHandlers } from './serverClient'
import { deployServer, probeRemote } from './sshDeployment'
import { connectSshTarget } from './sshTarget'
import { dialTarget } from './sshTransport'

vi.mock('./sshDeployment', async (importOriginal) => ({
  ...await importOriginal<typeof import('./sshDeployment')>(),
  deployServer: vi.fn(),
  probeRemote: vi.fn(),
}))
vi.mock('./sshTransport', async (importOriginal) => ({
  ...await importOriginal<typeof import('./sshTransport')>(),
  dialTarget: vi.fn(),
}))

it.each([false, true])('Windows SSH 的数据通道断开后仍可完成或取消替换命令（取消 %s）', async (cancel) => {
  const data = Object.assign(new EventEmitter(), { stderr: new EventEmitter() })
  const ensure = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn() })
  const client = Object.assign(new EventEmitter(), {
    end: vi.fn(() => ensure.emit('close')),
    exec: vi.fn((command: string, callback: (err: null, channel: EventEmitter) => void) => {
      callback(null, command === 'connect --stdio' ? data : ensure)
    }),
  })
  vi.mocked(dialTarget).mockResolvedValue({ client: client as unknown as Client, stopVerifying: vi.fn() })
  const old = { version: '1.0.0', pid: 1, token: 'f'.repeat(64), endpoint: String.raw`\\.\pipe\qn-test`, started: false }
  vi.mocked(deployServer).mockResolvedValue({
    ensure: { ...old, stale: true }, posix: false, connectCommand: 'connect --stdio',
    idleReplaceCommand: 'ensure --replace', serverCommand: () => '',
  })
  let dataHandlers!: ServerClientHandlers
  const handshake = vi.spyOn(ServerClient, 'connect').mockImplementation(async ({ handlers }) => {
    dataHandlers = handlers
    return { pid: old.pid, serverVersion: old.version } as ServerClient
  })
  const controller = new AbortController()
  const onClose = vi.fn()
  try {
    const link = await connectSshTarget({
      target: { kind: 'ssh', id: 'win', name: 'Windows', host: 'host.invalid', port: 22, username: 'u', auth: { kind: 'agent' } },
      credentials: {}, gate: { verify: async () => true }, userData: '', resourcesPath: '', appVersion: '2.0.0',
      hooks: { onClose, onState() {}, onEvent() {}, onCodexRecv() {} },
    })
    const replacement = link.retryUpgrade!(controller.signal)
    expect(client.exec.mock.calls.map(([command]) => command)).toEqual(['connect --stdio', 'ensure --replace'])
    dataHandlers.onClose(new ServerClientError('server_restart', '旧 Server 正在重启'))
    expect(onClose).toHaveBeenCalledOnce()
    expect(client.end).not.toHaveBeenCalled()

    if (cancel) {
      controller.abort()
      await expect(replacement).rejects.toMatchObject({ name: 'AbortError' })
      expect(ensure.close).toHaveBeenCalledOnce()
    } else {
      ensure.emit('data', JSON.stringify({ ...old, version: '2.0.0', pid: 2, started: true }))
      ensure.emit('exit', 0)
      ensure.emit('close')
      await expect(replacement).resolves.toBe(true)
    }
    expect(client.end).toHaveBeenCalledOnce()
  } finally {
    controller.abort()
    handshake.mockRestore()
  }
})

it.each([true, false])('reuses SSH before deployment only after a valid welcome (%s)', async compatible => {
  const old = { pid: 12, version: '1.0.0', endpoint: '/run/qn.sock', token: 'c'.repeat(64), started: false }
  const channel = () => Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn() })
  const client = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    exec(_command: string, callback: (err: null, channel: EventEmitter) => void) {
      const probe = channel()
      callback(null, probe)
      queueMicrotask(() => {
        probe.emit('data', JSON.stringify(old))
        probe.emit('exit', 0)
        probe.emit('close')
      })
    },
    openssh_forwardOutStreamLocal(_path: string, callback: (err: null, channel: EventEmitter) => void) {
      callback(null, channel())
    },
  })
  vi.mocked(dialTarget).mockResolvedValue({ client: client as unknown as Client, stopVerifying: vi.fn() })
  vi.mocked(probeRemote).mockResolvedValue({ home: '/tmp', arch: 'x64', nodePath: 'node', nodeVersion: 'v22',
    os: 'Linux', sha256sumPath: 'sha256sum' })
  vi.mocked(deployServer).mockClear().mockResolvedValue({
    ensure: { ...old, stale: true }, posix: true, connectCommand: '', idleReplaceCommand: 'replace', serverCommand: () => '',
  })
  const onClose = vi.fn()
  const handshake = vi.spyOn(ServerClient, 'connect').mockResolvedValue({
    pid: old.pid, serverVersion: old.version, close() {},
  } as ServerClient)
  if (!compatible) handshake.mockImplementationOnce(async ({ handlers }) => {
    handlers.onClose()
    throw new Error('stale endpoint')
  })
  try {
    const link = await connectSshTarget({
      target: { kind: 'ssh', id: 't', name: 'Test', host: 'host.invalid', port: 22, username: 'u', auth: { kind: 'agent' } },
      credentials: {}, gate: { verify: async () => true }, userData: '', resourcesPath: '', appVersion: '2.0.0',
      hooks: { onClose, onState() {}, onEvent() {}, onCodexRecv() {} }, preferRunning: true,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(deployServer).toHaveBeenCalledTimes(compatible ? 0 : 1)
    if (compatible) await link.prepareUpgrade!(new AbortController().signal)
    expect(deployServer).toHaveBeenCalledOnce()
    link.close()
  } finally {
    handshake.mockRestore()
  }
})
