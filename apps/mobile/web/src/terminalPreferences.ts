const fontKey = 'qn.mobile.terminalFontSize'
const keysKey = 'qn.mobile.terminalQuickKeys'
const composerKey = 'qn.mobile.terminalComposer'
export const DEFAULT_TERMINAL_FONT = 13
export const MIN_TERMINAL_FONT = 8
export const MAX_TERMINAL_FONT = 20

export function readTerminalFont(): number {
  try {
    const size = Number(localStorage.getItem(fontKey))
    if (Number.isInteger(size) && size >= MIN_TERMINAL_FONT && size <= MAX_TERMINAL_FONT) return size
  } catch { /* 存储不可用时使用默认字号。 */ }
  return DEFAULT_TERMINAL_FONT
}

export function saveTerminalFont(size: number): void {
  try { localStorage.setItem(fontKey, String(size)) } catch { /* 仍可在当前页面调整。 */ }
}

export function readTerminalQuickKeys(): string[] | null {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(keysKey) ?? 'null')
    if (Array.isArray(saved)) return saved.filter((key): key is string => typeof key === 'string')
  } catch { /* 存储不可用时使用默认快捷键。 */ }
  return null
}

export function saveTerminalQuickKeys(keys: readonly string[]): void {
  try { localStorage.setItem(keysKey, JSON.stringify(keys)) } catch { /* 当前页面仍保留修改。 */ }
}

/** 草稿输入框默认收起：键盘直接输入终端（与 orca 一致），需要输入法整句编辑或附件时再展开。 */
export function readTerminalComposer(): boolean {
  try { return localStorage.getItem(composerKey) === '1' } catch { return false }
}

export function saveTerminalComposer(open: boolean): void {
  try { localStorage.setItem(composerKey, open ? '1' : '0') } catch { /* 当前页面仍保留修改。 */ }
}

export type TerminalPreferences = { selectedId?: string; names: Record<string, string> }

export function readTerminalPreferences(key: string): TerminalPreferences {
  try {
    const saved: TerminalPreferences | null = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (saved && typeof saved.names === 'object' && saved.names !== null && !Array.isArray(saved.names)) {
      const names = Object.fromEntries(Object.entries(saved.names).filter(([, name]) => typeof name === 'string'))
      return { selectedId: typeof saved.selectedId === 'string' ? saved.selectedId : undefined, names }
    }
  } catch { /* 旧数据或存储不可用时仍可使用终端。 */ }
  return { names: {} }
}

export function saveTerminalPreferences(key: string, prefs: TerminalPreferences): void {
  try { localStorage.setItem(key, JSON.stringify(prefs)) } catch { /* 当前页面仍保留修改。 */ }
}

const seenKey = 'qn.mobile.terminalSeen'

/** 已看过完成结果的终端，按项目分组。格式不对的项丢弃。 */
export function readTerminalSeen(): Record<string, Record<string, true>> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(seenKey) ?? 'null')
    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return {}
    return Object.fromEntries(Object.entries(saved).flatMap(([project, ids]) => Array.isArray(ids)
      ? [[project, Object.fromEntries(ids.filter((id) => typeof id === 'string').map((id) => [id, true as const]))]] : []))
  } catch { /* 存储不可用时本次运行内仍记得。 */ }
  return {}
}

export function saveTerminalSeen(seen: Record<string, Record<string, true>>): void {
  try {
    localStorage.setItem(seenKey, JSON.stringify(Object.fromEntries(Object.entries(seen).map(([project, ids]) => [project, Object.keys(ids)]))))
  } catch { /* 重开应用后会再提示一次。 */ }
}

const floatKey = 'qn.mobile.terminalViewFloat'

/** 「聊天 / 终端」悬浮按钮的落点，right 从屏幕右边缘量起。 */
export function readTerminalFloat(): { top: number; right: number } | null {
  try {
    const saved: { top?: unknown; right?: unknown } | null = JSON.parse(localStorage.getItem(floatKey) ?? 'null')
    if (typeof saved?.top === 'number' && typeof saved.right === 'number') return { top: saved.top, right: saved.right }
  } catch { /* 存储不可用时回到默认位置。 */ }
  return null
}

export function saveTerminalFloat({ top, right }: { top: number; right: number }): void {
  try { localStorage.setItem(floatKey, JSON.stringify({ top, right })) } catch { /* 当前页面仍保留位置。 */ }
}
