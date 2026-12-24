import { describeMissingThread, errorDisplayText, t, translateMessage } from '@qn/codex-client'
import { Copy, X } from 'lucide-react'
import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { copyWithFeedback } from '../clipboard'
import { useApp } from '../store'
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

  if (!items.length) return null
  const feedback = (
    <div className="qn-toaster">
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
