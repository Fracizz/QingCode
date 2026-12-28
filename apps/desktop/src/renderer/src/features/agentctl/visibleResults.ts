import { threadKey } from '../../lib/threads'
import { isDesktopWorkbench } from '../../lib/webWorkbench'
import { useBrowserPreview } from '../../store/browserPreview'
import { useCodex } from '../../store/codex'
import { currentSideChat } from '../../store/codexState'
import { useDock } from '../../store/dock'
import { useThreadPrefs } from '../../store/threadPrefs'
import { markThreadUnread } from '../../store/unreadSync'
import { useSettingsDialog } from '../settings/dialogState'
import { useAgentTerminals } from '../terminal/agentTerminals'
import { isTerminalDockExpanded, useTerminalDock } from '../terminal/dockState'
import { isViewingChat, isViewingTerminal } from './viewingConversation'

function readVisibleResults(): void {
  const state = useCodex.getState()
  const { currentTargetId: targetId, currentAgent: agent, currentThreadId: threadId } = state
  if (!targetId) return
  for (const chat of [{ targetId, agent, threadId }, currentSideChat(state)]) {
    if (!chat?.threadId || !useThreadPrefs.getState().byTarget[chat.targetId]?.unread[threadKey(chat.agent, chat.threadId)]) continue
    if (isViewingChat({ targetId: chat.targetId, agent: chat.agent, threadId: chat.threadId })) {
      markThreadUnread(chat.targetId, chat.agent, chat.threadId, false)
    }
  }
  const terminals = useAgentTerminals.getState()
  const visible = Object.entries(terminals.status[targetId] ?? {})
    .filter(([id, status]) => status.state === 'done' && isViewingTerminal(targetId, id))
    .map(([id]) => id)
  if (visible.length) terminals.markSeen(targetId, visible)
}

// 仅在工作区重新可见时补记后台收到的结果，避免覆盖用户手动标记的未读状态。
export function trackVisibleResults(): (() => void) | undefined {
  if (!isDesktopWorkbench()) return
  let expanded = isTerminalDockExpanded()
  const off = [
    useSettingsDialog.subscribe((s, p) => { if (s.open !== p.open) readVisibleResults() }),
    useDock.subscribe((s, p) => { if (s.view !== p.view) readVisibleResults() }),
    useTerminalDock.subscribe(() => {
      const wasExpanded = expanded
      expanded = isTerminalDockExpanded()
      if (wasExpanded && !expanded) readVisibleResults()
    }),
    useBrowserPreview.subscribe((s, p) => { if (s.request !== p.request) readVisibleResults() }),
  ]
  window.addEventListener('focus', readVisibleResults)
  document.addEventListener('visibilitychange', readVisibleResults)
  return () => {
    for (const stop of off) stop()
    window.removeEventListener('focus', readVisibleResults)
    document.removeEventListener('visibilitychange', readVisibleResults)
  }
}
