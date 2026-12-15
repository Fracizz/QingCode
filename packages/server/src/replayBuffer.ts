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
/** 合并后的单条增量上限：避免长回复拼成一条超过传输帧大小的消息。 */
export const MAX_MERGED_DELTA_BYTES = 256 * 1024

/** 纯追加的流式增量。带分段语义的推理增量不在内。 */
const MERGEABLE_DELTAS = new Set<unknown>([
  'item/agentMessage/delta', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta',
])

interface StoredMessage extends BufferedMessage {
  bytes: number
}

function deltaParams(msg: Record<string, unknown>): (Record<string, unknown> & { delta: string }) | undefined {
  const { params } = msg
  if (!MERGEABLE_DELTAS.has(msg.method) || typeof params !== 'object' || params === null) return undefined
  return typeof (params as { delta?: unknown }).delta === 'string'
    ? params as Record<string, unknown> & { delta: string } : undefined
}

/** 除 delta 外的字段都相同才算同一段，出现未知字段时宁可不合并。 */
function continuesDelta(previous: Record<string, unknown>, next: Record<string, unknown>): boolean {
  const keys = Object.keys(next)
  return keys.length === Object.keys(previous).length &&
    keys.every((key) => key === 'delta' || (key in previous && previous[key] === next[key]))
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

  /**
   * 回放 (from, through] 内的消息，序号相邻且属于同一条目的文字增量合成一条，减少断线重连的传输量。
   * 合并后用末条的 seq：客户端收到即推进到整段之后，没收到时下次从整段之前重放，不会漏字或重复。
   * 所以只合并相邻消息，中间夹着其他会话的消息时不能跨过去。
   */
  range(from: number, through: number, budget: number) {
    const oldest = this.entries[this.head]?.seq ?? this.last + 1
    const messages: BufferedMessage[] = []
    let bytes = 0
    let index = this.head + Math.max(0, from + 1 - oldest)
    let open: { params: Record<string, unknown>; parts: string[]; bytes: number } | undefined
    const close = (): void => {
      if (open && open.parts.length > 1) {
        const last = messages.at(-1)!
        // 缓冲里的原消息还会发给其他客户端，合并结果写进副本。
        last.msg = { ...last.msg, params: { ...open.params, delta: open.parts.join('') } }
      }
      open = undefined
    }
    for (; index < this.entries.length; index++) {
      const entry = this.entries[index]!
      if (entry.seq > through) break
      const params = deltaParams(entry.msg)
      if (params && open && continuesDelta(open.params, params)) {
        const added = Buffer.byteLength(JSON.stringify(params.delta)) - 2
        if (open.bytes + added <= MAX_MERGED_DELTA_BYTES && bytes + added <= budget) {
          open.parts.push(params.delta)
          open.bytes += added
          bytes += added
          messages.at(-1)!.seq = entry.seq
          continue
        }
      }
      // 允许一条超过批大小的事件独占该页，同时给响应外层预留空间。
      if (messages.length && bytes + entry.bytes + 64 > budget) break
      close()
      messages.push({ seq: entry.seq, msg: entry.msg })
      bytes += entry.bytes + 64
      if (params) open = { params, parts: [params.delta], bytes: entry.bytes }
    }
    close()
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
