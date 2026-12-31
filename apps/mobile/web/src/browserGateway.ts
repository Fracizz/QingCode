import { t, type MobileLinkRoute, type MobileRpcMethod } from '@qn/codex-client'
import { unwrapRpcResult, type Gateway, type StreamMessageHandler } from './client'
import { BrowserHistory } from './browserHistory'
import { normalizeFingerprint } from './link'
import { NativeRequestError } from './native'
import { isRecord, makeId } from './state'
import type { AgentKind, Connection, ProbeResult } from './types'

export const browserBuild = import.meta.env.MODE === 'browser'

const STORAGE_PREFIX = 'qn-mobile-browser:'
const REQUEST_TIMEOUT = 40_000
const OPEN_TIMEOUT = 15_000
const MAX_EVENT_LENGTH = 16 * 1024 * 1024 + 1024
const MAX_KEEPALIVE_BODY = 16 * 1024

type BrowserSession = { id: string; desktopName: string; version: string; fingerprint: string; createdAt: number
  historyKey?: string; workbench?: Connection['workbench'] }
type Stream = { controller: AbortController; body: ReadableStream<Uint8Array>; started: boolean; route?: MobileLinkRoute }
type WebRequest = { method?: string; body?: unknown; deviceId?: string; keepalive?: boolean; eventClient?: string }

export class BrowserPairLockedError extends NativeRequestError {
  constructor(readonly retryAfterSeconds: number) {
    super(t('尝试次数过多，请稍后再试'), 'pair_locked')
  }
}

function endpoint(location: Pick<Location, 'hostname' | 'port' | 'protocol'>) {
  return { host: location.hostname, port: Number(location.port || (location.protocol === 'https:' ? 443 : 80)) }
}

function readSession(value: BrowserSession): BrowserSession {
  const fingerprint = normalizeFingerprint(value?.fingerprint)
  if (!fingerprint || typeof value.id !== 'string' || !value.id || typeof value.desktopName !== 'string' ||
      typeof value.version !== 'string' || !Number.isFinite(value.createdAt)) {
    throw new NativeRequestError(t('电脑返回的网页会话无效'), 'invalid_response')
  }
  return { ...value, fingerprint }
}

/** 浏览器通过同源会话 Cookie 鉴权，配对令牌不进入 JavaScript。 */
type UserAgentData = { getHighEntropyValues?(hints: string[]): Promise<{ model?: string }> }

/** 浏览器能提供的机型。iOS 只区分 iPhone 和 iPad，新版 Chrome 的 UA 固定写 K，须另行查询。 */
export async function browserDeviceModel(
  { userAgent, userAgentData }: { userAgent: string; userAgentData?: UserAgentData } = navigator,
): Promise<string> {
  const apple = /iPhone|iPad/i.exec(userAgent)?.[0]
  if (apple) return apple
  // 仅安全上下文提供此接口，查询失败不应影响配对。
  const hints = await userAgentData?.getHighEntropyValues?.(['model']).catch(() => undefined)
  if (hints?.model) return hints.model
  const model = /Android[^;)]*;\s*(?:[a-z]{2}[-_][a-z]{2};\s*)?([^;)]+?)(?:\s+Build\/[^;)]*)?[;)]/i.exec(userAgent)?.[1]
  return model && !/^(?:K|Mobile|Tablet|wv)$/i.test(model) ? model : 'Web'
}

export class BrowserGateway implements Gateway {
  private readonly listeners = new Set<StreamMessageHandler>()
  private readonly streams = new Map<string, Stream>()
  // 同一配对设备可能在多个标签页同时打开。
  private readonly eventClientPrefix = makeId()
  private eventClient: string | undefined
  private nextStream = 0

  private readonly history = new BrowserHistory()
  readonly browser: NonNullable<Gateway['browser']> = {
    history: this.history,
    readSession: async () => {
      try {
        let hubDeviceId: string | undefined
        const session = readSession(await this.json<BrowserSession>('session', {
          onHeaders: headers => { hubDeviceId = headers.get('X-QingCode-Hub-Device') ?? undefined },
        }))
        await this.history.unlock(session.historyKey)
        return {
          ...endpoint(this.location), id: session.id, name: session.desktopName, desktopName: session.desktopName,
          fp: session.fingerprint, createdAt: session.createdAt, workbench: session.workbench, hubDeviceId,
        }
      } catch (error) {
        if (error instanceof NativeRequestError && error.code === 'unauthorized') {
          this.history.clear()
          return null
        }
        throw error
      }
    },
    pair: async (code, fingerprint) => {
      if (fingerprint !== undefined) {
        // 网页只能访问当前来源。先核对电脑网关身份，再提交导入的密码。
        const probe = await this.json<{ fingerprint?: string }>('probe')
        if (normalizeFingerprint(probe?.fingerprint) !== fingerprint) {
          throw new NativeRequestError(t('连接信息属于另一台电脑或已过期，请打开对应的手机网页或重新复制连接信息。'), 'fingerprint')
        }
      }
      const deviceName = `QingCode · ${await browserDeviceModel()}`
      readSession(await this.json<BrowserSession>('session', { method: 'POST', body: { code, deviceName, fingerprint } }))
    },
    signOut: async (connection) => {
      await this.json('session', { method: 'DELETE', deviceId: connection.id })
      this.history.clear()
    },
    downloadTicket: (connection, file) => this.json('download', { method: 'POST', body: file, deviceId: connection.id }),
  }

  constructor(private readonly location: Pick<Location, 'hostname' | 'port' | 'protocol'>) {}

  async probe(): Promise<ProbeResult> {
    const session = readSession(await this.json<BrowserSession>('session'))
    return { fingerprint: session.fingerprint, name: session.desktopName, version: session.version }
  }

  async pair(): Promise<never> {
    throw new NativeRequestError(t('请在网页上输入配对密码'), 'native_unavailable')
  }

  rpc<T>(conn: Connection, method: MobileRpcMethod, params: unknown = {}, agent?: AgentKind, timeoutMs?: number): Promise<T> {
    return this.json<T>('rpc', {
      method: 'POST', body: { method, params, ...(agent ? { agent } : {}) }, deviceId: conn.id, timeoutMs,
      keepalive: method === 'mobile.queue.put',
      ...(method === 'server.req' && isRecord(params) && params.method === 'codex.attach' ? { eventClient: this.eventClient } : {}),
    })
  }

  async openEvents(conn: Connection, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    const controller = new AbortController()
    const id = `web-${++this.nextStream}`
    const eventClient = `${this.eventClientPrefix}-${id}`
    const cancel = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => controller.abort(), OPEN_TIMEOUT)
    try {
      const response = await this.request('events', { deviceId: conn.id, eventClient, signal: controller.signal })
      if (!response.ok) await this.readJson(response)
      signal?.throwIfAborted()
      if (!response.body || !response.headers.get('Content-Type')?.startsWith('application/x-ndjson')) {
        throw new NativeRequestError(t('事件流建立失败'), 'events')
      }
      const route = response.headers.get('X-QingCode-Link-Route')
      this.streams.set(id, { controller, body: response.body, started: false,
        ...(route === 'lan' || route === 'hub' ? { route } : {}) })
      this.eventClient = eventClient
      return id
    } catch (error) {
      const timedOut = controller.signal.aborted
      controller.abort()
      signal?.throwIfAborted()
      throw timedOut ? this.timeoutError() : error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  }

  async closeEvents(stream: string): Promise<void> {
    const current = this.streams.get(stream)
    this.streams.delete(stream)
    current?.controller.abort()
  }

  eventStreamRoute(_conn: Connection, stream: string): MobileLinkRoute | undefined {
    return this.streams.get(stream)?.route
  }

  onStream(cb: StreamMessageHandler): () => void {
    this.listeners.add(cb)
    // 先登记监听者，再读取网络流，避免漏掉连接后的第一批回放帧。
    for (const [id, stream] of this.streams) {
      if (stream.started) continue
      stream.started = true
      void this.readEvents(id, stream)
    }
    return () => { this.listeners.delete(cb) }
  }

  async readClipboard(): Promise<string> {
    if (!navigator.clipboard) throw new NativeRequestError(t('请手动粘贴'), 'native_unavailable')
    return navigator.clipboard.readText()
  }

  async storageGet(key: string): Promise<string | null> {
    return localStorage.getItem(STORAGE_PREFIX + key)
  }

  async storageSet(key: string, value: string | null): Promise<void> {
    if (value === null) localStorage.removeItem(STORAGE_PREFIX + key)
    else localStorage.setItem(STORAGE_PREFIX + key, value)
  }

  private request(path: string, options: WebRequest & { signal: AbortSignal }): Promise<Response> {
    const headers: Record<string, string> = { Accept: path === 'events' ? 'application/x-ndjson' : 'application/json' }
    if (options.deviceId) headers['X-QingCode-Device'] = options.deviceId
    if (options.eventClient) headers['X-QingCode-Event-Client'] = options.eventClient
    const body = options.body === undefined ? undefined : JSON.stringify(options.body)
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    // 让离开页面时的小消息继续交给电脑。图片不占用浏览器共用的 keepalive 配额。
    const keepalive = options.keepalive && body !== undefined && body.length <= MAX_KEEPALIVE_BODY &&
      new TextEncoder().encode(body).length <= MAX_KEEPALIVE_BODY
    return fetch(`/web/${path}`, {
      method: options.method ?? 'GET', headers, signal: options.signal, body,
      ...(keepalive ? { keepalive: true } : {}),
      mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    }).catch((error: unknown) => {
      if (error instanceof TypeError) throw new NativeRequestError(t('无法连接电脑，请检查网页版地址和手机网关'), 'network')
      throw error
    })
  }

  private async json<T>(path: string, options: WebRequest & { timeoutMs?: number; onHeaders?: (headers: Headers) => void } = {}): Promise<T> {
    const controller = new AbortController()
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined
    try {
      const response = await this.request(path, { ...options, signal: controller.signal })
      options.onHeaders?.(response.headers)
      return await this.readJson(response) as T
    } catch (error) {
      throw controller.signal.aborted ? this.timeoutError() : error
    } finally {
      clearTimeout(timer)
    }
  }

  private async readJson(response: Response): Promise<unknown> {
    const value: unknown = await response.json().catch(() => undefined)
    if (value !== undefined) {
      try {
        const result = unwrapRpcResult(value)
        if (response.ok) return result
      } catch (error) {
        const seconds = Number(response.headers.get('Retry-After'))
        if (response.status === 429 && error instanceof NativeRequestError && error.code === 'pair_locked' &&
          Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 600) {
          throw new BrowserPairLockedError(seconds)
        }
        throw error
      }
    }
    throw new NativeRequestError(t('电脑未返回有效响应（HTTP {status}）', { status: response.status }), 'http')
  }

  private timeoutError(): NativeRequestError {
    return new NativeRequestError(t('请求超时，请检查电脑是否在线'), 'timeout')
  }

  private async readEvents(id: string, stream: Stream): Promise<void> {
    const reader = stream.body.getReader()
    const decoder = new TextDecoder()
    let pending = ''
    let error: string | null = null
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done || !this.streams.has(id)) break
        pending += decoder.decode(value, { stream: true })
        let newline = pending.indexOf('\n')
        while (newline !== -1 && this.streams.has(id)) {
          if (newline > MAX_EVENT_LENGTH) throw new Error(t('事件流数据超过大小限制'))
          const line = pending.slice(0, newline)
          pending = pending.slice(newline + 1)
          this.emitLine(id, line)
          newline = pending.indexOf('\n')
        }
        if (pending.length > MAX_EVENT_LENGTH) throw new Error(t('事件流数据超过大小限制'))
      }
    } catch (cause) {
      if (cause instanceof Error) error = cause.message
    } finally {
      reader.releaseLock()
      stream.controller.abort()
      if (this.streams.delete(id)) this.emit({ stream: id, closed: true, error, reason: error ? 'interrupted' : 'peer_closed' })
    }
  }

  private emitLine(stream: string, line: string): void {
    try {
      const event = JSON.parse(line)
      if (event && typeof event.name === 'string') this.emit({ stream, event })
    } catch {
      // 忽略损坏的单行，继续接收后续事件。
    }
  }

  private emit(message: Parameters<StreamMessageHandler>[0]): void {
    for (const listener of [...this.listeners]) listener(message)
  }
}
