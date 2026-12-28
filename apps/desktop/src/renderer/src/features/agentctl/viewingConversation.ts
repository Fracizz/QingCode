// 判断用户是否正看着通知对应的对话：窗口在前台，且该对话、侧聊或终端就显示在界面上。
// 拿不准时按没看到处理，宁可多提醒一次。
import { isDesktopWorkbench } from '../../lib/webWorkbench'
import { useBrowserPreview } from '../../store/browserPreview'
import { useCodex } from '../../store/codex'
import { currentSideChat, isMainChat, viewingThread, type ChatAddress, type CodexState } from '../../store/codexState'
import { useDock } from '../../store/dock'
import { terminalRowKey, threadKey } from '../../lib/threads'
import { useSettingsDialog } from '../settings/dialogState'
import { currentTerminalScope, isTerminalDockExpanded, useTerminalDock } from '../terminal/dockState'
import { splitGroupOf } from '../terminal/terminalSplit'
import { terminalLink } from './openNotification'

/** 窗口在前台，且工作区没有被设置页盖住。 */
export function workspaceShown(): boolean {
  return document.hasFocus() && !document.hidden && !useSettingsDialog.getState().open
}

// 窗口最小化或切到设置页后，选中的会话仍挂载，不能提前向其他设备回写已读。
export function readingThread(state: CodexState, chat: ChatAddress): boolean {
  return isDesktopWorkbench() ? isViewingChat(chat, state) : viewingThread(state, chat)
}

export function isViewingChat(chat: ChatAddress, state = useCodex.getState()): boolean {
  const { view } = useDock.getState()
  if (!workspaceShown() || (view !== 'chat' && view !== 'preview') || isTerminalDockExpanded()) return false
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

/** 侧栏会话行的 data-result-row。当前行不显示「有新结果」，不带这个属性。 */
export const resultRowId = (targetId: string, key: string) => `${targetId}/${key}`

/** 侧栏收起、项目折叠或会话在「显示更多」里时没有对应的行，以实际渲染为准。 */
function hasResultRow(targetId: string, key: string): boolean {
  return document.querySelector(`[data-result-row="${CSS.escape(resultRowId(targetId, key))}"]`) !== null
}

/** 对话完成后，用户是否已能在前台窗口的侧栏看到「有新结果」。侧聊会直接记为已读，侧栏没有标记。 */
export function isChatResultInSidebar(chat: ChatAddress): boolean {
  return workspaceShown() && !viewingThread(useCodex.getState(), chat) && hasResultRow(chat.targetId, threadKey(chat.agent, chat.threadId))
}

/** 终端会话进入对话列表后显示为会话行，此前显示为终端占位行。 */
export function isTerminalResultInSidebar(targetId: string, termId: string): boolean {
  if (!workspaceShown()) return false
  const { agent, threadId } = terminalLink(targetId, termId)
  return hasResultRow(targetId, terminalRowKey(termId)) || (!!agent && !!threadId && hasResultRow(targetId, threadKey(agent, threadId)))
}
