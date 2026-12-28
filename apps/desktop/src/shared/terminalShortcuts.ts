// 终端快捷键栏的纯逻辑：设置白名单、终端按键匹配与手机只读下发共用，不依赖 DOM 或 Node I/O。
// 只保存单行文本，回车与文本分开发送，避免 TUI 把回车并进一次粘贴。

export const TERMINAL_KEY_LIMIT = 30
export const TERMINAL_KEY_NAME_LIMIT = 24
export const TERMINAL_KEY_TEXT_LIMIT = 200
/** 文本与回车分开发送的间隔，手机端沿用同一间隔。 */
export const TERMINAL_KEY_ENTER_DELAY_MS = 250

export type TerminalCustomKey = {
  id: string
  /** 按钮名称；空串时按钮显示发送的文本。 */
  name: string
  /** 发送的文本：单行、无控制字符，首尾空格原样保留。 */
  text: string
  /** 发送后回车。 */
  enter: boolean
  /** 终端内组合键的规范形式；空串为未绑定。 */
  shortcut: string
}

export type TerminalShortcutBar = {
  keys: TerminalCustomKey[]
  /** 收进「⋯」菜单的键 id；不参与手机下发。 */
  hidden: string[]
  /** 所有终端共用的收起状态。 */
  collapsed: boolean
}

/** 手机只读取名称和文本，不下发组合键、排序、隐藏和 id。 */
export type MobileTerminalKey = { name: string; text: string; enter: boolean }

export type TerminalShortcutBarField = { terminalShortcuts?: TerminalShortcutBar }

type Modifier = 'Ctrl' | 'Alt' | 'Shift' | 'Meta'
const MODIFIER_ORDER: readonly Modifier[] = ['Ctrl', 'Alt', 'Shift', 'Meta']
const MODIFIER_ALIASES: Readonly<Record<string, Modifier>> = {
  ctrl: 'Ctrl', control: 'Ctrl', ctl: 'Ctrl',
  alt: 'Alt', option: 'Alt', '⌥': 'Alt',
  shift: 'Shift', '⇧': 'Shift',
  meta: 'Meta', cmd: 'Meta', command: 'Meta', win: 'Meta', super: 'Meta', '⌘': 'Meta',
}
const KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: 'Escape', escape: 'Escape', return: 'Enter', enter: 'Enter', tab: 'Tab',
  space: 'Space', spacebar: 'Space', ' ': 'Space',
  backspace: 'Backspace', del: 'Delete', delete: 'Delete', insert: 'Insert',
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
  arrowleft: 'Left', left: 'Left', arrowright: 'Right', right: 'Right',
  arrowup: 'Up', up: 'Up', arrowdown: 'Down', down: 'Down',
  backquote: '`', backtick: '`', grave: '`', '`': '`',
  minus: '-', equal: '=', bracketleft: '[', bracketright: ']', backslash: '\\',
  semicolon: ';', quote: "'", comma: ',', period: '.', slash: '/', plus: '+',
}
const REJECTED_KEYS = new Set([
  'ctrl', 'control', 'ctl', 'alt', 'option', 'shift', 'meta', 'cmd', 'command', 'win', 'super',
  'unidentified', 'dead', 'capslock', 'numlock', 'scrolllock',
  'controlleft', 'controlright', 'shiftleft', 'shiftright', 'altleft', 'altright',
  'metaleft', 'metaright', 'osleft', 'osright',
])
const FUNCTION_KEY = /^F([1-9]|1[0-2])$/i
const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const CONTROL_CHARS = /[\x00-\x1f\x7f\u2028\u2029]/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function modifierFromPart(part: string): Modifier | null {
  return MODIFIER_ALIASES[part.trim().toLowerCase()] ?? null
}

/** 把 KeyboardEvent.code / key 或保存的键名收敛成同一个展示形式。 */
function normalizeShortcutKey(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  const lower = value.toLowerCase()
  if (REJECTED_KEYS.has(lower)) return null
  const alias = KEY_ALIASES[lower]
  if (alias) return alias
  if (/^key[a-z]$/.test(lower)) return lower.slice(3).toUpperCase()
  if (/^digit[0-9]$/.test(lower)) return lower.slice(5)
  if (/^numpad([0-9]|enter|add|subtract|multiply|divide|decimal)$/.test(lower)) {
    const suffix = lower.slice(6)
    return `Numpad${suffix[0]?.toUpperCase() ?? ''}${suffix.slice(1)}`
  }
  if (FUNCTION_KEY.test(value)) return value.toUpperCase()
  if (value.length === 1) return value.toUpperCase()
  // 其余物理键码（如 IntlBackslash）按原样保留，便于保存后再次规范化。
  return /^[A-Z][A-Za-z0-9]{1,15}$/.test(value) ? value : null
}

/** 统一修饰键顺序与别名；不合法的组合按原样返回，由校验函数拒绝。 */
export function canonicalizeTerminalShortcut(shortcut: string): string {
  const parts = shortcut.split('+').map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) return ''
  const key = normalizeShortcutKey(parts[parts.length - 1] ?? '')
  if (!key) return shortcut.trim()
  const mods = new Set<Modifier>()
  for (const part of parts.slice(0, -1)) {
    const mod = modifierFromPart(part)
    if (mod) mods.add(mod)
  }
  return [...MODIFIER_ORDER.filter((mod) => mods.has(mod)), key].join('+')
}

/** 组合键至少含 Ctrl/Alt/Meta，或单独使用 F1–F12；纯 Shift 与普通字符不抢终端输入。 */
export function isAllowedTerminalShortcut(shortcut: string): boolean {
  const canonical = canonicalizeTerminalShortcut(shortcut)
  const parts = canonical.split('+').filter(Boolean)
  const key = parts[parts.length - 1] ?? ''
  if (!key || !normalizeShortcutKey(key)) return false
  const mods = parts.slice(0, -1)
  if (FUNCTION_KEY.test(key) && mods.length === 0) return true
  return mods.some((mod) => mod === 'Ctrl' || mod === 'Alt' || mod === 'Meta')
}

/** 应用仍会拦截或终端自身依赖的组合，不能分给自定义键。 */
const RESERVED_SHORTCUTS = new Set([
  'Ctrl+C', 'Ctrl+V', 'Ctrl+Shift+C', 'Ctrl+Shift+V', 'Meta+V', 'Meta+Shift+V', 'Meta+Shift+C',
  'Ctrl+Enter', 'Meta+Enter', 'Shift+Enter', 'Ctrl+F', 'Meta+F', 'Ctrl+Shift+F', 'Meta+Shift+F',
  'Meta+C', 'Ctrl+Shift+K', 'Meta+Shift+K',
  'Ctrl+`', 'Meta+`',
].map(canonicalizeTerminalShortcut))

export const TERMINAL_RESERVED_SHORTCUTS: readonly string[] = [...RESERVED_SHORTCUTS]

export function isReservedTerminalShortcut(shortcut: string): boolean {
  return RESERVED_SHORTCUTS.has(canonicalizeTerminalShortcut(shortcut))
}

/** 只声明用到的字段：节点网关经设置模块引用本文件，server 包的类型检查没有 DOM。 */
type ShortcutKeyEvent = {
  key: string
  code: string
  isComposing: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

/** 优先按物理键码匹配，避开输入法与非美式布局下 event.key 的变化。 */
export function terminalShortcutFromEvent(event: ShortcutKeyEvent): string | null {
  if (event.isComposing) return null
  const key = (event.code ? normalizeShortcutKey(event.code) : null) ?? normalizeShortcutKey(event.key ?? '')
  if (!key) return null
  const mods: Modifier[] = []
  if (event.ctrlKey) mods.push('Ctrl')
  if (event.altKey) mods.push('Alt')
  if (event.shiftKey) mods.push('Shift')
  if (event.metaKey) mods.push('Meta')
  const combo = canonicalizeTerminalShortcut([...mods, key].join('+'))
  return isAllowedTerminalShortcut(combo) ? combo : null
}

/** 校验单个自定义键；非法文本整条丢弃，非法或保留的组合键只清空绑定。 */
export function normalizeTerminalCustomKey(raw: unknown): TerminalCustomKey | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === 'string' && ID_PATTERN.test(raw.id) ? raw.id : null
  if (!id || typeof raw.text !== 'string') return null
  const text = raw.text
  if (!text.trim() || text.length > TERMINAL_KEY_TEXT_LIMIT || CONTROL_CHARS.test(text)) return null
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, TERMINAL_KEY_NAME_LIMIT) : ''
  const shortcut = typeof raw.shortcut === 'string' ? canonicalizeTerminalShortcut(raw.shortcut.trim()) : ''
  return {
    id,
    name,
    text,
    enter: raw.enter !== false,
    shortcut: shortcut && isAllowedTerminalShortcut(shortcut) && !isReservedTerminalShortcut(shortcut) ? shortcut : '',
  }
}

export function terminalKeyLabel(key: TerminalCustomKey): string {
  return key.name || key.text
}

export function terminalKeyDetail(key: TerminalCustomKey): string {
  return key.enter ? `${key.text} ↵` : key.text
}

export function defaultTerminalShortcutBar(): TerminalShortcutBar {
  return { keys: [], hidden: [], collapsed: false }
}

/** 从任意设置 JSON 收敛：丢弃坏键、重复 id 与重复组合键，隐藏项只保留存在的 id。 */
export function sanitizeTerminalShortcutBar(raw: unknown): TerminalShortcutBar {
  if (!isRecord(raw)) return defaultTerminalShortcutBar()
  const keys: TerminalCustomKey[] = []
  const ids = new Set<string>()
  const shortcuts = new Set<string>()
  for (const item of Array.isArray(raw.keys) ? raw.keys : []) {
    if (keys.length >= TERMINAL_KEY_LIMIT) break
    const key = normalizeTerminalCustomKey(item)
    if (!key || ids.has(key.id)) continue
    const canonical = key.shortcut ? canonicalizeTerminalShortcut(key.shortcut) : ''
    if (canonical && shortcuts.has(canonical)) key.shortcut = ''
    else if (canonical) shortcuts.add(canonical)
    ids.add(key.id)
    keys.push(key)
  }
  const hidden: string[] = []
  for (const id of Array.isArray(raw.hidden) ? raw.hidden : []) {
    if (typeof id === 'string' && ids.has(id) && !hidden.includes(id)) hidden.push(id)
  }
  return { keys, hidden, collapsed: raw.collapsed === true }
}

/** 默认空栏不写进 settings.json；仅收起状态也要保留。 */
export function terminalShortcutsField(bar: TerminalShortcutBar | undefined): TerminalShortcutBarField {
  if (!bar) return {}
  const value = sanitizeTerminalShortcutBar(bar)
  return value.keys.length || value.hidden.length || value.collapsed ? { terminalShortcuts: value } : {}
}

/** 手机只拿到名称、文本与回车设置；隐藏和收起是电脑布局，不下发。 */
export function terminalKeysForMobile(bar: unknown): MobileTerminalKey[] {
  return sanitizeTerminalShortcutBar(bar).keys.map(({ name, text, enter }) => ({ name, text, enter }))
}

/** 新建键的 id：与已有 id 不重复；随机函数异常时退回确定性编号。 */
export function newTerminalKeyId(bar: TerminalShortcutBar, random: () => number = Math.random): string {
  const ids = new Set(bar.keys.map((key) => key.id))
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const sample = random()
    const value = Number.isFinite(sample) ? Math.floor(Math.abs(sample) * 36 ** 6) % (36 ** 6) : 0
    const id = `k${value.toString(36).padStart(6, '0')}`
    if (!ids.has(id)) return id
  }
  for (let index = 0; ; index += 1) {
    const id = `k${index.toString(36)}`
    if (!ids.has(id)) return id
  }
}

/** 添加或修改自定义键；无效或超过上限时原样返回，避免误保存。 */
export function upsertTerminalKey(bar: TerminalShortcutBar, raw: unknown): TerminalShortcutBar {
  const key = normalizeTerminalCustomKey(raw)
  if (!key) return bar
  const index = bar.keys.findIndex((item) => item.id === key.id)
  if (index >= 0) {
    const keys = [...bar.keys]
    keys[index] = key
    return { ...bar, keys }
  }
  if (bar.keys.length >= TERMINAL_KEY_LIMIT) return bar
  return { ...bar, keys: [...bar.keys, key], hidden: bar.hidden.filter((id) => id !== key.id) }
}

export function removeTerminalKey(bar: TerminalShortcutBar, id: string): TerminalShortcutBar {
  if (!bar.keys.some((key) => key.id === id)) return bar
  return {
    ...bar,
    keys: bar.keys.filter((key) => key.id !== id),
    hidden: bar.hidden.filter((item) => item !== id),
  }
}

export function toggleTerminalKeyHidden(bar: TerminalShortcutBar, id: string): TerminalShortcutBar {
  if (!bar.keys.some((key) => key.id === id)) return bar
  const hidden = bar.hidden.includes(id)
    ? bar.hidden.filter((item) => item !== id)
    : [...bar.hidden.filter((item) => item !== id), id]
  return { ...bar, hidden }
}

/** 按组合键查找自定义键；隐藏的键在「⋯」菜单里仍可触发。 */
export function terminalKeyForShortcut(bar: TerminalShortcutBar, shortcut: string | null): TerminalCustomKey | null {
  if (!shortcut || !bar.keys.length) return null
  const canonical = canonicalizeTerminalShortcut(shortcut)
  if (!canonical) return null
  return bar.keys.find((key) => key.shortcut && canonicalizeTerminalShortcut(key.shortcut) === canonical) ?? null
}

export type TerminalShortcutConflict =
  | { kind: 'terminal' }
  | { kind: 'custom'; key: TerminalCustomKey }

/** 检查保留组合与同一栏内其他键的组合冲突；编辑自身不算冲突。 */
export function terminalShortcutConflict(
  bar: TerminalShortcutBar,
  id: string,
  shortcut: string,
): TerminalShortcutConflict | null {
  if (!shortcut) return null
  const canonical = canonicalizeTerminalShortcut(shortcut)
  if (isReservedTerminalShortcut(canonical)) return { kind: 'terminal' }
  const other = bar.keys.find((key) => key.id !== id && key.shortcut && canonicalizeTerminalShortcut(key.shortcut) === canonical)
  return other ? { kind: 'custom', key: other } : null
}

/** 按测量宽度决定栏内放几个键，放不下的收进「⋯」菜单。 */
export function fitTerminalKeyCount(widths: readonly number[], available: number, gap: number): number {
  // 测量环境不可用（如隐藏容器或测试 DOM）时宽度全为 0，不要误把键收进菜单。
  if (widths.length > 0 && widths.every((width) => !Number.isFinite(width) || width <= 0)) return widths.length
  const limit = Number.isFinite(available) ? Math.max(0, available) : 0
  const spacing = Number.isFinite(gap) ? Math.max(0, gap) : 0
  let used = 0
  for (let index = 0; index < widths.length; index += 1) {
    const width = Math.max(0, widths[index] ?? 0)
    const next = used + (index > 0 ? spacing : 0) + width
    if (next > limit) return index
    used = next
  }
  return widths.length
}
