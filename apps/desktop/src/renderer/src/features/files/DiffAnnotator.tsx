import { useMemo, useRef, useState, type ReactNode } from 'react'
import { ContextMenu } from 'radix-ui'
import { MessageSquarePlus } from 'lucide-react'
import { diffTextSelectionQuote, t, type DiffSide } from '@qn/codex-client'
import { ContextMenuContent, ContextMenuItem } from '../../components/primitives'
import { Modal } from '../../components/ui'
import { parseUnifiedDiff } from './diffModel'

export type BeginAnnotation = (quote: string) => ((comment: string) => boolean) | null

function selectedDiffText(container: HTMLElement) {
  const selection = container.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null
  const range = selection.getRangeAt(0)
  if (!container.contains(range.commonAncestorContainer)) return null

  const ancestor = range.commonAncestorContainer
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement
  // 并排时从哪一栏开始划选，就只引用那一栏。
  const anchor = selection.anchorNode
  const column = (anchor instanceof Element ? anchor : anchor?.parentElement)?.closest<HTMLElement>('[data-side]')?.dataset.side
  const side: DiffSide | undefined = column ? column === 'left' ? 'old' : 'new' : undefined
  const line = element?.closest<HTMLElement>('[data-diff-line]')
  if (line) {
    const index = Number(line.dataset.diffLine)
    return { start: index, end: index, text: range.toString(), side }
  }

  // 只提取源码 span，避免把跨行选区中的两列行号带入引用。
  const lines = Array.from(range.cloneContents().querySelectorAll<HTMLElement>('[data-diff-line]'))
    .filter((item) => item.textContent && (item.closest<HTMLElement>('[data-side]')?.dataset.side ?? column) === column)
  const first = lines[0]
  const last = lines.at(-1)
  if (!first || !last) return null
  return {
    start: Number(first.dataset.diffLine),
    end: Number(last.dataset.diffLine),
    text: lines.map((item) => item.textContent).join('\n'),
    side,
  }
}

/** 给差异内容加上右键批注。children 里的每一行要用 data-diff-line 标出它在 diff 中的序号。 */
export function DiffAnnotator({ diff, referencePath, numbered, beginAnnotation, className, children }: {
  diff: string
  referencePath?: string
  numbered: boolean
  beginAnnotation?: BeginAnnotation
  className?: string
  children: ReactNode
}) {
  const rows = useMemo(() => parseUnifiedDiff(diff), [diff])
  const [menuQuote, setMenuQuote] = useState('')
  const [annotation, setAnnotation] = useState<{ quote: string; submit: (comment: string) => boolean } | null>(null)
  const [comment, setComment] = useState('')
  const [annotationError, setAnnotationError] = useState('')
  const diffPane = useRef<HTMLDivElement>(null)
  const commentInput = useRef<HTMLTextAreaElement>(null)
  const canAnnotate = !!beginAnnotation && !!referencePath
  const startAnnotation = (quote: string) => {
    const submit = beginAnnotation?.(quote)
    if (!submit) return setAnnotationError(t('请先打开当前项目的对话'))
    setAnnotationError('')
    setComment('')
    setAnnotation({ quote, submit })
  }
  return <>
    {annotationError && !annotation && <p role="status" className="shrink-0 px-3 py-1 text-ui-xs text-qn-warn">{annotationError}</p>}
    <ContextMenu.Root onOpenChange={(open) => { if (!open) setMenuQuote('') }}>
      <ContextMenu.Trigger asChild disabled={!canAnnotate}>
        <div
          ref={diffPane}
          tabIndex={canAnnotate ? 0 : undefined}
          onContextMenuCapture={(event) => {
            if (!canAnnotate) return
            const selection = selectedDiffText(event.currentTarget)
            const quote = selection
              ? diffTextSelectionQuote(referencePath, rows.slice(selection.start, selection.end + 1), selection.text, numbered, selection.side) : ''
            setMenuQuote(quote)
            if (!quote) event.preventDefault()
          }}
          className={className}
        >
          {children}
        </div>
      </ContextMenu.Trigger>
      <ContextMenuContent aria-label={t('差异操作')} onCloseAutoFocus={(event) => { if (annotation) event.preventDefault() }}>
        <ContextMenuItem icon={<MessageSquarePlus size={14} />} disabled={!menuQuote} onSelect={() => startAnnotation(menuQuote)}>
          {t('添加批注')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu.Root>
    {annotation && <Modal title={t('差异批注')} onClose={() => setAnnotation(null)}
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        commentInput.current?.focus()
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        diffPane.current?.focus({ preventScroll: true })
      }}>
      <form onSubmit={(event) => {
        event.preventDefault()
        if (!comment.trim()) return
        if (!annotation.submit(comment.trim())) return setAnnotationError(t('对话已切换，请返回原对话后添加批注'))
        setAnnotation(null)
      }}>
        <pre className="qn-scroll max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-code p-2 text-ui-sm">{annotation.quote}</pre>
        <textarea ref={commentInput} rows={3} className="qn-input mt-2 w-full" aria-label={t('批注内容')} value={comment}
          onChange={(event) => setComment(event.target.value)} />
        {annotationError && <p role="alert" className="mt-2 text-ui-sm text-qn-warn">{annotationError}</p>}
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" onClick={() => setAnnotation(null)}>{t('取消')}</button>
          <button type="submit" className="qn-button" disabled={!comment.trim()}>{t('添加到对话草稿')}</button>
        </div>
      </form>
    </Modal>}
  </>
}
