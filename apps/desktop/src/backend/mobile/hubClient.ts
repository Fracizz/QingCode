import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { Agent, request } from 'node:http'
import { connect as connectTcp, isIP, isIPv4 } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as connectTls, getCACertificates, TLSSocket } from 'node:tls'
import type { HubDevice } from '../../shared/backendApi'
import { FingerprintMismatchError, openPinnedTls } from '../directTarget'
import { formatAddress, isValidHost, parsePort } from './link'

const FINGERPRINT = /^[0-9a-f]{64}$/
const KEY = /^[A-Za-z0-9_-]{43}$/
const MAX_RESPONSE = 1024 * 1024
const REQUEST_TIMEOUT = 8_000
const WAIT_TIMEOUT = 28_000
const UPGRADE = 'qingcode-relay'

type HubAddress = { host: string; port: number; fingerprint: string }
export type HubCredentials = HubAddress & { key: string; member?: string }

export class HubError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

function invalidResponse(): HubError {
  return new HubError('Hub 返回了无效响应。')
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidResponse()
  return value as Record<string, unknown>
}

export function isHubKey(key: unknown): key is string {
  return typeof key === 'string' && KEY.test(key)
}

// Authenticate the IPv4 SAN with the system roots before constructing the
// existing pinned login. The TLS probe does not send HTTP or any credentials.
export async function trustedHubCertificate(host: string, port: number): Promise<{ fingerprint: string }> {
  if (typeof host !== 'string' || !isIPv4(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HubError('Hub 短账号校验失败，请检查账号。')
  }
  return new Promise((resolve, reject) => {
    const ca = [...getCACertificates('default'), ...getCACertificates('system')]
    const socket = connectTls({ host, port, ca, rejectUnauthorized: true })
    const fail = () => {
      socket.destroy()
      reject(new HubError('无法验证 Hub 证书。自签名证书请填写管理员提供的完整指纹。'))
    }
    socket.setTimeout(REQUEST_TIMEOUT, fail)
    socket.once('error', fail)
    socket.once('close', () => { if (!socket.authorized) fail() })
    socket.once('secureConnect', () => {
      const raw = socket.getPeerCertificate().raw
      if (!socket.authorized || !raw) return fail()
      resolve({ fingerprint: createHash('sha256').update(raw).digest('hex') })
      socket.destroy()
    })
  })
}

function compactAddress(encoded: string): HubAddress {
  const bytes = Buffer.from(encoded, 'base64url')
  const host = bytes.subarray(34).toString('utf8')
  const port = bytes.readUInt16BE(0)
  if (bytes.toString('base64url') !== encoded || !port || !isValidHost(host) || host !== host.trim()) {
    throw new HubError('请输入有效的 QingCode Hub 登录码。')
  }
  return { host: hubDialHost(host), port, fingerprint: bytes.subarray(2, 34).toString('hex') }
}

export function parseHubLoginCode(input: unknown): HubCredentials {
  const code = typeof input === 'string' && input.length <= 2048 ? input.trim() : ''
  const compact = /^([a-z][a-z0-9_-]{0,39})@([A-Za-z0-9_-]{47,400}):([A-Za-z0-9_-]{22}|[A-Za-z0-9_-]{43})$/.exec(code)
  if (compact) {
    const [, user = '', encoded = '', password = ''] = compact
    if (password.length === 22 && Buffer.from(password, 'base64url').toString('base64url') !== password) {
      throw new HubError('请输入有效的 QingCode Hub 登录码。')
    }
    const key = password.length === 43 ? password :
      createHash('sha256').update('qingcode-hub-v1:' + user + ':' + password).digest('base64url')
    return { ...compactAddress(encoded), key }
  }
  if (!code.startsWith('qnhub://login?') || /[\s#]/.test(code)) {
    throw new HubError('请输入有效的 QingCode Hub 登录码。')
  }
  const params = new URLSearchParams(code.slice('qnhub://login?'.length))
  const host = params.get('host') ?? ''
  const port = parsePort(params.get('port'))
  const fingerprint = params.get('fp') ?? ''
  const key = params.get('key')
  if (params.size !== 4 || !isValidHost(host) || host !== host.trim() || port === null ||
      !FINGERPRINT.test(fingerprint) || !isHubKey(key)) {
    throw new HubError('请输入有效的 QingCode Hub 登录码。')
  }
  return { host: hubDialHost(host), port, fingerprint, key }
}

export function parseHubDevice(value: unknown): HubDevice {
  const { portal, webHttp, user, id, name, host, port, fingerprint, online, lastSeenAt, bytes } = record(value)
  if (typeof id !== 'string' || !id || id.length > 128 || typeof name !== 'string' || !name ||
      name.length > 255 || typeof host !== 'string' || host !== host.trim() || !isValidHost(host) ||
      typeof port !== 'number' || parsePort(port) === null || typeof fingerprint !== 'string' ||
      !FINGERPRINT.test(fingerprint) || typeof online !== 'boolean' ||
      typeof lastSeenAt !== 'number' || !Number.isSafeInteger(lastSeenAt) || lastSeenAt < 0 ||
      lastSeenAt > 8.64e15 || typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw invalidResponse()
  }
  return {
    ...(typeof user === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(user) ? { user } : {}),
    ...(portal === true ? { portal: true } : {}),
    ...(webHttp === true ? { webHttp: true } : {}),
    id, name, host, port, fingerprint, online, lastSeenAt, bytes,
  }
}

export function publicHubHost(device: HubDevice): string {
  const ip = device.host.slice(device.id.length + 1, -'.qnhub.invalid'.length)
  return device.host === `${device.id}.${ip}.qnhub.invalid` && isIPv4(ip) ? ip : device.host
}

function hubDialHost(host: string): string {
  return host.startsWith('[') ? host.slice(1, -1) : host
}

function httpError(status: number): HubError {
  if (status === 401 || status === 403) return new HubError('Hub 拒绝了访问请求。', status)
  if (status === 404) return new HubError('未找到该 Hub 记录。', status)
  if (status === 429) return new HubError('Hub 正忙，请稍后重试。', status)
  return new HubError('Hub 无法完成请求。', status)
}

type Upgraded = { socket: Duplex; head: Buffer }

// Reproduce the approved supplemental credential locally for mesh join proofs.
// Only the original member receives the salt. No credential is returned by the Hub.
export function additionalJoinKey(key: string, user: unknown, salt: unknown): string | undefined {
  if (typeof user !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(user) ||
      typeof salt !== 'string' || !/^[a-f0-9]{32}$/.test(salt)) return
  const scope = createHash('sha256').update(key).digest('hex')
  const password = createHmac('sha256', key).update('qingcode-hub/member-password/v1/' + user + '/' + scope + '/' + salt)
    .digest().subarray(0, 16).toString('base64url')
  return createHash('sha256').update('qingcode-hub-v1:' + user + ':' + password).digest('base64url')
}

export class HubClient {
  joinKey?: string
  joinTargets = new Set<string>()
  member?: string
  /** 旧版 Hub 不认识 batch 字段会回 400，之后这个客户端只按单条领取。 */
  private batchWait = true
  portal = false

  // 每个中继独享连接池。长轮询结束后，下一次轮询或 Upgrade 可以直接取用已握手的连接。
  private readonly agent = new Agent({ keepAlive: true, maxFreeSockets: 1 })

  constructor(private readonly address: HubAddress, private readonly kind: 'desktop' | 'node' = 'desktop') {
    const { host, port, fingerprint } = address
    // 握手与指纹核对在交给 HTTP 之前完成，并关闭 Nagle，否则中继里的小包要多等一个往返。
    this.agent.createConnection = (_options, callback) => {
      openPinnedTls(host, port, fingerprint, REQUEST_TIMEOUT, undefined, {
        alpn: ['http/1.1'], ...(isIP(host) ? {} : { servername: host }),
      }).then((socket) => callback?.(null, socket), (error: Error) => callback?.(error, undefined as never))
      return undefined
    }
  }

  static async signIn(input: unknown) {
    const code = typeof input === 'string' && input.length <= 2048 ? input : ''
    const compact = /^([a-z][a-z0-9_-]{0,39})@([A-Za-z0-9_-]{47,400}):([^\r\n]+)$/.exec(code)
    const [, user, encoded, password] = compact ?? []
    let account: HubCredentials | undefined
    try {
      if (!compact || code === code.trim()) account = parseHubLoginCode(code)
    } catch (error) {
      if (!compact) throw error
    }
    const address = account ?? (encoded && compactAddress(encoded))
    if (!address) throw new HubError('请输入有效的 QingCode Hub 登录码。')
    const client = new HubClient(address)
    // Generated credentials work directly with older Hubs. A custom password
    // can have the same shape, so only retry a rejected credential.
    if (account) {
      try {
        await client.listDevices(account.key)
      } catch (error) {
        if (!compact || !(error instanceof HubError) || error.status !== 401) throw error
        account = undefined
      }
    }
    if (!account) {
      const response = record(await client.request('/v1/password', '', { body: { user, password } }))
      if (!isHubKey(response.key)) throw invalidResponse()
      account = { ...client.address, key: response.key }
      await client.listDevices(account.key)
    }
    if (user && client.member !== undefined && client.member !== user) throw new HubError('Hub 拒绝了访问请求。')
    return { account, client }
  }

  async listDevices(key: string): Promise<HubDevice[]> {
    const response = record(await this.request('/v1/devices', key))
    if (!Array.isArray(response.devices)) throw invalidResponse()
    this.portal = response.portal === true
    if (response.account !== undefined && response.account !== '' &&
        (typeof response.account !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(response.account))) throw invalidResponse()
    this.member = typeof response.account === 'string' ? response.account : undefined
    this.joinKey = additionalJoinKey(key, this.member, response.joinSalt)
    this.joinTargets.clear()
    return response.devices.map((item) => {
      const device = parseHubDevice(item)
      if (this.joinKey && record(item).additional === true) this.joinTargets.add(device.fingerprint)
      return device
    })
  }

  async registerDevice(key: string, device: { name: string; fingerprint: string }): Promise<{ device: HubDevice; secret: string }> {
    const response = record(await this.request('/v1/register', key, { body: device }))
    if (!isHubKey(response.secret)) throw invalidResponse()
    const registered = parseHubDevice(response.device)
    if (registered.fingerprint !== device.fingerprint) throw invalidResponse()
    return { device: registered, secret: response.secret }
  }

  async revokeDevice(key: string, id: string, signal?: AbortSignal): Promise<void> {
    const result = record(await this.request('/v1/revoke', key, { body: { id }, signal }))
    if (result.ok !== true) throw invalidResponse()
  }

  /** 长轮询待转发的手机连接。新版 Hub 一次交出全部排队的连接，省去逐条往返。 */
  async waitForStreams(secret: string, signal: AbortSignal): Promise<string[]> {
    let result: Record<string, unknown>
    try {
      result = record(await this.request('/v1/wait', secret, { body: this.batchWait ? { batch: true } : {}, signal, timeout: WAIT_TIMEOUT }))
    } catch (error) {
      if (!this.batchWait || !(error instanceof HubError) || error.status !== 400) throw error
      this.batchWait = false
      return this.waitForStreams(secret, signal)
    }
    const streams = result.streams === undefined ? (result.stream === null ? [] : [result.stream]) : result.streams
    if (!Array.isArray(streams) || streams.length > 64 ||
        !streams.every((stream) => typeof stream === 'string' && stream && stream.length <= 128)) throw invalidResponse()
    return streams as string[]
  }

  async forwardStream(secret: string, stream: string, localPort: number, signal: AbortSignal): Promise<void> {
    const { socket, head } = await this.request('/v1/stream', secret, { body: { stream }, upgrade: true, signal }) as Upgraded
    await new Promise<void>((resolve) => {
      // Always dial the dedicated loopback port returned by the local gateway.
      const local = connectTcp({ host: '127.0.0.1', port: localPort, allowHalfOpen: true })
      const close = () => {
        signal.removeEventListener('abort', close)
        local.destroy()
        socket.destroy()
        resolve()
      }
      local.on('error', close).once('close', close)
      socket.on('error', close).once('close', close)
      signal.addEventListener('abort', close, { once: true })
      if (signal.aborted || socket.destroyed) return close()
      // Node 在 Upgrade 事件中单独交付已读到的字节，先塞回源流以保持顺序和背压。
      if (head.length) socket.unshift(head)
      socket.pipe(local)
      local.pipe(socket)
    })
  }

  private request(
    path: string,
    secret: string,
    options: { body?: object; upgrade?: boolean; signal?: AbortSignal; timeout?: number } = {},
  ): Promise<unknown> {
    const { host, port, fingerprint } = this.address
    const { signal, upgrade } = options
    const payload = options.body === undefined ? '' : JSON.stringify(options.body)
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new HubError('Hub 请求已取消。'))
      function clear(): void {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      function fail(error: HubError): void {
        clear()
        req.destroy()
        reject(error)
      }
      function abort(): void {
        fail(new HubError('Hub 请求已取消。'))
      }
      function transportError(error?: Error): void {
        fail(new HubError(error instanceof FingerprintMismatchError ? 'Hub 证书指纹与登录码不一致。' : '无法连接到 Hub。'))
      }
      const req = request({
        hostname: host, port, path, method: options.body === undefined ? 'GET' : 'POST',
        agent: this.agent,
        headers: {
          Host: formatAddress(host, port),
          ...(path === '/v1/wait' ? { 'X-QingCode-Client': this.kind } : {}),
          ...(upgrade
            ? { Connection: 'Upgrade', Upgrade: UPGRADE }
            : { Connection: path === '/v1/wait' ? 'keep-alive' : 'close' }),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      }, (res) => {
        const status = res.statusCode ?? 0
        if (status < 200 || status >= 300) return fail(httpError(status))
        if (upgrade) return fail(invalidResponse())
        const chunks: Buffer[] = []
        let length = 0
        res.on('data', (chunk: Buffer) => {
          length += chunk.length
          if (length > MAX_RESPONSE) return fail(invalidResponse())
          chunks.push(chunk)
        })
        res.once('error', transportError)
        res.once('end', () => {
          try {
            const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            clear()
            resolve(result)
          } catch {
            fail(invalidResponse())
          }
        })
      })
      const timer = setTimeout(() => fail(new HubError('等待 Hub 响应超时。')), options.timeout ?? REQUEST_TIMEOUT)
      signal?.addEventListener('abort', abort, { once: true })
      req.once('error', transportError)
      req.once('upgrade', (res, upgraded, head) => {
        if (!upgrade || res.statusCode !== 101 || res.headers.upgrade?.toLowerCase() !== UPGRADE) {
          return fail(invalidResponse())
        }
        // Upgrade 会将该连接移出池，之后只承载这一条中继流。
        upgraded.allowHalfOpen = true
        upgraded.pause()
        clear()
        upgraded.once('error', () => upgraded.destroy())
        resolve({ socket: upgraded, head } satisfies Upgraded)
      })
      req.once('socket', (socket) => {
        if (!(socket instanceof TLSSocket)) return fail(invalidResponse())
        if (req.destroyed) return
        // 新连接和复用连接都先核对指纹，再写入凭据并发送 HTTP 请求。
        const cert = socket.getPeerCertificate()
        const expected = Buffer.from(fingerprint, 'hex')
        if (!cert?.raw || expected.length !== 32 || !timingSafeEqual(createHash('sha256').update(cert.raw).digest(), expected)) {
          return fail(new HubError('Hub 证书指纹与登录码不一致。'))
        }
        if (secret) req.setHeader('Authorization', `Bearer ${secret}`)
        req.end(payload || undefined)
      })
    })
  }
}
