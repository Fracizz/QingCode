import { useState, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import { Check, CircleAlert, Copy, RotateCw, X } from 'lucide-react'
import { errorDisplayText, t } from '@qn/codex-client'
import { copyText } from '../lib/clipboard'
import { cn } from '../lib/cn'

export function FeedbackAction({ className, ...props }: ComponentPropsWithoutRef<'button'>) {
  return (
    <button
      type="button"
      className={cn(
        'inline-flex h-[1lh] min-w-5 shrink-0 items-center justify-center rounded-sm hover:bg-qn-hover focus-visible:outline-1 focus-visible:outline-qn-outline-hover',
        className,
      )}
      {...props}
    />
  )
}

// 仅收起当前提示，保留底层错误状态。内容变化或清空后允许再次显示。
export function useNoticeDismissal(message: string | null) {
  const [dismissed, setDismissed] = useState<string | null>(null)
  if (dismissed !== null && dismissed !== message) setDismissed(null)
  return { hidden: dismissed !== null && dismissed === message, dismiss: () => setDismissed(message), reveal: () => setDismissed(null) }
}

export function FeedbackClose({ onClose, label = t('关闭提示') }: { onClose: () => void; label?: string }) {
  return (
    <FeedbackAction onClick={onClose} aria-label={label}>
      <X size={14} aria-hidden="true" />
    </FeedbackAction>
  )
}

export function CopyErrorAction({ error }: { error: string }) {
  const [copied, setCopied] = useState<string | null>(null)
  const done = copied === error
  const label = done ? t('已复制') : t('复制原始错误')
  return (
    <FeedbackAction aria-label={label} data-qn-tip={label} onClick={async (event) => {
      if (!await copyText(error, event.currentTarget)) return
      setCopied(error)
      window.setTimeout(() => setCopied(null), 1500)
    }}>
      {done ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
    </FeedbackAction>
  )
}

export function FeedbackRow({
  message,
  icon,
  actions,
  onClose,
  closeLabel,
  dismissible = true,
  role = 'status',
  className,
}: {
  message: string | null
  icon?: ReactNode
  actions?: ReactNode
  onClose?: () => void
  closeLabel?: string
  dismissible?: boolean
  role?: 'alert' | 'status'
  className?: string
}) {
  const { hidden, dismiss } = useNoticeDismissal(message)
  if (!message || hidden) return null

  // 图标和按钮占一个正文行高，窄栏换行时仍与首行对齐。
  return (
    <div className={cn('flex min-w-0 items-start gap-2', className)}>
      {icon && (
        <span aria-hidden="true" className="inline-flex h-[1lh] shrink-0 items-center">
          {icon}
        </span>
      )}
      <span role={role} className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">{errorDisplayText(message)}</span>
      {actions}
      {dismissible && <FeedbackClose onClose={onClose ?? dismiss} label={closeLabel} />}
    </div>
  )
}

const errorNoteVariants = {
  default: 'rounded-lg bg-qn-inset px-3 py-2 text-ui leading-5',
  compact: 'rounded-lg px-2.5 py-1.5 text-ui-sm leading-4',
  inline: 'shrink-0 border-b border-qn-border px-3 py-2 text-ui-sm leading-5',
}

export function ErrorNote({
  message,
  onRetry,
  onClose,
  closeLabel,
  retryIcon,
  variant = 'default',
  className,
  actions,
  copyable,
}: {
  message: string | null
  /** 重试之外的下一步操作，排在重试之前。 */
  actions?: ReactNode
  /** 提供复制原始错误的按钮。 */
  copyable?: boolean
  onRetry?: () => void
  onClose?: () => void
  closeLabel?: string
  retryIcon?: boolean
  variant?: keyof typeof errorNoteVariants
  className?: string
}) {
  return (
    <FeedbackRow
      message={message}
      role="alert"
      icon={variant !== 'compact' && <CircleAlert size={15} />}
      className={cn('bg-qn-danger/10 text-qn-danger', errorNoteVariants[variant], className)}
      actions={(actions || onRetry || copyable) && (
        <>
          {copyable && message && <CopyErrorAction error={message} />}
          {actions}
          {onRetry && (
            <FeedbackAction
              onClick={onRetry}
              aria-label={t('重试')}
              className={retryIcon ? undefined : 'underline underline-offset-2'}
            >
              {retryIcon ? <RotateCw size={13} aria-hidden="true" /> : t('重试')}
            </FeedbackAction>
          )}
        </>
      )}
      onClose={onClose}
      closeLabel={closeLabel}
    />
  )
}
