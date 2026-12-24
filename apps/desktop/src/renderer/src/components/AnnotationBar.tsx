import { useId, useState } from 'react'
import { ChevronDown, MessageSquareText, Quote, X } from 'lucide-react'
import { t } from '@qn/codex-client'
import { annotationLabel, type Annotation } from '../lib/annotations'
import { Collapse } from './Collapse'
import { isReply, ReplyDraft } from './ReplyDraft'
import { IconButton } from './ui'

export function AnnotationBar({
  annotations: pending,
  onRemove,
  contentWidthClassName,
}: {
  annotations: Annotation[]
  onRemove: (id: string) => void
  contentWidthClassName: string
}) {
  const [open, setOpen] = useState(false)
  const listId = useId()
  if (pending.length === 0) return null
  const annotations = pending.filter((item) => !isReply(item))

  return (
    <div className="shrink-0 space-y-1 px-6 pt-1">
      {pending.filter(isReply).map((item) => <ReplyDraft key={item.id} annotation={item} onRemove={() => onRemove(item.id)}
        className={`mx-auto bg-qn-card shadow-(--qn-card-shadow) ${contentWidthClassName}`} />)}
      {annotations.length > 0 && <div className={`mx-auto rounded-lg bg-qn-card text-ui-sm shadow-(--qn-card-shadow) ${contentWidthClassName}`}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          className="group/disclosure flex min-h-8 w-full items-center justify-between gap-2 rounded-lg px-3 py-1 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-qn-outline-hover"
          onClick={() => setOpen((value) => !value)}
        >
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="inline-flex items-center gap-1 font-medium text-qn-text">
              <MessageSquareText size={14} className="shrink-0 text-qn-muted" aria-hidden />
              {annotationLabel(annotations.length)}
            </span>
            <span className="text-ui-xs text-qn-muted">{t('随下一条消息发送')}</span>
          </span>
          <ChevronDown size={14} className="shrink-0 transition-transform text-qn-muted group-hover/disclosure:text-qn-text group-aria-expanded/disclosure:rotate-180" aria-hidden />
        </button>
        <Collapse id={listId} open={open}>
          <ul className="qn-scroll max-h-40 space-y-2 overflow-y-auto overscroll-contain px-3 pt-1 pb-2">
            {annotations.map((annotation) => (
              <li key={annotation.id}>
                <figure className="qn-sent-source relative pr-8">
                  <figcaption className="qn-sent-label text-ui-xs"><Quote size={12} aria-hidden />{t('引用原文')}</figcaption>
                  <blockquote className="qn-sent-quote whitespace-pre-wrap">{annotation.quote}</blockquote>
                  <IconButton label={t('删除注释')} size="sm" className="absolute top-1 right-1" danger onClick={() => onRemove(annotation.id)}>
                    <X size={13} aria-hidden />
                  </IconButton>
                </figure>
                {annotation.comment && (
                  <div className="qn-sent-comment">
                    <div className="qn-sent-label text-ui-xs">{t('评论')}</div>
                    <p className="qn-sent-response whitespace-pre-wrap text-qn-text">{annotation.comment}</p>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Collapse>
      </div>}
    </div>
  )
}
