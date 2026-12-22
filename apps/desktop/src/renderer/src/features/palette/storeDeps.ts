import { openScheduleCenter } from '../schedule/scheduleStore'
import { SETTINGS_SECTIONS, openSettings, type SettingsSectionId } from '../settings'
import { TERMINAL_SHORTCUT, useTerminalDock } from '../terminal/dockState'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import { useLegacy } from '../../store/legacy'
import { useProjectSources } from '../../store/projectSources'
import { useTargets } from '../../store/targets'
import { useUi } from '../../store/ui'
import { isWebWorkbench } from '../../lib/webWorkbench'
import type { DefaultCommandDeps } from './defaultCommands'
import { startConversation } from '../terminal/agentConversation'

/**
 * 把全局 store 里现成的动作接成 defaultCommands 的依赖，App 只需再补上自己局部 state 管的
 * 动作（快速打开、添加连接、手机连接等）。放在单独文件，defaultCommands 本身保持纯净可测。
 */
export function storeCommandDeps(): DefaultCommandDeps<SettingsSectionId> {
  const terminalProject = () => {
    const { currentTargetId: targetId, currentCwd: cwd } = useCodex.getState()
    return targetId && cwd && useTargets.getState().states[targetId]?.state === 'ready' ? { targetId, cwd } : null
  }
  return {
    toggleDockTool: (tool) => useDock.getState().toggleTool(tool),
    hideDockTool: () => useDock.getState().hideTool(),
    openSchedules: openScheduleCenter,
    toggleSidebar: () => useUi.getState().toggleSidebar(),
    toggleTerminal: useTerminalDock.getState().toggle,
    terminalShortcut: TERMINAL_SHORTCUT,
    canNewTerminal: () => terminalProject() !== null,
    newTerminal: () => {
      const project = terminalProject()
      if (project) useTerminalDock.getState().openNew(project)
    },
    addProject: () => useUi.getState().openDirectoryPicker(),
    newThread: () => { startConversation() },
    interrupt: () => useCodex.getState().interrupt(),
    openSettings: (section) => openSettings(section),
    settingsSections: SETTINGS_SECTIONS,
    importProjects: () => useProjectSources.getState().open(),
    ...(isWebWorkbench() ? {} : { importLegacy: () => useLegacy.getState().open() }),
    reloadWindow: () => window.location.reload(),
  }
}
