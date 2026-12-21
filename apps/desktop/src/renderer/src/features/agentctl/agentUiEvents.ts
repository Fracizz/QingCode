// 桌面全局监听对话状态，以及 Agent 经 qn notify / qn open 发来的提醒与打开文件请求。
import type { TermActivityEvt, UiNotifyEvt, UiOpenEvt } from '@qn/protocol'
import { createChatNotifications, t, threadIdFrom } from '@qn/codex-client'
import { on } from '../../lib/backend'
import { chatTitle } from '../../store/chatTitle'
import { useCodex } from '../../store/codex'
import { useSettings } from '../settings/settingsStore'
import { agentTerminalTitle, useAgentTerminals } from '../terminal/agentTerminals'
import { onServerEvt } from '../workspace/serverCall'
import { openFile } from '../workspace/openers'
import { openNotification, terminalLink, type NotificationLink } from './openNotification'
import { isChatResultInSidebar, isTerminalResultInSidebar, isViewingChat, isViewingTerminal } from './viewingConversation'

let installed = false

const TITLE_LENGTH = 60

/** 标题可能取自首条消息，压成一行并截断，避免撑满通知。 */
function notificationTitle(title: string | null | undefined): string | undefined {
  const chars = Array.from(title?.replace(/\s+/g, ' ').trim() ?? '')
  if (!chars.length) return undefined
  return chars.length > TITLE_LENGTH ? `${chars.slice(0, TITLE_LENGTH).join('')}…` : chars.join('')
}

function isCompletedTurn(msg: unknown): boolean {
  const { method, params } = msg as { method?: string; params?: { turn?: { status?: unknown } } }
  return method === 'turn/completed' && params?.turn?.status === 'completed'
}

export function installAgentUiEvents(): void {
  if (installed) return
  installed = true
  const notifications = createChatNotifications()
  const show = (body: string | null, title: () => string | null | undefined, link: () => NotificationLink) => {
    if (!body || !useSettings.getState().settings.general.chatNotifications) return
    window.qn.showChatNotification(body, notificationTitle(title()), JSON.stringify(link()))
  }
  window.qn?.onChatNotificationClick?.(openNotification)
  on('codex.recv', (event) => {
    const address = () => ({
      targetId: event.targetId, agent: event.agent ?? 'codex' as const,
      threadId: threadIdFrom((event.msg as { params: Record<string, unknown> }).params),
    })
    const body = notifications.agentEvent('', event)
    // 完成时正看着对话，或侧栏已标出新结果，就不必再弹通知；出错、审批和提问需要处理，照常提醒。
    if (body && isCompletedTurn(event.msg) && (isViewingChat(address()) || isChatResultInSidebar(address()))) return
    show(body, () => chatTitle(useCodex.getState(), address()), address)
  })
  // 终端列表给出的状态只作基准。本监听在 App 加载时注册，先于终端状态仓库的监听处理同一事件，不会被提前校准掉。
  useAgentTerminals.subscribe((next, previous) => {
    if (next.status === previous.status && next.entries === previous.entries) return
    for (const [targetId, statuses] of Object.entries(next.status)) {
      const entries = next.entries[targetId]
      if (statuses === previous.status[targetId] && entries === previous.entries[targetId]) continue
      notifications.syncTerminals('', targetId, Object.entries(statuses).map(([termId, status]) => {
        const entry = entries?.find((item) => item.termId === termId)
        return { termId, status, ...(entry ? { agent: { kind: entry.kind } } : {}) }
      }))
    }
  })
  onServerEvt<TermActivityEvt>('term.activity', (targetId, event) => {
    const body = notifications.terminalEvent('', targetId, event)
    if (body && event.status?.state === 'done' &&
      (isViewingTerminal(targetId, event.termId) || isTerminalResultInSidebar(targetId, event.termId))) return
    show(body, () => agentTerminalTitle(targetId, event.termId), () => terminalLink(targetId, event.termId))
  })
  onServerEvt<UiNotifyEvt>('ui.notify', (_targetId, evt) => {
    if (!evt || typeof evt.body !== 'string') return
    try {
      const notification = new Notification(evt.title || t('Agent 提醒'), { body: evt.body })
      notification.onclick = () => window.focus()
    } catch {
      // 系统禁用通知时静默：提醒只是辅助，不影响会话。
    }
  })
  onServerEvt<UiOpenEvt>('ui.open', (targetId, evt) => {
    if (!evt || typeof evt.path !== 'string' || !evt.path) return
    openFile({
      targetId,
      path: evt.path,
      ...(evt.line ? { line: evt.line } : {}),
      ...(evt.column ? { column: evt.column } : {}),
    })
  })
}
