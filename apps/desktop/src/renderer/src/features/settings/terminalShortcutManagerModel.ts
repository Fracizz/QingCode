import {
  canonicalizeTerminalShortcut,
  terminalKeyLabel,
  type TerminalCustomKey,
  type TerminalShortcutBar,
} from '../../../../shared/terminalShortcuts'

// 终端快捷键管理弹窗的纯逻辑：排序、过滤、选中项切换与草稿比较，与界面分开便于单测。

export type TerminalKeyDrop = { id: string; after: boolean }
export type TerminalKeyDraft = Omit<TerminalCustomKey, 'id'>

export const EMPTY_TERMINAL_KEY_DRAFT: TerminalKeyDraft = { name: '', text: '', enter: true, shortcut: '' }

/** 把 id 移到 target 之前或之后；没有变化时返回原对象，避免无谓保存。 */
export function reorderTerminalKeys(bar: TerminalShortcutBar, id: string, target: TerminalKeyDrop): TerminalShortcutBar {
  const item = bar.keys.find((key) => key.id === id)
  if (!item || id === target.id) return bar
  const keys = bar.keys.filter((key) => key.id !== id)
  const anchor = keys.findIndex((key) => key.id === target.id)
  if (anchor === -1) return bar
  keys.splice(anchor + Number(target.after), 0, item)
  return keys.every((key, index) => key === bar.keys[index]) ? bar : { ...bar, keys }
}

/** 按名称、发送文本和组合键过滤，忽略大小写与首尾空格；空查询返回原列表。 */
export function filterTerminalKeys(keys: readonly TerminalCustomKey[], query: string): readonly TerminalCustomKey[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return keys
  const compactNeedle = needle.replace(/\s+/g, '')
  return keys.filter((key) =>
    terminalKeyLabel(key).toLowerCase().includes(needle)
    || key.text.toLowerCase().includes(needle)
    // 组合键按规范形式比较，「ctrl 1」「Ctrl+1」都能命中。
    || (key.shortcut !== '' && canonicalizeTerminalShortcut(key.shortcut).toLowerCase().replace(/\+/g, '').includes(compactNeedle.replace(/\+/g, ''))))
}

/** 删除 id 后应选中的相邻项：优先下一项，没有则上一项，列表空了返回 null。 */
export function neighborAfterRemoval(keys: readonly TerminalCustomKey[], id: string): string | null {
  const index = keys.findIndex((key) => key.id === id)
  if (index === -1) return null
  return keys[index + 1]?.id ?? keys[index - 1]?.id ?? null
}

export function terminalKeyDraft(key: TerminalCustomKey | undefined): TerminalKeyDraft {
  if (!key) return EMPTY_TERMINAL_KEY_DRAFT
  return { name: key.name, text: key.text, enter: key.enter, shortcut: key.shortcut }
}

export function sameTerminalKeyDraft(a: TerminalKeyDraft, b: TerminalKeyDraft): boolean {
  return a.name === b.name && a.text === b.text && a.enter === b.enter && a.shortcut === b.shortcut
}
