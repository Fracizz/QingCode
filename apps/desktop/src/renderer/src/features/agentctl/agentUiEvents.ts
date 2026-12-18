// 桌面全局监听对话状态，以及 Agent 经 qn notify / qn open 发来的提醒与打开文件请求。
import type { UiNotifyEvt, UiOpenEvt } from '@qn/protocol'
import { createChatNotifications, t } from '@qn/codex-client'
import { on } from '../../lib/backend'
import { useSettings } from '../settings/settingsStore'
import { onServerEvt } from '../workspace/serverCall'
import { openFile } from '../workspace/openers'

let installed = false

export function installAgentUiEvents(): void {
  if (installed) return
  installed = true
  const notifications = createChatNotifications()
  const show = (body: string | null) => {
    if (body && useSettings.getState().settings.general.chatNotifications) window.qn.showChatNotification(body)
  }
  on('codex.recv', (event) => show(notifications.agentEvent('', event)))
  onServerEvt('term.activity', (targetId, event) => show(notifications.terminalEvent('', targetId, event)))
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
