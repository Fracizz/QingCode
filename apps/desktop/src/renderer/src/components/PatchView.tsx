import { memo, useEffect, useMemo, useState } from 'react'
import type { ThemedTokenWithVariants } from 'shiki/core'
import { changeKindLabel, t } from '@qn/codex-client'
import { relativePath, toWorkspaceRoot } from '../features/explorer/treeModel'
import { basename, dirname, langForPath } from '../features/files/fileLinks'
import { cn } from '../lib/cn'
import { shouldHighlight } from '../lib/highlight'
import { isHunkHeader, patchChunks, patchMarks, patchPairs, patchPieces, patchRows, patchText, type ChangedRange, type PatchRow } from '../lib/patchModel'
import { highlightTokens } from '../lib/shiki'
import { tokenStyle } from './CodeBlock'
import { Badge } from './ui'

export type PatchLayout = 'unified' | 'side'

/** 默认先显示的行数和每次追加的行数，避免生成文件一次渲染几万行。 */
export const PATCH_ROWS = 200
const MORE_ROWS = 1_000
/** 超过这个长度的行多半是压缩过的构建产物，一行就能着色出上万个片段，所在的 hunk 按纯文本显示。 */
const HIGHLIGHT_LINE_CHARS = 2_000

const ROW_TONE: Record<PatchRow['kind'], string> = {
  add: 'bg-qn-ok/10', remove: 'bg-qn-danger/10', context: '', meta: 'text-qn-dim',
}
const SIGN_TONE: Partial<Record<PatchRow['kind'], string>> = { add: 'text-qn-git-ok', remove: 'text-qn-git-danger' }
const LINE_NUMBER = 'w-11 shrink-0 select-none pr-2 text-right text-qn-muted'

type Tokens = ReadonlyMap<number, ThemedTokenWithVariants[]>

function usePatchTokens(diff: string, rows: readonly PatchRow[], lang: string | null): Tokens | undefined {
  const [result, setResult] = useState<{ diff: string; tokens: Tokens }>()
  useEffect(() => {
    if (!lang) return
    let alive = true
    const chunks = patchChunks(rows).filter((chunk) =>
      shouldHighlight(chunk.code, lang) && chunk.rows.every(({ text }) => text.length <= HIGHLIGHT_LINE_CHARS))
    void Promise.all(chunks.map(({ code }) => highlightTokens(code, lang))).then((results) => {
      if (!alive) return
      const tokens = new Map<number, ThemedTokenWithVariants[]>()
      chunks.forEach((chunk, index) => results[index]?.forEach((line, at) => {
        const row = chunk.rows[at]
        if (row) tokens.set(row.index, line)
      }))
      setResult({ diff, tokens })
    })
    return () => { alive = false }
  }, [diff, rows, lang])
  // 展开更多行时先沿用已有的着色，避免闪回纯文本。
  return result?.diff === diff ? result.tokens : undefined
}

const PatchCode = memo(function PatchCode({ row, tokens, mark }: { row: PatchRow; tokens?: ThemedTokenWithVariants[]; mark?: ChangedRange }) {
  const text = patchText(row)
  const sign = row.text.slice(0, row.text.length - text.length)
  if (!row.text) return ' '
  return <>
    {sign && SIGN_TONE[row.kind] ? <span className={SIGN_TONE[row.kind]}>{sign}</span> : sign}
    {patchPieces(text, tokens?.map(({ content }) => content), mark).map((piece, index) => {
      // 变化的词用正文颜色加重底色，保证在增删底色上仍看得清。
      if (piece.changed) return <span key={index} className={cn('rounded-xs text-qn-text', row.kind === 'add' ? 'bg-qn-ok/25' : 'bg-qn-danger/25')}>{piece.text}</span>
      const token = piece.token === undefined ? undefined : tokens![piece.token]
      return token ? <span key={index} className="qn-tk" style={tokenStyle(token)}>{piece.text}</span> : piece.text
    })}
  </>
})

type BodyProps = { rows: readonly PatchRow[]; tokens?: Tokens; marks: ReadonlyMap<number, ChangedRange>; numbered: boolean; wrap: boolean }

/** 没有真实行号时，hunk 头只用来隔开不相邻的片段。 */
function HunkGap({ first }: { first: boolean }) {
  return first ? null : <div className="my-1 border-t border-dashed border-qn-border" />
}

function UnifiedRows({ rows, tokens, marks, numbered, wrap }: BodyProps) {
  return <div className={cn('py-1', !wrap && 'min-w-max')}>
    {rows.map((row, index) => !numbered && isHunkHeader(row) ? <HunkGap key={row.index} first={index === 0} /> : (
      <div key={row.index} className={cn('flex min-h-5 px-1', ROW_TONE[row.kind])}>
        {numbered && <>
          <span className={LINE_NUMBER}>{row.oldLine || null}</span>
          <span className={cn(LINE_NUMBER, 'border-r border-qn-border')}>{row.newLine || null}</span>
        </>}
        <span data-diff-line={row.index} className={wrap ? 'min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere px-2' : 'whitespace-pre pl-2 pr-4'}>
          <PatchCode row={row} tokens={tokens?.get(row.index)} mark={marks.get(row.index)} />
        </span>
      </div>
    ))}
  </div>
}

function SideRows({ rows, tokens, marks, numbered }: BodyProps) {
  const pairs = useMemo(() => patchPairs(rows), [rows])
  return (
    // 从哪一栏开始划选，就只选中那一栏，复制出来的代码不会左右混在一起。
    <div className="py-1 [&[data-selecting=left]_[data-side=right]]:select-none [&[data-selecting=right]_[data-side=left]]:select-none"
      onMouseDown={(event) => {
        // 右键打开菜单时保留已有的选区。
        if (event.button !== 0) return
        const side = (event.target as Element).closest<HTMLElement>('[data-side]')?.dataset.side
        if (side) event.currentTarget.dataset.selecting = side
      }}>
      {pairs.map(({ left, right, meta }, index) => meta
        ? !numbered && isHunkHeader(meta) ? <HunkGap key={index} first={index === 0} />
          : <div key={index} className={cn('min-h-5 whitespace-pre-wrap wrap-anywhere px-3', ROW_TONE.meta)}>{meta.text}</div>
        : <div key={index} className="flex min-h-5">
          {([['left', left], ['right', right]] as const).map(([side, row]) => (
            <div key={side} data-side={side} className={cn('flex w-1/2 min-w-0 px-1', side === 'left' && 'border-r border-qn-border', row ? ROW_TONE[row.kind] : 'bg-qn-fg/[0.03]')}>
              {numbered && <span className={LINE_NUMBER}>{(side === 'left' ? row?.oldLine : row?.newLine) || null}</span>}
              {row && <span data-diff-line={row.index} className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere pl-2 pr-2">
                <PatchCode row={row} tokens={tokens?.get(row.index)} mark={marks.get(row.index)} />
              </span>}
            </div>
          ))}
        </div>)}
    </div>
  )
}

/**
 * 统一 diff 的只读视图：按文件类型着色，标出行内变化，可切并排。滚动容器、字体和底色由调用处决定。
 * 内容还在生成时传 highlight={false}，每次更新都重新着色会卡。连续审阅时外层会频繁重新渲染，参数没变就不重画。
 */
export const PatchView = memo(function PatchView({ diff, path, layout = 'unified', wrap = false, numbered = false, highlight = true, limit = PATCH_ROWS }: {
  diff: string
  path: string
  layout?: PatchLayout
  /** 统一布局默认不折行，由外层横向滚动。并排布局总是折行。 */
  wrap?: boolean
  /** 行号来自真实文件时才显示。由工具参数拼出的 diff 总从 1 开始，显示出来会误导。 */
  numbered?: boolean
  highlight?: boolean
  limit?: number
}) {
  const all = useMemo(() => patchRows(diff), [diff])
  const [shown, setShown] = useState(limit)
  // 只多出一小截时直接显示完，不必再点一次。
  const rows = useMemo(() => all.length > shown * 1.2 ? all.slice(0, shown) : all, [all, shown])
  const marks = useMemo(() => patchMarks(rows), [rows])
  const tokens = usePatchTokens(diff, rows, highlight ? langForPath(path) : null)
  const rest = all.length - rows.length
  const Rows = layout === 'side' ? SideRows : UnifiedRows
  return <>
    <Rows rows={rows} tokens={tokens} marks={marks} numbered={numbered} wrap={wrap} />
    {rest > 0 && <button type="button" onClick={() => setShown(rows.length + MORE_ROWS)}
      className="sticky left-0 mx-2 mb-2 rounded-md px-2 py-0.5 font-sans text-ui-sm text-qn-muted hover:bg-qn-hover hover:text-qn-text">
      {t('再显示 {count} 行，还有 {rest} 行', { count: Math.min(MORE_ROWS, rest), rest })}
    </button>}
  </>
})

/** 改动文件的路径。文件名放在前面，空间不够时先截断目录；项目内的文件只显示相对目录。 */
export function ChangedPath({ path, cwd, className }: { path: string; cwd?: string; className?: string }) {
  const shown = cwd ? relativePath(cwd, toWorkspaceRoot(path)) || path : path
  const directory = dirname(shown)
  return <span dir="ltr" className={cn('flex min-w-0 items-baseline gap-1.5', className)}>
    <span className="max-w-full shrink-0 truncate font-medium text-qn-text">{basename(shown) || shown}</span>
    {directory && <span className="truncate text-qn-muted">{directory}</span>}
  </span>
}

const KIND_TONE: Record<string, 'ok' | 'danger' | 'warn'> = {
  add: 'ok', create: 'ok', delete: 'danger', remove: 'danger', overwrite: 'warn', move: 'warn', rename: 'warn',
}

/** 新增、删除、覆盖等改动类型。普通修改最常见，默认不标。 */
export function ChangeKindBadge({ kind, showUpdate = false }: { kind: string | undefined; showUpdate?: boolean }) {
  const label = changeKindLabel(kind)
  const tone = KIND_TONE[kind?.toLowerCase() ?? '']
  return label && (tone || showUpdate) ? <Badge tone={tone}>{label}</Badge> : null
}
