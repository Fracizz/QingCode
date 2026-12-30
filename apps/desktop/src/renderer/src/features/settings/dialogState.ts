import { create } from 'zustand'
import { transitionLayout } from '../../lib/viewTransition'
import { isSettingsSection, type SettingsSectionId } from './settingsModel'

/** 统一侧栏、快捷键与命令面板的设置页入口。 */
export type SettingsDialogState = {
  open: boolean
  section?: SettingsSectionId
  targetId?: string
  openSettings: (section?: SettingsSectionId, targetId?: string) => void
  closeSettings: () => void
}

export const useSettingsDialog = create<SettingsDialogState>((set, get) => ({
  open: false,
  section: undefined,
  openSettings: (section, targetId) => {
    const next = { open: true, targetId, section: isSettingsSection(section) ? section : undefined }
    // 已在设置页内只切换分区，不播整页转场。
    if (get().open) set(next)
    else transitionLayout('settings-open', () => set(next))
  },
  closeSettings: () => {
    if (get().open) transitionLayout('settings-close', () => set({ open: false, section: undefined, targetId: undefined }))
  },
}))

export function openSettings(section?: SettingsSectionId, targetId?: string): void {
  useSettingsDialog.getState().openSettings(section, targetId)
}

export function closeSettings(): void {
  useSettingsDialog.getState().closeSettings()
}
