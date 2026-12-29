// CodexTransport 适配 + 事件流重连：纯逻辑与 IO 分离，可在 Node 下注入假网关单测。
import { t, type CodexTransport } from '@qn/codex-client'
import type { MobileLinkDropReason, MobileLinkRoute } from '@qn/protocol'
import type { Gateway } from './client'
import { isHubHost } from './link'
import type { NativeStreamClosed, NativeStreamEvent } from './native'
import { connectionRepairReason, errorCode, friendlyError, makeId, type RepairReason } from './state'
import type { AgentKind, Connection, GatewayEvent } from './types'

type JsonRecord = Record<string, unknown>
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export type RecvMessage = {
  targetId: string
  seq: number | null
  msg: unknown
  agent?: AgentKind
}

export function seqOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 只接收当前目标（以及当前 agent）的 codex.recv；响应帧的 seq 为 null。缺 agent 的帧视为 codex（旧 server）。 */
export function filterRecv(
  payload: unknown,
  targetId: string,
  agent?: AgentKind,
): RecvMessage | null {
  if (!isRecord(payload) || payload.targetId !== targetId) return null
  if (agent !== undefined && (payload.agent ?? 'codex') !== agent) return null
  if (!Object.prototype.hasOwnProperty.call(payload, 'msg')) return null
  const agentValue =
    payload.agent === 'codex' || payload.agent === 'claude' || payload.agent === 'pi'
      ? payload.agent
      : undefined
  return {
    targetId,
    seq: seqOf(payload.seq),
    msg: payload.msg,
    ...(agentValue ? { agent: agentValue } : {}),
  }
}

export function advanceSeq(current: number | null, next: number | null): number | null {
  if (next === null || !Number.isFinite(next)) return current
  return current === null ? next : Math.max(current, next)
}

export function maxSeq(left: number | null, right: number | null): number | null {
  return advanceSeq(advanceSeq(null, left), right)
}

export function openSeq(result: unknown): number | null {
  return isRecord(result) ? seqOf(result.lastSeq) : null
}

export function attachResult(result: unknown): { lastSeq: number | null; truncated: boolean } {
  if (!isRecord(result)) return { lastSeq: null, truncated: false }
  return { lastSeq: seqOf(result.lastSeq), truncated: result.truncated === true }
}

export function isHeartbeat(event: GatewayEvent): boolean {
  return event.name === 'ping'
}

export type MobileSend = (msg: unknown) => Promise<unknown>
type MessageListener = (msg: unknown, seq: number | null) => void

export class MobileCodexTransport implements CodexTransport {
  private backgroundTaskSeq: number | null = null
  private readonly listeners = new Set<MessageListener>()
  private readonly seen = new Set<number>()
  private readonly requestPrefix = `mobile-${makeId()}:`
  private lastSeq: number | null = null
  private deferredLive: RecvMessage[] | null = null
  private deferredBytes = 0
  private replayOverflow = false
  private replayActivityAt = 0
  private completedReplaySeq: number | null = null
  private completedReplayResult: unknown = null
  private replayReady: Promise<boolean> | null = null
  private finishReplay: ((completed: boolean) => void) | undefined
  private disposed = false

  constructor(
    private readonly targetId: string,
    private readonly sendMessage: MobileSend,
    private readonly agent: AgentKind = 'codex',
  ) {}

  send(msg: unknown): void {
    if (this.disposed) return
    // 网关和桌面共用目标通道，新会话从 c1 开始时不能接到其他客户端的回包。
    const request = isRecord(msg) && typeof msg.method === 'string' && typeof msg.id === 'string'
      ? { ...msg, id: this.requestPrefix + msg.id }
      : msg
    void this.sendMessage(request).then((value) => {
      if (isRecord(request) && typeof request.id === 'string' && isRecord(value) &&
        isRecord(value.reply) && value.reply.id === request.id && ('result' in value.reply || 'error' in value.reply)) {
        this.handleRecv({ targetId: this.targetId, agent: this.agent, seq: null, msg: value.reply })
      }
    }).catch((err: unknown) => this.handleSendError(msg, err))
  }

  async respond(id: string | number, result: unknown, guard?: { seq: number; instance: string }): Promise<void> {
    if (this.disposed) throw new Error(t('对话连接已切换'))
    await this.sendMessage({ id, result, ...(guard ? { qingcodeNotification: { seq: guard.seq, instance: guard.instance } } : {}) })
  }

  onMessage(cb: MessageListener): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  handleRecv(payload: unknown): void {
    const recv = filterRecv(payload, this.targetId, this.agent)
    if (!recv) return
    // 回放仍在抵达时延长等待结束事件的时限，积压较多的慢网也能完成接入。
    if (isRecord(payload) && payload.replay === true) this.replayActivityAt = Date.now()
    if (recv.seq === null && isRecord(recv.msg) && recv.msg.method === 'qingcode/backgroundTasks/snapshot' && isRecord(payload)) {
      this.backgroundTaskSeq = seqOf(payload.backgroundTaskSeq)
    }
    if (this.deferredLive && recv.seq !== null && (!isRecord(payload) || payload.replay !== true)) {
      const bytes = JSON.stringify(recv.msg)?.length ?? 0
      if (!this.replayOverflow && this.deferredLive.length < 2048 &&
          (this.deferredBytes === 0 || this.deferredBytes + bytes <= 2 * 1024 * 1024)) {
        this.deferredLive.push(recv)
        this.deferredBytes += bytes
      } else this.replayOverflow = true
      return
    }
    this.receive(recv)
  }

  beginReplay(reconnected = false): Promise<boolean> {
    if (reconnected || !this.replayReady) {
      this.finishReplay?.(false)
      this.deferredLive = []
      this.deferredBytes = 0
      this.replayOverflow = false
      this.replayReady = new Promise((resolve) => { this.finishReplay = resolve })
    }
    return this.replayReady
  }

  interruptReplay(opened: boolean): void {
    // 首次接入也可能正在等回放结束，断线后必须释放旧的等待者。
    if (opened || this.replayReady) void this.beginReplay(true)
  }

  completeReplay(lastSeq?: number, reconcilePending?: () => void, result?: unknown): void {
    const saved = this.deferredLive
    this.deferredLive = null
    this.deferredBytes = 0
    if (lastSeq !== undefined) {
      this.setLastSeq(lastSeq)
      this.replayActivityAt = Date.now()
    }
    this.completedReplaySeq = lastSeq ?? null
    this.completedReplayResult = result ?? null
    if (saved) reconcilePending?.()
    for (const recv of saved ?? []) {
      // 网关回放已覆盖到快照游标，暂存的旧帧不能再恢复已处理的请求。
      if (reconcilePending && lastSeq !== undefined && recv.seq !== null && recv.seq <= lastSeq) continue
      this.receive(recv)
    }
    this.finishReplay?.(true)
    this.finishReplay = undefined
    this.replayReady = null
  }

  cancelReplay(ready: Promise<boolean>): void {
    if (this.replayReady === ready) void this.beginReplay(true)
  }

  /** 正在等回放结束事件时返回对应的通道键。 */
  pendingReplay(): string | null {
    return this.replayReady ? replayKey(this.targetId, this.agent) : null
  }

  /** 最近一次收到回放帧或结束事件的时间，没有收到过时为 0。 */
  replayActivity(): number {
    return this.replayActivityAt
  }

  /** 最近一次回放结束事件携带的游标，用来识别上一次接入迟到的结束事件；未携带时为 null。 */
  replayCompletedThrough(): number | null {
    return this.completedReplaySeq
  }

  /** 最近一次回放结束事件携带的接入结果。旧网关不带缺口标记，按需要补读历史处理。 */
  replayResult(): JsonRecord {
    const result = isRecord(this.completedReplayResult) ? this.completedReplayResult : {}
    return {
      ...(typeof result.instance === 'string' ? { instance: result.instance, sinceSeq: result.sinceSeq } : {}),
      lastSeq: this.completedReplaySeq, truncated: result.truncated !== false, isolatedReplay: true,
      ...(result.accessModes === true ? { mobileAccessModes: true } : {}),
    }
  }

  consumeReplayOverflow(): boolean {
    const overflow = this.replayOverflow
    this.replayOverflow = false
    return overflow
  }

  private receive(recv: RecvMessage): void {
    const { msg } = recv
    // 任务快照已经覆盖回放开始前进入客户端暂存区的旧通知。
    if (this.backgroundTaskSeq !== null && recv.seq !== null && recv.seq <= this.backgroundTaskSeq &&
        isRecord(msg) && msg.method === 'qingcode/backgroundTasks/updated') return
    if (recv.seq === null && isRecord(msg) && ('result' in msg || 'error' in msg)) {
      if (typeof msg.id === 'string' && msg.id.startsWith(this.requestPrefix)) {
        this.emit({ ...msg, id: msg.id.slice(this.requestPrefix.length) }, null)
      }
      return
    }
    if (recv.seq !== null) {
      if (this.seen.has(recv.seq)) return
      this.seen.add(recv.seq)
      // 还未决的审批可以从回放游标之前补来，不能简单丢弃比 lastSeq 小的帧。
      if (this.seen.size > 20_000) this.seen.delete(this.seen.values().next().value!)
    }
    this.lastSeq = advanceSeq(this.lastSeq, recv.seq)
    this.emit(recv.msg, recv.seq)
  }

  getLastSeq(): number | null {
    return this.lastSeq
  }

  setLastSeq(seq: number | null): void {
    this.lastSeq = advanceSeq(this.lastSeq, seq)
  }

  resetSequence(): void {
    this.lastSeq = null
    this.backgroundTaskSeq = null
    this.completedReplaySeq = null
    this.completedReplayResult = null
    this.seen.clear()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.listeners.clear()
    this.deferredLive = null
    this.finishReplay?.(false)
    this.finishReplay = undefined
    this.replayReady = null
  }

  private handleSendError(msg: unknown, err: unknown): void {
    // 网关拒绝 codex.send 时不会回帧，补一条本地错误响应，避免 RPC 一直挂起。
    if (!isRecord(msg) || typeof msg.method !== 'string' || typeof msg.id !== 'string') return
    this.emit(
      // i18n-ignore: 可能随发送队列持久化，展示时翻译
      { id: msg.id, error: { code: -32000, message: friendlyError(err, '发送 Codex 消息失败'), data: { code: errorCode(err) } } },
      null,
    )
  }

  private emit(msg: unknown, seq: number | null): void {
    for (const cb of [...this.listeners]) {
      try {
        cb(msg, seq)
      } catch {
        // 单个监听者异常不影响其它监听者。
      }
    }
  }
}

/** 1s→30s 指数退避，避免电脑离线时手机端忙等。 */
export function reconnectDelay(attempt: number, baseMs = 1000, maxMs = 30_000): number {
  const safe = Math.max(0, Math.min(Math.floor(attempt) || 0, 20))
  return Math.min(maxMs, baseMs * 2 ** safe)
}

const replayKey = (targetId: unknown, agent: unknown) => JSON.stringify([targetId, agent ?? 'codex'])

export type EventStreamGateway = Pick<Gateway, 'openEvents' | 'closeEvents' | 'onStream' | 'resumeEvents' | 'eventStreamRoute'>

export type LinkEvent = { phase: 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'reconnected' | 'failed'
  route: MobileLinkRoute; at: number; elapsedMs: number; reason?: MobileLinkDropReason }

export type EventStreamHandlers = {
  onEvent: (event: GatewayEvent) => void
  onOpen: (reconnected: boolean) => void
  onClose: () => void
  onUnavailable?: () => void
  onRepair?: (reason: RepairReason, message: string) => void
  onIncompatibleProtocol?: (message: string) => void
  onLink?: (conn: Connection, entry: LinkEvent) => void
}

type TimerHandle = ReturnType<typeof setTimeout>
const OFFLINE_GRACE_MS = 15_000
// 网关 20 秒一次心跳；超过两次没收到任何帧视为半开连接。
const STALE_STREAM_MS = 45_000
// 回到前台时更严格：超过一次心跳间隔加余量仍无帧，就不再信任这条流。
const RESUME_STALE_MS = 25_000
const WATCHDOG_INTERVAL_MS = 15_000
const STALLED_DIAL_RETRY_MS = 10_000
/** 切到别的设备后，原设备的事件流保留这么久，切回来直接沿用。 */
const PARKED_STREAM_MS = 60_000
const MAX_PARKED_STREAMS = 2

type ParkedStream = {
  conn: Connection
  stream: string
  lastMessageAt: number
  /** 切走时还没结束的回放。结束前电脑会拒绝同一 Agent 再次接入。 */
  replays: Set<string>
  off: () => void
  timer: TimerHandle
}

export class EventStreamController {
  private stream: string | null = null
  private streamConn: Connection | null = null
  private readonly parked = new Map<string, ParkedStream>()
  private off: (() => void) | null = null
  private timer: TimerHandle | null = null
  private watchdog: TimerHandle | null = null
  private attempts = 0
  private generation = 0
  private stopped = true
  private lastMessageAt = 0
  private opening: { controller: AbortController; ready: Promise<void>; startedAt: number } | null = null
  private networkOnline = true
  private foreground = true
  private firstFailureAt: number | null = null
  private reportedUnavailable = false
  private streamOpenedAt = 0
  private streamRoute: MobileLinkRoute = 'lan'

  constructor(
    private readonly gateway: EventStreamGateway,
    private readonly getConnection: () => Connection | null,
    private readonly handlers: EventStreamHandlers,
    private readonly schedule: (fn: () => void, ms: number) => TimerHandle = (fn, ms) => setTimeout(fn, ms),
    private readonly cancel: (handle: TimerHandle) => void = (handle) => clearTimeout(handle),
  ) {}

  start(reconnected = false): void {
    this.stop()
    this.stopped = false
    if (!this.resumeParked(reconnected)) this.open(reconnected)
  }

  /** 切换设备时代替 stop：当前流先留着，短时间内切回来不必重新连接。 */
  park(pendingReplays: Iterable<string> = []): void {
    const { stream, streamConn: conn, lastMessageAt } = this
    if (stream && conn && this.gateway.resumeEvents && this.foreground && this.networkOnline) {
      this.recordClose('switched')
      this.off?.()
      this.off = null
      this.stream = null
      this.releaseParked(conn.id)
      const oldest = this.parked.keys().next()
      if (this.parked.size >= MAX_PARKED_STREAMS && !oldest.done) this.releaseParked(oldest.value)
      const entry: ParkedStream = {
        conn, stream, lastMessageAt, replays: new Set(pendingReplays),
        // 期间的事件不处理，切回时各列表会重新读取。
        off: this.gateway.onStream((msg) => {
          if (msg.stream !== stream) return
          if (!('event' in msg) || msg.event.name === 'unauthorized') {
            this.releaseParked(conn.id)
            return
          }
          entry.lastMessageAt = Date.now()
          const { name, payload } = msg.event
          if (name === 'mobile.replay.complete' && isRecord(payload)) entry.replays.delete(replayKey(payload.targetId, payload.agent))
        }),
        timer: this.schedule(() => this.releaseParked(conn.id), PARKED_STREAM_MS),
      }
      this.parked.set(conn.id, entry)
    }
    this.stop()
  }

  /** 这台设备的流仍在，start 会立即接上。 */
  canResume(conn: Connection): boolean {
    const entry = this.parked.get(conn.id)
    return entry !== undefined && entry.conn === conn && entry.replays.size === 0 && this.foreground && this.networkOnline
      && Date.now() - entry.lastMessageAt <= RESUME_STALE_MS
  }

  /** 关闭保留的流，不传 id 时关闭全部。 */
  releaseParked(id?: string): void {
    for (const key of id === undefined ? [...this.parked.keys()] : [id]) {
      const entry = this.takeParked(key)
      if (entry) void this.gateway.closeEvents(entry.stream).catch(() => undefined)
    }
  }

  private takeParked(id: string): ParkedStream | undefined {
    const entry = this.parked.get(id)
    if (!entry) return undefined
    this.parked.delete(id)
    entry.off()
    this.cancel(entry.timer)
    return entry
  }

  private resumeParked(reconnected: boolean): boolean {
    const conn = this.getConnection()
    if (!conn) return false
    if (!this.canResume(conn)) {
      this.releaseParked(conn.id)
      return false
    }
    const entry = this.takeParked(conn.id)!
    // 流若刚好已断，原生层会补发关闭事件，按普通断线重连。
    void this.gateway.resumeEvents?.(entry.stream).catch(() => undefined)
    this.adopt(conn, entry.stream, entry.lastMessageAt, reconnected)
    return true
  }

  stop(reason: MobileLinkDropReason = 'switched'): void {
    this.stopped = true
    this.invalidateDial()
    this.clearTimer()
    this.clearWatchdog()
    this.attempts = 0
    this.firstFailureAt = null
    this.reportedUnavailable = false
    this.closeStream(reason)
  }

  /** 返回 true 表示正在或将要重新打开事件流，恢复由 onOpen 接手。 */
  setForeground(foreground: boolean, force = false): boolean {
    // 后台只维持当前设备的连接。
    if (!foreground) this.releaseParked()
    // 锁屏期间的失败不计入提示，回到前台后重新确认。WebView 挂起时可能漏掉进后台的通知，因此先于状态比较。
    this.firstFailureAt = null
    this.reportedUnavailable = false
    if (foreground === this.foreground) {
      return foreground && force ? this.wake(true, RESUME_STALE_MS, 'background') : Boolean(this.opening) || !this.stream
    }
    this.foreground = foreground
    if (foreground) {
      this.attempts = 0
      if (force && this.opening) this.invalidateDial()
      const reconnecting = this.wake(force, RESUME_STALE_MS, 'background')
      this.armWatchdog()
      return reconnecting
    }
    this.clearWatchdog()
    return false
  }

  networkLost(): void {
    this.networkOnline = false
    this.releaseParked()
    this.invalidateDial()
    this.clearTimer()
    this.clearWatchdog()
    if (this.stream) {
      this.closeStream('network_changed')
      this.handlers.onClose()
    }
  }

  networkAvailable(routeChanged = false, dial = true): void {
    const replaced = !this.networkOnline || routeChanged
    this.networkOnline = true
    if (replaced) {
      this.releaseParked()
      // 旧网络的握手或错误即使迟到，也不能覆盖新路由的连接。失败时长也按新路由重新计。
      this.invalidateDial()
      this.firstFailureAt = null
      this.reportedUnavailable = false
    }
    if (dial) this.wake(replaced, STALE_STREAM_MS, replaced ? 'network_changed' : 'heartbeat_timeout')
  }

  /** 手动刷新跳过退避，显式重试可以替换长时间未响应的拨号。 */
  async retry(force: boolean): Promise<void> {
    this.wake(force, STALE_STREAM_MS, force ? 'switched' : 'heartbeat_timeout')
    await this.opening?.ready
  }

  /** 返回 true 表示事件流不可用或正在重连。 */
  wake(force = false, staleMs = STALE_STREAM_MS, reason: MobileLinkDropReason = 'heartbeat_timeout'): boolean {
    if (this.stopped || !this.networkOnline) return true
    if (force) {
      this.attempts = 0
      if (this.opening && Date.now() - this.opening.startedAt >= STALLED_DIAL_RETRY_MS) this.invalidateDial()
    }
    if (this.opening) return true
    // 网关 20 秒一次心跳，休眠后原有 socket 可能还没报告断开。
    if (force || !this.stream || Date.now() - this.lastMessageAt > staleMs) {
      if (this.stream) {
        this.closeStream(reason)
        this.handlers.onClose()
      }
      this.clearTimer()
      this.open(true)
      return true
    }
    return false
  }

  private open(reconnected: boolean): void {
    const conn = this.getConnection()
    if (!conn || this.stopped || !this.networkOnline || this.opening) return
    const generation = this.generation
    const controller = new AbortController()
    const startedAt = Date.now()
    this.emitLink(conn, reconnected ? 'reconnecting' : 'connecting', this.primaryRoute(conn), 0)
    const cancelled = new Promise<void>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    const ready = Promise.race([this.openStream(conn, generation, reconnected, controller.signal, startedAt), cancelled]).finally(() => {
      if (this.opening?.controller === controller) this.opening = null
    })
    if (generation === this.generation) this.opening = { controller, ready, startedAt }
  }

  private async openStream(conn: Connection, generation: number, reconnected: boolean, signal: AbortSignal, startedAt: number): Promise<void> {
    try {
      const stream = await this.gateway.openEvents(conn, signal)
      if (this.stopped || generation !== this.generation) {
        void this.gateway.closeEvents(stream).catch(() => undefined)
        return
      }
      this.adopt(conn, stream, Date.now(), reconnected, startedAt)
    } catch (err) {
      if (this.stopped || generation !== this.generation) return
      const message = friendlyError(err, '')
      const reason = connectionRepairReason(err)
      this.emitLink(conn, 'failed', this.primaryRoute(conn), Date.now() - startedAt, reason === 'unauthorized' ? 'unauthorized' : 'interrupted')
      if (reason && this.handlers.onRepair) {
        this.stop()
        this.handlers.onRepair(reason, message)
        return
      }
      if (errorCode(err) === 'incompatible_protocol') {
        this.handlers.onIncompatibleProtocol?.(message)
        this.scheduleRetry()
        return
      }
      if (this.foreground && !this.reportedUnavailable) {
        const now = Date.now()
        if (this.firstFailureAt === null) this.firstFailureAt = now
        else if (now - this.firstFailureAt >= OFFLINE_GRACE_MS) {
          this.reportedUnavailable = true
          this.handlers.onUnavailable?.()
        }
      }
      this.scheduleRetry()
    }
  }

  private adopt(conn: Connection, stream: string, lastMessageAt: number, reconnected: boolean, startedAt = Date.now()): void {
    this.stream = stream
    this.streamConn = conn
    this.lastMessageAt = lastMessageAt
    this.streamOpenedAt = Date.now()
    this.streamRoute = this.gateway.eventStreamRoute?.(conn, stream) ?? this.primaryRoute(conn)
    this.emitLink(conn, reconnected ? 'reconnected' : 'connected', this.streamRoute, this.streamOpenedAt - startedAt)
    this.off?.()
    this.off = this.gateway.onStream((msg) => this.handleStream(stream, msg))
    this.attempts = 0
    this.firstFailureAt = null
    this.reportedUnavailable = false
    this.armWatchdog()
    this.handlers.onOpen(reconnected)
  }

  private invalidateDial(): void {
    this.generation += 1
    this.opening?.controller.abort()
    this.opening = null
  }

  private handleStream(stream: string, msg: NativeStreamEvent | NativeStreamClosed): void {
    if (msg.stream !== stream || this.stream !== stream) return
    if ('event' in msg) {
      this.lastMessageAt = Date.now()
      if (msg.event.name === 'unauthorized' && this.getConnection()?.accountNode) {
        // 账户节点先用账户重新登录，登录也被拒绝时再由 openStream 报告。
        this.closeStream('unauthorized')
        this.handlers.onClose()
        this.scheduleRetry()
        return
      }
      if (msg.event.name === 'unauthorized' && this.handlers.onRepair) {
        this.stop('unauthorized')
        this.handlers.onRepair('unauthorized', t('设备已被撤销，请重新配对'))
        return
      }
      this.handlers.onEvent(msg.event)
      return
    }
    if (this.stopped) return
    this.recordClose(msg.reason ?? (!this.foreground ? 'background' : 'interrupted'))
    this.stream = null
    this.off?.()
    this.off = null
    this.handlers.onClose()
    this.scheduleRetry()
  }

  private primaryRoute(conn: Connection): MobileLinkRoute {
    return isHubHost(conn.host) || !!conn.lan ? 'hub' : 'lan'
  }

  private emitLink(conn: Connection, phase: LinkEvent['phase'], route: MobileLinkRoute, elapsedMs: number, reason?: MobileLinkDropReason): void {
    this.handlers.onLink?.(conn, { phase, route, at: Date.now(), elapsedMs: Math.max(0, elapsedMs), ...(reason ? { reason } : {}) })
  }

  private recordClose(reason: MobileLinkDropReason): void {
    if (this.stream && this.streamConn) this.emitLink(this.streamConn, 'disconnected', this.streamRoute, Date.now() - this.streamOpenedAt, reason)
  }

  private closeStream(reason: MobileLinkDropReason): void {
    this.off?.()
    this.off = null
    const stream = this.stream
    this.recordClose(reason)
    this.stream = null
    if (stream) void this.gateway.closeEvents(stream).catch(() => undefined)
  }

  private scheduleRetry(): void {
    if (this.stopped || !this.networkOnline) return
    this.clearTimer()
    const delay = reconnectDelay(this.attempts++)
    this.timer = this.schedule(() => {
      this.timer = null
      this.open(true)
    }, delay)
  }

  /**
   * 原生事件流不设读超时，Wi-Fi 切换、NAT 过期后可能半开且永远不报断开。
   * 前台时定期检查心跳，超时就重连并按游标回放，避免漏掉 turn/completed 而一直显示思考中。
   */
  private armWatchdog(): void {
    this.clearWatchdog()
    if (this.stopped || !this.foreground || !this.networkOnline) return
    this.watchdog = this.schedule(() => {
      this.watchdog = null
      if (this.stopped || !this.foreground) return
      if (this.stream && Date.now() - this.lastMessageAt > STALE_STREAM_MS) this.wake(true)
      this.armWatchdog()
    }, WATCHDOG_INTERVAL_MS)
  }

  private clearWatchdog(): void {
    if (this.watchdog !== null) {
      this.cancel(this.watchdog)
      this.watchdog = null
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.cancel(this.timer)
      this.timer = null
    }
  }
}
