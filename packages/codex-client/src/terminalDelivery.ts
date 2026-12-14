import type { TerminalChatReadResult } from '../../protocol/src/terminalChat'
import { normalizeTerminalPrompt, withoutTerminalImageMarkers, type TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'

export type TerminalDelivery = 'sending' | 'submitted' | 'queued' | 'verified' | 'accepted' | 'mismatch' | 'unknown'

type UserEntry = Extract<TerminalTranscriptEntry, { kind: 'user' }>

/** 只消费本次提交之后的增量页。回执和转录可能以任意顺序到达。 */
export class TerminalDeliveryCheck {
  private outcome: 'waiting' | 'queued' | 'verified' | 'mismatch' | 'unknown' | 'accepted'
  private cursor?: string
  private readonly expected: string
  private readonly previousSend?: string
  private readonly inheritedCursor?: string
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
      : !start.after ? 'unknown' : 'waiting'
  }

  observe(page: TerminalChatReadResult, after: string | undefined, existing: TerminalTranscriptEntry[], earlier: boolean,
    revision?: string) {
    if (this.outcome === 'unknown' || this.outcome === 'mismatch') return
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
    if (page.reset || lostBinding) {
      this.outcome = 'unknown'
      return
    }
    if (earlier || page.unavailable) return
    if (!page.after || after !== this.cursor || !page.deliveryCheck) {
      this.outcome = 'unknown'
      return
    }
    this.cursor = page.after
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
    const users = page.entries.filter((entry): entry is UserEntry => entry.kind === 'user' && (this.steering || !entry.steering))
    const row = users[0]
    if (!row) return
    // 连续同文只认唯一的新记录。翻页、重放、同一批多条输入均不能替用户清稿。
    if (this.outcome !== 'waiting' || users.length !== 1 || page.after === after ||
        existing.some((entry) => entry.id === row.id)) {
      this.outcome = 'unknown'
      return
    }
    const same = this.matchesUser(row)
    this.outcome = same ? 'verified' : 'mismatch'
    if (same) this.echoedId = row.id
  }

  matchesUser(row: UserEntry): boolean {
    const same = row.bodyDigest
      ? row.bodyDigest === this.digest
      : normalizeTerminalPrompt(row.text) === this.expected ||
        (this.images > 0 && normalizeTerminalPrompt(withoutTerminalImageMarkers(row.text, this.images)) === this.expected)
    return same && (row.imageCount ?? 0) === this.images
  }

  result(submitted?: string): TerminalDelivery {
    if (this.steering && (this.outcome === 'queued' || this.outcome === 'unknown' || this.outcome === 'mismatch')) return this.outcome
    if (submitted !== this.sendId) return 'sending'
    return this.outcome === 'waiting' ? 'submitted' : this.outcome
  }
}
