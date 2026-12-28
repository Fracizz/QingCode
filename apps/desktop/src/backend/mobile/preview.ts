import { randomBytes, createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import type { Duplex } from 'node:stream'
import { previewAddress, type PreviewInput } from '@qn/protocol'
import { RouterError } from '../router'
import { isRecord } from './gatewayPolicy'
import { mobileProject } from './projectAccess'
import { previewView } from './previewView'

type Invoke = (name: string, params: unknown) => Promise<unknown>
type Session = {
  owner: string
  browser: boolean
  port: number
  host: string
  forward?: string
  timer: NodeJS.Timeout
  sockets: Set<Duplex>
  busy?: boolean
  lastFrame?: string
}

function previewInput(raw: unknown): PreviewInput | undefined {
  if (raw === undefined) return
  if (isRecord(raw)) {
    const { kind, x, y, dy, text } = raw
    if (kind === 'tap' && typeof x === 'number' && x >= 0 && x <= 1 && typeof y === 'number' && y >= 0 && y <= 1) return { kind, x, y }
    if (kind === 'scroll' && typeof dy === 'number' && Math.abs(dy) <= 3000) return { kind, dy }
    if (kind === 'insert' && typeof text === 'string' && text.length <= 4096) return { kind, text }
    if (kind === 'reload' || kind === 'back' || kind === 'enter' || kind === 'backspace') return { kind }
  }
  throw new RouterError('invalid_params', 'Invalid preview action')
}

export class MobilePreviews {
  private readonly sessions = new Map<string, Session>()

  constructor(private readonly invoke: Invoke, private readonly allowed: (deviceId: string) => boolean,
    private readonly view = previewView) {}

  async run(owner: string, browser: boolean, raw: unknown): Promise<unknown> {
    if (!this.allowed(owner)) throw new RouterError('terminal_disabled', '请在电脑的手机连接设置中启用手机终端')
    if (!isRecord(raw)) throw new RouterError('invalid_params', 'Invalid preview request')
    if (raw.action === 'open') {
      const url = previewAddress(raw.address)
      if (!url) throw new RouterError('invalid_params', 'Invalid preview address')
      const { targetId } = await mobileProject(this.invoke, raw)
      if (!this.allowed(owner)) throw new RouterError('forbidden', 'Preview access revoked')
      if (this.sessions.size >= 12 || [...this.sessions.values()].filter((s) => s.owner === owner).length >= 3) {
        throw new RouterError('busy', 'Preview limit reached')
      }
      const id = randomBytes(32).toString('hex')
      const host = url.hostname === '[::1]' ? '::1' : url.hostname
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
      const session: Session = { owner, browser, host, port, sockets: new Set(),
        timer: setTimeout(() => this.close(id), 90_000).unref() }
      this.sessions.set(id, session)
      try {
        if (targetId !== 'local') {
          const route = await this.invoke('browserPreview.forward', { targetId, host, port }) as { id: string; port: number }
          if (!this.sessions.has(id)) {
            await this.invoke('browserPreview.release', { id: route.id })
            throw new RouterError('disconnected', 'Preview closed')
          }
          session.forward = route.id
          session.port = route.port
          session.host = '127.0.0.1'
        }
        if (browser) {
          // 网页版不把开发站点挂到持有配对 Cookie 的网关来源下。
          const scope = createHash('sha256').update(JSON.stringify([owner, targetId, url.origin])).digest('hex')
          url.hostname = session.host === '::1' ? '[::1]' : session.host
          url.port = String(session.port)
          await this.view(id, { action: 'open', url: url.href, scope })
        }
        if (!this.sessions.has(id) || !this.allowed(owner)) throw new RouterError('disconnected', 'Preview closed')
        return { id }
      } catch (error) {
        this.close(id)
        throw error
      }
    }
    const id = typeof raw.id === 'string' ? raw.id : ''
    const s = this.sessions.get(id)
    if (!s || s.owner !== owner || s.browser !== browser) throw new RouterError('not_found', 'Preview closed')
    if (raw.action === 'close') {
      this.close(id)
      return {}
    }
    if (raw.action === 'keep') {
      s.timer.refresh()
      return {}
    }
    if (raw.action !== 'frame' || !browser || s.busy) throw new RouterError('invalid_params', 'Invalid preview operation')
    const input = previewInput(raw.input)
    s.timer.refresh()
    s.busy = true
    try {
      const { image } = await this.view(id, { action: 'frame', input })
      if (!this.sessions.has(id)) throw new RouterError('disconnected', 'Preview closed')
      // 画面静止时仅返回空响应，避免持续传输相同的截图。
      if (image === s.lastFrame) return { image: '' }
      s.lastFrame = image
      return { image }
    } finally {
      s.busy = false
    }
  }

  /** 只接受原生客户端持有的临时密钥，不把配对令牌或预览密钥传入开发服务。 */
  upgrade(id: string, socket: Duplex): boolean {
    const s = this.sessions.get(id)
    if (!s || s.browser || !this.allowed(s.owner) || s.sockets.size >= 16) return false
    s.sockets.add(socket)
    const upstream = createConnection({ host: s.host, port: s.port,
      ...(s.host === 'localhost' ? { lookup: (_host, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]), autoSelectFamily: true } : {}) })
    const close = () => {
      s.sockets.delete(socket)
      upstream.destroy()
      socket.destroy()
    }
    socket.once('error', close).once('close', close)
    upstream.setTimeout(10_000, close).once('error', close).once('close', close)
    upstream.once('connect', () => {
      upstream.setTimeout(0)
      if (socket.destroyed || !this.sessions.has(id) || !this.allowed(s.owner)) return close()
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: qn-preview\r\n\r\n')
      socket.pipe(upstream).pipe(socket)
    })
    return true
  }

  clear(owner?: string, forward?: string): void {
    for (const [id, s] of this.sessions) {
      if ((!owner || s.owner === owner) && (!forward || s.forward === forward)) this.close(id)
    }
  }

  private close(id: string): void {
    const s = this.sessions.get(id)
    if (!s) return
    this.sessions.delete(id)
    clearTimeout(s.timer)
    for (const socket of s.sockets) socket.destroy()
    if (s.browser) void this.view(id, { action: 'close' }).catch(() => {})
    if (s.forward) void this.invoke('browserPreview.release', { id: s.forward }).catch(() => {})
  }
}
