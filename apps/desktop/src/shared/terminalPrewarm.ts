// 按连接保留显式开关，未设置的目标默认开启。
export type TerminalPrewarm = Record<string, boolean>

export function terminalPrewarmEnabled(value: TerminalPrewarm | undefined, targetId: string): boolean {
  return value?.[targetId] !== false
}

const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])

function validId(id: string): boolean {
  return id.length > 0 && id.length <= 256 && !id.includes('\0') && !forbiddenKeys.has(id)
}

export function readTerminalPrewarm(value: unknown): TerminalPrewarm {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([id, enabled]) => validId(id) && typeof enabled === 'boolean'))
}

export function terminalPrewarmField(value: TerminalPrewarm): { terminalPrewarm?: TerminalPrewarm } {
  return Object.keys(value).length ? { terminalPrewarm: value } : {}
}
