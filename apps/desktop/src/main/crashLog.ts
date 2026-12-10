import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

export const CRASH_LOG_MAX_BYTES = 1024 * 1024

export interface CrashEntry {
  /** 崩溃来源：renderer、backend 或 Electron 子进程类型（GPU、Utility 等）。 */
  type: string
  reason: string
  exitCode?: number | null
  /** 处置动作：reload、breaker-open、restart、backoff 等。 */
  action?: string
  /** 子进程名称（child-process-gone 的 name/serviceName）。 */
  name?: string
}

const FIELD_MAX = 80

// 只保留短的单行文本：原因与名称来自 Electron，不应带入路径、令牌等其他内容。
function clean(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').slice(0, FIELD_MAX)
}

/**
 * 崩溃记录：每行一条 JSON，超过 1 MiB 轮转为 .1（只留一份）。
 * 写入失败一律吞掉：记录崩溃的代码自己不能再引发崩溃。
 */
export class CrashLog {
  private readonly counts = new Map<string, number>()

  constructor(
    private readonly file: string,
    private readonly maxBytes = CRASH_LOG_MAX_BYTES,
    private readonly now: () => number = Date.now,
  ) {}

  /** 记录一条并返回该类型本次启动以来的累计次数。 */
  record(entry: CrashEntry): number {
    const count = (this.counts.get(entry.type) ?? 0) + 1
    this.counts.set(entry.type, count)
    const line = JSON.stringify({
      time: new Date(this.now()).toISOString(),
      type: clean(entry.type),
      reason: clean(entry.reason),
      exitCode: entry.exitCode ?? null,
      count,
      ...(entry.action ? { action: clean(entry.action) } : {}),
      ...(entry.name ? { name: clean(entry.name) } : {}),
    }) + '\n'
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      this.rotateIfNeeded(Buffer.byteLength(line))
      appendFileSync(this.file, line)
    } catch {
      // 磁盘满或目录不可写时放弃记录。
    }
    return count
  }

  private rotateIfNeeded(incoming: number): void {
    let size = 0
    try {
      size = statSync(this.file).size
    } catch {
      return
    }
    if (size + incoming <= this.maxBytes) return
    const archive = `${this.file}.1`
    rmSync(archive, { force: true })
    renameSync(this.file, archive)
  }
}
