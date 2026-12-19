// 桌面全局监听对话状态，以及 Agent 经 qn notify / qn open 发来的提醒与打开文件请求。
import type { TermActivityEvt, UiNotifyEvt, UiOpenEvt } from '@qn/protocol'
import { createChatNotifications, t, threadIdFrom } from '@qn/codex-client'
import { on } from '../../lib/backend'
import { chatTitle } from '../../store/chatTitle'
import { useCodex } from '../../store/codex'
import { useSettings } from '../settings/settingsStore'
import { agentTerminalTitle } from '../terminal/agentTerminals'
import { onServerEvt } from '../workspace/serverCall'
import { openFile } from '../workspace/openers'

let installed = false

const TITLE_LENGTH = 60

/** 标题可能取自首条消息，压成一行并截断，避免撑满通知。 */
function notificationTitle(title: string | null | undefined): string | undefined {
  const chars = Array.from(title?.replace(/\s+/g, ' ').trim() ?? '')
  if (!chars.length) return undefined
  return chars.length > TITLE_LENGTH ? `${chars.slice(0, TITLE_LENGTH).join('')}…` : chars.join('')
}

export function installAgentUiEvents(): void {
  if (installed) return
  installed = true
  const notifications = createChatNotifications()
  const show = (body: string | null, title: () => string | null | undefined) => {
    if (!body || !useSettings.getState().settings.general.chatNotifications) return
    window.qn.showChatNotification(body, notificationTitle(title()))
  }
  on('codex.recv', (event) => show(notifications.agentEvent('', event), () => {
    const { params } = event.msg as { params: Record<string, unknown> }
    return chatTitle(useCodex.getState(), {
      targetId: event.targetId, agent: event.agent ?? 'codex', threadId: threadIdFrom(params),
    })
  }))
  onServerEvt<TermActivityEvt>('term.activity', (targetId, event) =>
    show(notifications.terminalEvent('', targetId, event), () => agentTerminalTitle(targetId, event.termId)))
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
