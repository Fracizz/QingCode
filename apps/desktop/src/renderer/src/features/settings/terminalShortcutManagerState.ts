import { create } from 'zustand'

/** 打开管理弹窗时的初始选中：'new' 直接进入添加表单，其余为键 id；未指定时选中第一个键。 */
export type TerminalShortcutManagerInitial = 'new' | string | undefined

type TerminalShortcutManagerState = {
  open: boolean
  initial: TerminalShortcutManagerInitial
}

// 设置页和终端快捷键栏的「⋯」菜单共用同一个弹窗，由 App 挂载一次，不必先跳转设置页。
export const useTerminalShortcutManager = create<TerminalShortcutManagerState>(() => ({ open: false, initial: undefined }))

export function openTerminalShortcutManager(initial?: TerminalShortcutManagerInitial): void {
  useTerminalShortcutManager.setState({ open: true, initial })
}

export function closeTerminalShortcutManager(): void {
  useTerminalShortcutManager.setState({ open: false, initial: undefined })
}
