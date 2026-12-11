import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { Server } from 'ssh2'
import { expect, it, vi } from 'vitest'
import { resolveAgentCliXPeer } from './agentCliX'
import { dialTarget } from './sshTransport'
import type { SshTestContext } from './types'

const relay = vi.hoisted(() => ({ port: 0, peers: [] as Array<{ name: string; addr: string }> }))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  const execFile = Object.assign(vi.fn(), { [promisify.custom]: async () => ({ stdout: JSON.stringify(relay.peers) }) })
  return { ...actual, execFile, spawn: (_command: string, args: string[], options: Parameters<typeof actual.spawn>[2]) => {
    const [, peer, ports] = args
    if (peer === 'mismatch') return actual.spawn(process.execPath, ['-e', 'process.exit(106)'], options)
    if (peer === 'offline') return actual.spawn(process.execPath, ['-e', 'process.exit(100)'], options)
    const [local, remote] = ports!.split(':').map(Number)
    return actual.spawn(process.execPath, ['-e', `
      const net = require('node:net')
      net.createServer((socket) => {
        const upstream = net.connect(${relay.port}, '127.0.0.1')
        socket.pipe(upstream).pipe(socket)
      }).listen(${local}, '127.0.0.1', () => console.log(JSON.stringify({forward: [{local: ${local}, remote: ${remote}}]})))
    `], options)
  } }
})

it('默认只匹配地址唯一的已登记 peer，支持指派或关闭', async () => {
  const target = { kind: 'ssh', id: 'worker', name: 'Worker', host: 'worker.internal', port: 22,
    username: 'worker', auth: { kind: 'agent' } } as const
  relay.peers = [{ name: 'worker', addr: 'worker.internal:47391' }, { name: 'other', addr: 'other.internal:47391' }]
  expect(await resolveAgentCliXPeer(target)).toBe('worker')
  expect(await resolveAgentCliXPeer({ ...target, agentCliXPeer: false })).toBeUndefined()
  expect(await resolveAgentCliXPeer({ ...target, agentCliXPeer: 'other' })).toBe('other')
  relay.peers.push({ name: 'duplicate', addr: 'worker.internal:47392' })
  expect(await resolveAgentCliXPeer(target)).toBeUndefined()
})

it('中转沿用配置中的 SSH 主机身份，普通连通失败可以回退，指纹变化会报错', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' } })
  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    client.on('error', () => undefined)
    client.on('authentication', (auth) => auth.accept())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  relay.port = (server.address() as AddressInfo).port
  const verify = vi.fn(async () => true)
  const onSshTransport = vi.fn()
  const context: SshTestContext = { resourcesPath: '', gate: { verify }, onSshTransport, credentials: { password: 'fixture' }, target: {
    kind: 'ssh', id: 'worker', name: 'Worker', host: 'worker.invalid', port: 22, username: 'worker', auth: { kind: 'password' }, agentCliXPeer: 'worker',
  } }
  try {
    const relayed = await dialTarget(context)
    expect(verify).toHaveBeenLastCalledWith('worker.invalid', 22, expect.any(String), true)
    expect(onSshTransport).toHaveBeenLastCalledWith('agent-cli-x', false)
    relayed.client.end()
    await expect(dialTarget({ ...context, target: { ...context.target, agentCliXPeer: 'mismatch' } })).rejects.toThrow('证书指纹有变化')
    const fallback = await dialTarget({ ...context, target: { ...context.target, host: '127.0.0.1', port: relay.port, agentCliXPeer: 'offline' } })
    expect(onSshTransport).toHaveBeenLastCalledWith('ssh', true)
    fallback.client.end()
  } finally {
    server.close()
  }
})
