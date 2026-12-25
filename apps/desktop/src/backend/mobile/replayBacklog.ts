import { isJsonRpcRequest, TOKEN_SPEED_METHOD } from '@qn/protocol'
import { isRecord } from './gatewayPolicy'

/** 积压超过该大小时改发精简回放，缺少的正文由手机补读历史。 */
export const REPLAY_BUDGET_BYTES = 512 * 1024
const MAX_FINISHED_BYTES = 256 * 1024

export type ReplayEvent = { seq: number; msg: unknown }
type KeptEvent = ReplayEvent & { turn?: string }
type OpenItem = { seqs: number[]; startedHere: boolean }

// 只有最后一份有意义的整份状态。
const LATEST_ONLY = new Set([
  TOKEN_SPEED_METHOD, 'thread/tokenUsage/updated', 'thread/status/changed', 'thread/name/updated', 'turn/plan/updated',
  'account/rateLimits/updated', 'qingcode/backgroundTasks/updated',
])

const text = (value: unknown): string => typeof value === 'string' ? value : ''

/**
 * 收集一次接入要补发的事件。积压不大时原样保留。
 * 超出预算后省略已经结束的条目正文，只留轮次状态、审批、最新的整份状态和仍在输出的条目。
 */
export class ReplayBacklog {
  private raw: ReplayEvent[] | null = []
  private bytes = 0
  private finishedBytes = 0
  private readonly kept = new Map<number, KeptEvent>()
  private readonly latest = new Map<string, number>()
  private readonly open = new Map<string, OpenItem>()

  constructor(private readonly budget = REPLAY_BUDGET_BYTES) {}

  /** 已省略条目正文，接收方需要补读历史。 */
  get compacted(): boolean {
    return this.raw === null
  }

  push(event: ReplayEvent): void {
    if (!this.raw) return this.keep(event)
    this.raw.push(event)
    this.bytes += Buffer.byteLength(JSON.stringify(event.msg))
    if (this.bytes > this.budget) this.compact()
  }

  compact(): void {
    const { raw } = this
    if (!raw) return
    this.raw = null
    for (const event of raw) this.keep(event)
  }

  /** 按加入顺序返回。游标之前的未决审批排在末尾，保持原有次序。 */
  events(): Iterable<ReplayEvent> {
    return this.raw ?? this.kept.values()
  }

  private keep(event: ReplayEvent): void {
    const { seq, msg } = event
    if (!isRecord(msg) || typeof msg.method !== 'string' || isJsonRpcRequest(msg)) {
      this.kept.set(seq, event)
      return
    }
    const { method } = msg
    const params = isRecord(msg.params) ? msg.params : {}
    const thread = text(params.threadId)
    if (LATEST_ONLY.has(method)) {
      const key = JSON.stringify([method, thread])
      const previous = this.latest.get(key)
      if (previous !== undefined) this.kept.delete(previous)
      this.latest.set(key, seq)
      this.kept.set(seq, event)
      return
    }
    const itemId = method.startsWith('item/') ? text(params.itemId) || (isRecord(params.item) ? text(params.item.id) : '') : ''
    if (!itemId) {
      this.kept.set(seq, event)
      return
    }
    const key = JSON.stringify([thread, itemId])
    const item = this.open.get(key) ?? { seqs: [], startedHere: method === 'item/started' }
    if (method !== 'item/completed') {
      item.seqs.push(seq)
      this.open.set(key, item)
      this.kept.set(seq, event)
      return
    }
    for (const old of item.seqs) this.kept.delete(old)
    this.open.delete(key)
    if (item.startedHere) return
    // 断线前已经开始的条目要收到结束事件，否则手机会一直把它当成仍在输出。
    const size = Buffer.byteLength(JSON.stringify(msg))
    if (this.finishedBytes + size > MAX_FINISHED_BYTES) return
    this.finishedBytes += size
    this.kept.set(seq, event)
  }
}
