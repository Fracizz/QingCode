import { Check, ChevronRight, CircleStop, CircleX, Copy, FilePen, GitCompare, MessageSquarePlus, Quote } from 'lucide-react'
import { changeKindLabel, countDiffLines, diffLineNumber, diffSelectionQuote, isAbsolutePath, parseUnifiedDiff, projectPathKey,
  selectDiffLine, selectedDiffLine, t, type DiffSelection, type ItemView } from '@qn/codex-client'
import { toolPage, updateDetailsOpen } from '@qn/codex-client/browser/message-tools'
import { useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { toolStatus, type ToolStatus } from '../chatGroups'
import { copyWithFeedback } from '../clipboard'
import { resolvePath } from '../fileLinks'
import type { PopupAnchor } from '../popup'
import { useHold } from './HoldMenu'
import { MessageActions } from './MessageActions'
import { FileActionsContext } from './MessageMarkdown'
import { TerminalIcon } from './TerminalIcon'
import { Button, Dialog, DialogHost, LoadingIcon, SheetAction } from './ui'

/** What holding a step's row offers, so its text can be copied without opening it. Entries without text are left out.
 * Text is read only when the row is held, because a collapsed step must not load long output. */
export interface StepHold {
  copy: { label: string; text: () => string | undefined }[]
  onQuote?: (text: string) => void
}

export function LazyDetails({ className, summary, children, entryKey, hold }: {
  className: string; summary: ReactNode; children: ReactNode; entryKey?: string; hold?: StepHold
}) {
  const [expanded, setExpanded] = useState(false)
  const [menu, setMenu] = useState<{ anchor: PopupAnchor; copies: { label: string; text: string }[] } | null>(null)
  const details = useRef<HTMLDetailsElement>(null)
  const host = useContext(DialogHost)
  useHold(details, hold && ((anchor) => {
    const copies = hold.copy.flatMap(({ label, text }) => { const value = text(); return value?.trim() ? [{ label, text: value }] : [] })
    if (copies.length) setMenu({ anchor, copies })
  }), 'summary')
  const close = () => setMenu(null)
  return <>
    <details ref={details} className={className} data-chat-entry={entryKey} onToggle={(event) => updateDetailsOpen(event, setExpanded)}>
      {summary}
      {expanded && children}
    </details>
    {/* A closed <details> hides everything but its summary, so the menu lives outside it. */}
    {menu && createPortal(<Dialog actionBar openedByLongPress anchor={menu.anchor} title={t('步骤操作')} onClose={close}>
      <div className="qn-sheet-actions">
        {menu.copies.map(({ label, text }) => <SheetAction key={label} icon={Copy}
          onClick={() => { flushSync(close); void copyWithFeedback(text) }}>{label}</SheetAction>)}
        {hold?.onQuote && <SheetAction icon={Quote} onClick={() => { close(); hold.onQuote?.(menu.copies[0]!.text.slice(0, 4000)) }}>{t('引用到对话')}</SheetAction>}
      </div>
    </Dialog>, host ?? document.body)}
  </>
}

export function ToolPages<T>({ items, renderItem, className }: {
  items: readonly T[]
  renderItem: (item: T, index: number) => ReactNode
  className: string
}) {
  const [page, setPage] = useState(0)
  const { currentPage, lastPage, start, end, visible } = toolPage(items, page)
  return (
    <>
      {lastPage > 0 && <div className="flex items-center justify-between gap-1 px-2 text-qn-muted">
        <Button variant="ghost" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{t('上一批')}</Button>
        <span aria-live="polite">{start + 1}–{end} / {items.length}</span>
        <Button variant="ghost" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>{t('下一批')}</Button>
      </div>}
      <div key={currentPage} className={className}>
        {visible.map((item, index) => renderItem(item, start + index))}
      </div>
    </>
  )
}

function DiffBlock({ text, path, onAnnotate, numbered = false }: {
  text: string; path: string; onAnnotate?: (quote: string) => void; numbered?: boolean
}) {
  const all = useMemo(() => parseUnifiedDiff(text), [text])
  const offset = Math.max(0, all.length - 200)
  const lines = all.slice(offset)
  const [reviewing, setReviewing] = useState(false)
  const [selected, setSelected] = useState<{ text: string; selection: DiffSelection | null } | null>(null)
  const selection = selected?.text === text ? selected.selection : null
  const canReview = !!onAnnotate && lines.some((row) => row.hunk !== null)
  const selecting = canReview && reviewing
  const quote = selecting ? diffSelectionQuote(path, all, selection, numbered) : ''
  const Preview = selecting ? 'div' : 'pre'
  return (
    <div>
      {all.length > lines.length && (
        <div className="mb-1 text-3xs text-qn-muted">{t('仅显示末尾 {count} 行', { count: lines.length })}</div>
      )}
      {canReview && <div className="mb-1 flex flex-wrap items-center gap-2">
        <Button variant="ghost" onClick={() => {
          if (!reviewing) setReviewing(true)
          else if (quote) { onAnnotate(quote); setSelected(null); setReviewing(false) }
        }} disabled={reviewing && !quote}>
          <MessageSquarePlus size={14} aria-hidden />{reviewing ? t('添加批注') : t('批注差异')}
        </Button>
        {reviewing && <Button variant="ghost" onClick={() => { setSelected(null); setReviewing(false) }}>{t('取消')}</Button>}
        {reviewing && <p className="w-full text-xs text-qn-muted">{t('点同一侧的首行和末行可选择连续多行。')}</p>}
      </div>}
      <Preview className="qn-pre qn-scroll qn-diff-preview font-mono whitespace-pre" tabIndex={0}>
        {lines.map((row, index) => {
          const tone = row.kind === 'add' ? 'text-qn-diff-add' : row.kind === 'remove' ? 'text-qn-diff-remove'
            : row.kind === 'meta' ? 'text-qn-muted' : ''
          const rowIndex = offset + index
          return (
            <div key={index} className={`${tone}${selecting ? ' flex min-w-max items-center' : ''}`}>
              {selecting && (['old', 'new'] as const).map((side) => {
                const line = diffLineNumber(row, side)
                const label = side === 'old' ? t('旧版本第 {line} 行', { line: line ?? 0 }) : t('新版本第 {line} 行', { line: line ?? 0 })
                return line === null ? <span key={side} className="w-10 shrink-0" /> :
                  <button key={side} type="button" aria-label={label} aria-pressed={selectedDiffLine(selection, row, side, rowIndex)}
                    className="h-9 w-10 shrink-0 text-xs text-qn-muted aria-pressed:bg-qn-accent/15 aria-pressed:text-qn-text"
                    onClick={() => setSelected({ text, selection: selectDiffLine(all, selection, side, rowIndex, true) })}>{line}</button>
              })}
              {row.text || ' '}
            </div>
          )
        })}
      </Preview>
    </div>
  )
}

export function ToolStatusIcon({ status }: { status: ToolStatus }) {
  if (status === 'running') return <LoadingIcon className="text-qn-accent" role="img" aria-hidden={false} aria-label={t('运行中')} />
  if (status === 'failed') return <CircleX size={14} className="shrink-0 text-qn-danger" aria-label={t('失败')} />
  return <Check size={14} className="shrink-0 text-qn-dim" aria-label={t('完成')} />
}

export function CommandItem({
  item,
  onQuote,
}: {
  item: Extract<ItemView, { kind: 'command' }>
  onQuote?: (text: string) => void
}) {
  const status = toolStatus(item)
  // CLI 退出或被停止时命令没有结果，不能显示成已完成。
  const interrupted = item.status === 'interrupted'
  return (
    <LazyDetails className="qn-tool" hold={{ copy: [{ label: t('复制命令'), text: () => item.command }, { label: t('复制输出'), text: () => item.output }], onQuote }} summary={
      <summary className="qn-tool-row">
        <TerminalIcon running={status === 'running'} className={status === 'running' ? '' : 'text-qn-muted'} />
        <span className="min-w-0 flex-1 truncate">{status === 'running' ? t('正在运行 ') : interrupted ? t('已中断 ') : t('已运行 ')}<code className="qn-mono">{item.command || t('（命令）')}</code></span>
        {status === 'failed' && typeof item.exitCode === 'number' && <span className="text-qn-danger">{t('退出码 {code}', { code: item.exitCode })}</span>}
        {interrupted ? <CircleStop size={14} className="shrink-0 text-qn-dim" aria-hidden /> : <ToolStatusIcon status={status} />}
        <ChevronRight size={14} className="qn-tool-chevron shrink-0 text-qn-dim" aria-hidden />
      </summary>
    }>
      <CommandDetails item={item} status={status} onQuote={onQuote} />
    </LazyDetails>
  )
}

function CommandDetails({ item, status, onQuote }: {
  item: Extract<ItemView, { kind: 'command' }>
  status: ToolStatus
  onQuote?: (text: string) => void
}) {
  const text = item.output
  const all = text.split('\n')
  const output = all.length > 200 ? all.slice(-200).join('\n') : text
  return (
    <div className="qn-tool-body">
      <div className="qn-mono qn-scroll max-h-40 overflow-y-auto whitespace-pre-wrap break-all text-[length:var(--text-xs)]">$ {item.command || t('（命令）')}</div>
      {item.cwd && <div className="qn-mono mt-1 text-3xs text-qn-muted">{item.cwd}</div>}
      {output && (
        <pre className="qn-pre qn-scroll qn-command-output mt-2 overflow-auto whitespace-pre">
          {all.length > 200 && <span className="text-qn-muted">{t('（只显示末尾 200 行）')}{'\n'}</span>}
          {output}
        </pre>
      )}
      {!output && <div className="mt-2 text-xs text-qn-muted">{status === 'running' ? t('等待输出…') : t('无输出')}</div>}
      <MessageActions text={item.command || text} onQuote={onQuote} />
    </div>
  )
}

const KIND_TONE: Record<string, string> = {
  add: 'text-qn-ok', create: 'text-qn-ok', update: 'text-qn-accent', modify: 'text-qn-accent',
  delete: 'text-qn-danger', remove: 'text-qn-danger', overwrite: 'text-qn-warn', move: 'text-qn-warn', rename: 'text-qn-warn',
}

export function ChangeKind({ kind }: { kind: string }) {
  const label = changeKindLabel(kind)
  return label ? <span className={`shrink-0 text-2xs font-semibold ${KIND_TONE[kind.toLowerCase()]}`}>{label}</span> : null
}

/** 统计 unified diff 的增删行数，文件头不计入。 */
export function diffStat(diff: string | undefined): { added: number; removed: number } | null {
  const { added, removed } = countDiffLines(diff)
  return added || removed ? { added, removed } : null
}

export function DiffStat({ diff }: { diff: string | undefined }) {
  const stat = diffStat(diff)
  return stat && <span className="shrink-0 font-mono text-2xs tabular-nums">
    <span className="text-qn-ok">+{stat.added}</span> <span className="text-qn-danger">−{stat.removed}</span>
  </span>
}

/** 空间不够时先截断目录，文件名始终完整。 */
export function ChangePath({ path }: { path: string }) {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1
  return <><span className="qn-file-change-dir">{path.slice(0, at)}</span><span className="qn-file-change-name">{path.slice(at)}</span></>
}

export function FileChangeItem({
  item,
  onQuote,
}: {
  item: Extract<ItemView, { kind: 'fileChange' }>
  onQuote?: (text: string) => void
}) {
  const status = toolStatus(item)
  const fileCount = item.changes.filter((change) => change.kind !== 'output').length
  return (
    <LazyDetails className="qn-tool qn-file-change" hold={{
      copy: [{ label: t('复制路径'), text: () => item.changes.filter((change) => change.kind !== 'output').map((change) => change.path).join('\n') }], onQuote,
    }} summary={
      <summary className="qn-file-change-head qn-tool-row">
        <FilePen size={14} className="shrink-0 text-qn-muted" aria-hidden />
        <span className="min-w-0 flex-1 truncate">
          {status === 'running' ? t('正在改动') : status === 'failed' ? t('改动未完成') : t('已改动')}
          {fileCount > 0 && ` ${fileCount === 1 ? t('1 个文件') : t('{count} 个文件', { count: fileCount })}`}
        </span>
        <ToolStatusIcon status={status} />
        <ChevronRight size={14} className="qn-tool-chevron shrink-0 text-qn-dim" aria-hidden />
      </summary>
    }>
      <FileChangeDetails item={item} onQuote={onQuote} />
    </LazyDetails>
  )
}

function FileChangeDetails({ item, onQuote }: {
  item: Extract<ItemView, { kind: 'fileChange' }>
  onQuote?: (text: string) => void
}) {
  const actions = useContext(FileActionsContext)
  return (
    <div className="qn-tool-body">
      {item.changes.length === 0 && <div className="px-1 pb-1 text-qn-muted">{t('等待改动内容…')}</div>}
      <ToolPages items={item.changes} className="space-y-2" renderItem={(change, index) => {
        const diff = change.diff ?? undefined
        const linked = Boolean(actions && change.path && change.kind !== 'output')
        const fullPath = linked && actions ? resolvePath(change.path, actions.cwd) : ''
        const root = actions?.cwd ? projectPathKey(actions.cwd) : ''
        const file = projectPathKey(fullPath)
        const inWorkspace = !!root && isAbsolutePath(root) && file !== root && file.startsWith(root.endsWith('/') ? root : `${root}/`)
        return (
          <div key={`${change.path}-${change.kind}-${index}`} className="qn-file-change-row">
            <div className="flex min-h-9 items-center gap-2">
              <ChangeKind kind={change.kind} />
              {linked && actions ? (
                <button type="button" className="qn-file-change-path" title={change.path}
                  onClick={() => actions.openFile({ path: resolvePath(change.path, actions.cwd) })}>
                  <ChangePath path={change.path} />
                </button>
              ) : (
                <span className="qn-file-change-path" title={change.path}><ChangePath path={change.path} /></span>
              )}
              <DiffStat diff={diff} />
              {linked && actions && (
                <Button variant="ghost" className="qn-file-change-diff" aria-label={t('查看 {name} 的差异', { name: change.path.split(/[\\/]/).at(-1)! })}
                  onClick={() => actions.openDiff(resolvePath(change.path, actions.cwd), diff)}>
                  <GitCompare size={15} aria-hidden />
                </Button>
              )}
            </div>
            {diff && <DiffBlock text={diff} path={change.path} numbered={actions?.diffHasSourceLines}
              onAnnotate={inWorkspace ? actions?.annotateDiff : undefined} />}
          </div>
        )
      }} />
      <MessageActions text={item.changes.map((change) => change.path).join('\n')} onQuote={onQuote} />
    </div>
  )
}
