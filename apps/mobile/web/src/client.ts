// 手机网关调用适配：把 §9.2 的 /rpc、/pair、/probe、/events 映射到 T12 原生桥方法。
import { noteDeviceSend, t, type MobileLinkRoute, type MobileRpcMethod, type MobileServerRequest } from '@qn/codex-client'
import { normalizeFingerprint, parseLanEndpoint } from './link'
import {
  getWindowNativePort,
  installWindowCallbacks,
  NativeCallbacks,
  NativeClient,
  NativeRequestError,
  type NativePort,
  type NativeStreamClosed,
  type NativeStreamEvent,
} from './native'
import { errorCode, makeId } from './state'
import type {
  AgentKind,
  Connection,
  ConnectionDraft,
  PairResult,
  ProbeResult,
} from './types'

type JsonRecord = Record<string, unknown>

/** 返回系统是否会自行确认复制成功。旧版原生桥只返回 ok。 */
export async function copyText(text: string, from?: HTMLElement): Promise<boolean> {
  if (getWindowNativePort()) {
    const result = await callDevice<{ systemFeedback?: boolean }>('clipboard.write', { text })
    return result?.systemFeedback === true
  }
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return false
  }
  // 局域网 HTTP 页面没有异步剪贴板 API，复制仍由用户点按触发。
  // 模态弹层外无法聚焦或选中文本，临时输入框需放在当前弹层中。
  const dialog = from?.closest('dialog[open]')
  const focused = document.activeElement
  const area = document.createElement('textarea')
  area.value = text
  area.readOnly = true
  area.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
  const container = dialog ?? document.body
  container.appendChild(area)
  try {
    if (dialog) area.focus({ preventScroll: true })
    area.select()
    area.setSelectionRange(0, text.length)
    if (!document.execCommand?.('copy')) throw new NativeRequestError(t('复制失败'), 'clipboard')
  } finally {
    area.remove()
    if (focused instanceof HTMLElement && dialog?.contains(focused)) focused.focus({ preventScroll: true })
  }
  return false
}
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 网关可能直接回裸结果，也可能回 {ok,result} 信封；原生层已解一层，这里再兜一层。 */
export function unwrapRpcResult(value: unknown): unknown {
  if (!isRecord(value) || value.t !== undefined) return value
  if (value.ok === true && Object.prototype.hasOwnProperty.call(value, 'result')) return value.result
  if (value.ok === false || (value.error !== undefined && value.error !== null)) {
    const detail = isRecord(value.error) ? value.error : null
    const message =
      (typeof detail?.message === 'string' ? detail.message : null) ??
      (typeof value.error === 'string' ? value.error : null) ??
      (typeof value.message === 'string' ? value.message : null) ??
      t('电脑拒绝了请求')
    const code = typeof detail?.code === 'string' ? detail.code : 'server'
    throw new NativeRequestError(message, code)
  }
  return value
}

export interface StreamMessageHandler {
  (msg: NativeStreamEvent | NativeStreamClosed): void
}

export interface Gateway {
  browser?: {
    history?: import('./browserHistory').BrowserHistory
    readSession(): Promise<Connection | null>
    pair(code: string, fingerprint?: string): Promise<void>
    signOut(connection: Connection): Promise<void>
    downloadTicket(connection: Connection, file: { projectId: string; targetId: string; path: string }): Promise<unknown>
  }
  /** measure 额外测一次已建连接上的往返，结果在 rttMs。 */
  probe(host: string, port: number, fingerprint?: string, timeoutMs?: number, measure?: boolean): Promise<ProbeResult>
  probeConnection?(conn: Connection): Promise<ProbeResult>
  pair(draft: ConnectionDraft, deviceName: string): Promise<PairResult>
  rpc<T>(conn: Connection, method: MobileRpcMethod, params?: unknown, agent?: AgentKind, timeoutMs?: number): Promise<T>
  openEvents(conn: Connection, signal?: AbortSignal): Promise<string>
  eventStreamRoute?(conn: Connection, stream: string): MobileLinkRoute | undefined
  closeEvents(stream: string): Promise<void>
  /** 重新使用一条仍开着的事件流。可同时保持多条流的网关才提供。 */
  resumeEvents?(stream: string): Promise<void>
  /** 当前事件流是否走局域网直连 */
  viaLan?(conn: Connection): boolean
  readClipboard(): Promise<string>
  storageGet(key: string): Promise<string | null>
  storageSet(key: string, value: string | null): Promise<void>
  onStream(cb: StreamMessageHandler): () => void
}

export function serverRpc<T>(conn: Connection, request: MobileServerRequest): Promise<T> {
  return getGateway().rpc<T>(conn, 'server.req', request)
}

type NativeCaller = {
  call<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  onStream(cb: StreamMessageHandler): () => void
}

type GatewayEndpoint = Pick<Connection, 'host' | 'port'>

/** 账户节点的令牌由账户登录取得。stale 为刚被拒绝的令牌，此时重新登录。 */
export type AccountAuth = { token(conn: Connection, stale?: string): Promise<string> }
let accountAuth: AccountAuth | undefined
export function setAccountAuth(auth: AccountAuth | undefined): void {
  accountAuth = auth
}

/** 令牌被拒时请求尚未执行，重新登录后可以安全地重发一次。 */
async function withToken<T>(conn: Connection, run: (conn: Connection) => Promise<T>): Promise<T> {
  if (!conn.accountNode || !accountAuth) return run(conn)
  const token = await accountAuth.token(conn)
  try {
    return await run({ ...conn, token })
  } catch (err) {
    if (errorCode(err) !== 'unauthorized') throw err
    return run({ ...conn, token: await accountAuth.token(conn, token) })
  }
}

function connectionParams(conn: Connection, endpoint: GatewayEndpoint = conn): JsonRecord {
  return { host: endpoint.host, port: endpoint.port, fp: conn.fp, token: conn.token }
}

function sameConnection(left: Connection, right: Connection): boolean {
  return left.id === right.id && left.host === right.host && left.port === right.port && left.lan === right.lan &&
    left.fp === right.fp && left.token === right.token
}

const endpointKey = (host: string, port: number, fingerprint: string) => JSON.stringify([host, port, fingerprint])
const SUPPORTED_GATEWAY_PROTOCOL = 1
const GATEWAY_PREFLIGHT_TIMEOUT_MS = 5_000
const LAN_PROBE_TIMEOUT_MS = 800
/** 局域网通常在此之前应答，不必再连主地址。 */
const LAN_HEAD_START_MS = 100
/** 主地址先就绪时再等局域网片刻，避免在家时因一次丢包改走 Hub。 */
const LAN_GRACE_MS = 200

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

export class GatewayClient implements Gateway {
  private androidVersion: Promise<string | null> | undefined
  private readonly protocolChecks = new WeakMap<Connection, Promise<boolean>>()
  private readonly checkedProtocols = new WeakSet<Connection>()
  private readonly protocolErrors = new Map<string, Promise<NativeRequestError>>()
  private routeDial: { conn: Connection; opened: Promise<string> } | undefined
  /** 走局域网的事件流，键为连接 id。切换设备后原设备的流会保留片刻，因此可能有多条。 */
  private readonly lanRoutes = new Map<string, { conn: Connection; endpoint: GatewayEndpoint; stream: string }>()
  private readonly eventRoutes = new Map<string, MobileLinkRoute>()

  constructor(private readonly native: NativeCaller, private readonly checkGatewayProtocol = false) {}

  device<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    return this.native.call<T>(method, params, timeoutMs)
  }

  async probe(host: string, port: number, fingerprint?: string, timeoutMs?: number, measure = false): Promise<ProbeResult> {
    // 带上指纹时原生层固定证书并保留连接，随后的事件流和 RPC 不必重新握手。
    const result = await this.native.call<ProbeResult>('probe', {
      host, port, ...(fingerprint ? { fp: fingerprint } : {}), ...(measure ? { measure } : {}),
    }, timeoutMs)
    // 证书不符时返回实际指纹，按配对指纹确认版本信息来自选中的电脑。
    if (this.checkGatewayProtocol && fingerprint && normalizeFingerprint(result.fingerprint) === fingerprint) {
      await this.requireSupportedProtocol(result, endpointKey(host, port, fingerprint))
    }
    return result
  }

  async probeConnection(conn: Connection): Promise<ProbeResult> {
    const { host, port } = await this.routedEndpoint(conn).catch(() => conn)
    return this.probe(host, port, conn.fp, undefined, true)
  }

  async routedEndpoint(conn: Connection): Promise<GatewayEndpoint> {
    const dial = this.routeDial
    // 等事件流选好地址，RPC 回放与实时事件始终使用同一条流。
    if (dial && sameConnection(dial.conn, conn)) await dial.opened
    return this.lanRouteOf(conn)?.endpoint ?? conn
  }

  viaLan(conn: Connection): boolean {
    return this.lanRouteOf(conn) !== undefined
  }

  private lanRouteOf(conn: Connection) {
    const route = this.lanRoutes.get(conn.id)
    return route && sameConnection(route.conn, conn) ? route : undefined
  }

  private forgetLanRoute(stream: string): void {
    for (const [id, route] of this.lanRoutes) if (route.stream === stream) this.lanRoutes.delete(id)
  }

  private readAndroidVersion(): Promise<string | null> {
    this.androidVersion ??= this.native.call<{ versionName: string } | null>('updates.status').then(
      (status) => status?.versionName || null,
      () => {
        // 安装版本只在确认不兼容后用于提示。
        this.androidVersion = undefined
        return null
      },
    )
    return this.androidVersion
  }

  private async requireSupportedProtocol(probe: ProbeResult, key: string): Promise<void> {
    // 未声明协议的旧网关仍按既有流程连接。
    if (typeof probe.protocol !== 'number' || probe.protocol === SUPPORTED_GATEWAY_PROTOCOL) {
      this.protocolErrors.delete(key)
      return
    }
    const error = this.readAndroidVersion().then((mobile) => new NativeRequestError(
      t('手机与电脑版的版本不兼容。手机版 {mobile}，电脑版 {desktop}。请检查两端更新后重试。', {
        mobile: mobile || t('未知'), desktop: probe.version || t('未知'),
      }), 'incompatible_protocol',
    ))
    this.protocolErrors.set(key, error)
    throw await error
  }

  /** 返回地址是否应答。 */
  private async verifyEndpoint({ host, port, fp }: Pick<Connection, 'host' | 'port' | 'fp'>): Promise<boolean> {
    const probe = await this.probe(host, port, fp, GATEWAY_PREFLIGHT_TIMEOUT_MS).catch(async (err: unknown) => {
      if (err instanceof NativeRequestError && err.code === 'incompatible_protocol') throw err
      // 探测超时无法证明电脑已经更新，沿用上次确认的不兼容结果。
      const error = this.protocolErrors.get(endpointKey(host, port, fp))
      if (error) throw await error
      // 原生 HTTPS 仍会核对实际请求的配对指纹。
    })
    if (probe && normalizeFingerprint(probe.fingerprint) !== fp) {
      throw new NativeRequestError(t('地址指向了另一台电脑或证书已重新生成，请从电脑重新复制连接信息'), 'fingerprint')
    }
    return probe !== undefined
  }

  private async verifyConnection(conn: Connection, refresh = false): Promise<boolean> {
    const pending = this.protocolChecks.get(conn)
    if (pending) return pending
    // 事件流重连会重新探测。每个原生请求仍校验证书指纹，在线 RPC 无须定期等待额外探测。
    if (!refresh) {
      const error = this.protocolErrors.get(endpointKey(conn.host, conn.port, conn.fp))
      if (error) throw await error
      if (this.checkedProtocols.has(conn)) return true
    }
    const check = this.verifyEndpoint(conn).then((answered) => {
      this.checkedProtocols.add(conn)
      return answered
    }).finally(() => { this.protocolChecks.delete(conn) })
    this.protocolChecks.set(conn, check)
    return check
  }

  async pair(draft: ConnectionDraft, deviceName: string): Promise<PairResult> {
    if (this.checkGatewayProtocol) await this.verifyEndpoint(draft)
    return this.native.call<PairResult>('pair', {
      host: draft.host,
      port: draft.port,
      fp: draft.fp,
      code: draft.code,
      deviceName,
    })
  }

  async rpc<T>(
    conn: Connection,
    method: MobileRpcMethod,
    params: unknown = {},
    agent?: AgentKind,
    timeoutMs?: number,
  ): Promise<T> {
    const endpoint = conn.lan ? await this.routedEndpoint(conn) : conn
    if (this.checkGatewayProtocol && endpoint === conn) await this.verifyConnection(conn)
    return withToken(conn, async (authed) => {
      const request: JsonRecord = { ...connectionParams(authed, endpoint), method, params }
      if (agent) request.agent = agent
      noteDeviceSend(method, params, conn.id)
      const result =
        timeoutMs === undefined
          ? await this.native.call<unknown>('rpc', request)
          : await this.native.call<unknown>('rpc', request, timeoutMs)
      return unwrapRpcResult(result) as T
    })
  }

  async openEvents(conn: Connection, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    const lan = this.checkGatewayProtocol && (conn.token || conn.accountNode) ? parseLanEndpoint(conn.lan) : null
    if (!lan || (lan.host === conn.host && lan.port === conn.port)) return this.openPrimaryEvents(conn, signal)
    const attempt = { conn, opened: this.openRoutedEvents(conn, lan, signal) }
    this.routeDial = attempt
    try {
      return await attempt.opened
    } finally {
      if (this.routeDial === attempt) this.routeDial = undefined
    }
  }

  private async openRoutedEvents(conn: Connection, lan: GatewayEndpoint, signal?: AbortSignal): Promise<string> {
    // 旧局域网地址可能已分配给其他设备。探测不带凭据，原生拨号再次固定同一指纹。
    const lanProbe = this.native.call<ProbeResult>('probe', { ...lan, fp: conn.fp }, LAN_PROBE_TIMEOUT_MS)
      .then((result) => normalizeFingerprint(result.fingerprint) === conn.fp ? result : null, () => null)
    let probe = await Promise.race([lanProbe, sleep(LAN_HEAD_START_MS)])
    signal?.throwIfAborted()
    let primary: Promise<boolean> | undefined
    if (probe === undefined) {
      // 不在同一局域网时地址常常没有任何回应，同时准备主地址，不等探测超时。
      primary = this.preparePrimary(conn)
      // 主地址不通时仍等局域网的结果。
      const fallback = primary.then((answered) => answered ? null : lanProbe, () => lanProbe)
      probe = await Promise.race([lanProbe, Promise.all([fallback, sleep(LAN_GRACE_MS)]).then(([result]) => result)])
      signal?.throwIfAborted()
    }
    if (probe) {
      await this.requireSupportedProtocol(probe, endpointKey(lan.host, lan.port, conn.fp))
      signal?.throwIfAborted()
      try {
        const stream = await this.openEventEndpoint(conn, lan, signal)
        if (!signal?.aborted) this.lanRoutes.set(conn.id, { conn, endpoint: lan, stream })
        return stream
      } catch (err) {
        signal?.throwIfAborted()
        // 事件流是 GET，可在换网或握手失败后重拨。RPC 只向选定的地址发送一次。
        if (!['network', 'timeout', 'fingerprint'].includes(errorCode(err))) throw err
      }
    }
    return this.openPrimaryEvents(conn, signal, primary)
  }

  /** 核对主地址，同时多握手一条连接：事件流会占用核对用的那条，紧接着的 RPC 用另一条。 */
  private preparePrimary(conn: Connection): Promise<boolean> {
    const verified = this.verifyConnection(conn, true)
    void this.native.call('probe', { host: conn.host, port: conn.port, fp: conn.fp }, GATEWAY_PREFLIGHT_TIMEOUT_MS).catch(() => undefined)
    return verified
  }

  private async openPrimaryEvents(conn: Connection, signal?: AbortSignal, prepared?: Promise<boolean>): Promise<string> {
    if (this.checkGatewayProtocol) {
      await (prepared ?? this.preparePrimary(conn))
      signal?.throwIfAborted()
    }
    const stream = await this.openEventEndpoint(conn, conn, signal)
    if (!signal?.aborted) this.lanRoutes.delete(conn.id)
    return stream
  }

  private async openEventEndpoint(conn: Connection, endpoint: GatewayEndpoint, signal?: AbortSignal): Promise<string> {
    const attempt = signal ? makeId() : undefined
    const cancel = () => { void this.native.call('events.cancelOpen', { attempt }).catch(() => undefined) }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const result = await withToken(conn, (authed) => {
        signal?.throwIfAborted()
        return this.native.call<unknown>('events.open', {
          ...connectionParams(authed, endpoint), ...(attempt ? { attempt } : {}), linkRoute: true,
        })
      })
      if (isRecord(result) && typeof result.stream === 'string' && result.stream &&
          (result.route === 'lan' || result.route === 'hub')) {
        this.eventRoutes.set(result.stream, result.route)
        return result.stream
      }
      if (typeof result !== 'string' || result === '') {
        throw new NativeRequestError(t('事件流建立失败'), 'events')
      }
      return result
    } finally {
      signal?.removeEventListener('abort', cancel)
    }
  }

  async closeEvents(stream: string): Promise<void> {
    this.forgetLanRoute(stream)
    this.eventRoutes.delete(stream)
    await this.native.call('events.close', { stream })
  }

  eventStreamRoute(conn: Connection, stream: string): MobileLinkRoute | undefined {
    return this.eventRoutes.get(stream) ?? (this.lanRoutes.get(conn.id)?.stream === stream ? 'lan' : undefined)
  }

  async resumeEvents(stream: string): Promise<void> {
    await this.native.call('events.resume', { stream })
  }

  readClipboard(): Promise<string> {
    return this.native.call<string>('clipboard.read', {})
  }

  async storageGet(key: string): Promise<string | null> {
    const result = await this.native.call<unknown>('storage.get', { key })
    return typeof result === 'string' ? result : null
  }

  async storageSet(key: string, value: string | null): Promise<void> {
    await this.native.call('storage.set', { key, value })
  }

  onStream(cb: StreamMessageHandler): () => void {
    return this.native.onStream((msg) => {
      if ('closed' in msg) {
        this.forgetLanRoute(msg.stream)
        this.eventRoutes.delete(msg.stream)
      }
      cb(msg)
    })
  }
}

let singleton: Gateway | null = null
let usingMock = false

export function createGateway(createMock?: (hub: NativeCallbacks) => NativePort): Gateway {
  const hub = new NativeCallbacks()
  const real = getWindowNativePort()
  usingMock = real === null
  installWindowCallbacks(hub)
  // 只有浏览器预览需要模拟数据，原生和配对网页启动时都跳过它。
  let mock: Promise<NativePort> | undefined
  const port = real ?? createMock?.(hub) ?? {
    request(json: string) {
      mock ??= import('./mock').then(({ createMockPort }) => createMockPort(hub, devicePreviewMode()))
      void mock.then((mockPort) => mockPort.request(json)).catch(() => {
        mock = undefined
        const { id } = JSON.parse(json) as { id: number }
        hub.deliver(JSON.stringify({ id, ok: false, code: 'internal', error: t('请求失败') }))
      })
      return '{"queued":true}'
    },
  }
  return new GatewayClient(new NativeClient(port, hub), real !== null)
}

export function getGateway(): Gateway {
  if (!singleton) singleton = createGateway()
  return singleton
}

export function callDevice<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
  const gateway = getGateway()
  if (!(gateway instanceof GatewayClient)) {
    return Promise.reject(new NativeRequestError(t('此功能需要 Android 应用'), 'native_unavailable'))
  }
  return gateway.device<T>(method, params, timeoutMs)
}

export async function deviceConnectionParams(conn: Connection): Promise<JsonRecord> {
  const endpoint = singleton instanceof GatewayClient && conn.lan ? await singleton.routedEndpoint(conn) : conn
  return withToken(conn, async (authed) => connectionParams(authed, endpoint))
}

/** 仅供单测注入假网关。 */
export function setGateway(gateway: Gateway | null): void {
  singleton = gateway
}

export function isMockGateway(): boolean {
  return usingMock
}

/** 仅开发服务器的模拟网关接受预览参数。 */
export function devicePreviewMode(): 'devices' | 'idle' | undefined {
  if (!import.meta.env.DEV || !usingMock || typeof window === 'undefined') return
  const mode = new URLSearchParams(window.location?.search).get('mock')
  return mode === 'devices' || mode === 'idle' ? mode : undefined
}
