// 判断用户是否正看着通知对应的对话：窗口在前台，且该对话、侧聊或终端就显示在界面上。
// 拿不准时按没看到处理，宁可多提醒一次。
import { useBrowserPreview } from '../../store/browserPreview'
import { useCodex } from '../../store/codex'
import { currentSideChat, isMainChat, type ChatAddress } from '../../store/codexState'
import { useDock } from '../../store/dock'
import { useSettingsDialog } from '../settings/dialogState'
import { currentTerminalScope, isTerminalDockExpanded, useTerminalDock } from '../terminal/dockState'
import { splitGroupOf } from '../terminal/terminalSplit'

/** 窗口在前台，且工作区没有被设置页盖住。 */
function workspaceShown(): boolean {
  return document.hasFocus() && !document.hidden && !useSettingsDialog.getState().open
}

export function isViewingChat(chat: ChatAddress): boolean {
  const { view } = useDock.getState()
  if (!workspaceShown() || (view !== 'chat' && view !== 'preview') || isTerminalDockExpanded()) return false
  const state = useCodex.getState()
  if (state.openingThread) return false
  if (isMainChat(state, chat)) return true
  const side = currentSideChat(state)
  // 浏览器面板占着右侧时侧聊不显示。
  const covered = view === 'preview' && !!useBrowserPreview.getState().request
  return !covered && !!side?.open && side.targetId === chat.targetId && side.agent === chat.agent && side.threadId === chat.threadId
}

export function isViewingTerminal(targetId: string, termId: string): boolean {
  const state = useCodex.getState()
  if (!workspaceShown() || state.currentTargetId !== targetId) return false
  const scope = currentTerminalScope(state)
  const { openScopes, preferences } = useTerminalDock.getState()
  if (!openScopes.has(scope)) return false
  const { activeId, splits } = preferences[scope] ?? {}
  // 分屏时同组终端都在界面上。
  return activeId === termId || !!splitGroupOf(splits, activeId ?? null)?.ids.includes(termId)
}
