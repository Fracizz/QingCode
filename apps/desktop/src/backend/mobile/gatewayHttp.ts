import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream'
import { createGzip } from 'node:zlib'
import { countResponse } from './gatewayTraffic'

export const MAX_REQUEST_BYTES = 1024 * 1024
const MIN_GZIP_CHARS = 1024
/** 手机网络上节省流量比压缩率的最后几个百分点重要，选较快的级别。 */
export const GZIP_LEVEL = 4

export class HttpGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'HttpGatewayError'
  }
}

// 仅由专用监听器标记，忽略客户端提供的转发头。避免把隧道流量记为本机访问。
const hubRequests = new WeakSet<IncomingMessage>()

export function markHubRequest(req: IncomingMessage): void {
  hubRequests.add(req)
}

export function isHubRequest(req: IncomingMessage): boolean {
  return hubRequests.has(req)
}

export function clientIp(req: IncomingMessage): string {
  if (hubRequests.has(req)) return 'hub'
  return req.socket.remoteAddress || 'unknown'
}

/** Android 在已授权请求上附带机型，值经百分号编码。缺失或无效时返回 undefined，保留已登记的名称。 */
export function reportedDeviceName(req: IncomingMessage): string | undefined {
  const value = req.headers['x-qingcode-device-name']
  if (typeof value !== 'string' || value.length > 1024) return undefined
  try {
    return decodeURIComponent(value).replace(/[\u0000-\u001f\u007f]/g, '').trim() || undefined
  } catch {
    return undefined
  }
}

export function acceptsGzip(value: string | undefined): boolean {
  let wildcard = false
  for (const part of value?.toLowerCase().split(',') ?? []) {
    const [coding, ...params] = part.trim().split(';')
    const quality = params.find((param) => param.trim().startsWith('q='))?.trim().slice(2)
    const allowed = quality === undefined || (Number(quality) > 0 && Number(quality) <= 1)
    if (coding?.trim() === 'gzip') return allowed
    if (coding?.trim() === '*') wildcard = allowed
  }
  return wildcard
}

export async function readJsonBody(req: IncomingMessage, maxBytes: number, received?: (bytes: number) => void): Promise<unknown> {
  const declared = Array.isArray(req.headers['content-length'])
    ? req.headers['content-length'][0]
    : req.headers['content-length']
  if (declared && Number(declared) > maxBytes) {
    req.resume()
    throw new HttpGatewayError(413, 'payload_too_large', '请求体超过 1 MiB')
  }
  const chunks: Buffer[] = []
  let size = 0
  let tooLarge = false
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) {
      tooLarge = true
      continue
    }
    chunks.push(buffer)
  }
  if (tooLarge) throw new HttpGatewayError(413, 'payload_too_large', '请求体超过 1 MiB')
  received?.(size)
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new HttpGatewayError(400, 'invalid_json', '请求体不是合法 JSON')
  }
}

function errorBody(code: string, message: string) {
  return { ok: false, error: { code, message } }
}

export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers?: Record<string, string>
): void {
  sendJson(res, status, errorBody(code, message), headers)
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>
): void {
  if (res.writableEnded || res.headersSent) return
  let code = status
  let text: string
  try {
    text = JSON.stringify(body ?? null)
  } catch {
    code = 500
    text = JSON.stringify(errorBody('internal', '手机网关序列化失败'))
  }
  res.statusCode = code
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  for (const [key, value] of Object.entries(headers ?? {})) res.setHeader(key, value)
  if (text.length < MIN_GZIP_CHARS || !acceptsGzip(res.req.headers['accept-encoding'])) {
    countResponse(res, Buffer.byteLength(text))
    res.end(text)
    return
  }
  // 对话历史多为重复度高的 JSON，压缩后通常只有原来的几分之一。
  res.setHeader('Content-Encoding', 'gzip')
  res.setHeader('Vary', 'Accept-Encoding')
  res.flushHeaders()
  const gzip = createGzip({ level: GZIP_LEVEL })
  // 客户端中途断开时由响应的 close 事件处理，这里只负责释放压缩流。
  pipeline(gzip, res, () => undefined)
  gzip.on('data', (chunk: Buffer) => countResponse(res, chunk.length))
  gzip.end(text)
}
