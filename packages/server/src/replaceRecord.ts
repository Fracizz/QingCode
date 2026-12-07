import fs from 'node:fs'
import path from 'node:path'

// 目标机上最近一次替换的记录。同一发行号的两份构建分不出先后时，
// 冷却期内不再替换刚换上的版本，避免多台电脑轮流替换导致所有连接反复断开。

const RECORD_FILE = 'replaced.json'
export const REPLACE_COOLDOWN_MS = 10 * 60_000

export interface ReplaceRecord {
  from: string
  to: string
  at: number
}

export function readReplaceRecord(runDir: string): ReplaceRecord | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(runDir, RECORD_FILE), 'utf8')) as Partial<ReplaceRecord>
    return typeof value.from === 'string' && typeof value.to === 'string' && typeof value.at === 'number'
      ? { from: value.from, to: value.to, at: value.at }
      : null
  } catch {
    return null
  }
}

export function writeReplaceRecord(runDir: string, record: ReplaceRecord): void {
  const file = path.join(runDir, RECORD_FILE)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch {
    // 记录只用于冷却，写失败不影响替换结果。
    fs.rmSync(tmp, { force: true })
  }
}

/** 运行中的版本是否为冷却期内刚替换上来的。 */
export function replaceCooling(
  record: ReplaceRecord | null, running: string, now: number, cooldownMs = REPLACE_COOLDOWN_MS,
): boolean {
  return !!record && record.to === running && now - record.at >= 0 && now - record.at < cooldownMs
}
