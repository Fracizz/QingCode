import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join } from 'node:path'
import type { Duplex } from 'node:stream'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { isBackendRequest } from '../../shared/backendApi'
import {
  WORKBENCH_HEARTBEAT_MS, WORKBENCH_MAX_BODY_BYTES, WORKBENCH_PATH, isWorkbenchBatch, type WorkbenchFrame,
} from '../../shared/workbench'
import type { WirePort } from '../router'
import type { WorkbenchSession } from '../workbench/session'
import { HttpGatewayError, acceptsGzip, readJsonBody, sendError, sendJson } from './gatewayHttp'
import { WebSocketStream, webSocketAccept } from './webSocketStream'

/** 断线后保留会话的时间。短暂换网或休眠后可以续上，不必重连目标。 */
const GRACE_MS = 60_000
/** 浏览器尚未确认的数据上限。超过后结束会话，由网页重新加载状态。 */
const MAX_UNACKED_BYTES = 48 * 1024 * 1024
/**
 * 页面默认用 WebSocket 接收，不占浏览器对同一地址的 6 条 HTTP/1.1 连接，因此不限数量。
 * 代理不转发 WebSocket 时退回 HTTP 长连接，这时要给请求留出余量，否则所有页面都会卡住。
 */
const MAX_HTTP_STREAMS_PER_DEVICE = 4

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
}

const compress = promisify(gzip)

type Owner = { deviceId: string; origin: string }
type Frame = { seq: number; line: string; bytes: number }
type Stream = {
  kind: 'socket' | 'http'
  write: (line: string) => boolean
  end: () => void
  destroy: () => void
  timer: ReturnType<typeof setInterval> | null
  blocked: boolean
}
type Channel = Owner & {
  id: string
  session: WorkbenchSession
  receive: ((event: { data: unknown }) => void) | null
  outbox: Frame[]
  unacked: number
  nextSeq: number
  /** outbox 里下一条要写给当前连接的位置 */
  cursor: number
  lastBatch: number
  stream: Stream | null
  expiry: ReturnType<typeof setTimeout> | null
}

type WorkbenchOptions = {
  root: string
  createSession: () => WorkbenchSession
  /** 每次执行请求前同步核对，收回授权后立即生效 */
  isAllowed: (deviceId: string) => boolean
  graceMs?: number
  heartbeatMs?: number
  maxUnackedBytes?: number
}

/** Direct access requires a secure origin. Hub web access has its own transport policy. */
export function isSecureWebOrigin(origin: string): boolean {
  const { protocol, hostname } = new URL(origin)
  return protocol === 'https:' || hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * 把桌面界面与后端之间的 MessagePort 换成网络连接：下行是 WebSocket 或 HTTP 长连接，上行按批次提交。
 * 两个方向都带序号，断线重连后不丢不重，语义与 MessagePort 相同。
 */
export class WorkbenchChannels {
  private readonly channels = new Map<string, Channel>()
  private readonly compressed = new Map<string, Promise<Buffer>>()

  constructor(private readonly options: WorkbenchOptions) {}

  get available(): boolean {
    return this.options.root !== ''
  }

  isConnected(deviceId: string): boolean {
    return [...this.channels.values()].some((channel) => channel.deviceId === deviceId && channel.stream)
  }

  async serveAsset(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendError(res, 405, 'method_not_allowed', '请求方法不被允许', { Allow: 'GET, HEAD' })
    }
    const asset = path === WORKBENCH_PATH ? 'index.html' : path.slice(WORKBENCH_PATH.length)
    const bundled = /^assets\/[\w.-]+\.(?:js|css|svg|png|woff2|wasm)$/.test(asset) && !asset.includes('..')
    if (asset !== 'index.html' && !bundled) {
      return sendError(res, 404, 'not_found', '手机网关路由不存在')
    }
    const file = join(this.options.root, asset)
    const data = this.available ? await readFile(file).catch(() => null) : null
    if (!data) return sendError(res, bundled ? 404 : 503, 'web_unavailable', '工作台网页资源不可用')
    const compressible = bundled && /\.(?:js|css|svg)$/.test(asset)
    const zipped = compressible && acceptsGzip(req.headers['accept-encoding']) ? await this.gzipAsset(file, data) : null
    const body = zipped ?? data
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[extname(asset)]!,
      'Content-Length': body.length,
      ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
      ...(zipped ? { 'Content-Encoding': 'gzip' } : {}),
      'Cache-Control': bundled ? 'public, max-age=31536000, immutable' : 'no-store',
      'Content-Security-Policy': "default-src 'self'; frame-src 'self' blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'same-origin',
    }).end(req.method === 'HEAD' ? undefined : body)
  }

  /** 文件名带内容哈希，压缩结果可以一直复用。 */
  private gzipAsset(file: string, data: Buffer): Promise<Buffer | null> {
    let result = this.compressed.get(file)
    if (!result) {
      result = compress(data) as Promise<Buffer>
      this.compressed.set(file, result)
      result.catch(() => this.compressed.delete(file))
    }
    return result.catch(() => null)
  }

  openEvents(res: ServerResponse, owner: Owner, query: URLSearchParams): void {
    const streams = [...this.channels.values()].filter((channel) => channel.deviceId === owner.deviceId &&
      channel.stream?.kind === 'http' && channel.id !== query.get('session'))
    if (streams.length >= MAX_HTTP_STREAMS_PER_DEVICE) {
      return sendError(res, 429, 'workbench_busy', '打开的工作台页面过多，请先关闭其他页面')
    }
    const channel = this.openChannel(owner, query)
    if (!channel) return sendError(res, 410, 'session_lost', '工作台会话已结束')
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    })
    this.attachStream(channel, res, {
      kind: 'http', write: (line) => res.write(line), end: () => res.end(), destroy: () => res.destroy(),
    })
  }

  /** 返回拒绝握手时的状态码，null 表示已接管连接。 */
  openSocket(req: IncomingMessage, socket: Duplex, owner: Owner, query: URLSearchParams): number | null {
    const accept = webSocketAccept(req)
    if (!accept) return 400
    const channel = this.openChannel(owner, query)
    if (!channel) return 410
    const stream = new WebSocketStream(socket, accept)
    this.attachStream(channel, socket, {
      kind: 'socket', write: (line) => stream.write(line), end: () => stream.end(), destroy: () => socket.destroy(),
    })
    return null
  }

  /** 续接已有会话或新建会话。无法续接时返回 null。 */
  private openChannel(owner: Owner, query: URLSearchParams): Channel | null {
    const id = query.get('session')
    if (!id) return this.create(owner)
    const channel = this.find(id, owner)
    const received = Number(query.get('received'))
    if (!channel || !Number.isSafeInteger(received) || received < 0 || received >= channel.nextSeq) return null
    this.detachStream(channel)
    this.acknowledge(channel, received)
    channel.cursor = 0
    return channel
  }

  private attachStream(channel: Channel, source: NodeJS.EventEmitter, target: Omit<Stream, 'timer' | 'blocked'>): void {
    if (channel.expiry) clearTimeout(channel.expiry)
    channel.expiry = null
    const stream: Stream = { ...target, timer: null, blocked: false }
    channel.stream = stream
    const write = (frame: WorkbenchFrame) => stream.write(`${JSON.stringify(frame)}\n`)
    write({ session: channel.id })
    stream.timer = setInterval(() => {
      if (!this.options.isAllowed(channel.deviceId)) this.destroy(channel)
      else if (!stream.blocked) write({})
    }, this.options.heartbeatMs ?? WORKBENCH_HEARTBEAT_MS)
    stream.timer.unref()
    source.on('drain', () => {
      stream.blocked = false
      this.flush(channel)
    })
    source.on('error', () => undefined)
    source.on('close', () => {
      if (channel.stream === stream) this.suspend(channel)
    })
    this.flush(channel)
  }

  async send(req: IncomingMessage, res: ServerResponse, owner: Owner): Promise<void> {
    const body = await readJsonBody(req, WORKBENCH_MAX_BODY_BYTES)
    if (!isWorkbenchBatch(body)) throw new HttpGatewayError(400, 'invalid_params', '工作台请求格式不正确')
    // 读取请求体期间授权可能已被收回。
    if (!this.options.isAllowed(owner.deviceId)) throw new HttpGatewayError(403, 'forbidden', '这台设备未获准使用完整工作台')
    const channel = this.find(body.session, owner)
    // 批次缺口说明两端状态已不一致，让网页重新开始，不能跳过中间的请求。
    if (!channel || body.batch > channel.lastBatch + 1) return sendError(res, 410, 'session_lost', '工作台会话已结束')
    this.acknowledge(channel, body.received)
    // 回包丢失时网页会重发同一批，只执行一次。
    if (body.batch === channel.lastBatch + 1) {
      channel.lastBatch = body.batch
      for (const data of body.messages) if (isBackendRequest(data)) channel.receive?.({ data })
    }
    sendJson(res, 200, { ok: true })
  }

  async close(req: IncomingMessage, res: ServerResponse, owner: Owner): Promise<void> {
    const body = await readJsonBody(req, 4096)
    const id = typeof body === 'object' && body !== null && 'session' in body ? body.session : null
    const channel = typeof id === 'string' ? this.find(id, owner) : undefined
    if (channel) this.destroy(channel)
    sendJson(res, 200, { ok: true })
  }

  closeDevice(deviceId: string): void {
    for (const channel of [...this.channels.values()]) if (channel.deviceId === deviceId) this.destroy(channel)
  }

  closeOrigin(origin: string): void {
    for (const channel of [...this.channels.values()]) if (channel.origin === origin) this.destroy(channel)
  }

  clear(): void {
    for (const channel of [...this.channels.values()]) this.destroy(channel)
  }

  private find(id: string, owner: Owner): Channel | undefined {
    const channel = this.channels.get(id)
    return channel?.deviceId === owner.deviceId && channel.origin === owner.origin ? channel : undefined
  }

  private create(owner: Owner): Channel {
    const channel: Channel = {
      ...owner, id: randomBytes(16).toString('hex'), session: this.options.createSession(), receive: null,
      outbox: [], unacked: 0, nextSeq: 1, cursor: 0, lastBatch: 0, stream: null, expiry: null,
    }
    this.channels.set(channel.id, channel)
    const port: WirePort = {
      postMessage: (message) => this.post(channel, message),
      on: (_event, listener) => { channel.receive = listener },
      start: () => undefined,
      close: () => undefined,
    }
    channel.session.attach(port)
    return channel
  }

  private post(channel: Channel, message: unknown): void {
    if (!this.channels.has(channel.id)) return
    const seq = channel.nextSeq++
    const line = `${JSON.stringify({ seq, message } satisfies WorkbenchFrame)}\n`
    const bytes = Buffer.byteLength(line)
    channel.outbox.push({ seq, line, bytes })
    channel.unacked += bytes
    if (channel.unacked > (this.options.maxUnackedBytes ?? MAX_UNACKED_BYTES)) this.destroy(channel)
    else this.flush(channel)
  }

  private flush(channel: Channel): void {
    const { stream } = channel
    while (stream && !stream.blocked && channel.cursor < channel.outbox.length) {
      stream.blocked = !stream.write(channel.outbox[channel.cursor++]!.line)
    }
  }

  private acknowledge(channel: Channel, received: number): void {
    let count = 0
    while (count < channel.outbox.length && channel.outbox[count]!.seq <= received) {
      channel.unacked -= channel.outbox[count]!.bytes
      count++
    }
    if (!count) return
    channel.outbox.splice(0, count)
    channel.cursor = Math.max(0, channel.cursor - count)
  }

  private detachStream(channel: Channel): void {
    const { stream } = channel
    channel.stream = null
    if (!stream) return
    if (stream.timer) clearInterval(stream.timer)
    // 对端停止读取时 end 会一直等待，直接断开。
    if (stream.blocked) stream.destroy()
    else stream.end()
  }

  private suspend(channel: Channel): void {
    this.detachStream(channel)
    channel.expiry = setTimeout(() => this.destroy(channel), this.options.graceMs ?? GRACE_MS)
    channel.expiry.unref()
  }

  private destroy(channel: Channel): void {
    if (!this.channels.delete(channel.id)) return
    if (channel.expiry) clearTimeout(channel.expiry)
    this.detachStream(channel)
    channel.receive = null
    channel.outbox = []
    channel.session.dispose()
  }
}
