import fs from 'node:fs'
import path from 'node:path'

// 目标机级别的替换锁：多台电脑可能同时对同一目标执行 ensure --replace，
// 同一时间只允许一个 ensure 关闭并重启 daemon，其余保持现状、稍后由空闲升级重试。

const LOCK_FILE = 'replace.lock'
/** 正常替换在数秒内完成，新版无响应再恢复旧版时约需一分钟；持有者异常退出后，超过该时长的锁视为陈旧。 */
export const REPLACE_LOCK_STALE_MS = 120_000

export interface ReplaceLock {
  release(): void
}

export interface ReplaceLockOptions {
  pid?: number
  now?: () => number
  isAlive?: (pid: number) => boolean
  staleMs?: number
}

interface LockRecord {
  pid: number
  at: number
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM 表示进程存在但无权发信号。
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readRecord(file: string): LockRecord | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LockRecord>
    return typeof value.pid === 'number' && typeof value.at === 'number' ? { pid: value.pid, at: value.at } : null
  } catch {
    return null
  }
}

/** 拿不到锁（另一 ensure 正在替换）时返回 null。 */
export function tryAcquireReplaceLock(runDir: string, options: ReplaceLockOptions = {}): ReplaceLock | null {
  const file = path.join(runDir, LOCK_FILE)
  const pid = options.pid ?? process.pid
  const now = options.now ?? Date.now
  const isAlive = options.isAlive ?? processAlive
  const staleMs = options.staleMs ?? REPLACE_LOCK_STALE_MS
  for (let attempt = 0; attempt < 2; attempt++) {
    const record: LockRecord = { pid, at: now() }
    try {
      fs.writeFileSync(file, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      return {
        release() {
          // 只删自己的锁：陈旧锁可能已被他人接管。
          const current = readRecord(file)
          if (current?.pid === record.pid && current.at === record.at) fs.rmSync(file, { force: true })
        },
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    const holder = readRecord(file)
    // 内容不完整可能是对方刚创建、尚未写完，按新锁处理，避免误删。
    if (!holder) {
      const stat = fs.statSync(file, { throwIfNoEntry: false })
      if (stat && now() - stat.mtimeMs <= staleMs) return null
    } else if (isAlive(holder.pid) && now() - holder.at <= staleMs) {
      return null
    }
    fs.rmSync(file, { force: true })
  }
  return null
}
