import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { isIP } from 'node:net'
import { normalizeMobileWebOrigin } from '../../shared/mobileWeb'
import type { MobileCertificate } from './cert'
import { MobileWebDownloads, WEB_DOWNLOAD_TICKET_PATH } from './gatewayDownload'
import { EVENT_HEARTBEAT_MS, MobileEventStreams } from './gatewayEvents'
import { clientIp, HttpGatewayError, MAX_REQUEST_BYTES, readJsonBody, sendError, sendJson } from './gatewayHttp'
import { MobileGatewayListener } from './gatewayListener'
import { isRecord, mobileEventFromRouter, parseBearerToken } from './gatewayPolicy'
import { MobileWebPush } from './gatewayPush'
import { MobileRpc, type RouterGateway } from './gatewayRpc'
import { readWebCookie, serveMobileWeb, webCookie, webHostMatches } from './gatewayWeb'
import { sendMobileWebPage } from './gatewayWebPage'
import { formatAddress, normalizeFingerprint } from './link'
import { MobileOperationReceipts } from './operationReceipts'
import type { DeviceStore, MobileDevice, PairFailureState } from './pairing'
import { constantTimeEqual, normalizePairFailure, PAIR_FAILURE_WINDOW_MS, PAIR_LOCK_MS, recordPairFailure } from './pairing'
import { MobileTerminals } from './terminals'

export type { RouterGateway } from './gatewayRpc'

export type MobileGatewayOptions = {
  router: RouterGateway
  devices: DeviceStore
  getPairingCode: () => Promise<string | null>
  desktopName: string
  version: string
  now?: () => number
  lockMs?: number
  heartbeatMs?: number
  bindHost?: string
  maxBodyBytes?: number
  webRoot?: string
  webPushDirectory?: string
  operationDirectory?: string
}

export class MobileGateway {
  private readonly now: () => number
  private readonly lockMs: number
  private readonly bindHost: string
  private readonly maxBodyBytes: number
  private readonly failures = new Map<string, PairFailureState>()
  private nextFailureSweep = 0
  private readonly terminals = new MobileTerminals()
  private readonly events: MobileEventStreams
  private readonly rpc: MobileRpc
  private readonly downloads: MobileWebDownloads
  private readonly webPush: MobileWebPush
  private listener: MobileGatewayListener | null = null
  private webHttpEnabled = false
  private publicWebOrigins = new Set<string>()
  private unsubscribe: (() => void) | null = null
  private certificate: MobileCertificate | null = null
  private webOrigin = ''

  constructor(private readonly options: MobileGatewayOptions) {
    this.now = options.now ?? (() => Date.now())
    this.lockMs = options.lockMs ?? PAIR_LOCK_MS
    this.bindHost = options.bindHost ?? '0.0.0.0'
    this.maxBodyBytes = options.maxBodyBytes ?? MAX_REQUEST_BYTES
    this.events = new MobileEventStreams(options.devices, this.now, options.heartbeatMs ?? EVENT_HEARTBEAT_MS,
      (deviceId) => this.terminals.disconnectDevice(deviceId))
    this.rpc = new MobileRpc({ router: options.router, devices: options.devices, events: this.events,
      terminals: this.terminals, maxBodyBytes: this.maxBodyBytes,
      ...(options.operationDirectory ? { operations: new MobileOperationReceipts(options.operationDirectory, this.now) } : {}) })
    this.downloads = new MobileWebDownloads(options.router, (id) => options.devices.isPaired(id), this.now)
    this.webPush = new MobileWebPush({
      ...(options.webPushDirectory ? { directory: options.webPushDirectory } : {}),
      now: this.now,
      isPaired: async (id) => (await options.devices.list()).some((device) => device.id === id),
    })
  }

  get running(): boolean {
    return this.listener !== null
  }

  get boundPort(): number | null {
    return this.listener?.port ?? null
  }

  get fingerprint(): string {
    return this.certificate?.fingerprint ?? ''
  }

  setTerminalEnabled(enabled: boolean): void {
    this.terminals.setEnabled(enabled)
  }

  setWebOrigin(origin: string): void {
    if (origin === this.webOrigin) return
    this.webPush.abortDeliveries()
    if (this.webOrigin) {
      this.events.closeBrowser(this.webOrigin)
      this.downloads.closeOrigin(this.webOrigin)
    }
    this.webOrigin = origin
  }

  configureWebHttp(enabled: boolean, publicAddresses: readonly string[] = []): void {
    if (this.webHttpEnabled && !enabled) this.listener?.closeHttp()
    this.webHttpEnabled = enabled
    const origins = new Set(publicAddresses.flatMap((address) => normalizeMobileWebOrigin(`http://${address}`) || []))
    for (const origin of this.publicWebOrigins) {
      if (origins.has(origin) || origin === this.webOrigin) continue
      this.events.closeBrowser(origin)
      this.downloads.closeOrigin(origin)
    }
    this.publicWebOrigins = origins
  }

  async start(port: number, certificate: MobileCertificate): Promise<void> {
    // 配对密码和公布地址等设置不需要重建监听，保留手机事件流和代发队列。
    if (this.boundPort === port && this.fingerprint === certificate.fingerprint) return
    if (this.listener) await this.stop()
    this.certificate = certificate
    const https = createHttpsServer(
      { key: certificate.key, cert: certificate.cert, minVersion: 'TLSv1.2' },
      (req, res) => {
        void this.handle(req, res)
      }
    )
    const http = createHttpServer((req, res) => { void this.handle(req, res, true) })
    const listener = new MobileGatewayListener(http, https, () => this.webHttpEnabled)
    this.listener = listener
    this.unsubscribe = this.options.router.onEmit((name, payload) => {
      this.rpc.observeRouterEvent(name, payload)
      this.webPush.observe(name, payload, this.webOrigin)
      if (name === 'server.evt') {
        const terminal = this.terminals.toDevice(payload)
        if (terminal) {
          this.events.broadcast(terminal.event, terminal.deviceId, MAX_REQUEST_BYTES)
          return
        }
      }
      const event = mobileEventFromRouter(name, payload)
      if (event) this.events.broadcast(event)
    })
    try {
      await listener.listen(port, this.bindHost)
    } catch (err) {
      await this.stop()
      throw err
    }
  }

  async stop(): Promise<void> {
    const listener = this.listener
    this.listener = null
    this.unsubscribe?.()
    this.unsubscribe = null
    this.terminals.clear()
    this.rpc.clear()
    this.downloads.clear()
    this.webPush.abortDeliveries()
    this.events.closeAll()
    await listener?.close()
  }

  disconnectDevice(id: string): void {
    this.rpc.revokeDevice(id)
    this.downloads.revokeDevice(id)
    this.webPush.revoke(id)
    this.terminals.disconnectDevice(id)
    this.events.closeDevice(id)
  }

  disconnectAllDevices(): void {
    this.rpc.clear()
    this.downloads.clear()
    this.webPush.revokeAll()
    this.terminals.clear()
    this.events.closeAll()
  }

  private async handle(req: IncomingMessage, res: ServerResponse, httpListener = false): Promise<void> {
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      if (path === '/web' || path.startsWith('/web/')) {
        const origin = this.webRequestOrigin(req, httpListener)
        if (origin) return await this.handleWeb(req, res, path, origin, httpListener)
        if ((path === '/web' || path === '/web/') && (req.method === 'GET' || req.method === 'HEAD')) {
          return sendMobileWebPage(req, res, 404)
        }
        return sendError(res, 404, 'not_found', '手机网关路由不存在')
      }
      if (httpListener) return sendError(res, 404, 'not_found', '手机网关路由不存在')
      if (path === '/probe') {
        if (req.method !== 'GET') return this.methodNotAllowed(res, 'GET')
        return this.sendProbe(res)
      }
      if (path === '/pair') {
        if (req.method !== 'POST') return this.methodNotAllowed(res, 'POST')
        return await this.handlePair(req, res)
      }
      if (path === '/rpc') {
        if (req.method !== 'POST') return this.methodNotAllowed(res, 'POST')
        const device = await this.pairedDevice(req, res)
        if (device) await this.rpc.handle(req, res, device.id)
        return
      }
      if (path === '/events') {
        if (req.method !== 'GET') return this.methodNotAllowed(res, 'GET')
        const device = await this.pairedDevice(req, res)
        if (device) this.events.open(req, res, device.id)
        return
      }
      return sendError(res, 404, 'not_found', '手机网关路由不存在')
    } catch (err) {
      if (res.headersSent) {
        try {
          res.end()
        } catch {
          // 客户端可能已断开。
        }
        return
      }
      if (err instanceof HttpGatewayError) {
        return sendError(res, err.status, err.code, err.message)
      }
      return sendError(res, 500, 'internal', '手机网关内部错误')
    }
  }

  private webRequestOrigin(req: IncomingMessage, httpListener: boolean): string | null {
    if (!httpListener) return webHostMatches(req, this.webOrigin) ? this.webOrigin : null
    const port = this.boundPort
    const address = req.socket.localAddress
    if (!this.webHttpEnabled || !address || !port || req.socket.localPort !== port) return null
    const host = req.headers.host
    const requestOrigin = host && normalizeMobileWebOrigin(`http://${host}`)
    if (!requestOrigin) return null
    if (requestOrigin === this.webOrigin || this.publicWebOrigins.has(requestOrigin)) return requestOrigin
    const direct = new URL(`http://${formatAddress(address, port)}`).origin
    if (requestOrigin === direct) return direct
    const loopback = new URL(`http://localhost:${port}`).origin
    if (address === '127.0.0.1' && requestOrigin === loopback) return loopback

    // 同机 TCP 转发保留外部 Host 和端口。只自动接受 IP 字面量，域名仍需配置以防 DNS 重绑定。
    const fromLoopback = req.socket.remoteAddress === address &&
      (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1')
    if (!fromLoopback) return null
    const { hostname } = new URL(requestOrigin)
    const ip = hostname.startsWith('[') ? hostname.slice(1, -1) : hostname
    return isIP(ip) ? requestOrigin : null
  }

  private async handleWeb(req: IncomingMessage, res: ServerResponse, path: string, origin: string, httpListener: boolean): Promise<void> {
    if (path === '/web/probe') {
      if (req.method !== 'GET') return this.methodNotAllowed(res, 'GET')
      return this.sendProbe(res)
    }
    const download = path === '/web/download'
    const ticket = WEB_DOWNLOAD_TICKET_PATH.exec(path)?.[1]
    const push = path === '/web/push'
    if (path !== '/web/session' && path !== '/web/rpc' && path !== '/web/events' && !download && !ticket && !push) {
      return serveMobileWeb(req, res, path, this.options.webRoot ?? '')
    }

    if (req.method !== 'GET' && req.headers.origin !== origin) {
      return sendError(res, 403, 'forbidden', '请求来源与手机网页版地址不一致')
    }
    if (path === '/web/session' && req.method === 'POST') return this.handlePair(req, res, origin)
    if (path === '/web/session' && req.method !== 'GET' && req.method !== 'DELETE') {
      return this.methodNotAllowed(res, 'GET, POST, DELETE')
    }
    if ((path === '/web/rpc' || download) && req.method !== 'POST') return this.methodNotAllowed(res, 'POST')
    if ((path === '/web/events' || ticket) && req.method !== 'GET') return this.methodNotAllowed(res, 'GET')

    const token = readWebCookie(req, origin)
    const device = token ? await this.options.devices.authenticate(token, clientIp(req), this.now()) : null
    if (this.webRequestOrigin(req, httpListener) !== origin) return sendError(res, 404, 'not_found', '手机网关路由不存在')
    // 标签页可能看到另一个标签页换发的 Cookie。旧会话的 RPC 不能借用新授权。
    const openingSession = path === '/web/session' && req.method === 'GET'
    if (!device || (!openingSession && !ticket && req.headers['x-qingcode-device'] !== device.id)) {
      req.resume()
      return sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
    }
    if (openingSession) return sendJson(res, 200, this.webSession(device))
    if (path === '/web/session') {
      await this.options.devices.revoke(device.id)
      this.disconnectDevice(device.id)
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': webCookie(null, origin) })
    }
    if (path === '/web/rpc') return this.rpc.handle(req, res, device.id)
    if (push) return this.webPush.handle(req, res, device.id, origin)
    if (download) return this.downloads.prepare(req, res, { deviceId: device.id, origin }, this.maxBodyBytes)
    if (ticket) return this.downloads.send(res, { deviceId: device.id, origin }, ticket)
    this.events.open(req, res, device.id, origin)
  }

  private webSession(device: MobileDevice) {
    return {
      id: device.id,
      desktopName: this.options.desktopName,
      version: this.options.version,
      fingerprint: this.fingerprint,
      createdAt: device.pairedAt,
    }
  }

  private sendProbe(res: ServerResponse): void {
    sendJson(res, 200, {
      name: this.options.desktopName,
      desktopName: this.options.desktopName,
      version: this.options.version,
      protocol: 1,
      fingerprint: this.fingerprint,
    })
  }

  private rejectLockedPair(req: IncomingMessage, res: ServerResponse, ip: string, now: number): boolean {
    const lockedUntil = this.failures.get(ip)?.lockedUntil ?? 0
    if (lockedUntil <= now) return false
    req.resume()
    sendError(res, 429, 'pair_locked', '尝试次数过多，请稍后再试', {
      'Retry-After': String(Math.ceil((lockedUntil - now) / 1000)),
    })
    return true
  }

  private async handlePair(req: IncomingMessage, res: ServerResponse, origin?: string): Promise<void> {
    const ip = clientIp(req)
    if (this.rejectLockedPair(req, res, ip, this.now())) return

    const body = await readJsonBody(req, this.maxBodyBytes)
    if (!isRecord(body)) throw new HttpGatewayError(400, 'invalid_params', '配对请求格式不正确')
    let password: string | null
    try {
      password = await this.options.getPairingCode()
    } catch {
      return sendError(res, 503, 'pairing_unavailable', '配对密码不可用，请在电脑上重新设置')
    }
    if (!password) {
      return sendError(res, 409, 'pairing_unavailable', '请先在电脑上设置配对密码')
    }
    // 读取请求体和密码期间可能有其他配对请求完成，须在校验前重新读取同一来源的计数。
    const now = this.now()
    if (this.rejectLockedPair(req, res, ip, now)) return
    if (origin && body.fingerprint !== undefined && normalizeFingerprint(body.fingerprint) !== this.fingerprint) {
      return sendError(res, 409, 'fingerprint', '地址指向了另一台电脑或证书已重新生成，请从电脑重新复制连接信息')
    }
    const candidate = typeof body.code === 'string' ? body.code : ''
    if (!constantTimeEqual(candidate, password)) {
      if (now >= this.nextFailureSweep) {
        for (const [source, state] of this.failures) {
          if (!normalizePairFailure(state, now)) this.failures.delete(source)
        }
        this.nextFailureSweep = now + PAIR_FAILURE_WINDOW_MS
      }
      this.failures.set(ip, recordPairFailure(this.failures.get(ip), now, this.lockMs))
      if (this.rejectLockedPair(req, res, ip, now)) return
      return sendError(res, 401, 'pair_failed', '配对密码错误')
    }
    this.failures.delete(ip)
    const created = await this.options.devices.add({ name: body.deviceName, ip, now })
    if (origin) return sendJson(res, 200, this.webSession(created.device), { 'Set-Cookie': webCookie(created.token, origin) })
    return sendJson(res, 200, {
      token: created.token,
      desktopName: this.options.desktopName,
    })
  }

  private async pairedDevice(req: IncomingMessage, res: ServerResponse): Promise<MobileDevice | null> {
    const token = parseBearerToken(req.headers.authorization)
    const device = token ? await this.options.devices.authenticate(token, clientIp(req), this.now()) : null
    if (device) return device
    req.resume()
    sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
    return null
  }

  private methodNotAllowed(res: ServerResponse, allow: string): void {
    sendError(res, 405, 'method_not_allowed', '请求方法不被允许', { Allow: allow })
  }
}
