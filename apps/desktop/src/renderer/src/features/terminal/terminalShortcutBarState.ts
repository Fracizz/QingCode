import {
  canonicalizeTerminalShortcut,
  defaultTerminalShortcutBar,
  terminalKeyForShortcut,
  terminalShortcutFromEvent,
  type TerminalCustomKey,
  type TerminalShortcutBar,
} from '../../../../shared/terminalShortcuts'
import { useSetting, useSettings } from '../settings/settingsStore'

// 快捷键栏配置随电脑设置落盘（settings.json），这里只做读写入口，不另存 localStorage。
const EMPTY_BAR = defaultTerminalShortcutBar()

/** 应用在终端内仍会拦截的组合（App.tsx 捕获阶段的 Ctrl+` 切换终端面板），不能分给自定义键。 */
export const APP_TERMINAL_SHORTCUTS = ['Ctrl+`', 'Meta+`'].map(canonicalizeTerminalShortcut)

export function useTerminalShortcutBar(): TerminalShortcutBar {
  return useSetting((settings) => settings.terminalShortcuts) ?? EMPTY_BAR
}

export function currentTerminalShortcutBar(): TerminalShortcutBar {
  return useSettings.getState().settings.terminalShortcuts ?? EMPTY_BAR
}

export function saveTerminalShortcutBar(next: TerminalShortcutBar): Promise<void> {
  if (next === currentTerminalShortcutBar()) return Promise.resolve()
  return useSettings.getState().update({ terminalShortcuts: next })
}

export function setTerminalShortcutBarCollapsed(collapsed: boolean): Promise<void> {
  const bar = currentTerminalShortcutBar()
  return bar.collapsed === collapsed ? Promise.resolve() : saveTerminalShortcutBar({ ...bar, collapsed })
}

/** xterm 按键事件命中的自定义键；没有绑定或输入法组合中返回 null。 */
export function terminalKeyForEvent(event: KeyboardEvent, bar = currentTerminalShortcutBar()): TerminalCustomKey | null {
  if (!bar.keys.length || event.isComposing) return null
  return terminalKeyForShortcut(bar, terminalShortcutFromEvent(event))
}
