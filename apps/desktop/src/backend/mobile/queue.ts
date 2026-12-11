/**
 * 手机锁屏后的排队代发。
 *
 * 手机 WebView 锁屏后会被系统冻结或断网，原先由手机自己发送的排队消息只能等用户回到界面。
 * 手机在线时把排队消息逐条交给电脑网关（put），由网关在当前一轮结束后接着发送。
 * 手机收回（take）时，网关返回已发送 ID 和暂停原因，并保留回执直至确认（ack）。
 * 同一会话同一时刻只有一方负责发送，因此不会重复发出。
 */

import { randomUUID } from 'node:crypto'
import { isAgentKind, type AgentKind } from '@qn/protocol'

export type RelayAgent = AgentKind
export type RelayAddress = { targetId: string; agent: RelayAgent; threadId: string }
/** 手机原本会发给网关的发送请求（mobile.turn.start 或 codex.send），msg.id 由网关生成。 */
export type RelayRequest = {
  method: 'mobile.turn.start' | 'codex.send'
  params: Record<string, unknown> & { msg: Record<string, unknown> }
}
export type RelayItem = { id: string; request: RelayRequest }
export type RelayUpdate = RelayAddress & { sentIds: string[]; remaining: number; error?: string; session?: string }
export type RelayTake = RelayAddress & { sentIds: string[]; sentIdsTruncated?: true; error?: string }
type RelayReceipt = { queues: RelayTake[]; nextSession: string }

// 与手机端持久化的暂停文案一致，手机用 translateMessage 翻译。
export const RELAY_TURN_FAILED = '上一轮未完成，队列已暂停'
export const RELAY_UNCONFIRMED = '上次发送结果未确认，请核对对话后再继续'
const RELAY_SEND_FAILED = '排队消息未发送'
/** 每条会话最多暂存的消息数，防止异常客户端无限堆积。 */
export const RELAY_MAX_ITEMS = 50
/** 收回前最多保留的已发送 ID，足够覆盖一次锁屏期间的发送量。 */
const MAX_SENT_IDS = 200
const MAX_UNACKNOWLEDGED_RECEIPTS = 64
/** 限制未交接会话的轮次观察记录，避免随历史会话数增长。 */
const MAX_OBSERVED_THREADS = 2_000
const RELAY_RETRY_DELAY_MS = 1000

type FinishedStatus = 'completed' | 'failed' | 'interrupted'
type ObservedTurn = { id: string; status: 'inProgress' | FinishedStatus; seq?: number }

type Lane = {
  deviceId: string
  session?: string
  address: RelayAddress
  items: RelayItem[]
  sentIds: string[]
  sentIdsTruncated?: true
  lastSentOrder: number
  running: boolean
  activeTurnId?: string
  error?: string
  inflight: Promise<void> | null
  retryId?: string
  retryTimer?: ReturnType<typeof setTimeout>
  lifetime: AbortController
  /** 发送回包前就已收到结束事件的轮次，回包到达时据此判断这一轮是否还在运行。 */
  finished: Map<string, string>
}

type JsonRecord = Record<string, unknown>
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export type RelaySendError = { unconfirmed: boolean; message: string }

export type MobileQueueRelayOptions = {
  /** 发出一轮并返回 turn/start 的 JSON-RPC 回包；无法确认是否送达时抛出 { unconfirmed: true }。 */
  send: (request: RelayRequest, signal: AbortSignal) => Promise<unknown>
  /** 队列变化后通知对应手机；手机仍在线时可以立刻更新界面。 */
  notify: (deviceId: string, update: RelayUpdate) => void
}

function laneKey(deviceId: string, address: RelayAddress): string {
  return JSON.stringify([deviceId, address.targetId, address.agent, address.threadId])
}

function turnKey({ targetId, agent, threadId }: RelayAddress): string {
  return JSON.stringify([targetId, agent, threadId])
}

function errorMessage(error: unknown): string {
  if (isRecord(error) && typeof error.message === 'string' && error.message) return error.message
  if (error instanceof Error && error.message) return error.message
  return RELAY_SEND_FAILED
}

export class MobileQueueRelay {
  private readonly lanes = new Map<string, Lane>()
  private readonly observedTurns = new Map<string, ObservedTurn>()
  private readonly interruptedTurns = new Map<string, string>()
  private readonly unavailableTargets = new Set<string>()
  private readonly sessions = new Map<string, string>()
  private readonly receipts = new Map<string, Map<string, Promise<RelayReceipt>>>()
  private sendOrder = 0
  // 收回时会先移除队列，但仍需追踪正在等待回包的发送，供撤销设备或关闭网关时取消。
  private readonly sending = new Set<Lane>()

  constructor(private readonly options: MobileQueueRelayOptions) {}

  sessionFor(deviceId: string): string {
    const existing = this.sessions.get(deviceId)
    if (existing) return existing
    const session = randomUUID()
    this.sessions.set(deviceId, session)
    return session
  }

  /** 重连时只读取代发结果，电脑继续持有等待中的消息。 */
  status(deviceId: string, session: string): RelayUpdate[] | undefined {
    if (session !== this.sessions.get(deviceId)) return undefined
    return [...this.lanes.values()].filter((lane) => lane.deviceId === deviceId && lane.session === session)
      .map((lane) => this.updateFor(lane))
  }

  /** 追加一条待发消息。重复提交同一 ID 时忽略，便于手机在网络抖动后重试。 */
  put(deviceId: string, address: RelayAddress, item: RelayItem, running: boolean, activeTurnId?: string, session?: string): boolean {
    if (session && session !== this.sessionFor(deviceId)) return false
    const key = laneKey(deviceId, address)
    let lane = this.lanes.get(key)
    if (lane && lane.session !== session) return false
    if (!lane) {
      const observed = this.observedTurns.get(turnKey(address))
      // 手机保存本地队列并发送请求期间，目标机可能已结束这一轮。
      // 只有同一轮的明确结果能解除等待；较新的运行轮次优先。
      const current = observed?.status === 'inProgress' ? observed.id : undefined
      const finished = running && observed?.id === activeTurnId ? observed?.status : undefined
      const paused = finished === 'failed' || finished === 'interrupted' ||
        (running && !!activeTurnId && this.interruptedTurns.get(turnKey(address)) === activeTurnId)
      lane = {
        deviceId, address, session, items: [], sentIds: [], lastSentOrder: 0, inflight: null,
        running: !!current || (running && finished !== 'completed' && !paused),
        activeTurnId: current ?? (finished === undefined ? activeTurnId : undefined),
        error: paused ? RELAY_TURN_FAILED : undefined,
        lifetime: new AbortController(), finished: new Map(),
      }
      this.lanes.set(key, lane)
    }
    if (lane.items.some((entry) => entry.id === item.id) || lane.sentIds.includes(item.id)) return true
    if (lane.items.length >= RELAY_MAX_ITEMS) throw new Error('电脑暂存的排队消息过多')
    lane.items.push(item)
    if (lane.error) this.emit(lane)
    else this.pump(lane)
    return true
  }

  takeSession(deviceId: string, session: string): Promise<RelayReceipt> | undefined {
    const pending = this.receipts.get(deviceId) ?? new Map()
    const existing = pending.get(session)
    if (existing) return existing
    if (session !== this.sessionFor(deviceId)) return undefined
    // 先更新会话标识，再取出队列。晚到的旧提交即使请求未曾到达也不能再次入队。
    const nextSession = randomUUID()
    this.sessions.set(deviceId, nextSession)
    const receipt = this.take(deviceId, session).then((queues) => ({ queues, nextSession }))
    pending.set(session, receipt)
    if (pending.size > MAX_UNACKNOWLEDGED_RECEIPTS) pending.delete(pending.keys().next().value!)
    this.receipts.set(deviceId, pending)
    return receipt
  }

  acknowledge(deviceId: string, session: string): void {
    const pending = this.receipts.get(deviceId)
    pending?.delete(session)
    if (pending?.size === 0) this.receipts.delete(deviceId)
  }

  /** 收回该设备交给网关的全部队列；正在发送的那条先等结果，避免收回后两边各发一次。 */
  async take(deviceId: string, session?: string): Promise<RelayTake[]> {
    const lanes = [...this.lanes.entries()].filter(([, lane]) => lane.deviceId === deviceId && lane.session === session)
    for (const [key, lane] of lanes) {
      clearTimeout(lane.retryTimer)
      this.lanes.delete(key)
    }
    for (const [, lane] of lanes) {
      // 先从表中移除再等待：等待期间到达的事件不再触发后续发送。
      lane.items = lane.items.slice(0, lane.inflight ? 1 : 0)
      await lane.inflight?.catch(() => undefined)
    }
    // 回到前台时按实际确认顺序恢复各会话的发送记录，每个 Agent 的最后一次发送留作新会话默认。
    return lanes.sort(([, a], [, b]) => a.lastSentOrder - b.lastSentOrder).map(([, lane]) => ({
      ...lane.address, sentIds: lane.sentIds, ...(lane.error ? { error: lane.error } : {}),
      ...(lane.sentIdsTruncated ? { sentIdsTruncated: true } : {}),
    }))
  }

  /** 目标机推来的通知：轮次开始、结束决定何时发送下一条。 */
  onNotification(targetId: string, rawAgent: unknown, msg: unknown, seq?: number): void {
    if (!isRecord(msg) || !isRecord(msg.params)) return
    const agent = rawAgent === undefined ? 'codex' : rawAgent
    if (!isAgentKind(agent)) return
    const method = msg.method
    if (method !== 'turn/started' && method !== 'turn/completed') return
    const threadId = msg.params.threadId
    if (typeof threadId !== 'string') return
    const turn = isRecord(msg.params.turn) ? msg.params.turn : {}
    const id = typeof turn.id === 'string' && turn.id ? turn.id : undefined
    const terminal = turn.status === 'completed' || turn.status === 'failed' || turn.status === 'interrupted' ? turn.status : undefined
    const status = method === 'turn/started' ? 'inProgress' : terminal
    const key = turnKey({ targetId, agent, threadId })
    const last = this.observedTurns.get(key)
    if (seq !== undefined && last?.seq !== undefined && seq <= last.seq) return
    const superseded = method === 'turn/completed' && last?.status === 'inProgress' && id !== undefined && last.id !== id
    if (!superseded && id && status) {
      this.observedTurns.delete(key)
      this.observedTurns.set(key, { id, status, seq })
      if (this.observedTurns.size > MAX_OBSERVED_THREADS) this.observedTurns.delete(this.observedTurns.keys().next().value!)
    }
    for (const lane of this.lanes.values()) {
      const { address } = lane
      if (address.targetId !== targetId || address.threadId !== threadId || address.agent !== agent) continue
      if (method === 'turn/started') {
        lane.running = true
        lane.activeTurnId = id
        continue
      }
      const completedStatus = terminal ?? 'completed'
      if (lane.inflight && id) lane.finished.set(id, completedStatus)
      if (superseded || (id && lane.activeTurnId && lane.activeTurnId !== id)) continue
      lane.running = false
      lane.activeTurnId = undefined
      // 上一轮失败或被中断时不自动续发，和手机端原有规则一致，等用户确认。
      if ((completedStatus === 'failed' || completedStatus === 'interrupted') && lane.items.length > 0 && !lane.inflight) {
        lane.error = RELAY_TURN_FAILED
        this.emit(lane)
      } else if (completedStatus === 'completed' && lane.error === RELAY_TURN_FAILED && !lane.inflight) {
        // 之后有一轮正常完成（用户继续或会话恢复），恢复因上一轮未完成而暂停的队列。
        lane.error = undefined
        this.emit(lane)
      }
      this.pump(lane)
    }
  }

  clearObservedTurns(targetId: string, agent?: RelayAgent): void {
    const prefix = JSON.stringify(agent ? [targetId, agent] : [targetId]).slice(0, -1) + ','
    for (const key of this.observedTurns.keys()) {
      if (key.startsWith(prefix)) this.observedTurns.delete(key)
    }
  }

  setTargetAvailable(targetId: string, available: boolean): void {
    if (!available) {
      this.unavailableTargets.add(targetId)
      return
    }
    this.unavailableTargets.delete(targetId)
    for (const lane of this.lanes.values()) if (lane.address.targetId === targetId) this.pump(lane)
  }

  interruptAgent(targetId: string, agent: RelayAgent): void {
    const prefix = JSON.stringify([targetId, agent]).slice(0, -1) + ','
    for (const [key, turn] of this.observedTurns) {
      if (key.startsWith(prefix) && turn.status === 'inProgress') {
        this.rememberInterrupted(key, turn.id)
        this.observedTurns.set(key, { ...turn, status: 'interrupted' })
      }
    }
    for (const lane of this.lanes.values()) {
      if (lane.address.targetId !== targetId || lane.address.agent !== agent) continue
      if (lane.activeTurnId) this.rememberInterrupted(turnKey(lane.address), lane.activeTurnId)
      if (!lane.items.length) continue
      lane.running = false
      lane.activeTurnId = undefined
      lane.error ??= RELAY_TURN_FAILED
      this.emit(lane)
    }
  }

  private rememberInterrupted(key: string, turnId: string): void {
    this.interruptedTurns.delete(key)
    this.interruptedTurns.set(key, turnId)
    if (this.interruptedTurns.size > MAX_OBSERVED_THREADS) this.interruptedTurns.delete(this.interruptedTurns.keys().next().value!)
  }

  revokeDevice(deviceId: string): void {
    this.sessions.delete(deviceId)
    this.receipts.delete(deviceId)
    for (const [key, lane] of this.lanes) {
      if (lane.deviceId === deviceId) {
        clearTimeout(lane.retryTimer)
        this.lanes.delete(key)
      }
    }
    for (const lane of this.sending) {
      if (lane.deviceId === deviceId) lane.lifetime.abort()
    }
  }

  /** 网关停止时丢弃全部暂存；手机收回时会把未确认的消息标为暂停。 */
  clear(): void {
    for (const lane of this.lanes.values()) clearTimeout(lane.retryTimer)
    this.lanes.clear()
    this.observedTurns.clear()
    this.interruptedTurns.clear()
    this.unavailableTargets.clear()
    this.sessions.clear()
    this.receipts.clear()
    for (const lane of this.sending) lane.lifetime.abort()
  }

  get size(): number {
    return this.lanes.size
  }

  private pump(lane: Lane): void {
    if (lane.inflight || lane.retryTimer || lane.running || lane.error || lane.items.length === 0) return
    if (lane.session && this.unavailableTargets.has(lane.address.targetId)) return
    if (this.lanes.get(laneKey(lane.deviceId, lane.address)) !== lane) return
    const item = lane.items[0]!
    lane.finished.clear()
    this.sending.add(lane)
    lane.inflight = (async () => {
      // 先让出一拍，保证 inflight 已赋值再发送；同步到达的结束事件因此能记到 finished，而不会重入 pump。
      await Promise.resolve()
      const { signal } = lane.lifetime
      try {
        signal.throwIfAborted()
        if (lane.running || lane.error || (lane.session && this.unavailableTargets.has(lane.address.targetId))) return
        const reply = await this.options.send(item.request, signal)
        if (isRecord(reply) && isRecord(reply.error)) {
          lane.error = errorMessage(reply.error)
          return
        }
        const turn = isRecord(reply) && isRecord(reply.result) && isRecord(reply.result.turn) ? reply.result.turn : {}
        lane.retryId = undefined
        lane.items = lane.items.filter((entry) => entry.id !== item.id)
        if (lane.sentIds.length === MAX_SENT_IDS) lane.sentIdsTruncated = true
        lane.sentIds = [...lane.sentIds, item.id].slice(-MAX_SENT_IDS)
        lane.lastSentOrder = ++this.sendOrder
        const id = typeof turn.id === 'string' ? turn.id : ''
        const status = lane.finished.get(id) ?? (typeof turn.status === 'string' ? turn.status : 'inProgress')
        if (!lane.activeTurnId || lane.activeTurnId === id) {
          lane.running = status === 'inProgress'
          lane.activeTurnId = lane.running && id ? id : undefined
        }
        if ((status === 'failed' || status === 'interrupted') && lane.items.length > 0) lane.error = RELAY_TURN_FAILED
      } catch (error) {
        if (lane.session && isRecord(error) && error.code === 'not_connected') {
          // 网关明确还没转发，可以延迟试一次。再次断开则等目标报告就绪。
          if (this.lanes.get(laneKey(lane.deviceId, lane.address)) !== lane) return
          if (lane.retryId !== item.id) {
            lane.retryId = item.id
            lane.retryTimer = setTimeout(() => {
              lane.retryTimer = undefined
              this.pump(lane)
            }, RELAY_RETRY_DELAY_MS)
          } else {
            this.setTargetAvailable(lane.address.targetId, false)
          }
          return
        }
        lane.error = isRecord(error) && error.unconfirmed === true ? RELAY_UNCONFIRMED : errorMessage(error)
      } finally {
        lane.inflight = null
        lane.finished.clear()
        this.sending.delete(lane)
        if (!signal.aborted) {
          this.emit(lane)
          this.pump(lane)
        }
      }
    })()
  }

  private emit(lane: Lane): void {
    try {
      this.options.notify(lane.deviceId, this.updateFor(lane))
    } catch {
      // 通知只用于实时刷新，失败时手机收回队列仍能拿到结果。
    }
  }

  private updateFor(lane: Lane): RelayUpdate {
    return {
      ...lane.address,
      sentIds: lane.sentIds,
      remaining: lane.items.length,
      ...(lane.session ? { session: lane.session } : {}),
      ...(lane.error ? { error: lane.error } : {}),
    }
  }
}

/** 校验手机提交的 put 参数；只接受发送一轮所需的字段，其余一律拒绝。 */
export function parseRelayPut(params: unknown): { address: RelayAddress; item: RelayItem; running: boolean; activeTurnId?: string } | null {
  if (!isRecord(params)) return null
  const { targetId, agent, threadId, id, running, activeTurnId, request } = params
  if (typeof targetId !== 'string' || !targetId || typeof threadId !== 'string' || !threadId) return null
  if (!isAgentKind(agent)) return null
  if (typeof id !== 'string' || !id || id.length > 128 || typeof running !== 'boolean' || !isRecord(request)) return null
  if (activeTurnId !== undefined && (typeof activeTurnId !== 'string' || !activeTurnId)) return null
  if (request.method !== 'mobile.turn.start' && request.method !== 'codex.send') return null
  const body = request.params
  if (!isRecord(body) || body.targetId !== targetId || body.agent !== agent) return null
  const msg = body.msg
  if (!isRecord(msg) || msg.method !== 'turn/start' || !isRecord(msg.params) || msg.params.threadId !== threadId) return null
  return {
    address: { targetId, agent, threadId }, item: { id, request: { method: request.method, params: { ...body, msg } } },
    running, ...(activeTurnId ? { activeTurnId } : {}),
  }
}
