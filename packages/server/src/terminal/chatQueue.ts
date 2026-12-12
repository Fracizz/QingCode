import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { TerminalQueueItem, TerminalQueueParams, TerminalQueueSnapshot } from '@qn/protocol'
import { MAX_WRITE_BYTES, termError } from './logic'
import { parseChatRead } from './terminalChat'

function invalid(): never {
  throw termError('params', '终端聊天请求无效，请切到终端检查')
}

function parseItem(value: unknown): TerminalQueueItem {
  if (!value || typeof value !== 'object') invalid()
  const { text, images } = value as Partial<TerminalQueueItem>
  if (typeof text !== 'string' || /^[\s\p{Cf}]*[!/]/u.test(text) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text) ||
      !Array.isArray(images) || (!text.trim() && !images.length) || images.some((file) =>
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
  if (action !== 'replace') return { ...binding, action }
  if (!Array.isArray(items) || items.length > 64) invalid()
  const rows = items.map(parseItem)
  if (Buffer.byteLength(JSON.stringify(rows)) > MAX_WRITE_BYTES - 512 ||
      rows.reduce((sum, row) => sum + row.images.length, 0) > 50) invalid()
  return { ...binding, action, items: rows }
}

// 每个终端独立保存待发消息，重连只读回草稿。客户端领取后才可投递，服务端绝不后台发键。
export class TerminalChatQueue {
  private session?: string
  private snapshot: TerminalQueueSnapshot = { version: randomUUID(), items: [] }
  private deadline = 0

  read(sessionId: string, now: number) {
    if (sessionId !== this.session) {
      this.session = sessionId
      this.snapshot = { version: randomUUID(), items: [] }
    }
    if (this.snapshot.busy && now >= this.deadline) {
      this.snapshot = { version: randomUUID(), items: this.snapshot.items }
    }
    return this.snapshot
  }

  change(params: TerminalQueueParams, now: number) {
    const current = this.read(params.sessionId, now)
    const finishing = params.action === 'complete' || params.action === 'release'
    if (params.version !== current.version || !!current.busy !== finishing ||
        (params.action === 'claim' && !current.items.length)) {
      throw termError('params', '排队消息已变化，请刷新后重试。')
    }
    const items = params.action === 'complete' ? [] : params.action === 'replace' ? params.items : current.items
    if (params.action === 'claim') this.deadline = now + 120_000
    this.snapshot = { version: randomUUID(), items, ...(params.action === 'claim' ? { busy: true } : {}) }
    return this.snapshot
  }
}
