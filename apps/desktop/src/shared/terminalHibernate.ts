// 「Agent 终端空闲休眠」按连接（目标 id）设置分钟数：0 关闭，缺省 30 分钟。
// 只保存与默认不同的连接，旧设置文件保持原样。
export type TerminalHibernate = Record<string, number>

export const TERMINAL_HIBERNATE_DEFAULT_MINUTES = 30
/** 设置页可选的分钟数，0 表示关闭 */
export const TERMINAL_HIBERNATE_MINUTES: readonly number[] = [0, 15, 30, 60, 120]

const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])

function validId(id: string): boolean {
  return id.length > 0 && id.length <= 256 && !id.includes('\0') && !forbiddenKeys.has(id)
}

function validMinutes(value: unknown): value is number {
  return typeof value === 'number' && TERMINAL_HIBERNATE_MINUTES.includes(value)
}

/** 设置补丁：目标 id → 分钟数；写入默认值即恢复默认。 */
export function sanitizeTerminalHibernatePatch(value: unknown): TerminalHibernate {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([id, minutes]) => validId(id) && validMinutes(minutes)))
}

export function readTerminalHibernate(value: unknown): TerminalHibernate {
  const result: TerminalHibernate = Object.create(null)
  for (const [id, minutes] of Object.entries(sanitizeTerminalHibernatePatch(value))) {
    if (minutes !== TERMINAL_HIBERNATE_DEFAULT_MINUTES) result[id] = minutes
  }
  return result
}

/** 合并后只留非默认项；没有时省略字段。 */
export function terminalHibernateField(value: TerminalHibernate): { terminalHibernate?: TerminalHibernate } {
  return Object.keys(value).length ? { terminalHibernate: value } : {}
}

/** 该连接生效的分钟数。 */
export function terminalHibernateMinutes(settings: { terminalHibernate?: TerminalHibernate }, targetId: string): number {
  const stored = settings.terminalHibernate?.[targetId]
  return validMinutes(stored) ? stored : TERMINAL_HIBERNATE_DEFAULT_MINUTES
}
