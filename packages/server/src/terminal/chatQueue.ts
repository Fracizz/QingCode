import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { terminalSkillTextName, type TerminalQueueItem, type TerminalQueueParams, type TerminalQueueSnapshot } from '@qn/protocol'
import { MAX_WRITE_BYTES, termError } from './logic'
import { parseChatRead } from './terminalChat'

function invalid(): never {
  throw termError('params', '终端聊天请求无效，请切到终端检查')
}

function parseItem(value: unknown): TerminalQueueItem {
  if (!value || typeof value !== 'object') invalid()
  const { text, images } = value as Partial<TerminalQueueItem>
  if (typeof text !== 'string' || !Array.isArray(images) ||
      (/^[\s\p{Cf}]*[!/]/u.test(text) && (images.length || !terminalSkillTextName(text))) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text) ||
      (!text.trim() && !images.length) || images.some((file) =>
        typeof file !== 'string' || file.length > 4096 || !path.isAbsolute(file) || /[\x00-\x1f\x7f-\x9f]/u.test(file) ||
        !/\.(?:png|jpe?g|gif|webp|bmp|ico|svg|avif|heic)$/iu.test(file))) invalid()
  return { text, images }
}

export function parseQueue(p: Record<string, unknown>): TerminalQueueParams {
  const { termId, sessionId, projectRoot } = parseChatRead(p)
  const { version, action, items } = p
  if (typeof version !== 'string' || version.length !== 36 ||
      (action !== 'replace' && action !== 'claim' && action !== 'release' && action !== 'complete')) invalid()
  const binding = { termId, sessionId, projectRoot, version }
  if (action === 'complete' && p.count !== undefined) {
    // 技能单独成批，其余排队消息留到下一轮。
    if (!Number.isInteger(p.count) || (p.count as number) < 1 || (p.count as number) > 64) invalid()
    return { ...binding, action, count: p.count as number }
  }
  if (action !== 'replace') return { ...binding, action }
  if (!Array.isArray(items) || items.length > 64) invalid()
  const rows = items.map(parseItem)
  if (Buffer.byteLength(JSON.stringify(rows)) > MAX_WRITE_BYTES - 512 ||
      rows.reduce((sum, row) => sum + row.images.length, 0) > 50) invalid()
  return { ...binding, action, items: rows }
}

const remaining = (items: TerminalQueueItem[], params: TerminalQueueParams) =>
  params.action === 'complete' && params.count ? items.slice(params.count) : []

const sameItems = (a: TerminalQueueItem[], b: TerminalQueueItem[]) => JSON.stringify(a) === JSON.stringify(b)

// 每个终端独立保存待发消息，重连只读回草稿。客户端领取后才可投递，服务端绝不后台发键。
export class TerminalChatQueue {
  private session?: string
  private snapshot: TerminalQueueSnapshot = { version: randomUUID(), items: [] }
  private deadline = 0
  /** 已过期的领取版本。原领取方迟到的完成回执仍可清除未被改动的内容。 */
  private lapsed?: string

  read(sessionId: string, now: number) {
    if (sessionId !== this.session) {
      this.session = sessionId
      this.lapsed = undefined
      this.snapshot = { version: randomUUID(), items: [] }
    }
    // 领取方可能已提交后断线。到期只解锁编辑，保留待核对标记，不能让任何一端直接重发。
    if (this.snapshot.busy && now >= this.deadline) {
      this.lapsed = this.snapshot.version
      this.snapshot = { version: randomUUID(), items: this.snapshot.items, unverified: true }
    }
    return this.snapshot
  }

  change(params: TerminalQueueParams, now: number) {
    const current = this.read(params.sessionId, now)
    if (params.action === 'complete' && current.unverified && params.version === this.lapsed) {
      this.lapsed = undefined
      this.snapshot = { version: randomUUID(), items: remaining(current.items, params) }
      return this.snapshot
    }
    const finishing = params.action === 'complete' || params.action === 'release'
    if (params.version !== current.version || !!current.busy !== finishing ||
        (params.action === 'claim' && (!current.items.length || current.unverified))) {
      throw termError('params', '排队消息已变化，请刷新后重试。')
    }
    const items = params.action === 'complete' ? remaining(current.items, params) : params.action === 'replace' ? params.items : current.items
    // 打开编辑或取消等原样保存不算核对。正文有改动才视为用户已处理可能送达的内容。
    const keep = params.action === 'replace' && current.unverified && items.length > 0 && sameItems(items, current.items)
    if (!keep) this.lapsed = undefined
    if (params.action === 'claim') this.deadline = now + 120_000
    this.snapshot = { version: randomUUID(), items, ...(params.action === 'claim' ? { busy: true } : {}),
      ...(keep ? { unverified: true as const } : {}) }
    return this.snapshot
  }
}
