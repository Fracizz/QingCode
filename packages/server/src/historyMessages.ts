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

/** 常见会话中位数不到 1MB、p99 约 13MB；按字节设上限，超大会话照旧每次重读。 */
const DEFAULT_CAPACITY = 2
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024

export class HistoryMessageCache {
  private readonly entries = new Map<string, Entry>()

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
    this.entries.delete(threadId)
    const messages = await load()
    if (!before || before.bytes > this.maxBytes) return messages
    const after = await probe()
    if (!after || after.revision !== before.revision) return messages
    this.entries.set(threadId, { ...before, messages })
    this.trim()
    return messages
  }

  clear(threadId?: string): void {
    if (threadId === undefined) this.entries.clear()
    else this.entries.delete(threadId)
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

/** 按文件大小与修改时间给出内容版本；读不到文件时返回 null。 */
export async function fileRevision(
  file: string | undefined,
  stat: (file: string) => Promise<{ isFile(): boolean; size: number; mtimeMs: number; dev: number; ino: number }>,
): Promise<HistoryRevision | null> {
  if (!file) return null
  try {
    const info = await stat(file)
    if (!info.isFile()) return null
    return { revision: JSON.stringify([file, info.dev, info.ino, info.size, info.mtimeMs]), bytes: info.size }
  } catch {
    // 文件暂时读不到时按未缓存处理，下次读取再核对。
    return null
  }
}
