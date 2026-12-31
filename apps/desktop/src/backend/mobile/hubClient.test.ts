import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createTlsServer } from 'node:tls'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { loadOrCreateCertificate, type MobileCertificate } from './cert'
import { HubClient, parseHubLoginCode } from './hubClient'

const key = 'A'.repeat(43)
const servers: Array<Server | HttpsServer> = []
const sockets = new Set<Socket>()
let directory: string
let certificate: MobileCertificate

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'qingcode-hub-client-'))
  certificate = await loadOrCreateCertificate(directory)
})

afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

afterAll(async () => rm(directory, { recursive: true, force: true }))

async function listen(server: Server | HttpsServer): Promise<number> {
  servers.push(server)
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test server port')
  return address.port
}

it('rejects the wrong certificate before sending any HTTP bytes or credentials', async () => {
  const headers: Array<string | undefined> = []
  const port = await listen(createHttpsServer(certificate, (req, res) => {
    headers.push(req.headers.authorization)
    res.end(JSON.stringify({ devices: [] }))
  }))
  const host = '127.0.0.1'
  await expect(new HubClient({ host, port, fingerprint: '0'.repeat(64) }).listDevices(key)).rejects.toThrow('证书指纹')
  const bytes = Buffer.alloc(34)
  bytes.writeUInt16BE(port)
  const encoded = Buffer.concat([bytes, Buffer.from(host)]).toString('base64url')
  await expect(HubClient.signIn('alice@' + encoded + ':custom password')).rejects.toThrow('证书指纹')
  expect(headers).toEqual([])
  const credentials = parseHubLoginCode(`qnhub://login?host=${host}&port=${port}&fp=${certificate.fingerprint}&key=${key}`)
  expect(credentials).toEqual({ host, port, fingerprint: certificate.fingerprint, key })
  await expect(new HubClient(credentials).listDevices(credentials.key)).resolves.toEqual([])
  expect(headers).toEqual([`Bearer ${key}`])
})

it('rejects weak keys and malformed login URLs without revealing their input', () => {
  const base = `qnhub://login?host=127.0.0.1&port=16000&fp=${'a'.repeat(64)}`
  expect(() => parseHubLoginCode(`${base}&key=password`)).toThrow('请输入有效的 QingCode Hub 登录码。')
  expect(() => parseHubLoginCode(`${base}&key=${key}&key=${key}`)).toThrow()
  expect(() => parseHubLoginCode(`${base}&key=${key}#fragment`)).toThrow()
  expect(() => parseHubLoginCode(`${base.replace('127.0.0.1', 'localhost%2Fpath')}&key=${key}`)).toThrow()
})

it.each([true, false])('reuses the long poll for Upgrade when the Hub allows keep-alive (%s)', async (keepAlive) => {
  const ports: number[] = []
  const center = createHttpsServer(certificate, (req, res) => {
    ports.push(req.socket.remotePort!)
    req.resume()
    if (!keepAlive) res.setHeader('Connection', 'close')
    res.end(JSON.stringify({ stream: ports.length === 1 ? null : 'stream' }))
  })
  center.on('upgrade', (req, socket) => {
    ports.push(req.socket.remotePort!)
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: qingcode-relay\r\n\r\n')
  })
  const port = await listen(center)
  const local = createServer()
  const localPort = await listen(local)
  const client = new HubClient({ host: '127.0.0.1', port, fingerprint: certificate.fingerprint })
  const controller = new AbortController()
  const { signal } = controller
  try {
    await expect(client.waitForStreams(key, signal)).resolves.toEqual([])
    await expect(client.waitForStreams(key, signal)).resolves.toEqual(['stream'])
    const connected = once(local, 'connection')
    const forward = client.forwardStream(key, 'stream', localPort, signal)
    await Promise.race([connected, forward])
    expect(ports).toHaveLength(3)
    expect(new Set(ports).size).toBe(keepAlive ? 1 : 3)
    controller.abort()
    await forward
  } finally {
    controller.abort()
  }
})

it('forwards buffered bytes from the HTTP upgrade and aborts the local stream when sharing stops', async () => {
  const eager = Buffer.from([0x16, 0x03, 0x01, 0xff, 0x00])
  const reply = Buffer.from([0x16, 0x03, 0x03, 0x00, 0xff])
  const stream = 'd'.repeat(32)
  const received: Buffer[] = []
  const local = createServer((socket) => socket.on('data', (chunk: Buffer) => {
    received.push(chunk)
    if (Buffer.concat(received).length >= eager.length) socket.write(reply)
  }))
  const localPort = await listen(local)
  let headers = ''
  let body = ''
  let respond!: (value: Buffer) => void
  const receivedAtCenter = new Promise<Buffer>((resolve) => { respond = resolve })
  const center = createTlsServer(certificate, (socket) => {
    const requestBody = Buffer.from(JSON.stringify({ stream }))
    let request = Buffer.alloc(0)
    const consume = (chunk: Buffer) => {
      request = Buffer.concat([request, chunk])
      const headerEnd = request.indexOf('\r\n\r\n')
      if (headerEnd < 0 || request.length < headerEnd + 4 + requestBody.length) return
      headers = request.subarray(0, headerEnd).toString()
      body = request.subarray(headerEnd + 4).toString()
      socket.off('data', consume)
      socket.write(Buffer.concat([
        Buffer.from('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: qingcode-relay\r\n\r\n'),
        eager,
      ]))
      const chunks: Buffer[] = []
      socket.on('data', (data: Buffer) => {
        chunks.push(data)
        const joined = Buffer.concat(chunks)
        if (joined.length >= reply.length) respond(joined)
      })
    }
    socket.on('data', consume)
  })
  const centerPort = await listen(center)
  const controller = new AbortController()
  const forward = new HubClient({ host: '127.0.0.1', port: centerPort, fingerprint: certificate.fingerprint })
    .forwardStream(key, stream, localPort, controller.signal)
  try {
    await expect(Promise.race([receivedAtCenter, forward])).resolves.toEqual(reply)
    expect(Buffer.concat(received)).toEqual(eager)
    expect(headers).toContain(`Authorization: Bearer ${key}`)
    expect(body).toBe(JSON.stringify({ stream }))
  } finally {
    controller.abort()
    await forward
  }
})

it('claims queued streams in batches and falls back to single waits on an older Hub', async () => {
  const a = 'a'.repeat(32)
  const b = 'b'.repeat(32)
  const bodies: string[] = []
  let legacy = false
  const port = await listen(createHttpsServer(certificate, (req, res) => {
    let body = ''
    req.setEncoding('utf8').on('data', (chunk: string) => { body += chunk }).once('end', () => {
      bodies.push(body)
      // 旧版 Hub 拒绝未知字段。
      if (legacy && body !== '{}') return res.writeHead(400).end(JSON.stringify({ error: 'invalid request fields' }))
      res.end(JSON.stringify(legacy ? { stream: a } : body === '{"batch":true}' ? { stream: a, streams: [a, b] } : { stream: null }))
    })
  }))
  const client = new HubClient({ host: '127.0.0.1', port, fingerprint: certificate.fingerprint })
  const { signal } = new AbortController()
  await expect(client.waitForStreams(key, signal)).resolves.toEqual([a, b])
  legacy = true
  await expect(client.waitForStreams(key, signal)).resolves.toEqual([a])
  await expect(client.waitForStreams(key, signal)).resolves.toEqual([a])
  expect(bodies).toEqual(['{"batch":true}', '{"batch":true}', '{}', '{}'])
  legacy = false
  await expect(client.waitForStreams(key, signal)).resolves.toEqual([])
})

it('decodes the same compact Hub login as Android without dropping the TLS pin', () => {
  const account = 'alice@PoOrq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urqzIwMy4wLjExMy4yNA'
  const password = 'AAECAwQFBgcICQoLDA0ODw'
  const login = parseHubLoginCode(account + ':' + password)
  expect(login).toEqual({ host: '203.0.113.24', port: 16003, fingerprint: 'ab'.repeat(32),
    key: '9KbgseC1CCn_RpgVtoktYYbP-Qb_jQvU9xtcjiHZuA8' })
  expect(parseHubLoginCode(account + ':' + login.key)).toEqual(login)
  expect(() => parseHubLoginCode(account + ':' + password + '!')).toThrow()
  expect(() => parseHubLoginCode('alice@AAAA:' + password)).toThrow()
})
