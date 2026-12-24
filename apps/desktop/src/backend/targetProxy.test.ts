import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { createServer as createTlsServer } from 'node:tls'
import { generate } from 'selfsigned'
import { Server, utils } from 'ssh2'
import { afterEach, expect, it, vi } from 'vitest'
import type { TargetProxy } from '../shared/backendApi'
import { validateDirectInput } from './directInput'
import { dialDirect, FingerprintMismatchError } from './directTarget'
import { certificateFingerprint } from './mobile/cert'
import { dialTarget } from './sshTransport'
import { directViewOf } from './sshFallback'
import { validateTargetInput } from './targetInput'
import { dialWithProxy } from './targetProxy'
import { normalizeTargets, serializeTargets, upsertDirectTarget, upsertTarget } from './targetStore'

const proxy: TargetProxy = { type: 'socks5', host: '127.0.0.1', port: 10808, fallbackDirect: false }
const target = { host: 'remote.test', port: 22, proxy }
const openTargetProxy = (input: typeof target, timeout?: number, signal?: AbortSignal) =>
  dialWithProxy(input, async (socket) => socket, timeout, signal)
const cleanups: (() => void)[] = []
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose() })

async function listen(handle: (socket: Socket) => void) {
  const server = createServer((socket) => {
    cleanups.push(() => socket.destroy())
    socket.on('error', () => {})
    handle(socket)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => server.close())
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('缺少测试端口')
  return { ...proxy, port: address.port }
}

it('SSH 和 TLS 只保存白名单代理字段，加速与 SSH 共用代理，关闭后恢复旧格式', () => {
  const extra = { proxy: { ...proxy, password: 'discard' }, name: 'remote', host: 'host', port: 22 }
  const ssh = validateTargetInput({ ...extra, username: 'dev', auth: { kind: 'agent' } })
  const direct = validateDirectInput({ ...extra, kind: 'direct', id: 'tls', fingerprint: 'ab'.repeat(32) })
  const newDirect = { ...direct, id: undefined }
  expect(() => validateDirectInput(newDirect)).toThrow(/令牌/)
  expect(validateDirectInput({ ...newDirect, token: 'discard' }, 'probe')).not.toHaveProperty('token')
  const saved = upsertTarget([], ssh, 'ssh')
  const both = upsertDirectTarget(saved.targets, direct, 'tls')
  const raw = serializeTargets(both.targets)
  expect(raw).not.toContain('discard')
  expect(normalizeTargets(JSON.parse(raw)).slice(1)).toMatchObject([{ proxy }, { proxy }])
  expect(directViewOf({ ...saved.target, direct: { ...both.target, grantId: 'grant' } })?.proxy).toEqual(proxy)
  expect(upsertTarget(both.targets, { ...ssh, id: 'ssh', proxy: undefined }, '').target.proxy).toBeUndefined()
  expect(normalizeTargets([{ ...saved.target, proxy: { ...proxy, port: 0 } }])).toHaveLength(1)
  for (const invalid of [{ host: 'user@host' }, { port: 65536 }, { type: 'other' }, { fallbackDirect: 'false' }]) {
    expect(() => validateDirectInput({ ...direct, proxy: { ...proxy, ...invalid } })).toThrow(/代理/)
  }
})

it('SOCKS5 远端解析域名，正确处理分片与同包到达的 SSH 横幅', async () => {
  const frames: Buffer[] = []
  const endpoint = await listen((socket) => socket.once('data', (greeting) => {
    frames.push(greeting)
    socket.write(Buffer.from([5]))
    setImmediate(() => socket.write(Buffer.from([0])))
    socket.once('data', (request) => {
      frames.push(request)
      socket.write(Buffer.concat([Buffer.from([5, 0, 0, 3, 1, 65, 0, 22]), Buffer.from('SSH-2.0-test\r\n')]))
    })
  }))
  const result = await openTargetProxy({ ...target, proxy: endpoint })
  expect(result.proxyRoute).toBe('socks5')
  expect(frames).toEqual([Buffer.from([5, 1, 0]), Buffer.from([5, 1, 0, 3, 11, ...Buffer.from(target.host), 0, 22])])
  result.connection!.resume()
  expect((await once(result.connection!, 'data'))[0].toString()).toBe('SSH-2.0-test\r\n')
  result.connection!.destroy()
})

it('HTTP CONNECT 使用 IPv6 authority，保留响应头之后的首包', async () => {
  let line = ''
  const endpoint = await listen((socket) => socket.once('data', (request) => {
    line = request.toString().split('\r\n')[0] ?? ''
    socket.write('HTTP/1.1 200 OK\r\n\r\nhello')
  }))
  const result = await openTargetProxy({ host: '::1', port: 47390, proxy: { ...endpoint, type: 'http' } })
  expect(line).toBe('CONNECT [::1]:47390 HTTP/1.1')
  result.connection!.resume()
  expect((await once(result.connection!, 'data'))[0].toString()).toBe('hello')
  result.connection!.destroy()
})

it('代理要求认证时明确报错，只有允许回退才返回直连标记', async () => {
  const endpoint = await listen((socket) => socket.once('data', () => socket.end(Buffer.from([5, 255]))))
  await expect(openTargetProxy({ ...target, proxy: endpoint })).rejects.toThrow(/认证/)
  await expect(openTargetProxy({ ...target, proxy: { ...endpoint, fallbackDirect: true } })).resolves.toEqual({ proxyRoute: 'fallback' })
  const http = await listen((socket) => socket.once('data', () => socket.end('HTTP/1.1 407 Auth\r\n\r\n')))
  await expect(openTargetProxy({ ...target, proxy: { ...http, type: 'http' } })).rejects.toThrow(/认证/)
})

it('握手超时会断开，取消和非法目标不能触发直连', async () => {
  const endpoint = await listen(() => {})
  await expect(openTargetProxy({ ...target, proxy: endpoint }, 40)).rejects.toThrow(/超时/)
  const allowFallback = { ...target, proxy: { ...endpoint, fallbackDirect: true } }
  const controller = new AbortController()
  const pending = openTargetProxy(allowFallback, 1000, controller.signal)
  controller.abort(new Error('已取消'))
  await expect(pending).rejects.toThrow('已取消')
  await expect(openTargetProxy({ ...allowFallback, host: 'host\r\nx: y' })).rejects.toThrow(/主机/)
})

it.each(['accept', 'deny-key', 'deny-login'])('实际 SSH 经 SOCKS5，核对目标指纹且认证失败不回退（%s）', async (mode) => {
  const server = new Server({ hostKeys: [utils.generateKeyPairSync('ed25519').private] }, (client) => {
    client.on('error', () => {})
    client.on('authentication', (ctx) => ctx.method === 'password' && mode !== 'deny-login' ? ctx.accept() : ctx.reject())
  })
  const endpoint = await listen((socket) => socket.once('data', () => {
    socket.write(Buffer.from([5, 0]))
    socket.once('data', () => {
      socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 22]))
      server.injectSocket(socket)
    })
  }))
  const verify = vi.fn().mockResolvedValue(mode !== 'deny-key')
  const attempt = dialTarget({
    target: { ...target, proxy: { ...endpoint, fallbackDirect: true }, kind: 'ssh', id: 'ssh', name: 'ssh', username: 'test', auth: { kind: 'password' } },
    credentials: { password: 'fixture' }, gate: { verify }, resourcesPath: '',
  }, AbortSignal.timeout(3000))
  if (mode !== 'accept') {
    await expect(attempt).rejects.toThrow(mode === 'deny-key' ? /指纹/ : /认证/)
    expect(verify).toHaveBeenCalledOnce()
    return
  }
  const result = await attempt
  result.stopVerifying()
  result.client.end()
  expect(result.proxyRoute).toBe('socks5')
  expect(verify).toHaveBeenCalledWith(target.host, target.port, expect.any(String), true)
})

it('真实 TLS 经 CONNECT 校验证书，指纹不符不会改用直连', async () => {
  const { cert, private: key } = await generate([{ name: 'commonName', value: 'localhost' }], { keyType: 'ec', curve: 'P-256' })
  const server = createTlsServer({ cert, key })
  const endpoint = await listen((socket) => socket.once('data', () => {
    socket.write('HTTP/1.1 200 OK\r\n\r\n')
    server.emit('connection', socket)
  }))
  const input = {
    ...target, name: 'test', kind: 'direct' as const, fingerprint: certificateFingerprint(cert),
    proxy: { ...endpoint, type: 'http' as const, fallbackDirect: true },
  }
  const result = await dialDirect(input, 1500)
  expect(result.proxyRoute).toBe('http')
  result.socket.destroy()
  await expect(dialDirect({ ...input, fingerprint: '00'.repeat(32) }, 1500)).rejects.toBeInstanceOf(FingerprintMismatchError)
})

it('代理先报成功但目标无响应时按开关回退，回退后仍校验 TLS 指纹', async () => {
  const { cert, private: key } = await generate([{ name: 'commonName', value: 'localhost' }], { keyType: 'ec', curve: 'P-256' })
  const server = createTlsServer({ cert, key })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => server.close())
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('缺少测试端口')
  const endpoint = await listen((socket) => socket.once('data', () => socket.write('HTTP/1.1 200 OK\r\n\r\n')))
  const input = {
    host: '127.0.0.1', port: address.port, name: 'test', kind: 'direct' as const, fingerprint: certificateFingerprint(cert),
    proxy: { ...endpoint, type: 'http' as const, fallbackDirect: true },
  }
  const result = await dialDirect(input, 300)
  expect(result.proxyRoute).toBe('fallback')
  result.socket.destroy()
  await expect(dialDirect({ ...input, proxy: { ...input.proxy, fallbackDirect: false } }, 100)).rejects.toThrow('超时')
  await expect(dialDirect({ ...input, fingerprint: '00'.repeat(32) }, 300)).rejects.toBeInstanceOf(FingerprintMismatchError)
})
