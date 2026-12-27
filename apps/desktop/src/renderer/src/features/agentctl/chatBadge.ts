import { terminalThreadStatus } from '@qn/codex-client'
import { isAgentKind } from '@qn/protocol'
import { sessionKey } from '../../lib/agents'
import { on } from '../../lib/backend'
import { threadKey } from '../../lib/threads'
import { useBrowserPreview } from '../../store/browserPreview'
import { useCodex } from '../../store/codex'
import { currentSideChat } from '../../store/codexState'
import { useDock } from '../../store/dock'
import { useTargets } from '../../store/targets'
import { threadAttention } from '../../store/threadAttention'
import { useThreadPrefs } from '../../store/threadPrefs'
import { markThreadUnread } from '../../store/unreadSync'
import { useChatBadgePreference } from '../settings/chatBadgePreference'
import { useSettingsDialog } from '../settings/dialogState'
import { pendingTerminalOrderKey, useAgentTerminals } from '../terminal/agentTerminals'
import { isTerminalDockExpanded, useTerminalDock } from '../terminal/dockState'
import { mainThread } from './openNotification'
import { isViewingChat, isViewingTerminal } from './viewingConversation'

// Windows 任务栏最终按 16px 显示。以两倍尺寸绘制，较大的数字用 99+。
export function badgeOverlay(count: number): string | undefined {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 32
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const colors = getComputedStyle(document.documentElement)
  ctx.fillStyle = colors.getPropertyValue('--color-qn-danger-button').trim()
  ctx.beginPath()
  ctx.arc(16, 16, 16, 0, 2 * Math.PI)
  ctx.fill()
  ctx.fillStyle = colors.getPropertyValue('--color-qn-danger-button-text').trim()
  ctx.font = `bold ${count < 10 ? 24 : count < 100 ? 20 : 16}px "Segoe UI", sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(count > 99 ? '99+' : String(count), 16, 16, 28)
  return canvas.toDataURL()
}

// 已看过的待办仍留在侧栏。只在本次待办发生变化时再次计入角标。
export function createBadgeCounter() {
  let seen = new Set<string>()
  return () => {
    const nextSeen = new Set<string>()
    const attention = threadAttention.getSnapshot()
    const terminals = useAgentTerminals.getState()
    const state = useCodex.getState()
    let count = 0
    for (const [targetId, target] of Object.entries(useTargets.getState().states)) {
      if (target.state !== 'ready') continue
      const prefs = useThreadPrefs.getState().byTarget[targetId]
      const keys = new Set<string>()
      for (const key of Object.keys(prefs?.unread ?? {})) {
        const split = key.indexOf(':')
        const agent = key.slice(0, split)
        if (!isAgentKind(agent) || prefs?.hidden[key]) continue
        const threadId = key.slice(split + 1)
        const view = state.sessions[sessionKey(targetId, agent)]?.state.threads[threadId]
        if (view?.subagent || view?.status === 'running') continue
        if (!isViewingChat({ targetId, agent, threadId })) keys.add(key)
      }
      for (const entry of terminals.entries[targetId] ?? []) {
        const status = terminals.status[targetId]?.[entry.termId]
        if (!status) continue
        const key = pendingTerminalOrderKey(entry, terminals.bindings[targetId] ?? {})
        const activity = terminalThreadStatus(status, terminals.seen[targetId]?.[entry.termId])
        if (activity === 'running' || status.state === 'done') keys.delete(key)
        if (!activity || activity === 'running' || status.repeat || prefs?.hidden[key]) continue
        const id = JSON.stringify([targetId, entry.termId, key, activity, status.kind])
        if (isViewingTerminal(targetId, entry.termId) || seen.has(id)) nextSeen.add(id)
        else keys.add(key)
      }
      for (const item of attention[targetId] ?? []) {
        if (!item.approvals && !item.questions && !item.failed) continue
        const { agent } = item
        const threadId = mainThread(state, { targetId, agent, threadId: item.threadId })
        const key = threadKey(agent, threadId)
        if (prefs?.hidden[key]) continue
        const id = JSON.stringify([targetId, agent, item.threadId, item.at, item.approvals, item.questions, item.failedAt])
        if (isViewingChat({ targetId, agent, threadId }) || seen.has(id)) nextSeen.add(id)
        else keys.add(key)
      }
      count += keys.size
    }
    seen = nextSeen
    return count
  }
}

// 仅在工作区重新可见时补记后台收到的结果。计算角标或切换开关不能改写手动未读。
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

export function startChatBadge(): (() => void) | undefined {
  const send = window.qn?.setChatBadge
  if (!send) return
  const count = createBadgeCounter()
  let last = -1
  let expanded = isTerminalDockExpanded()
  let disposed = false
  let queued = false
  const sync = () => {
    if (queued || disposed) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (disposed) return
      const total = count()
      const value = useChatBadgePreference.getState().enabled ? total : 0
      if (last === value) return
      last = value
      send(value, value && window.qn.platform === 'win32' ? badgeOverlay(value) : undefined)
    })
  }
  const reveal = () => {
    readVisibleResults()
    sync()
  }
  const off = [
    useChatBadgePreference.subscribe(sync), threadAttention.subscribe(sync), useThreadPrefs.subscribe(sync),
    useTargets.subscribe((s, p) => { if (s.states !== p.states) sync() }),
    useAgentTerminals.subscribe((s, p) => {
      if (s.status !== p.status || s.seen !== p.seen || s.entries !== p.entries || s.bindings !== p.bindings) sync()
    }),
    useSettingsDialog.subscribe((s, p) => { if (s.open !== p.open) reveal() }),
    useDock.subscribe((s, p) => { if (s.view !== p.view) reveal() }),
    useTerminalDock.subscribe(() => {
      const wasExpanded = expanded
      expanded = isTerminalDockExpanded()
      if (wasExpanded && !expanded) reveal()
      else sync()
    }),
    useBrowserPreview.subscribe((s, p) => { if (s.request !== p.request) reveal() }),
    useCodex.subscribe((s, p) => {
      if (s.currentTargetId !== p.currentTargetId || s.currentThreadId !== p.currentThreadId || s.currentAgent !== p.currentAgent ||
        s.sideChats !== p.sideChats || s.activeSides !== p.activeSides || s.openingThread !== p.openingThread) sync()
    }),
    // 复用会话状态，只在轮次边界刷新，避免按流式正文逐字计数。
    on('codex.recv', ({ msg }) => {
      const method = (msg as { method?: string }).method
      if (method === 'turn/started' || method === 'turn/completed' || method === 'turn/aborted') sync()
    }),
  ]
  window.addEventListener('focus', reveal)
  document.addEventListener('visibilitychange', reveal)
  sync()
  return () => {
    disposed = true
    for (const stop of off) stop()
    window.removeEventListener('focus', reveal)
    document.removeEventListener('visibilitychange', reveal)
    if (last > 0) send(0)
  }
}
