// 「终端预热」按连接（目标 id）开关；只保存开启的连接，缺省即关闭。
export type TerminalPrewarm = Record<string, true>

const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])

function validId(id: string): boolean {
  return id.length > 0 && id.length <= 256 && !id.includes('\0') && !forbiddenKeys.has(id)
}

/** 设置补丁：true 开启，false 关闭。 */
export function sanitizeTerminalPrewarmPatch(value: unknown): Record<string, boolean> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([id, enabled]) => validId(id) && typeof enabled === 'boolean'))
}

export function readTerminalPrewarm(value: unknown): TerminalPrewarm {
  const result: TerminalPrewarm = Object.create(null)
  for (const [id, enabled] of Object.entries(sanitizeTerminalPrewarmPatch(value))) {
    if (enabled) result[id] = true
  }
  return result
}

/** 合并后只留开启项；没有开启项时省略字段，旧设置文件保持原样。 */
export function terminalPrewarmField(value: TerminalPrewarm): { terminalPrewarm?: TerminalPrewarm } {
  return Object.keys(value).length ? { terminalPrewarm: value } : {}
}
