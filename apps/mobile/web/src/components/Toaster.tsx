import { agentReminder, describeMissingThread, errorDisplayText, t, translateMessage } from '@qn/codex-client'
import { Copy, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { copyWithFeedback } from '../clipboard'
import { callDevice } from '../client'
import { getWindowNativePort } from '../native'
import { notificationsEnabled, onServerEvt, useApp } from '../store'
import { dismissToast, toast, useToasts } from '../toast'

/**
 * 全局悬浮提示：固定在顶部安全区下方，按时自动关闭，点关闭按钮可提前关掉。
 * 同时接管 store 里的 notice / error 的展示，各页面不再各自内嵌提示条。
 */
export function Toaster() {
  const items = useToasts((s) => s.items)
  const host = useToasts((s) => s.host)
  const notice = useApp((s) => s.notice)
  const error = useApp((s) => s.error)
  const foreground = useApp((s) => s.foregroundSince !== null)
  const [reminders, setReminders] = useState<Array<{ title: string; body: string }>>([])
  const reminder = foreground ? reminders[0] : undefined

  useEffect(() => onServerEvt((desktopId, _targetId, name, payload) => {
    const state = useApp.getState()
    if (name !== 'ui.notify' || !state.eventsConnected || state.activeId !== desktopId) return
    const message = agentReminder(payload)
    if (!message) return
    // 仅内存保留最近的提醒，避免切后台时普通提示已经超时，或多条连发相互覆盖。
    setReminders((items) => [...items.slice(-31), message])
    if (state.foregroundSince === null && notificationsEnabled('reminder')) {
      void callDevice('notifications.show', { body: message.notification, category: 'reminder' }).catch(() => undefined)
    }
  }), [])

  useEffect(() => {
    if (foreground && (getWindowNativePort()?.notificationVersion?.() ?? 0) >= 3) {
      void callDevice('notifications.cancel', { category: 'reminder' }).catch(() => undefined)
    }
  }, [foreground])

  useEffect(() => {
    if (!notice) return
    toast(notice, { tone: 'warn' })
    useApp.getState().clearNotice()
  }, [notice])

  const missingThread = useApp((s) => s.missingThread)

  // 打不开的对话重试也无效，提示不自动关闭，直接给出归档。
  useEffect(() => {
    if (!missingThread) return
    const { archiveMissingThread, clearMissingThread } = useApp.getState()
    toast(describeMissingThread(missingThread.agent, missingThread.title), {
      tone: 'error', duration: 0, key: 'missing-thread', actionLabel: t('归档'),
      onAction: () => void archiveMissingThread(missingThread),
    })
    clearMissingThread()
  }, [missingThread])

  // error 还被目标页等用来判断"读取失败"，这里只负责弹出，不清空状态。
  useEffect(() => {
    if (error) toast(error, { tone: 'error' })
  }, [error])

  if (!items.length && !reminder) return null
  const feedback = (
    <div className="qn-toaster">
      {reminder && (
        <div className="qn-toast" role="status">
          <div className="min-w-0 flex-1 max-h-[35dvh] overflow-y-auto whitespace-pre-wrap break-words">
            <strong>{t('Agent 提醒')}{reminder.title && ` · ${reminder.title}`}</strong>
            <div>{reminder.body}</div>
          </div>
          <button type="button" className="qn-note-close" aria-label={t('关闭提示')}
            onClick={() => setReminders((items) => items.slice(1))}>
            <X size={15} />
          </button>
        </div>
      )}
      {items.map((item) => (
        <div key={item.id} className="qn-toast" data-tone={item.tone} role={item.tone === 'error' ? 'alert' : 'status'}>
          {/* 提示可能来自电脑端、daemon 或原生层，统一在展示时翻译。 */}
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{errorDisplayText(item.message)}</span>
          {/* 复制失败的提示自身不再提供复制。 */}
          {item.tone === 'error' && !item.actionLabel && item.key !== 'clipboard' && (
            <button type="button" className="qn-note-action" aria-label={t('复制原始错误')}
              onClick={(event) => void copyWithFeedback(item.message, { from: event.currentTarget })}>
              <Copy size={14} aria-hidden />
            </button>
          )}
          {item.actionLabel && item.onAction && (
            <button type="button" className="qn-note-action" onClick={() => { item.onAction?.(); dismissToast(item.id) }}>
              {translateMessage(item.actionLabel)}
            </button>
          )}
          <button type="button" className="qn-note-close" aria-label={t('关闭提示')} onClick={() => dismissToast(item.id)}>
            <X size={15} />
          </button>
        </div>
      ))}
    </div>
  )
  return host ? createPortal(feedback, host) : feedback
}
