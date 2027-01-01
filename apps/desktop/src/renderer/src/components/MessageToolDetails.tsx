import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, FileDiff } from 'lucide-react'
import { countDiffLines, formatStepDuration, itemDurationMs, omittedImagesLabel, t, type ItemView, type TimedItem } from '@qn/codex-client'
import { toolPage, updateDetailsOpen } from '@qn/codex-client/browser/message-tools'
import { FileChangeActions } from '../features/files'
import { LineStats } from '../features/git/LineStats'
import { cn } from '../lib/cn'
import { motionEnabled } from '../lib/motion'
import { CommandOutput } from './CommandOutput'
import { ChangeKindBadge, PatchView } from './PatchView'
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

export function ActivityDetails({ summary, summaryClassName, inline, className, children }: {
  summary: ReactNode
  className?: string
  summaryClassName?: string
  inline?: boolean
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  // 收起时内容保留到高度过渡结束再卸载（.qn-details::details-content），不播动画时立即卸载。
  const [mounted, setMounted] = useState(false)
  const Chevron = inline ? ChevronDown : ChevronRight
  return (
    <details
      className={cn('qn-details text-ui', className)}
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

/** 展开的工具步骤：其余参数、文字结果，以及没能传来的图片数量。图片本身排在步骤下方。 */
export function ToolResult({ item, running }: { item: Extract<ItemView, { kind: 'other' }>; running: boolean }) {
  const { args, result, images, omittedImages } = item.toolDetails!
  return (
    <div className="space-y-1.5">
      {args && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-ui-sm">
        {args.map(([name, value]) => <div key={name} className="contents">
          <dt className="text-qn-muted">{name}</dt>
          <dd className="wrap-anywhere font-mono text-qn-text/90">{value}</dd>
        </div>)}
      </dl>}
      {(result || !(images || omittedImages)) && <pre className="qn-scroll max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-qn-code px-3 py-2 font-mono text-ui-sm text-qn-text">
        {result || (running ? t('等待输出…') : t('无输出'))}
      </pre>}
      {!!omittedImages && <div className="text-ui-sm text-qn-muted">{omittedImagesLabel(omittedImages)}</div>}
    </div>
  )
}

/** 步骤用时。后台命令和子代理的结果只是启动回执，用时没有意义，不显示。 */
export function StepDuration({ item }: { item: TimedItem }) {
  const ms = item.kind !== 'other' && item.background ? undefined : itemDurationMs(item)
  return ms === undefined ? null : <span className="shrink-0 text-ui-sm tabular-nums text-qn-muted"
    data-qn-tip={item.includesApproval ? t('从发起到完成，包含等待审批的时间') : undefined}>{formatStepDuration(ms)}</span>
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
      trailing={<>
        {failed ? <Badge tone="danger">{t('退出码 {code}', { code: item.exitCode ?? '' })}</Badge> : statusTone(item.status) === 'danger' ? <Badge tone="danger">{item.status}</Badge> : null}
        <StepDuration item={item} />
      </>}
    >
      <CommandDetails item={item} running={running} />
    </ToolRow>
  )
}

export function CommandDetails({ item, running }: { item: Extract<ItemView, { kind: 'command' }>; running: boolean }) {
  const context = useMessageFileContext()
  return (
    <>
      {item.command && <div className="qn-scroll mb-1 max-h-36 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-sm text-qn-text">
        {item.command}
      </div>}
      {item.cwd && <div className="mb-1 font-mono text-ui-sm text-qn-dim">{item.cwd}</div>}
      {item.output.trim() ? (
        <CommandOutput text={item.output} targetId={context?.targetId ?? ''} cwd={item.cwd ?? context?.cwd ?? ''} />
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
      <FileChangeDetails changes={item.changes} running={isRunning(item.status)} />
    </ToolRow>
  )
}

function FileChangeDetails({ changes, running }: { changes: Extract<ItemView, { kind: 'fileChange' }>['changes']; running: boolean }) {
  const context = useMessageFileContext()
  return (
    <ToolPages items={changes} className="space-y-2" renderItem={(change, index) => {
      return (
        <div key={`${change.path}-${change.kind}-${index}`}>
          <div className="flex items-center gap-2 py-1">
            <span className="min-w-0 truncate font-mono text-ui-sm text-qn-text/90">{change.path}</span>
            <ChangeKindBadge kind={change.kind} showUpdate />
            <LineStats {...countDiffLines(change.diff)} />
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
          {change.diff && <div className="qn-scroll max-h-72 overflow-auto rounded-lg bg-qn-code font-mono text-ui-sm leading-5">
            <PatchView diff={change.diff} path={change.path} numbered={change.authoritativeDiff || context?.agent === 'codex'} highlight={!running} />
          </div>}
        </div>
      )
    }} />
  )
}
