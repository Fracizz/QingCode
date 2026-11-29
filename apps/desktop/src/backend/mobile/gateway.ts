import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server as HttpsServer } from 'node:https'
import type { MobileCertificate } from './cert'
import { EVENT_HEARTBEAT_MS, MobileEventStreams } from './gatewayEvents'
import { clientIp, HttpGatewayError, MAX_REQUEST_BYTES, readJsonBody, sendError, sendJson } from './gatewayHttp'
import { isRecord, mobileEventFromRouter, parseBearerToken } from './gatewayPolicy'
import { MobileRpc, type RouterGateway } from './gatewayRpc'
import type { DeviceStore, MobileDevice, PairFailureState } from './pairing'
import { constantTimeEqual, isPairLocked, normalizePairFailure, recordPairFailure } from './pairing'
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
}

export class MobileGateway {
  private readonly now: () => number
  private readonly lockMs: number
  private readonly bindHost: string
  private readonly maxBodyBytes: number
  private readonly failures = new Map<string, PairFailureState>()
  private readonly terminals = new MobileTerminals()
  private readonly events: MobileEventStreams
  private readonly rpc: MobileRpc
  private server: HttpsServer | null = null
  private unsubscribe: (() => void) | null = null
  private certificate: MobileCertificate | null = null

  constructor(private readonly options: MobileGatewayOptions) {
    this.now = options.now ?? (() => Date.now())
    this.lockMs = options.lockMs ?? 60_000
    this.bindHost = options.bindHost ?? '0.0.0.0'
    this.maxBodyBytes = options.maxBodyBytes ?? MAX_REQUEST_BYTES
    this.events = new MobileEventStreams(options.devices, this.now, options.heartbeatMs ?? EVENT_HEARTBEAT_MS,
      (deviceId) => this.terminals.disconnectDevice(deviceId))
    this.rpc = new MobileRpc({ router: options.router, devices: options.devices, events: this.events,
      terminals: this.terminals, maxBodyBytes: this.maxBodyBytes })
  }

  get running(): boolean {
    return this.server !== null
  }

  get boundPort(): number | null {
    const address = this.server?.address()
    return address && typeof address === 'object' ? address.port : null
  }

  get fingerprint(): string {
    return this.certificate?.fingerprint ?? ''
  }

  setTerminalEnabled(enabled: boolean): void {
    this.terminals.setEnabled(enabled)
  }

  async start(port: number, certificate: MobileCertificate): Promise<void> {
    // 配对密码和公布地址等设置不需要重建监听，保留手机事件流和代发队列。
    if (this.boundPort === port && this.fingerprint === certificate.fingerprint) return
    if (this.server) await this.stop()
    this.certificate = certificate
    const server = createServer(
      { key: certificate.key, cert: certificate.cert, minVersion: 'TLSv1.2' },
      (req, res) => {
        void this.handle(req, res)
      }
    )
    this.server = server
    this.unsubscribe = this.options.router.onEmit((name, payload) => {
      this.rpc.observeRouterEvent(name, payload)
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
      await new Promise<void>((resolve, reject) => {
        let settled = false
        server.on('error', (err) => {
          if (!settled) {
            settled = true
            reject(err)
          }
        })
        server.listen(port, this.bindHost, () => {
          if (!settled) {
            settled = true
            resolve()
          }
        })
      })
    } catch (err) {
      await this.stop()
      throw err
    }
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.unsubscribe?.()
    this.unsubscribe = null
    this.terminals.clear()
    this.rpc.clear()
    this.events.closeAll()
    if (!server) return
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolve()
      }
      try {
        server.close(() => finish())
        server.closeAllConnections?.()
        server.closeIdleConnections?.()
        const timer = setTimeout(finish, 1000)
        timer.unref?.()
      } catch {
        finish()
      }
    })
  }

  disconnectDevice(id: string): void {
    this.rpc.revokeDevice(id)
    this.terminals.disconnectDevice(id)
    this.events.closeDevice(id)
  }

  disconnectAllDevices(): void {
    this.rpc.clear()
    this.terminals.clear()
    this.events.closeAll()
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      if (path === '/probe') {
        if (req.method !== 'GET') return this.methodNotAllowed(res, 'GET')
        return sendJson(res, 200, {
          name: this.options.desktopName,
          desktopName: this.options.desktopName,
          version: this.options.version,
          protocol: 1,
          fingerprint: this.fingerprint,
        })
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

  private async handlePair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ip = clientIp(req)
    const now = this.now()
    const current = normalizePairFailure(this.failures.get(ip), now)
    if (current && isPairLocked(current, now)) {
      this.failures.set(ip, current)
      req.resume()
      const seconds = Math.max(1, Math.ceil((current.lockedUntil - now) / 1000))
      return sendError(res, 429, 'pair_locked', '尝试次数过多，请稍后再试', {
        'Retry-After': String(seconds),
      })
    }
    if (current) this.failures.set(ip, current)
    else this.failures.delete(ip)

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
    const candidate = typeof body.code === 'string' ? body.code : ''
    if (!constantTimeEqual(candidate, password)) {
      this.failures.set(ip, recordPairFailure(current, now, this.lockMs))
      return sendError(res, 401, 'pair_failed', '配对密码错误')
    }
    this.failures.delete(ip)
    const created = await this.options.devices.add({ name: body.deviceName, ip, now })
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
