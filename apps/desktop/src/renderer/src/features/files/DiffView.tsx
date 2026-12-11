import { useEffect, useMemo, useRef, useState } from 'react'
import { ContextMenu } from 'radix-ui'
import { Columns2, FileText, MessageSquarePlus, Rows3 } from 'lucide-react'
import { diffTextSelectionQuote, t, translateMessage } from '@qn/codex-client'
import { ContextMenuContent, ContextMenuItem } from '../../components/primitives'
import { ErrorNote, Modal, Spinner, EmptyState } from '../../components/ui'
import { cn } from '../../lib/cn'
import { parseUnifiedDiff } from './diffModel'
import { loadDiffSides, type DiffSides } from './diffSides'
import { MergeEditor } from './editor/MergeEditor'
import type { DiffMode, TabStatus } from './filesModel'
import { diffModeLabel } from './filesModel'

type Props = {
  diff: string
  status: TabStatus
  path: string
  targetId: string
  cwd?: string
  mode?: DiffMode
  commit?: string
  error?: string
  errorCode?: string
  notice?: string
  truncated?: boolean
  onRetry?: () => void
  onOpenFile?: () => void
  referencePath?: string
  annotationScopeKey?: string
  beginAnnotation?: (quote: string) => ((comment: string) => boolean) | null
  /** 批注提交按钮的文字与失败提示，默认面向对话草稿；派发审阅用来改成「加入批注清单」。 */
  annotationSubmitLabel?: string
  annotationErrorText?: string
  /** text 模式默认不在引用里带行号；内容来自完整 git diff 时可以打开。 */
  annotationLineNumbers?: boolean
  className?: string
}

const ROW_TONE: Record<string, string> = {
  add: 'bg-qn-ok/10 text-qn-ok',
  remove: 'bg-qn-danger/10 text-qn-danger',
  meta: 'text-qn-dim',
  context: 'text-qn-text/85',
}

function selectedDiffText(container: HTMLElement) {
  const selection = container.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null
  const range = selection.getRangeAt(0)
  if (!container.contains(range.commonAncestorContainer)) return null

  const ancestor = range.commonAncestorContainer
  const element = ancestor instanceof Element ? ancestor : ancestor.parentElement
  const line = element?.closest<HTMLElement>('[data-diff-line]')
  if (line) {
    const index = Number(line.dataset.diffLine)
    return { start: index, end: index, text: range.toString() }
  }

  // 只提取源码 span，避免把跨行选区中的两列行号带入引用。
  const lines = Array.from(range.cloneContents().querySelectorAll<HTMLElement>('[data-diff-line]'))
    .filter((item) => item.textContent)
  const first = lines[0]
  const last = lines.at(-1)
  if (!first || !last) return null
  return {
    start: Number(first.dataset.diffLine),
    end: Number(last.dataset.diffLine),
    text: lines.map((item) => item.textContent).join('\n'),
  }
}

/** text 模式、旧 server / 非仓库、数据加载失败时退回统一 diff 文本渲染。 */
function UnifiedDiffBody({
  diff,
  status,
  path,
  error,
  errorCode,
  onRetry,
  onOpenFile,
  referencePath,
  beginAnnotation,
  annotationSubmitLabel,
  annotationErrorText,
  numbered,
}: Pick<Props, 'diff' | 'status' | 'path' | 'error' | 'errorCode' | 'onRetry' | 'onOpenFile' | 'referencePath' | 'beginAnnotation'
  | 'annotationSubmitLabel' | 'annotationErrorText'> & { numbered: boolean }) {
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
    if (!submit) return setAnnotationError(annotationErrorText ?? t('请先打开当前项目的对话'))
    setAnnotationError('')
    setComment('')
    setAnnotation({ quote, submit })
  }
  const canOpenInstead = errorCode === 'not_repo' || errorCode === 'git_missing'
  if (status === 'loading') {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <Spinner label={t('读取差异…')} />
      </div>
    )
  }
  if (status === 'error') {
    return (
      <div className="min-h-0 flex-1 p-3">
        <ErrorNote message={error ?? t('读取差异失败')} onRetry={onRetry} />
        {canOpenInstead && onOpenFile && (
          <button
            type="button"
            onClick={onOpenFile}
            className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-qn-hover px-2.5 py-1 text-ui-sm text-qn-text hover:bg-qn-active"
          >
            <FileText size={13} />
            {t('打开文件')}
          </button>
        )}
      </div>
    )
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
            const quote = selection ? diffTextSelectionQuote(referencePath, rows.slice(selection.start, selection.end + 1), selection.text, numbered) : ''
            setMenuQuote(quote)
            if (!quote) event.preventDefault()
          }}
          className="qn-scroll min-h-0 flex-1 overflow-auto bg-qn-code font-[family-name:var(--qn-editor-font-family,var(--font-mono))] text-[length:var(--qn-editor-font-size,13px)] leading-[1.6]"
        >
          {rows.length === 0 ? (
            <EmptyState>{t('没有改动 · {path}', { path })}</EmptyState>
          ) : (
            <div className="min-w-max py-1">
              {rows.map((row, index) => (
                <div key={index} className={cn('flex min-h-5 px-1', ROW_TONE[row.kind])}>
                  <span className="w-11 shrink-0 select-none pr-2 text-right text-qn-muted">{row.oldLine}</span>
                  <span className="w-11 shrink-0 select-none border-r border-qn-border pr-2 text-right text-qn-muted">{row.newLine}</span>
                  <span data-diff-line={index} className="whitespace-pre pl-2 pr-4">{row.text || ' '}</span>
                </div>
              ))}
            </div>
          )}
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
        if (!annotation.submit(comment.trim())) return setAnnotationError(annotationErrorText ?? t('对话已切换，请返回原对话后添加批注'))
        setAnnotation(null)
      }}>
        <pre className="qn-scroll max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg bg-qn-code p-2 text-ui-sm">{annotation.quote}</pre>
        <textarea ref={commentInput} rows={3} className="qn-input mt-2 w-full" aria-label={t('批注内容')} value={comment}
          onChange={(event) => setComment(event.target.value)} />
        {annotationError && <p role="alert" className="mt-2 text-ui-sm text-qn-warn">{annotationError}</p>}
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" onClick={() => setAnnotation(null)}>{t('取消')}</button>
          <button type="submit" className="qn-button" disabled={!comment.trim()}>{annotationSubmitLabel ?? t('添加到对话草稿')}</button>
        </div>
      </form>
    </Modal>}
  </>
}

function MergeDiffBody({
  request,
  layout,
  onError,
}: {
  request: Parameters<typeof loadDiffSides>[0]
  layout: 'side' | 'unified'
  onError: (message: string) => void
}) {
  const [sides, setSides] = useState<DiffSides | null>(null)
  const key = `${request.targetId}\u0000${request.path}\u0000${request.mode}\u0000${request.commit ?? ''}\u0000${request.diff}`

  useEffect(() => {
    let alive = true
    setSides(null)
    void loadDiffSides(request).then(
      (result) => {
        if (alive) setSides(result)
      },
      (err: unknown) => {
        if (alive) onError(err instanceof Error ? translateMessage(err.message) : t('读取差异两侧失败'))
      },
    )
    return () => {
      alive = false
    }
    // key 覆盖目标/路径/模式/diff 变化；request 对象每次渲染都是新的。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  if (!sides) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <Spinner label={t('读取差异两侧…')} />
      </div>
    )
  }
  return (
    <>
      {layout === 'side' && (
        <div className="flex shrink-0 items-center gap-4 border-b border-qn-border px-3 py-1 text-ui-xs text-qn-muted">
          <span className="flex-1 truncate">{t('左 · {label}', { label: sides.oldLabel })}</span>
          <span className="flex-1 truncate">{t('右 · {label}', { label: sides.newLabel })}</span>
        </div>
      )}
      <MergeEditor
        original={sides.original}
        modified={sides.modified}
        path={request.path}
        layout={layout}
        className="min-h-0 flex-1"
      />
    </>
  )
}

/**
 * worktree / staged / commit 用 MergeView 对比两侧（并排 / unifiedMergeView 可切换）；
 * text 模式与非仓库等错误仍用统一 diff 文本。
 */
export function DiffView({
  diff,
  status,
  path,
  targetId,
  cwd,
  mode = 'worktree',
  commit,
  error,
  errorCode,
  notice,
  truncated,
  onRetry,
  onOpenFile,
  referencePath,
  beginAnnotation,
  annotationSubmitLabel,
  annotationErrorText,
  annotationLineNumbers,
  annotationScopeKey,
  className,
}: Props) {
  const [layout, setLayout] = useState<'side' | 'unified' | 'annotate'>('side')
  const [mergeError, setMergeError] = useState<string | null>(null)
  const mergeKey = `${targetId}\u0000${cwd ?? ''}\u0000${path}\u0000${mode}\u0000${commit ?? ''}\u0000${diff}`
  useEffect(() => setMergeError(null), [mergeKey])

  const canMerge = mode !== 'text' && !!cwd && status === 'ready'
  const request = useMemo(
    () => ({ targetId, path, cwd: cwd ?? '', mode, commit, diff, diffTruncated: truncated }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mergeKey, truncated],
  )

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', className)}>
      {notice && (
        <div className="shrink-0 border-b border-qn-border bg-qn-warn/10 px-3 py-1.5 text-ui-sm text-qn-warn">
          {notice}
        </div>
      )}
      {truncated && (
        <div className="shrink-0 border-b border-qn-border px-3 py-1 text-ui-sm text-qn-dim">{t('diff 内容已截断')}</div>
      )}
      {canMerge && (
        <div className="flex h-8 shrink-0 items-center gap-1 border-b border-qn-border px-2">
          <span className="min-w-0 flex-1 truncate text-ui-xs text-qn-dim">{t('{label} · 只读', { label: diffModeLabel(mode, commit) })}</span>
          <button
            type="button"
            onClick={() => setLayout('side')}
            className={cn(
              'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-ui-xs hover:bg-qn-hover',
              layout === 'side' ? 'bg-qn-active text-qn-text' : 'text-qn-muted',
            )}
          >
            <Columns2 size={12} /> {t('并排')}
          </button>
          <button
            type="button"
            onClick={() => setLayout('unified')}
            className={cn(
              'inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-ui-xs hover:bg-qn-hover',
              layout === 'unified' ? 'bg-qn-active text-qn-text' : 'text-qn-muted',
            )}
          >
            <Rows3 size={12} /> {t('统一')}
          </button>
          {beginAnnotation && /^@@ -\d/m.test(diff) && (
            <button type="button" onClick={() => setLayout('annotate')} aria-pressed={layout === 'annotate'}
              className="qn-button-subtle inline-flex items-center gap-1 px-2 py-0.5 text-ui-xs aria-pressed:bg-qn-active aria-pressed:text-qn-text">
              <MessageSquarePlus size={12} aria-hidden />{t('批注差异')}
            </button>
          )}
        </div>
      )}
      {mergeError && (
        <div className="shrink-0 border-b border-qn-border bg-qn-warn/10 px-3 py-1.5 text-ui-sm text-qn-warn">
          {t('{error} · 已退回 diff 文本', { error: translateMessage(mergeError) })}
        </div>
      )}
      {canMerge && !mergeError && layout !== 'annotate' ? (
        <MergeDiffBody key={mergeKey} request={request} layout={layout} onError={setMergeError} />
      ) : (
        <UnifiedDiffBody
          key={`${mergeKey}\u0000${annotationScopeKey ?? ''}`}
          diff={diff}
          status={status}
          path={path}
          error={error}
          errorCode={errorCode}
          onRetry={onRetry}
          onOpenFile={onOpenFile}
          referencePath={referencePath}
          beginAnnotation={beginAnnotation}
          annotationSubmitLabel={annotationSubmitLabel}
          annotationErrorText={annotationErrorText}
          numbered={annotationLineNumbers ?? (mode !== 'text' && errorCode !== 'not_repo' && errorCode !== 'git_missing')}
        />
      )}
    </div>
  )
}
