import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { redactToken } from '../remoteCommands'
import { toWireError } from '../router'
import { HttpGatewayError, readJsonBody, sendJson } from './gatewayHttp'
import { isRecord } from './gatewayPolicy'
import type { RouterGateway } from './gatewayRpc'
import { mobileProjectFiles } from './projectAccess'

const CHUNK_BYTES = 256 * 1024
const MAX_FILE_BYTES = 512 * 1024 * 1024
const TICKET_MS = 120_000
const MAX_TICKETS = 128
const MAX_TRANSFERS = 8

type Owner = { deviceId: string; origin: string }
type ProjectFile = { projectId: string; targetId: string; path: string }
type FileVersion = { size: number; version: string }
type Ticket = Owner & ProjectFile & FileVersion & { expires: number }
type Transfer = Owner & { response: ServerResponse }

export const WEB_DOWNLOAD_TICKET_PATH = /^\/web\/download\/([a-f0-9]{48})$/

function contentDisposition(path: string): string {
  const name = (path.split('/').at(-1) || 'download').replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

function downloadError(error: unknown): HttpGatewayError {
  if (error instanceof HttpGatewayError) return error
  const { code, message } = toWireError(error)
  const status = code === 'not_found' ? 404 : code === 'forbidden' || code === 'permission' ? 403
    : code === 'conflict' ? 409 : code === 'params' || code === 'invalid_params' ? 400 : 502
  return new HttpGatewayError(status, code, redactToken(message) || '下载失败')
}

export class MobileWebDownloads {
  private readonly tickets = new Map<string, Ticket>()
  private readonly transfers = new Set<Transfer>()

  constructor(
    private readonly router: Pick<RouterGateway, 'invoke'>,
    private readonly isPaired: (deviceId: string) => boolean,
    private readonly now: () => number,
  ) {}

  async prepare(req: IncomingMessage, res: ServerResponse, owner: Owner, maxBodyBytes: number): Promise<void> {
    const body = await readJsonBody(req, maxBodyBytes)
    if (!isRecord(body) || typeof body.projectId !== 'string' || !body.projectId ||
        typeof body.targetId !== 'string' || !body.targetId || typeof body.path !== 'string' || !body.path || body.path.length > 4096) {
      throw new HttpGatewayError(400, 'invalid_params', '下载请求无效')
    }
    const file = { projectId: body.projectId, targetId: body.targetId, path: body.path }
    this.requirePaired(owner.deviceId)
    // 先通过项目只读接口核对文件和版本，随后才给浏览器签发一次性链接。
    const { size, version } = await this.read(file, 0, 1)
    this.requirePaired(owner.deviceId)
    if (res.destroyed) return
    const now = this.now()
    for (const [id, ticket] of this.tickets) if (ticket.expires <= now) this.tickets.delete(id)
    if (this.tickets.size >= MAX_TICKETS) throw new HttpGatewayError(429, 'download_busy', '下载请求过多，请稍后重试')
    const id = randomBytes(24).toString('hex')
    this.tickets.set(id, { ...owner, ...file, size, version, expires: now + TICKET_MS })
    sendJson(res, 200, { path: `/web/download/${id}`, expiresInMs: TICKET_MS })
  }

  async send(res: ServerResponse, owner: Owner, id: string): Promise<void> {
    const ticket = this.tickets.get(id)
    if (!ticket || ticket.expires <= this.now() || ticket.deviceId !== owner.deviceId || ticket.origin !== owner.origin) {
      throw new HttpGatewayError(404, 'not_found', '下载链接已失效，请重新生成')
    }
    this.requirePaired(owner.deviceId)
    if (this.transfers.size >= MAX_TRANSFERS) throw new HttpGatewayError(429, 'download_busy', '下载请求过多，请稍后重试')
    this.tickets.delete(id)
    const lifetime = new AbortController()
    const close = () => lifetime.abort()
    const transfer = { ...owner, response: res }
    this.transfers.add(transfer)
    res.once('close', close)
    try {
      let offset = 0
      do {
        this.requirePaired(owner.deviceId)
        const { bytes } = await this.read(ticket, offset, CHUNK_BYTES, ticket)
        const last = offset + bytes.length === ticket.size
        // 交付最后一块前检查版本，避免文件变更后浏览器已把完整长度视为下载成功。
        if (last && ticket.size > 0) await this.read(ticket, ticket.size, 1, ticket)
        if (res.destroyed) return
        this.requirePaired(owner.deviceId)
        if (offset === 0) res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': ticket.size,
          'Content-Disposition': contentDisposition(ticket.path),
          'Cache-Control': 'no-store, no-transform',
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Accel-Buffering': 'no',
        })
        if (last) {
          res.end(bytes)
          return
        }
        if (!res.write(bytes)) await once(res, 'drain', { signal: lifetime.signal })
        offset += bytes.length
      } while (!res.destroyed)
    } catch (error) {
      if (res.destroyed) return
      if (res.headersSent) res.destroy()
      else throw error
    } finally {
      res.off('close', close)
      this.transfers.delete(transfer)
    }
  }

  revokeDevice(deviceId: string): void {
    this.drop((owner) => owner.deviceId === deviceId)
  }

  closeOrigin(origin: string): void {
    this.drop((owner) => owner.origin === origin)
  }

  clear(): void {
    this.drop(() => true)
  }

  private drop(matches: (owner: Owner) => boolean): void {
    for (const [id, ticket] of this.tickets) if (matches(ticket)) this.tickets.delete(id)
    for (const transfer of this.transfers) if (matches(transfer)) transfer.response.destroy()
  }

  private requirePaired(deviceId: string): void {
    if (!this.isPaired(deviceId)) throw new HttpGatewayError(401, 'unauthorized', '设备未配对或令牌已失效')
  }

  private async read(file: ProjectFile, offset: number, length: number, expected?: FileVersion): Promise<FileVersion & { bytes: Buffer }> {
    const { projectId, targetId, path } = file
    let result: unknown
    try {
      result = await mobileProjectFiles((method, params) => this.router.invoke(method, params), 'mobile.files.read',
        { projectId, targetId, path, offset, length, version: expected?.version })
    } catch (error) {
      throw downloadError(error)
    }
    if (!isRecord(result) || typeof result.version !== 'string' || !result.version ||
        typeof result.size !== 'number' || !Number.isSafeInteger(result.size) || result.size < 0 ||
        typeof result.content !== 'string') {
      throw new HttpGatewayError(502, 'invalid_response', '下载数据不完整')
    }
    const { version, size, content } = result
    if (size > MAX_FILE_BYTES) throw new HttpGatewayError(413, 'file_size', '单个文件下载上限为 512 MiB')
    if (expected && (size !== expected.size || version !== expected.version)) {
      throw new HttpGatewayError(409, 'conflict', '文件已变化，请重新下载')
    }
    const want = Math.min(length, size - offset)
    if (want < 0 || result.length !== want || content.length !== 4 * Math.ceil(want / 3)) {
      throw new HttpGatewayError(502, 'invalid_response', '下载数据不完整')
    }
    const bytes = Buffer.from(content, 'base64')
    if (bytes.length !== want || bytes.toString('base64') !== content) {
      throw new HttpGatewayError(502, 'invalid_response', '下载数据不完整')
    }
    return { version, size, bytes }
  }
}
