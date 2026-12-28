import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { redact, type JsonRpcId, type JsonRpcRequest } from '@qn/protocol'
import { DAY_MS, readStoragePolicy } from './storagePolicy'

export { redact }

const MIB = 1024 * 1024
// 两个进程各写自己的文件，配额合计 50 MiB，无需跨进程滚动同一个文件。
export const DESKTOP_LOG_MAX_BYTES = 5 * MIB
const DAEMON_LOG_MAX_BYTES = 45 * MIB
const MAX_MESSAGE_LENGTH = 4 * 1024

export function logId(id: JsonRpcId): string {
  return createHash('sha256').update(JSON.stringify(id)).digest('hex').slice(0, 16)
}

export function turnLogFields({ id, method, params }: JsonRpcRequest): string | undefined {
  if (method !== 'turn/start' && method !== 'turn/steer') return undefined
  const thread = params !== null && typeof params === 'object' && 'threadId' in params && typeof params.threadId === 'string'
    ? ` thread=${logId(params.threadId)}` : ''
  return `method=${method} request=${logId(id)}${thread}`
}

export class Logger {
  private readonly directory: string
  private readonly name: string
  private readonly segmentBytes: number
  private archiveSequence = 0
  private retentionDays: number

  constructor(
    private readonly file: string,
    private readonly maxBytes = DAEMON_LOG_MAX_BYTES,
  ) {
    this.directory = dirname(file)
    this.retentionDays = readStoragePolicy(dirname(this.directory)).logDays
    this.name = basename(file)
    this.segmentBytes = Math.min(maxBytes, 5 * MIB, Math.max(Math.floor(maxBytes / 5), 16 * 1024))
  }

  startMaintenance(): () => void {
    this.prune()
    const timer = setInterval(() => this.prune(), 60 * 60 * 1000)
    timer.unref()
    return () => clearInterval(timer)
  }

  info(message: string): void {
    this.write('INFO', message)
  }

  warn(message: string): void {
    this.write('WARN', message)
  }

  private write(level: string, message: string): void {
    try {
      const now = Date.now()
      const safe = redact(message).replaceAll('\r', '\\r').replaceAll('\n', '\\n')
      const detail = safe.length > MAX_MESSAGE_LENGTH ? `${safe.slice(0, MAX_MESSAGE_LENGTH)}…` : safe
      const line = `${new Date(now).toISOString()} [${process.pid}] ${level} ${detail}\n`
      const bytes = Buffer.byteLength(line)
      if (bytes > this.maxBytes) return

      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 })
      let active = fs.lstatSync(this.file, { throwIfNoEntry: false })
      if (active && !active.isFile()) return
      // 日期变化时换文件，使过期记录可整段删除。
      const today = Math.floor(now / DAY_MS) * DAY_MS
      if (active && (active.mtimeMs < today || active.size + bytes > this.segmentBytes)) {
        this.retentionDays = readStoragePolicy(dirname(this.directory)).logDays
        fs.renameSync(this.file, `${this.file}.${now}-${process.pid}-${++this.archiveSequence}`)
        active = undefined
      }
      this.pruneFiles(now, (active?.size ?? 0) + bytes)
      fs.appendFileSync(this.file, line, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // 日志失败不能中断 daemon 或桌面 backend。
    }
  }

  private prune(): void {
    this.retentionDays = readStoragePolicy(dirname(this.directory)).logDays
    try {
      const now = Date.now()
      const active = this.stat(this.file)
      if (active && (active.mtimeMs < this.cutoff(now) || active.size > this.maxBytes)) {
        fs.rmSync(this.file, { force: true })
        this.pruneFiles(now, 0)
      } else {
        this.pruneFiles(now, active?.size ?? 0)
      }
    } catch {
      // 后续写入或定时维护可再次清理。
    }
  }

  private cutoff(now: number): number {
    return (Math.floor(now / DAY_MS) - this.retentionDays + 1) * DAY_MS
  }

  private pruneFiles(now: number, activeBytes: number): void {
    const prefix = `${this.name}.`
    const archives = fs.readdirSync(this.directory).flatMap((name) => {
      // 同时接管旧版本留下的 .1。
      if (!name.startsWith(prefix) || !/^(?:1|\d+-\d+-\d+)$/.test(name.slice(prefix.length))) return []
      const file = join(this.directory, name)
      const stat = this.stat(file)
      return stat ? [{ file, stat }] : []
    }).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || b.file.localeCompare(a.file, 'en', { numeric: true }))
    const cutoff = this.cutoff(now)
    let bytes = activeBytes
    for (const { file, stat } of archives) {
      if (stat.mtimeMs >= cutoff) {
        bytes += stat.size
        if (bytes <= this.maxBytes) continue
      }
      fs.rmSync(file, { force: true })
    }
  }

  private stat(file: string): fs.Stats | undefined {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    return stat?.isFile() ? stat : undefined
  }
}
