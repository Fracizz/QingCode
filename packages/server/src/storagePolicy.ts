import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const DAY_MS = 86_400_000
export const DEFAULT_STORAGE = { logDays: 30, downloadDays: 7, limitMiB: 1024 }
export type StoragePolicy = typeof DEFAULT_STORAGE

export function isStoragePolicy(value: unknown): value is StoragePolicy {
  if (!value || typeof value !== 'object') return false
  const valid = (n: unknown, max: number, min = 1) => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max
  const p = value as Partial<StoragePolicy>
  return valid(p.logDays, 180) && valid(p.downloadDays, 30) && valid(p.limitMiB, 16384, 64)
}

// 桌面与独立 daemon 共用本机策略，不随项目、连接配置或账号迁移。
export function readStoragePolicy(stateDir: string): StoragePolicy {
  try {
    const policy: unknown = JSON.parse(readFileSync(join(stateDir, 'storage-policy.json'), 'utf8'))
    if (isStoragePolicy(policy)) return policy
  } catch { /* 首次运行或配置不完整时使用默认值。 */ }
  return { ...DEFAULT_STORAGE }
}
