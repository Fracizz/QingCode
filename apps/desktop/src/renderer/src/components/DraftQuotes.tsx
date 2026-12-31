import { ChevronDown, Quote, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import { annotationExcerpt, type Annotation, type AnnotationEdit } from '../lib/annotations'
import { isReply, ReplyDraft } from './ReplyDraft'
import { IconButton } from './ui'

/** Quotes waiting inside the composer, shared by the main chat, side chats and Claude terminal chat. */
export function DraftQuotes({ annotations, disabled = false, onEdit, onRemove }: {
  annotations: readonly Annotation[]
  disabled?: boolean
  onEdit: (id: string, change: AnnotationEdit) => void
  onRemove: (id: string) => void
}) {
  if (!annotations.length) return null
  return (
    <ul aria-label={t('引用上下文')} className="qn-scroll max-h-[min(8rem,22cqh)] space-y-1.5 overflow-y-auto px-3 pt-3">
      {annotations.map((annotation) => isReply(annotation) ? (
        <li key={annotation.id}><ReplyDraft annotation={annotation} disabled={disabled} className="bg-qn-panel" onRemove={() => onRemove(annotation.id)} /></li>
      ) : (
        <DraftQuote key={annotation.id} annotation={annotation} disabled={disabled}
          onEdit={(change) => onEdit(annotation.id, change)} onRemove={() => onRemove(annotation.id)} />
      ))}
    </ul>
  )
}

function DraftQuote({ annotation, disabled, onEdit, onRemove }: {
  annotation: Annotation
  disabled: boolean
  onEdit: (change: AnnotationEdit) => void
  onRemove: () => void
}) {
  const excerpt = annotationExcerpt(annotation) || t('空引用')
  return (
    <li className="relative rounded-lg bg-qn-panel">
      <details className="qn-details group">
        <summary className="group/disclosure flex list-none items-center gap-2 rounded-lg py-2 pl-2.5 pr-9 text-ui-sm text-qn-muted focus-visible:outline-2 focus-visible:outline-qn-outline-hover [&::-webkit-details-marker]:hidden">
          <Quote size={14} className="shrink-0" aria-hidden />
          <span className="shrink-0 font-medium text-qn-text">{t('引用')}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate">{excerpt}</span>
            {annotation.comment && <span className="block truncate text-qn-text group-open:hidden">{annotation.comment}</span>}
          </span>
          <ChevronDown size={14} className="ml-auto shrink-0 transition-transform group-open:rotate-180 group-hover/disclosure:text-qn-text" aria-hidden />
        </summary>
        <div className="space-y-1.5 border-t border-qn-border p-2">
          <textarea
            aria-label={t('编辑引用文字')}
            className="qn-input qn-scroll block max-h-24 min-h-10 resize-none bg-qn-panel [field-sizing:content]"
            value={annotation.quote}
            disabled={disabled}
            onChange={(event) => onEdit({ quote: event.target.value })}
          />
          <textarea
            aria-label={t('编辑批注')}
            placeholder={t('添加批注（可选）…')}
            className="qn-input qn-scroll block max-h-24 min-h-10 resize-none bg-qn-panel [field-sizing:content]"
            value={annotation.comment}
            disabled={disabled}
            onChange={(event) => onEdit({ comment: event.target.value })}
          />
        </div>
      </details>
      <IconButton label={t('移除引用 {excerpt}', { excerpt })} size="sm" tooltip={false} className="absolute top-1 right-1" disabled={disabled} onClick={onRemove}>
        <X size={14} />
      </IconButton>
    </li>
  )
}
