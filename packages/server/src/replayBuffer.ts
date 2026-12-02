export interface BufferedMessage {
  seq: number
  msg: Record<string, unknown>
}

export interface ReplayOptions {
  maxEntries?: number
  maxBytes?: number
}

export interface ReplayResult {
  messages: BufferedMessage[]
  truncated: boolean
}

export const DEFAULT_MAX_ENTRIES = 20000
export const DEFAULT_MAX_BYTES = 32 * 1024 * 1024

interface StoredMessage extends BufferedMessage {
  bytes: number
}

/** codex → client 的广播消息按 seq 递增保存，条数与字节数双上限。 */
export class ReplayBuffer {
  private entries: Array<StoredMessage | undefined> = []
  private head = 0
  private readonly maxEntries: number
  private readonly maxBytes: number
  private last = 0
  private dropped = 0
  private bytes = 0

  constructor(options: ReplayOptions = {}) {
    this.maxEntries = Math.max(0, options.maxEntries ?? DEFAULT_MAX_ENTRIES)
    this.maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_MAX_BYTES)
  }

  get lastSeq(): number {
    return this.last
  }

  get size(): number {
    return this.entries.length - this.head
  }

  push(msg: Record<string, unknown>): BufferedMessage {
    const seq = ++this.last
    const entry: StoredMessage = { seq, msg, bytes: byteSize(msg) }
    this.entries.push(entry)
    this.bytes += entry.bytes
    this.trim()
    return { seq, msg }
  }

  /** 返回 seq > sinceSeq 的存活消息；被丢弃且落在请求区间内时 truncated 为 true。 */
  since(sinceSeq: number): ReplayResult {
    const from = Number.isFinite(sinceSeq) ? Math.floor(sinceSeq) : 0
    const { messages, truncated } = this.range(from, this.last, Infinity)
    return { messages, truncated }
  }

  range(from: number, through: number, budget: number) {
    const oldest = this.entries[this.head]?.seq ?? this.last + 1
    const messages: BufferedMessage[] = []
    let bytes = 0
    let index = this.head + Math.max(0, from + 1 - oldest)
    for (; index < this.entries.length; index++) {
      const entry = this.entries[index]!
      if (entry.seq > through) break
      // 允许一条超过批大小的事件独占该页，同时给响应外层预留空间。
      if (messages.length && bytes + entry.bytes + 64 > budget) break
      messages.push({ seq: entry.seq, msg: entry.msg })
      bytes += entry.bytes + 64
    }
    return { messages, bytes, more: (this.entries[index]?.seq ?? Infinity) <= through,
      truncated: this.dropped > 0 && from < through && oldest > from + 1 }
  }

  clear(): void {
    this.dropped += this.size
    this.entries.length = 0
    this.head = 0
    this.bytes = 0
  }

  private trim(): void {
    while (
      this.size > 0 &&
      (this.size > this.maxEntries || this.bytes > this.maxBytes)
    ) {
      const first = this.entries[this.head]!
      this.entries[this.head++] = undefined
      this.bytes -= first.bytes
      this.dropped += 1
    }
    if (this.head >= 1024 && this.head * 2 >= this.entries.length) {
      this.entries = this.entries.slice(this.head)
      this.head = 0
    }
  }
}

function byteSize(msg: Record<string, unknown>): number {
  try {
    return Buffer.byteLength(JSON.stringify(msg), 'utf8')
  } catch {
    return 0
  }
}
