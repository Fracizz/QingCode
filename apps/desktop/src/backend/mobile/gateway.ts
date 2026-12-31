import { createHmac, randomBytes } from 'node:crypto'
import { STATUS_CODES, createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'
import { isIP } from 'node:net'
import type { TLSSocket } from 'node:tls'
import type { HubDevice, HubWebStatus } from '../../shared/backendApi'
import { loadHubWeb } from './hubWeb'
import { normalizeMobileWebOrigin } from '../../shared/mobileWeb'
import { WORKBENCH_PATH, type WorkbenchAccess } from '../../shared/workbench'
import type { WorkbenchSession } from '../workbench/session'
import type { MobileCertificate } from './cert'
import { MobileWebDownloads, WEB_DOWNLOAD_TICKET_PATH } from './gatewayDownload'
import { EVENT_HEARTBEAT_MS, MobileEventStreams } from './gatewayEvents'
import { clientIp, HttpGatewayError, isHubRequest, markHubRequest, MAX_REQUEST_BYTES, readJsonBody, reportedDeviceName, sendError, sendJson } from './gatewayHttp'
import { MobileGatewayListener } from './gatewayListener'
import { isRecord, mobileEventFromRouter, parseBearerToken } from './gatewayPolicy'
import { MobileWebPush } from './gatewayPush'
import { MobileRpc, type RouterGateway, type MobileAccountEnroll } from './gatewayRpc'
import { readWebCookie, serveMobileWeb, webCookie, webHostMatches } from './gatewayWeb'
import { sendMobileWebPage } from './gatewayWebPage'
import { isSecureWebOrigin, WorkbenchChannels } from './gatewayWorkbench'
import { formatAddress, normalizeFingerprint } from './link'
import { MobileOperationReceipts } from './operationReceipts'
import type { DeviceStore, MobileDevice, PairFailureState } from './pairing'
import { constantTimeEqual, normalizePairFailure, PAIR_FAILURE_WINDOW_MS, PAIR_LOCK_MS, recordPairFailure } from './pairing'
import { MobileTerminals } from './terminals'

export type { RouterGateway } from './gatewayRpc'

/** 账户节点在同一个 TLS 端口上附加账户接口和直连协议。 */
export type GatewayExtension = {
  /** 网关没有的路由；返回 false 时按未知路由处理。 */
  handle(req: IncomingMessage, res: ServerResponse, path: string, source: 'https' | 'hub'): Promise<boolean>
  /** 手机事件流增减后调用。 */
  connectionsChanged?(): void
  /** 附加到 /probe 响应的字段。 */
  probe(): Record<string, unknown>
  /** TLS 握手可协商的协议，须包含 http/1.1。 */
  alpnProtocols: string[]
  /** 返回 true 表示这条连接不走 HTTP，已由扩展接管。 */
  takeSecureSocket(socket: TLSSocket): boolean
}

export type MobileGatewayOptions = {
  router: RouterGateway
  devices: DeviceStore
  getPairingCode: () => Promise<string | null>
  hubLoginProof?: (message: string) => string | undefined
  getHubWebPassword?: () => Promise<string | null>
  desktopName: string
  version: string
  now?: () => number
  lockMs?: number
  heartbeatMs?: number
  bindHost?: string
  maxBodyBytes?: number
  webRoot?: string
  hubWebDirectory?: string
  webPushDirectory?: string
  operationDirectory?: string
  /** 桌面界面的构建目录与后端会话。缺省时不提供完整工作台。 */
  workbench?: { root: string; createSession: () => WorkbenchSession }
  /** 已配对手机免扫码加入账户。 */
  accountEnroll?: MobileAccountEnroll
  /** 设置后不提供配对和手机网页。 */
  extension?: GatewayExtension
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
  private readonly historySeed = randomBytes(32)
  private readonly workbench: WorkbenchChannels | null
  private listener: MobileGatewayListener | null = null
  private hub: { deviceId?: string; listener: MobileGatewayListener; fingerprint: string; web?: HubWebStatus } | null = null
  private hubCode: { code: string; expires: number } | null = null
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
      (deviceId) => this.terminals.disconnectDevice(deviceId), () => options.extension?.connectionsChanged?.())
    this.rpc = new MobileRpc({ router: options.router, devices: options.devices, events: this.events,
      terminals: this.terminals, maxBodyBytes: this.maxBodyBytes,
      ...(options.operationDirectory ? { operations: new MobileOperationReceipts(options.operationDirectory, this.now) } : {}),
      ...(options.accountEnroll ? { accountEnroll: options.accountEnroll } : {}) })
    this.downloads = new MobileWebDownloads(options.router, (id) => options.devices.isPaired(id), this.now)
    this.webPush = new MobileWebPush({
      ...(options.webPushDirectory ? { directory: options.webPushDirectory } : {}),
      now: this.now,
      isPaired: async (id) => (await options.devices.list()).some((device) => device.id === id),
    })
    this.workbench = options.workbench ? new WorkbenchChannels({
      ...options.workbench,
      isAllowed: (id) => options.devices.canUseWorkbench(id),
      ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
    }) : null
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
    if (!enabled) this.rpc.previews.clear()
  }

  setWebOrigin(origin: string): void {
    if (origin === this.webOrigin) return
    if (this.webOrigin) {
      this.webPush.abortDeliveries(this.webOrigin)
      this.events.closeBrowser(this.webOrigin)
      this.downloads.closeOrigin(this.webOrigin)
      this.workbench?.closeOrigin(this.webOrigin)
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
      this.workbench?.closeOrigin(origin)
    }
    this.publicWebOrigins = origins
  }

  async start(port: number, certificate: MobileCertificate): Promise<void> {
    // 配对密码和公布地址等设置不需要重建监听，保留手机事件流和代发队列。
    if (this.boundPort === port && this.fingerprint === certificate.fingerprint) return
    if (this.listener) await this.stop()
    this.certificate = certificate
    const https = createHttpsServer(
      { key: certificate.key, cert: certificate.cert, minVersion: 'TLSv1.2', ...this.extensionTlsOptions() },
      (req, res) => {
        void this.handle(req, res)
      }
    )
    this.attachExtension(https)
    const http = createHttpServer((req, res) => { void this.handle(req, res, 'http') })
    https.on('upgrade', (req, socket) => { void this.handleUpgrade(req, socket, 'https') })
    http.on('upgrade', (req, socket) => { void this.handleUpgrade(req, socket, 'http') })
    const listener = new MobileGatewayListener(http, https, () => this.webHttpEnabled)
    this.listener = listener
    this.subscribe()
    try {
      await listener.listen(port, this.bindHost)
    } catch (err) {
      await this.stop()
      throw err
    }
  }

  private extensionTlsOptions(): { ALPNProtocols?: string[]; handshakeTimeout?: number } {
    const { extension } = this.options
    return extension ? { ALPNProtocols: extension.alpnProtocols, handshakeTimeout: 10_000 } : {}
  }

  /** 握手完成后先问扩展，未接管的连接照常交给 HTTP 解析器。 */
  private attachExtension(server: HttpsServer): void {
    const { extension } = this.options
    if (!extension) return
    const serve = server.listeners('secureConnection') as Array<(socket: TLSSocket) => void>
    server.removeAllListeners('secureConnection')
    server.on('secureConnection', (socket: TLSSocket) => {
      if (extension.takeSecureSocket(socket)) return
      for (const listener of serve) listener.call(server, socket)
    })
  }

  get hubWebStatus(): HubWebStatus | null {
    return this.hub?.web ?? null
  }

  // Keep Hub traffic on its own loopback listener, separate from LAN pairing.
  async openHubListener(certificate: MobileCertificate, device?: HubDevice): Promise<number> {
    if (this.hub?.fingerprint === certificate.fingerprint && this.hub.listener.port) {
      return this.hub.listener.port
    }
    await this.closeHubListener()
    const web = device && this.options.hubWebDirectory
      ? await loadHubWeb(this.options.hubWebDirectory, device) : undefined
    const https = createHttpsServer(
      { key: certificate.key, cert: certificate.cert, minVersion: 'TLSv1.2', handshakeTimeout: 10_000, ...this.extensionTlsOptions() },
      (req, res) => { void this.handle(req, res, 'hub') }
    )
    this.attachExtension(https)
    https.on('upgrade', (req, socket) => { void this.handleUpgrade(req, socket, 'hub') })
    if (web?.context) https.addContext(new URL(web.status.origin).hostname, web.context)
    const http = createHttpServer((req, res) => { void this.handle(req, res, 'hub') })
    http.on('upgrade', (req, socket) => { void this.handleUpgrade(req, socket, 'hub') })
    const listener = new MobileGatewayListener(http, https, () => !!web)
    try {
      await listener.listen(0, '127.0.0.1')
      if (!listener.port) throw new Error('Hub gateway unavailable')
      this.hub = { deviceId: device?.id, listener, fingerprint: certificate.fingerprint, web: web?.status }
      this.subscribe()
      return listener.port
    } catch (err) {
      await listener.close()
      throw err
    }
  }

  issueHubCode(): string {
    if (!this.hub) throw new Error('Hub gateway unavailable')
    const code = randomBytes(15).toString('base64url')
    this.failures.delete('hub')
    this.hubCode = { code, expires: this.now() + 5 * 60_000 }
    return code
  }

  async closeHubListener(): Promise<void> {
    const hub = this.hub
    if (!hub) return
    this.hub = null
    for (const origin of hub.web ? new Set([hub.web.origin, hub.web.httpOrigin, hub.web.proxyOrigin]) : []) {
      if (!origin) continue
      this.webPush.abortDeliveries(origin)
      this.events.closeBrowser(origin)
      this.downloads.closeOrigin(origin)
      this.workbench?.closeOrigin(origin)
    }
    this.hubCode = null
    this.clearIfIdle()
    await hub.listener.close()
  }

  private subscribe(): void {
    if (this.unsubscribe) return
    this.unsubscribe = this.options.router.onEmit((name, payload) => {
      this.rpc.observeRouterEvent(name, payload)
      if (name === 'codex.recv') {
        const web = this.hub?.web
        this.webPush.observe(name, payload, this.listener ? this.webOrigin : undefined, web?.origin, web?.proxyOrigin)
      }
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
  }

  async stop(): Promise<void> {
    const listener = this.listener
    this.listener = null
    this.webPush.abortDeliveries(this.webOrigin)
    this.clearIfIdle()
    await listener?.close()
  }

  private clearIfIdle(): void {
    if (this.listener || this.hub) return
    this.unsubscribe?.()
    this.unsubscribe = null
    this.terminals.clear()
    this.rpc.clear()
    this.downloads.clear()
    this.webPush.abortDeliveries()
    this.workbench?.clear()
    this.events.closeAll()
  }

  connectedDevices(): Array<{ deviceId: string; hub: boolean }> {
    return this.events.connected()
  }

  isDeviceOnline(id: string): boolean {
    return this.events.isConnected(id) || this.workbench?.isConnected(id) === true
  }

  closeDeviceWorkbench(id: string): void {
    this.workbench?.closeDevice(id)
  }

  disconnectDevice(id: string): void {
    this.rpc.revokeDevice(id)
    this.downloads.revokeDevice(id)
    this.webPush.revoke(id)
    this.workbench?.closeDevice(id)
    this.terminals.disconnectDevice(id)
    this.events.closeDevice(id)
  }

  disconnectAllDevices(): void {
    this.rpc.clear()
    this.downloads.clear()
    this.webPush.revokeAll()
    this.workbench?.clear()
    this.terminals.clear()
    this.events.closeAll()
  }

  private async handle(req: IncomingMessage, res: ServerResponse, source: 'http' | 'https' | 'hub' = 'https'): Promise<void> {
    if (source === 'hub') markHubRequest(req)
    const httpListener = source === 'http'
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      const { extension } = this.options
      if (!extension && source === 'hub' && this.hub?.web?.ip && path === '/' &&
          (req.method === 'GET' || req.method === 'HEAD') && this.webRequestOrigin(req, httpListener)) {
        res.writeHead(302, { Location: '/web/', 'Cache-Control': 'no-store' }).end()
        return
      }
      if (extension && (path === '/pair' || path === '/web' || path.startsWith('/web/'))) {
        return sendError(res, 404, 'not_found', '手机网关路由不存在')
      }
      if (path === '/web' || path.startsWith('/web/')) {
        const origin = this.webRequestOrigin(req, httpListener)
        if (origin) return await this.handleWeb(req, res, path, origin, httpListener)
        if ((path === '/web' || path === '/web/') && (req.method === 'GET' || req.method === 'HEAD')) {
          return sendMobileWebPage(req, res, 404)
        }
        return sendError(res, 404, 'not_found', '手机网关路由不存在')
      }
      if (httpListener || this.isHubBrowser(req)) return sendError(res, 404, 'not_found', '手机网关路由不存在')
      if (path === '/probe') {
        if (req.method !== 'GET') return this.methodNotAllowed(res, 'GET')
        return this.sendProbe(res, source === 'hub' ? this.hub?.fingerprint : this.fingerprint)
      }
      if (path === '/pair') {
        if (req.method !== 'POST') return this.methodNotAllowed(res, 'POST')
        return await this.handlePair(req, res, undefined, source === 'hub')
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
      if (extension && await extension.handle(req, res, path, source === 'hub' ? 'hub' : 'https')) return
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

  private isHubBrowser(req: IncomingMessage): boolean {
    const web = this.hub?.web
    if (!isHubRequest(req)) return false
    const socket = req.socket as TLSSocket
    return !socket.encrypted || (!!web && !web.ip && socket.servername === new URL(web.origin).hostname)
  }

  private webRequestOrigin(req: IncomingMessage, httpListener: boolean): string | null {
    if (isHubRequest(req)) {
      const web = this.hub?.web
      if (!web || !this.isHubBrowser(req)) return null
      if ((req.socket as TLSSocket).encrypted) {
        return web.origin.startsWith('https:') && webHostMatches(req, web.origin) ? web.origin : null
      }
      // A proxy preserves the device host and supplies the external scheme.
      const origin = req.headers['x-forwarded-proto'] === 'https' ? web.proxyOrigin : web.httpOrigin
      return origin && webHostMatches(req, origin) ? origin : null
    }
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
    const hub = isHubRequest(req)
    const fingerprint = hub ? this.hub?.fingerprint : this.fingerprint
    if (!fingerprint) return sendError(res, 404, 'not_found', '手机网关路由不存在')
    if (path === '/web/probe') {
      if (req.method !== 'GET') return this.methodNotAllowed(res, 'GET')
      return this.sendProbe(res, fingerprint)
    }
    const download = path === '/web/download'
    const ticket = WEB_DOWNLOAD_TICKET_PATH.exec(path)?.[1]
    const push = path === '/web/push'
    if (path === WORKBENCH_PATH.slice(0, -1) || path.startsWith(WORKBENCH_PATH)) return this.handleWorkbench(req, res, path, origin)
    if (path !== '/web/session' && path !== '/web/rpc' && path !== '/web/events' && !download && !ticket && !push) {
      return serveMobileWeb(req, res, path, this.options.webRoot ?? '', hub)
    }

    if (req.method !== 'GET' && req.headers.origin !== origin) {
      return sendError(res, 403, 'forbidden', '请求来源与手机网页版地址不一致')
    }
    if (path === '/web/session' && req.method === 'POST') return this.handlePair(req, res, origin, hub)
    if (path === '/web/session' && req.method !== 'GET' && req.method !== 'DELETE') {
      return this.methodNotAllowed(res, 'GET, POST, DELETE')
    }
    if ((path === '/web/rpc' || download) && req.method !== 'POST') return this.methodNotAllowed(res, 'POST')
    if ((path === '/web/events' || ticket) && req.method !== 'GET') return this.methodNotAllowed(res, 'GET')

    const device = await this.browserDevice(req, origin)
    if (this.webRequestOrigin(req, httpListener) !== origin) return sendError(res, 404, 'not_found', '手机网关路由不存在')
    // 标签页可能看到另一个标签页换发的 Cookie。旧会话的 RPC 不能借用新授权。
    const openingSession = path === '/web/session' && req.method === 'GET'
    if (!device || (!openingSession && !ticket && req.headers['x-qingcode-device'] !== device.id)) {
      req.resume()
      return sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
    }
    if (openingSession) {
      // This cache key is independent of the session cookie and expires on gateway restart.
      const historyKey = origin.startsWith('https:')
        ? createHmac('sha256', this.historySeed).update(JSON.stringify([origin, device.id, fingerprint])).digest('base64')
        : undefined
      return sendJson(res, 200, { ...this.webSession(device, fingerprint, origin, hub), historyKey })
    }
    if (path === '/web/session') {
      await this.options.devices.revoke(device.id)
      this.disconnectDevice(device.id)
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': webCookie(null, origin) })
    }
    if (path === '/web/rpc') return this.rpc.handle(req, res, device.id, true)
    if (push) return this.webPush.handle(req, res, device.id, origin)
    if (download) return this.downloads.prepare(req, res, { deviceId: device.id, origin }, this.maxBodyBytes)
    if (ticket) return this.downloads.send(res, { deviceId: device.id, origin }, ticket)
    this.events.open(req, res, device.id, origin)
  }

  /** 只有完整工作台使用 WebSocket。浏览器不对它做同源限制，必须核对 Origin。 */
  private async handleUpgrade(req: IncomingMessage, socket: Duplex, source: 'http' | 'https' | 'hub'): Promise<void> {
    socket.on('error', () => undefined)
    const reject = (status: number) => {
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    try {
      if (source === 'hub') markHubRequest(req)
      const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost')
      if (pathname === '/preview' && source !== 'http' && !this.isHubBrowser(req)) {
        const key = req.headers['x-qingcode-preview']
        if (req.method !== 'GET' || req.headers.origin || req.headers.upgrade !== 'qn-preview' ||
            typeof key !== 'string' || !this.rpc.previews.upgrade(key, socket)) return reject(403)
        return
      }
      const origin = this.webRequestOrigin(req, source === 'http')
      if (!this.workbench || !origin || pathname !== `${WORKBENCH_PATH}events`) return reject(404)
      if (req.headers.origin !== origin) return reject(403)
      const device = await this.browserDevice(req, origin)
      if (socket.destroyed) return
      if (this.webRequestOrigin(req, source === 'http') !== origin) return reject(404)
      // 浏览器的 WebSocket 不能带自定义请求头，设备 ID 放在查询参数里核对。
      if (!device || searchParams.get('device') !== device.id) return reject(401)
      if (this.workbenchAccess(device, origin, isHubRequest(req)) !== 'ready') return reject(403)
      const status = this.workbench.openSocket(req, socket, { deviceId: device.id, origin }, searchParams)
      if (status) reject(status)
    } catch {
      socket.destroy()
    }
  }

  private async browserDevice(req: IncomingMessage, origin: string): Promise<MobileDevice | null> {
    const token = readWebCookie(req, origin)
    return token ? this.options.devices.authenticate(token, clientIp(req), this.now(), { browser: true }) : null
  }

  private workbenchAccess(device: MobileDevice, origin: string, hub: boolean): WorkbenchAccess {
    if (!device.workbench) return 'denied'
    return hub || isSecureWebOrigin(origin) ? 'ready' : 'insecure'
  }

  private async handleWorkbench(req: IncomingMessage, res: ServerResponse, path: string, origin: string): Promise<void> {
    const { workbench } = this
    if (!workbench) return sendError(res, 404, 'not_found', '手机网关路由不存在')
    const backToMobile = () => { res.writeHead(302, { Location: '/web/', 'Cache-Control': 'no-store' }).end() }
    // 脚本和样式不含用户数据，与手机网页一样无需登录即可读取。
    if (path.startsWith(`${WORKBENCH_PATH}assets/`)) return workbench.serveAsset(req, res, path)
    const page = path === WORKBENCH_PATH || path === WORKBENCH_PATH.slice(0, -1)
    const action = path.slice(WORKBENCH_PATH.length)
    if (!page && action !== 'events' && action !== 'send' && action !== 'close') {
      return sendError(res, 404, 'not_found', '手机网关路由不存在')
    }
    if (req.method !== (action === 'send' || action === 'close' ? 'POST' : 'GET')) {
      return this.methodNotAllowed(res, action === 'send' || action === 'close' ? 'POST' : 'GET')
    }
    if (req.method === 'POST' && req.headers.origin !== origin) {
      return sendError(res, 403, 'forbidden', '请求来源与手机网页版地址不一致')
    }
    const device = await this.browserDevice(req, origin)
    if (!device || (!page && req.headers['x-qingcode-device'] !== device.id)) {
      req.resume()
      return page ? backToMobile() : sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
    }
    if (this.workbenchAccess(device, origin, isHubRequest(req)) !== 'ready') {
      req.resume()
      return page ? backToMobile() : sendError(res, 403, 'forbidden', '这台设备未获准使用完整工作台')
    }
    if (page) {
      if (path !== WORKBENCH_PATH) {
        res.writeHead(308, { Location: WORKBENCH_PATH, 'Cache-Control': 'no-store' }).end()
        return
      }
      return workbench.serveAsset(req, res, path)
    }
    const owner = { deviceId: device.id, origin }
    if (action === 'send') return workbench.send(req, res, owner)
    if (action === 'close') return workbench.close(req, res, owner)
    workbench.openEvents(res, owner, new URL(req.url ?? '/', 'http://localhost').searchParams)
  }

  private webSession(device: MobileDevice, fingerprint: string, origin: string, hub: boolean) {
    return {
      id: device.id,
      desktopName: this.options.desktopName,
      version: this.options.version,
      fingerprint,
      createdAt: device.pairedAt,
      ...(this.workbench?.available ? { workbench: this.workbenchAccess(device, origin, hub) } : {}),
    }
  }

  private sendProbe(res: ServerResponse, fingerprint = this.fingerprint): void {
    sendJson(res, 200, {
      name: this.options.desktopName,
      desktopName: this.options.desktopName,
      version: this.options.version,
      protocol: 1,
      fingerprint,
      ...this.options.extension?.probe(),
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

  private readonly portalGrants = new Map<string, number>()

  private acceptPortalGrant(ticket: unknown): number | undefined {
    if (typeof ticket !== 'string' || !this.hub?.deviceId) return undefined
    const match = /^(qn-portal-v1:([a-f0-9]{32}):([0-9]{10}):[a-f0-9]{32}):([a-zA-Z0-9_-]{43})$/.exec(ticket)
    if (!match || match[2] !== this.hub.deviceId) return undefined
    const now = this.now()
    const expires = Number(match[3]) * 1000
    if (expires <= now || this.portalGrants.has(match[1]!)) return undefined
    const expected = this.options.hubLoginProof?.(match[1]!)
    if (!expected || !constantTimeEqual(expected, match[4]!)) return undefined
    for (const [key, until] of this.portalGrants) if (until <= now) this.portalGrants.delete(key)
    this.portalGrants.set(match[1]!, expires)
    return expires
  }

  private async handlePair(req: IncomingMessage, res: ServerResponse, origin?: string, hub = false): Promise<void> {
    const ip = clientIp(req)
    if (!hub && this.rejectLockedPair(req, res, ip, this.now())) return

    const body = await readJsonBody(req, this.maxBodyBytes)
    if (!isRecord(body)) throw new HttpGatewayError(400, 'invalid_params', '配对请求格式不正确')
    const candidate = typeof body.code === 'string' ? body.code : ''
    const activeCode = hub && this.hubCode && this.hubCode.expires > this.now() ? this.hubCode.code : null
    // Keep the single-use path synchronous until consumption, even during a password lockout.
    const singleUse = activeCode !== null && constantTimeEqual(candidate, activeCode)
    let authenticated = singleUse
    let portalExpiresAt: number | undefined
    if (hub && origin && body.portalTicket !== undefined) {
      portalExpiresAt = this.acceptPortalGrant(body.portalTicket)
      if (!portalExpiresAt) return sendError(res, 401, 'pair_failed', 'Hub 登录已失效')
      authenticated = true
    } else if (!singleUse && (!hub || origin)) {
      if (this.rejectLockedPair(req, res, ip, this.now())) return
      try {
        const password = hub ? await this.options.getHubWebPassword?.() : await this.options.getPairingCode()
        if (!password && !hub) return sendError(res, 409, 'pairing_unavailable', '请先在电脑上设置配对密码')
        authenticated = !!password && constantTimeEqual(candidate, password)
      } catch {
        return sendError(res, 503, 'pairing_unavailable', '配对密码不可用，请在电脑上重新设置')
      }
    } else if (!activeCode) {
      return sendError(res, 401, 'pair_failed', '配对信息已使用或已过期，请在电脑上重新生成')
    }
    // Another request may have reached the failure limit while the secret was being read.
    const now = this.now()
    if (!singleUse && !portalExpiresAt && this.rejectLockedPair(req, res, ip, now)) return
    const fingerprint = hub ? this.hub?.fingerprint : this.fingerprint
    if (!fingerprint || (origin && body.fingerprint !== undefined && normalizeFingerprint(body.fingerprint) !== fingerprint)) {
      return sendError(res, 409, 'fingerprint', '地址指向了另一台电脑或证书已重新生成，请从电脑重新复制连接信息')
    }
    if (!authenticated) {
      if (now >= this.nextFailureSweep) {
        for (const [source, state] of this.failures) {
          if (!normalizePairFailure(state, now)) this.failures.delete(source)
        }
        this.nextFailureSweep = now + PAIR_FAILURE_WINDOW_MS
      }
      this.failures.set(ip, recordPairFailure(this.failures.get(ip), now, this.lockMs))
      if (this.rejectLockedPair(req, res, ip, now)) return
      if (hub && origin) return sendError(res, 401, 'pair_failed', '网页版密码错误或一次性配对码无效')
      return sendError(res, 401, 'pair_failed', hub ? '配对信息已使用或已过期，请在电脑上重新生成' : '配对密码错误')
    }
    // 校验和消耗之间不能 await，防止同一码在并发请求中配对两次。
    if (singleUse) this.hubCode = null
    this.failures.delete(ip)
    const created = await this.options.devices.add({ name: body.deviceName, ip, now, browser: !!origin, portalExpiresAt })
    if (origin) return sendJson(res, 200, this.webSession(created.device, fingerprint, origin, hub), { 'Set-Cookie': webCookie(created.token, origin) })
    return sendJson(res, 200, {
      token: created.token,
      desktopName: this.options.desktopName,
    })
  }

  private async pairedDevice(req: IncomingMessage, res: ServerResponse): Promise<MobileDevice | null> {
    const token = parseBearerToken(req.headers.authorization)
    const device = token ? await this.options.devices.authenticate(token, clientIp(req), this.now(), { name: reportedDeviceName(req) }) : null
    if (device) return device
    req.resume()
    sendError(res, 401, 'unauthorized', '设备未配对或令牌已失效')
    return null
  }

  private methodNotAllowed(res: ServerResponse, allow: string): void {
    sendError(res, 405, 'method_not_allowed', '请求方法不被允许', { Allow: allow })
  }
}
