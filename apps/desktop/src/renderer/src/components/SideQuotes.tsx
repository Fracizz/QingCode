import { ChevronDown, Quote, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import { annotationExcerpt, type Annotation } from '../lib/annotations'
import { isReply, ReplyDraft } from './ReplyDraft'
import { IconButton } from './ui'

/** 侧聊输入框内的待发引用，普通侧聊和 Claude 终端侧聊共用。 */
export function SideQuotes({ annotations, disabled = false, onEdit, onRemove }: {
  annotations: readonly Annotation[]
  disabled?: boolean
  onEdit: (id: string, quote: string) => void
  onRemove: (id: string) => void
}) {
  if (!annotations.length) return null
  return (
    <ul aria-label={t('引用上下文')} className="qn-scroll max-h-[min(8rem,22cqh)] space-y-1.5 overflow-y-auto px-3 pt-3">
      {annotations.map((annotation) => isReply(annotation) ? (
        <li key={annotation.id}><ReplyDraft annotation={annotation} disabled={disabled} className="bg-qn-panel" onRemove={() => onRemove(annotation.id)} /></li>
      ) : (
        <SideQuote key={annotation.id} annotation={annotation} disabled={disabled}
          onEdit={(quote) => onEdit(annotation.id, quote)} onRemove={() => onRemove(annotation.id)} />
      ))}
    </ul>
  )
}

function SideQuote({ annotation, disabled, onEdit, onRemove }: {
  annotation: Annotation
  disabled: boolean
  onEdit: (quote: string) => void
  onRemove: () => void
}) {
  const excerpt = annotationExcerpt(annotation) || t('空引用')
  return (
    <li className="relative rounded-lg bg-qn-panel">
      <details className="qn-details group">
        <summary className="group/disclosure flex list-none items-center gap-2 rounded-lg py-2 pl-2.5 pr-9 text-ui-sm text-qn-muted focus-visible:outline-2 focus-visible:outline-qn-outline-hover [&::-webkit-details-marker]:hidden">
          <Quote size={13} className="shrink-0" aria-hidden />
          <span className="shrink-0 font-medium text-qn-text">{t('引用')}</span>
          <span className="flex-1 truncate">{excerpt}</span>
          <ChevronDown size={13} className="ml-auto shrink-0 transition-transform group-open:rotate-180 group-hover/disclosure:text-qn-text" aria-hidden />
        </summary>
        <div className="border-t border-qn-border p-2">
          <textarea
            aria-label={t('编辑引用文字')}
            className="qn-input qn-scroll block max-h-24 min-h-10 resize-none bg-qn-panel [field-sizing:content]"
            value={annotation.quote}
            disabled={disabled}
            onChange={(event) => onEdit(event.target.value)}
          />
          {annotation.comment && <p className="mt-1.5 whitespace-pre-wrap text-ui text-qn-muted [overflow-wrap:anywhere]">{annotation.comment}</p>}
        </div>
      </details>
      <IconButton label={t('移除引用 {excerpt}', { excerpt })} size="sm" tooltip={false} className="absolute top-1 right-1" disabled={disabled} onClick={onRemove}>
        <X size={13} />
      </IconButton>
    </li>
  )
}
