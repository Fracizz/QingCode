import { useEffect, useMemo, useState } from 'react'
import { Columns2, FileText, MessageSquarePlus, Rows3 } from 'lucide-react'
import { t, translateMessage } from '@qn/codex-client'
import { PatchView } from '../../components/PatchView'
import { ErrorNote, Spinner, EmptyState } from '../../components/ui'
import { cn } from '../../lib/cn'
import { DiffAnnotator, type BeginAnnotation } from './DiffAnnotator'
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
  beginAnnotation?: BeginAnnotation
  className?: string
}

/** 差异正文的字体和行高跟随编辑器设置。 */
export const DIFF_TEXT_CLASS = 'bg-qn-code font-[family-name:var(--qn-editor-font-family,var(--font-mono))] text-[length:var(--qn-editor-font-size,13px)] leading-[1.6]'

/** 批注时要能选到任意一行，比对话里多显示一些再折叠。 */
const DIFF_ROWS = 2_000

/** 批注、旧 server / 非仓库、数据加载失败时用统一 diff 文本渲染。 */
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
  numbered,
}: Pick<Props, 'diff' | 'status' | 'path' | 'error' | 'errorCode' | 'onRetry' | 'onOpenFile' | 'referencePath' | 'beginAnnotation'> & { numbered: boolean }) {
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
  return (
    <DiffAnnotator diff={diff} referencePath={referencePath} numbered={numbered} beginAnnotation={beginAnnotation}
      className={cn('qn-scroll min-h-0 flex-1 overflow-auto', DIFF_TEXT_CLASS)}>
      {diff.trim() ? <PatchView diff={diff} path={path} numbered={numbered} limit={DIFF_ROWS} />
        : <EmptyState>{t('没有改动 · {path}', { path })}</EmptyState>}
    </DiffAnnotator>
  )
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
 * 非仓库等错误仍用统一 diff 文本。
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
  annotationScopeKey,
  className,
}: Props) {
  const [layout, setLayout] = useState<'side' | 'unified' | 'annotate'>('side')
  const [mergeError, setMergeError] = useState<string | null>(null)
  const mergeKey = `${targetId}\u0000${cwd ?? ''}\u0000${path}\u0000${mode}\u0000${commit ?? ''}\u0000${diff}`
  useEffect(() => setMergeError(null), [mergeKey])

  const canMerge = !!cwd && status === 'ready'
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
          numbered={errorCode !== 'not_repo' && errorCode !== 'git_missing'}
        />
      )}
    </div>
  )
}
