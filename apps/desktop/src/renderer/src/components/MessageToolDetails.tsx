import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, FileDiff } from 'lucide-react'
import { countDiffLines, t, type ItemView } from '@qn/codex-client'
import { toolPage, updateDetailsOpen } from '@qn/codex-client/browser/message-tools'
import { FileChangeActions } from '../features/files'
import { cn } from '../lib/cn'
import { diffRows, lineCount, tailLines } from '../lib/diff'
import { motionEnabled } from '../lib/motion'
import { useMessageFileContext } from './useMessageFileContext'
import { TerminalIcon } from './TerminalIcon'
import { Badge, IconButton } from './ui'

export const statusTone = (status: string): 'muted' | 'accent' | 'danger' | 'ok' => {
  if (/fail|error|denied|declined/i.test(status)) return 'danger'
  if (/completed|success/i.test(status)) return 'ok'
  if (/progress|running|started/i.test(status)) return 'accent'
  return 'muted'
}

export const isRunning = (status: string) => /progress|running|started/i.test(status)

export function ActivityDetails({ summary, summaryClassName, inline, afterChevron, children }: {
  summary: ReactNode
  summaryClassName?: string
  inline?: boolean
  afterChevron?: ReactNode
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  // 收起时内容保留到高度过渡结束再卸载（.qn-details::details-content），不播动画时立即卸载。
  const [mounted, setMounted] = useState(false)
  const Chevron = inline ? ChevronDown : ChevronRight
  return (
    <details
      className="qn-details text-ui"
      onToggle={(event) => updateDetailsOpen(event, (open) => {
        setExpanded(open)
        if (open) setMounted(true)
        else if (!motionEnabled()) setMounted(false)
      })}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && event.pseudoElement === '::details-content'
          && event.propertyName === 'block-size' && !event.currentTarget.open) setMounted(false)
      }}
    >
      <summary className={cn(
        'qn-message-activity min-h-7 list-none items-center text-qn-muted hover:text-qn-text [&::-webkit-details-marker]:hidden',
        inline ? 'inline-flex gap-1' : 'flex gap-2',
        summaryClassName,
      )}>
        {summary}
        <Chevron size={14} aria-hidden className={cn('shrink-0 text-qn-dim transition-transform', expanded && (inline ? 'rotate-180' : 'rotate-90'))} />
        {afterChevron}
      </summary>
      {mounted && children}
    </details>
  )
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
      {lastPage > 0 && <div className="my-1 flex items-center gap-1 text-ui-sm text-qn-muted">
        <IconButton label={t('上一批')} size="sm" className="disabled:pointer-events-none" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>
          <ChevronLeft size={14} aria-hidden />
        </IconButton>
        <span aria-live="polite" className="min-w-16 text-center tabular-nums">{start + 1}–{end} / {items.length}</span>
        <IconButton label={t('下一批')} size="sm" className="disabled:pointer-events-none" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>
          <ChevronRight size={14} aria-hidden />
        </IconButton>
      </div>}
      <div key={currentPage} className={className}>
        {visible.map((item, index) => renderItem(item, start + index))}
      </div>
    </>
  )
}

/** 工具类条目统一成 Codex 式的可折叠单行：图标 + 一句话摘要，展开看细节。 */
export function ToolRow({
  icon,
  summary,
  trailing,
  children,
}: {
  icon: ReactNode
  summary: ReactNode
  trailing?: ReactNode
  children?: ReactNode
}) {
  const content = (
    <>
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{summary}</span>
      {trailing}
    </>
  )
  if (!children) {
    return (
      <div className="qn-message-activity flex min-h-7 items-center gap-2 text-ui text-qn-muted">
        {content}
      </div>
    )
  }
  return (
    <ActivityDetails summary={content} summaryClassName="rounded-lg">
      <div className="mt-1.5 pl-8">{children}</div>
    </ActivityDetails>
  )
}

function DiffBlock({ text }: { text: string }) {
  const rows = diffRows(text)
  if (rows.length === 0) return null
  const truncated = lineCount(text) > rows.length
  return (
    <div>
      {truncated && <div className="px-2 py-1 text-ui-sm text-qn-dim">{t('仅显示末尾 {count} 行', { count: rows.length })}</div>}
      <pre className="qn-scroll max-h-72 overflow-auto rounded-lg bg-qn-code py-1 font-mono text-ui-sm leading-5">
        {rows.map((row, index) => (
          <div
            key={index}
            className={`whitespace-pre px-3 ${
              row.kind === 'add'
                ? 'bg-qn-ok/10 text-qn-git-ok'
                : row.kind === 'remove'
                  ? 'bg-qn-danger/10 text-qn-git-danger'
                  : row.kind === 'meta'
                    ? 'text-qn-dim'
                    : 'text-qn-text/85'
            }`}
          >
            {row.text || ' '}
          </div>
        ))}
      </pre>
    </div>
  )
}

export function CommandItem({ item }: { item: Extract<ItemView, { kind: 'command' }> }) {
  const running = isRunning(item.status)
  const failed = item.exitCode !== null && item.exitCode !== undefined && item.exitCode !== 0
  return (
    <ToolRow
      icon={<TerminalIcon running={running} />}
      summary={
        <>
          {running ? `${t('正在运行')} ` : item.status === 'interrupted' ? `${t('已中断')} ` : `${t('已运行')} `}
          <code className="font-mono text-ui-sm text-qn-text/90">{item.command || t('（命令）')}</code>
        </>
      }
      trailing={
        failed ? <Badge tone="danger">{t('退出码 {code}', { code: item.exitCode ?? '' })}</Badge> : statusTone(item.status) === 'danger' ? <Badge tone="danger">{item.status}</Badge> : null
      }
    >
      <CommandDetails item={item} running={running} />
    </ToolRow>
  )
}

export function CommandDetails({ item, running }: { item: Extract<ItemView, { kind: 'command' }>; running: boolean }) {
  const output = tailLines(item.output, 200)
  const truncated = lineCount(item.output) > 200
  return (
    <>
      {item.command && <div className="qn-scroll mb-1 max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-sm text-qn-text">
        {item.command}
      </div>}
      {item.cwd && <div className="mb-1 font-mono text-ui-sm text-qn-dim">{item.cwd}</div>}
      {output ? (
        <pre className="qn-scroll max-h-72 overflow-auto whitespace-pre rounded-lg bg-qn-code px-3 py-2 font-mono text-ui-sm leading-5 text-qn-text/85">
          {truncated && <span className="block text-qn-dim">{t('…（仅显示末尾 200 行）')}</span>}
          {output}
        </pre>
      ) : (
        <div className="text-ui-sm text-qn-dim">{running ? t('等待输出…') : t('无输出')}</div>
      )}
    </>
  )
}

export function FileChangeItem({ item }: { item: Extract<ItemView, { kind: 'fileChange' }> }) {
  // Claude 在等待用户审批时就会上报拟写入的文件，此时还没有写入结果。
  const count = item.changes.length
  const tone = statusTone(item.status)
  const summary = tone === 'danger' || item.status === 'interrupted' ? t('文件改动未完成')
    : !count ? t('等待改动内容…')
      : tone === 'ok' ? t('编辑了 {count} 个文件', { count }) : t('文件改动（{count}），等待结果', { count })
  return (
    <ToolRow icon={<FileDiff size={14} />} summary={summary}>
      <FileChangeDetails changes={item.changes} />
    </ToolRow>
  )
}

function FileChangeDetails({ changes }: { changes: Extract<ItemView, { kind: 'fileChange' }>['changes'] }) {
  const context = useMessageFileContext()
  return (
    <ToolPages items={changes} className="space-y-2" renderItem={(change, index) => {
      const { added: add, removed: del } = countDiffLines(change.diff)
      return (
        <div key={`${change.path}-${change.kind}-${index}`}>
          <div className="flex items-center gap-2 py-1">
            <span className="min-w-0 truncate font-mono text-ui-sm text-qn-text/90">{change.path}</span>
            <Badge>{change.kind}</Badge>
            <span className="shrink-0 font-mono text-ui-sm">
              {add > 0 && <span className="text-qn-git-ok">+{add}</span>} {del > 0 && <span className="text-qn-git-danger">−{del}</span>}
            </span>
            {context && (
              <FileChangeActions
                targetId={context.targetId}
                cwd={context.cwd || undefined}
                path={change.path}
                {...(typeof change.diff === 'string' ? { diff: change.diff } : {})}
                className="ml-auto"
              />
            )}
          </div>
          {typeof change.diff === 'string' && change.diff !== '' && <DiffBlock text={change.diff} />}
        </div>
      )
    }} />
  )
}
