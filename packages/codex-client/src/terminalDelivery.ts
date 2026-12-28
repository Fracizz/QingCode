import type { TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { normalizeTerminalPrompt, withoutTerminalImageMarkers, type TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'

export type TerminalDelivery = 'sending' | 'submitted' | 'queued' | 'verified' | 'accepted' | 'mismatch' | 'unknown'

type UserEntry = Extract<TerminalTranscriptEntry, { kind: 'user' }>

/** 转录已核对出本次正文后，再等提交 Hook 的时长。Hook 通常先于转录到达。 */
const HOOK_GRACE_MS = 2000

/**
 * 只消费本次提交之后的新记录。回执和转录可能以任意顺序到达。
 * 普通发送以本次发送 ID 的 Hook 回执为准，回执丢失时须由目标确认写出回车且转录正文一致（见 result）。增量游标失效时按已知记录重新定界并继续核对；
 * 实在无法定界就降级为仅由 Hook 确认，不因读取方式的问题要求用户去终端检查。
 */
export class TerminalDeliveryCheck {
  private outcome: 'waiting' | 'queued' | 'verified' | 'mismatch' | 'unknown' | 'accepted'
  private cursor?: string
  private readonly expected: string
  private readonly previousSend?: string
  private readonly inheritedCursor?: string
  private verifiedAt?: number
  echoedId?: string

  constructor(
    readonly sendId: string,
    start: TerminalChatReadResult,
    text: string,
    private readonly images: number,
    private readonly digest?: string,
    private readonly steering = false,
  ) {
    this.cursor = start.after
    this.inheritedCursor = start.inheritedHistory ? start.after : undefined
    this.previousSend = start.submitted
    this.expected = normalizeTerminalPrompt(text)
    // 旧 daemon、首次启动还没有转录文件，或发送前 CLI 正在写半行而无法界定新记录时，沿用本次发送 ID 的
    // Hook 确认，不宣称核对过完整内容。调用方发送前已追读到文件末尾，这里的未完成尾行只剩半行一种情况。
    this.outcome = !start.deliveryCheck || start.unavailable || start.incompleteTail ? 'accepted'
      : !start.after ? steering ? 'unknown' : 'accepted' : 'waiting'
  }

  observe(page: TerminalChatReadResult, after: string | undefined, existing: TerminalTranscriptEntry[], earlier: boolean,
    revision?: string) {
    // 已核对的结论不再改变：之后的新提问、整页重读都与本次发送无关，只差 Hook 回执。
    if (this.outcome === 'unknown' || this.outcome === 'mismatch' || this.outcome === 'verified') return
    const owned = this.steering && page.steerId === this.sendId
    const takenOver = this.steering ? !owned && page.submitted !== this.sendId
      : revision && page.revision !== revision && page.writable && page.submitted !== this.sendId
    const lostBinding = takenOver ||
      (page.submitted && page.submitted !== this.previousSend && page.submitted !== this.sendId)
    if (this.outcome === 'accepted') {
      // 降级提交只由 Hook 确认。这里识别回显用于替换本地气泡，不改变提交结果。
      // 分支首次写出转录时会替换继承的快照，真正的回显仍可能先于 Hook 到达。
      const forkHandoff = page.reset && this.inheritedCursor && after === this.inheritedCursor && page.deliveryCheck
      if (this.echoedId || lostBinding || ((page.reset || earlier) && !forkHandoff) ||
        page.unavailable || !page.after || page.after === after) return
      const users = page.entries.filter((entry): entry is UserEntry =>
        entry.kind === 'user' && !entry.steering && !existing.some(({ id }) => id === entry.id))
      const row = users[0]
      if (users.length === 1 && row && this.matchesUser(row)) this.echoedId = row.id
      return
    }
    if (lostBinding || (page.reset && this.steering)) {
      this.outcome = 'unknown'
      return
    }
    if (page.unavailable || (earlier && !page.reset)) return
    // 游标失效或主动重读时返回的是最近一整页，而不是增量。
    const full = page.reset || after === undefined
    if (!page.after || !page.deliveryCheck || (!full && after !== this.cursor) || (full && this.steering)) {
      this.outcome = this.steering ? 'unknown' : 'accepted'
      return
    }
    this.cursor = page.after
    let fresh = page.entries
    if (full) {
      // 整页里最后一条已知记录之后的才是新增。没有重合就分不清新旧，同文的旧提问不能当成回显。
      const known = new Set(existing.map(({ id }) => id))
      const last = page.entries.findLastIndex(({ id }) => known.has(id))
      if (last < 0 && known.size) {
        this.outcome = 'accepted'
        return
      }
      fresh = page.entries.slice(last + 1)
    }
    // 引导可在本轮内被消费，不一定产生新一轮的提交 Hook。只确认 CLI 入队，不宣称已回答。
    if (this.steering && page.enqueueDigest !== undefined) {
      if (!page.enqueueDigest || page.after === after) this.outcome = 'unknown'
      else if (this.images) {
        // 带图引导：CLI 把开头的图片换成递增序号的占位，按张数和其后的正文核对。纯图片时正文必须为空。
        const text = this.expected ? this.digest : null
        this.outcome = page.enqueueImages === undefined ? 'mismatch'
          : this.expected && !this.digest ? 'unknown'
          : page.enqueueImages === this.images && page.enqueueTextDigest === text ? 'queued' : 'mismatch'
      } else {
        this.outcome = !this.digest ? 'unknown' : page.enqueueDigest === this.digest ? 'queued' : 'mismatch'
      }
      return
    }
    const users = fresh.filter((entry): entry is UserEntry => entry.kind === 'user' && (this.steering || !entry.steering))
    if (this.steering) {
      const row = users[0]
      if (!row) return
      if (users.length !== 1 || page.after === after || existing.some((entry) => entry.id === row.id)) this.outcome = 'unknown'
      else this.settle(row)
      return
    }
    // 重放的旧记录不算回显，继续等。同一批有多条新提问时，其中与原文一致的第一条就是本次发送。
    const added = users.filter((row) => !existing.some(({ id }) => id === row.id))
    const row = added.find((entry) => this.matchesUser(entry)) ?? added[0]
    if (row) this.settle(row)
    // 空闲时发出、Hook 已收下，且 Agent 已开始处理：内容一定送达，只是没有认出对应的用户记录。
    else if (page.submitted === this.sendId && fresh.some(({ id, kind }) =>
      (kind === 'assistant' || kind === 'thinking' || kind === 'tool') && !existing.some((entry) => entry.id === id))) this.outcome = 'accepted'
  }

  private settle(row: UserEntry) {
    const same = this.matchesUser(row)
    this.outcome = same ? 'verified' : 'mismatch'
    if (same) {
      this.echoedId = row.id
      this.verifiedAt = Date.now()
    }
  }

  matchesUser(row: UserEntry): boolean {
    const same = row.bodyDigest
      ? row.bodyDigest === this.digest
      : normalizeTerminalPrompt(row.text) === this.expected ||
        (this.images > 0 && normalizeTerminalPrompt(withoutTerminalImageMarkers(row.text, this.images)) === this.expected)
    return same && (row.imageCount ?? 0) === this.images
  }

  /**
   * entered：目标已确认为本次发送写出回车。提交 Hook 可能超时或被代理拦下，CLI 却已收下消息；
   * 此时发送前游标之后出现的同文新记录就是本次发送，不再因缺少回执判为未确认。
   */
  result(submitted?: string, entered = false): TerminalDelivery {
    if (this.steering && (this.outcome === 'queued' || this.outcome === 'unknown' || this.outcome === 'mismatch')) return this.outcome
    if (submitted !== this.sendId) {
      return entered && !this.steering && this.outcome === 'verified' && this.verifiedAt !== undefined &&
        Date.now() - this.verifiedAt >= HOOK_GRACE_MS ? 'verified' : 'sending'
    }
    return this.outcome === 'waiting' ? 'submitted' : this.outcome
  }
}
