/**
 * 历史消息快照缓存。SDK 与 RPC 只提供整份历史，长会话读一次要几百毫秒；
 * 会话内容没有变化时复用上一次读到的消息，重开对话、翻看更早记录都不再整份重读。
 */

export interface HistoryRevision {
  /** 内容版本标识，变化即视为历史已改写。 */
  revision: string
  /** 快照的大致字节数，用于限制缓存占用。 */
  bytes: number
}

interface Entry extends HistoryRevision {
  messages: unknown[]
}

/** 多项目切换时多保留几个小会话，仍按历史文件总大小淘汰，超大会话每次重读。 */
const DEFAULT_CAPACITY = 8
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024

export class HistoryMessageCache {
  private readonly entries = new Map<string, Entry>()
  private readonly pending = new Map<string, symbol>()

  constructor(
    private readonly capacity: number = DEFAULT_CAPACITY,
    private readonly maxBytes: number = DEFAULT_MAX_BYTES,
  ) {}

  /**
   * probe 读取当前内容版本，读不到（临时对话、文件不可见）时返回 null，本次不缓存也不命中。
   * 读取前后版本不一致说明读到的是正在写入的内容，这一份不进缓存。
   * 返回的数组在多次读取间共享，调用方只读使用。
   */
  async read(
    threadId: string,
    probe: () => Promise<HistoryRevision | null>,
    load: () => Promise<unknown[]>,
  ): Promise<unknown[]> {
    const before = await probe()
    const cached = before ? this.entries.get(threadId) : undefined
    if (cached && before && cached.revision === before.revision) {
      // 命中后置顶，淘汰时先丢最久未用的会话。
      this.entries.delete(threadId)
      this.entries.set(threadId, cached)
      return cached.messages
    }
    this.clear(threadId)
    if (!before || before.bytes > this.maxBytes) return load()
    // 读整份历史期间可能回退了对话或完成了新一轮。显式失效后，旧请求不能把快照写回。
    const request = Symbol()
    this.pending.set(threadId, request)
    try {
      const messages = await load()
      const after = await probe()
      if (this.pending.get(threadId) === request && after?.revision === before.revision) {
        this.entries.set(threadId, { ...before, messages })
        this.trim()
      }
      return messages
    } finally {
      if (this.pending.get(threadId) === request) this.pending.delete(threadId)
    }
  }

  clear(threadId?: string): void {
    if (threadId === undefined) {
      this.entries.clear()
      this.pending.clear()
    } else {
      this.entries.delete(threadId)
      this.pending.delete(threadId)
    }
  }

  private trim(): void {
    let bytes = 0
    for (const entry of this.entries.values()) bytes += entry.bytes
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.capacity && bytes <= this.maxBytes) break
      this.entries.delete(id)
      bytes -= entry.bytes
    }
  }
}

/** 同一文件等长改写后可能保留修改时间，额外核对状态变更时间；读不到文件时返回 null。 */
export async function fileRevision(
  file: string | undefined,
  stat: (file: string) => Promise<{ isFile(): boolean; size: number; mtimeMs: number; ctimeMs: number; dev: number; ino: number }>,
): Promise<HistoryRevision | null> {
  if (!file) return null
  try {
    const info = await stat(file)
    if (!info.isFile()) return null
    return { revision: JSON.stringify([file, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs]), bytes: info.size }
  } catch {
    // 文件暂时读不到时按未缓存处理，下次读取再核对。
    return null
  }
}
