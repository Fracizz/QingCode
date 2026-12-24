import { useCallback, useRef, type RefObject } from 'react'
import { Reply, X } from 'lucide-react'
import { quoteView, replyQuote, t } from '@qn/codex-client'
import { annotationExcerpt, type Annotation } from '../lib/annotations'
import { cn } from '../lib/cn'
import { IconButton } from './ui'

export const isReply = ({ quote }: Pick<Annotation, 'quote'>) => quoteView(quote).reply

/** 主聊、侧聊和终端聊天共用：把整条回复加入草稿并聚焦输入框。 */
export function useReply(add: (quote: string, comment: string) => void, input: RefObject<HTMLTextAreaElement | null>, enabled: boolean) {
  // 消息行按引用比较，回调保持不变，避免每次输入都重渲染整段对话。
  const latest = useRef(add)
  latest.current = add
  const reply = useCallback((text: string) => {
    latest.current(replyQuote(text), '')
    requestAnimationFrame(() => input.current?.focus())
  }, [input])
  return enabled ? reply : undefined
}

/** 待发的回复，单独一行显示，不计入注释数量。 */
export function ReplyDraft({ annotation, disabled, className, onRemove }: {
  annotation: Annotation
  disabled?: boolean
  className?: string
  onRemove: () => void
}) {
  const { label, text } = quoteView(annotation.quote)
  return (
    <div className={cn('flex min-h-8 items-center gap-2 rounded-lg py-1 pr-1 pl-3 text-ui-sm text-qn-muted', className)}>
      <Reply size={14} className="shrink-0" aria-hidden />
      <span className="shrink-0 font-medium text-qn-text">{label}</span>
      <span className="min-w-0 flex-1 truncate">{annotationExcerpt({ ...annotation, quote: text })}</span>
      <IconButton label={t('取消回复')} size="sm" disabled={disabled} onClick={onRemove}><X size={13} aria-hidden /></IconButton>
    </div>
  )
}
