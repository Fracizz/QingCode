// 派发看板（T55 §12.7）：按状态集中查看和处理派发任务。
import { useCallback, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Archive, ArchiveRestore, BellOff, BellRing, FileDiff, FolderGit2, GitBranch, MessageSquarePlus, MessagesSquare, Square, SquareArrowOutUpRight, SquareTerminal, X,
} from 'lucide-react'
import { isTerminalDelegationStatus } from '@qn/protocol'
import { formatDuration, projectPathKey, t } from '@qn/codex-client'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { delegationNeedsAttention } from '../../../../shared/delegationAttention'
import { AgentIcon } from '../../components/AgentIcon'
import { SearchField } from '../../components/SearchField'
import { Select } from '../../components/primitives'
import { targetDisplayName } from '../../components/targetName'
import { Badge, EmptyState, IconButton } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { transitionLayout } from '../../lib/viewTransition'
import { useDock } from '../../store/dock'
import { projectListOf, useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { openSettings } from '../settings/dialogState'
import {
  ALL, boardProjectKey, boardTasks, canOpenWorker, groupOf, reviewEntry, statusLabel, taskActivity, taskElapsed, taskTitle, workerOpenLabel,
  type BoardColumn, type BoardFilter,
} from './delegationModel'
import { CardApproval } from './CardApproval'
import { openOriginConversation, openWorkerThread, useDelegation } from './delegationStore'
import { DelegationStatusIcon } from './DelegationStatusIcon'
import { FollowUpForm } from './FollowUpForm'
import { useTaskClock } from './useTaskClock'

const COLUMNS: { id: BoardColumn; title: () => string; empty: () => string }[] = [
  { id: 'attention', title: () => t('需要你'), empty: () => t('没有等你处理的任务') },
  { id: 'running', title: () => t('运行中'), empty: () => t('没有正在运行的任务') },
  { id: 'done', title: () => t('已完成'), empty: () => t('还没有已完成的任务') },
  { id: 'ignored', title: () => t('已忽略'), empty: () => t('没有已忽略的提醒') },
]

const STATUS_FILTERS = [{ id: ALL, title: () => t('全部任务') }, ...COLUMNS] as const
type ViewFilter = BoardFilter & { status: BoardColumn | typeof ALL }

export function DelegationBoard() {
  const tasks = useDelegation(useShallow((state) => Object.values(state.tasks)))
  const enabled = useDelegation((state) => state.settings.enabled)
  const error = useDelegation((state) => state.error)
  const targets = useTargets((state) => state.targets)
  const byTarget = useProjects((state) => state.byTarget)
  const [filter, setFilter] = useState<ViewFilter>({ project: ALL, target: ALL, closed: false, status: ALL })
  const searchInput = useRef<HTMLInputElement>(null)
  const scrollArea = useRef<HTMLDivElement>(null)

  const projectName = useCallback((task: DelegatedTask): string => {
    if (!task.originCwd) return t('未记录项目')
    const key = projectPathKey(task.originCwd)
    const project = projectListOf({ byTarget }, task.originTargetId).projects.find((item) => projectPathKey(item.path) === key)
    return project?.name ?? task.originCwd.split(/[\\/]/).filter(Boolean).at(-1) ?? task.originCwd
  }, [byTarget])
  const targetName = useCallback((id: string): string => {
    const target = targets.find((item) => item.id === id)
    return target ? targetDisplayName(target) : id
  }, [targets])

  // 筛选项只列出现过的项目和连接，避免选了没有任务的空项。
  const projectOptions = useMemo(() => {
    const seen = new Map<string, string>()
    for (const task of tasks) {
      const key = boardProjectKey(task)
      if (!seen.has(key)) seen.set(key, `${projectName(task)} · ${targetName(task.originTargetId)}`)
    }
    return [{ value: ALL, label: t('全部项目') }, ...[...seen].map(([value, label]) => ({ value, label }))]
  }, [tasks, projectName, targetName])
  const targetOptions = useMemo(() => {
    const ids = [...new Set(tasks.map((task) => task.workerTargetId))]
    return [{ value: ALL, label: t('全部执行方') }, ...ids.map((id) => ({ value: id, label: targetName(id) }))]
  }, [tasks, targetName])

  const columns = useMemo(() => boardTasks(tasks, filter, (task) => ({
    project: projectName(task), worker: targetName(task.workerTargetId),
  })), [tasks, filter, projectName, targetName])
  const closedCount = useMemo(() => tasks.filter((task) => task.dismissed).length, [tasks])
  const matchCount = Object.values(columns).reduce((count, group) => count + group.length, 0)
  const selectedColumn = COLUMNS.find(({ id }) => id === filter.status)
  const visibleColumns = (selectedColumn ? [selectedColumn] : COLUMNS).filter(({ id }) => columns[id].length > 0)
  const now = useTaskClock(visibleColumns.some(({ id }) =>
    id === 'running' || columns[id].some((task) => task.status === 'waiting')))
  const filtered = !!filter.query?.trim() || filter.project !== ALL || filter.target !== ALL
  const noMatches = filtered && matchCount === 0

  function updateFilter(patch: Partial<ViewFilter>) {
    setFilter((value) => ({ ...value, ...patch }))
    if (scrollArea.current) scrollArea.current.scrollTop = 0
  }

  return <section className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" aria-label={t('派发看板')}>
    <div className="qn-scroll shrink-0 overflow-hidden border-b border-qn-border [scrollbar-gutter:stable]">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-3 px-4 py-4 text-ui @min-[40rem]:px-6">
        <header className="flex flex-wrap items-center gap-2">
          <h1 className="min-w-0 flex-1 text-lg font-semibold text-qn-text wrap-anywhere">{t('派发看板')}</h1>
          <button type="button" aria-pressed={filter.closed} disabled={!closedCount && !filter.closed}
            onClick={() => updateFilter({ closed: !filter.closed, status: ALL })}
            className="qn-button-subtle inline-flex min-h-8 shrink-0 items-center gap-1.5 px-2.5 py-1 text-ui-sm aria-pressed:bg-qn-nav-selected aria-pressed:font-semibold disabled:opacity-60">
            <Archive size={14} aria-hidden />{t('已关闭 {count}', { count: closedCount })}
          </button>
          <IconButton label={t('返回对话')} onClick={() => transitionLayout('view', () => useDock.getState().setView('chat'))}>
            <X size={15} />
          </IconButton>
        </header>

        <div className="grid grid-cols-2 items-center gap-2 @min-[40rem]:grid-cols-[minmax(0,1fr)_minmax(0,12rem)_minmax(0,11rem)]">
          <SearchField ref={searchInput} boxed label={t('搜索派发任务')} placeholder={t('搜索派发任务')}
            className="col-span-2 @min-[40rem]:col-span-1" inputClassName="h-9" value={filter.query ?? ''}
            onChange={(event) => updateFilter({ query: event.currentTarget.value })}
            onClear={filter.query ? () => {
              updateFilter({ query: '' })
              searchInput.current?.focus()
            } : undefined} />
          <Select aria-label={t('项目')} value={filter.project} options={projectOptions} className="h-9 min-w-0"
            onValueChange={(project) => updateFilter({ project })} />
          <Select aria-label={t('执行方')} value={filter.target} options={targetOptions} className="h-9 min-w-0"
            onValueChange={(target) => updateFilter({ target })} />
        </div>

        {tasks.length > 0 && (
          <div role="group" aria-label={t('状态')}
            className="qn-segment grid max-w-full grid-cols-2 flex-wrap gap-1 self-start @min-[30rem]:inline-flex">
            {STATUS_FILTERS.map(({ id, title }) => {
              const count = id === ALL ? matchCount : columns[id].length
              if (id === 'ignored' && count === 0 && filter.status !== id) return null
              return (
                <button key={id} type="button" aria-pressed={filter.status === id} onClick={() => updateFilter({ status: id })}
                  className="qn-press flex min-h-8 items-center justify-center gap-2 px-2 text-ui-sm @min-[30rem]:px-3">
                  {title()}<Badge tone={id === 'attention' && count ? 'warn' : 'muted'}><span className="tabular-nums">{count}</span></Badge>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </div>

    <div ref={scrollArea} className="qn-scroll min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]">
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-4 pt-4 pb-6 text-ui @min-[40rem]:px-6">
        {!enabled && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-qn-panel px-4 py-3 text-ui">
            <p className="min-w-0 flex-1 text-qn-muted">{t('Agent 自主派发已关闭。')}</p>
            <button type="button" className="qn-button-subtle" onClick={() => openSettings('delegation')}>{t('打开派发设置')}</button>
          </div>
        )}
        {error && <p role="alert" className="text-ui-sm text-qn-danger">{error}</p>}

        {!tasks.length ? (
          <EmptyState>{t('还没有派发任务。在对话输入框旁点「派发给其他 Agent」开始。')}</EmptyState>
        ) : noMatches ? (
          <EmptyState className="rounded-xl bg-qn-panel">
            <p role="status">{t('没有符合筛选条件的任务')}</p>
            <button type="button" className="qn-button-subtle mt-2" onClick={() => {
              updateFilter({ project: ALL, target: ALL, query: '' })
              searchInput.current?.focus()
            }}>{t('重置筛选')}</button>
          </EmptyState>
        ) : !visibleColumns.length ? (
          <EmptyState className="rounded-xl bg-qn-panel">
            <p role="status">{selectedColumn?.empty() ?? (filter.closed ? t('没有已关闭的任务') : t('没有未关闭的任务'))}</p>
          </EmptyState>
        ) : visibleColumns.map((column) => (
          <section key={column.id} aria-label={column.title()} className="min-w-0">
            <h2 className={cn('mb-2 text-ui font-semibold text-qn-text', selectedColumn && 'sr-only')}>
              {column.title()}
            </h2>
            <div className="grid grid-cols-1 gap-3 @min-[40rem]:grid-cols-2 @min-[64rem]:grid-cols-3">
              {columns[column.id].map((task) => (
                <BoardCard key={task.id} task={task} now={now} tasks={tasks}
                  project={projectName(task)} worker={targetName(task.workerTargetId)} />
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  </section>
}

function BoardCard({ task, tasks, now, project, worker }: {
  task: DelegatedTask
  tasks: readonly DelegatedTask[]
  now: number
  project: string
  worker: string
}) {
  const stop = useDelegation((state) => state.stop)
  const openTaskDetail = useDelegation((state) => state.openTaskDetail)
  const openReview = useDelegation((state) => state.openReview)
  const dismiss = useDelegation((state) => state.dismiss)
  const ignoreAttention = useDelegation((state) => state.ignoreAttention)
  const [asking, setAsking] = useState(false)
  const [updating, setUpdating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const done = isTerminalDelegationStatus(task.status)
  const entry = reviewEntry(task)
  const group = task.groupId ? groupOf(tasks, task) : []
  const waiting = task.status === 'waiting'
  const status = statusLabel(task.status)
  const statusTone = waiting ? 'text-qn-warn' : task.status === 'failed' ? 'text-qn-danger' : 'text-qn-muted'
  const activity = taskActivity(task)
  const changes = done && task.worktree ? task.changes : undefined

  const updateTask = async (action: () => Promise<void>) => {
    setError(null)
    setUpdating(true)
    try {
      await action()
    } catch (reason) {
      setError(friendlyError(reason, t('操作失败')))
    } finally {
      setUpdating(false)
    }
  }

  return (
    <article className="flex min-w-0 flex-col rounded-lg bg-qn-card p-3 text-ui-sm">
      <div className="flex items-start justify-between gap-2">
        <h3 className="min-w-0 flex-1">
          <button type="button" aria-haspopup="dialog" onClick={() => openTaskDetail(task.id)}
            className="line-clamp-2 w-full rounded-sm text-left text-ui font-semibold text-qn-text wrap-anywhere hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover">
            {taskTitle(task.prompt, task.title)}
          </button>
        </h3>
        <span className="shrink-0 text-ui-xs tabular-nums text-qn-muted" data-qn-tip={t('用时')}>{formatDuration(taskElapsed(task, now))}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-xs text-qn-muted">
        <span className={cn('inline-flex shrink-0 items-center gap-1', statusTone)}>
          <DelegationStatusIcon status={task.status} decorative />{status}
        </span>
        <span className="flex min-w-0 max-w-full items-center gap-1.5">
          <AgentIcon agent={task.agent} size={12} />
          <span className="truncate" data-qn-tip={worker}>{worker}</span>
          <span aria-hidden>·</span><span className="shrink-0">{agentLabel(task.agent)}</span>
        </span>
        <span className="flex min-w-0 max-w-full items-center gap-1.5">
          <FolderGit2 size={12} className="shrink-0" aria-hidden />
          <span className="truncate" data-qn-tip={task.originCwd ?? project}>{project}</span>
        </span>
      </div>
      {(task.worktree || group.length > 1) && (
        <div className="mt-1 flex min-w-0 items-center gap-2 text-ui-xs text-qn-muted">
          {task.worktree && (
            <span className="flex min-w-0 items-center gap-1.5">
              <GitBranch size={12} className="shrink-0" aria-hidden />
              <span className="truncate font-mono" data-qn-tip={task.worktree.branch}>{task.worktree.branch}</span>
            </span>
          )}
          {group.length > 1 && (
            <span className="shrink-0 rounded-md bg-qn-hover px-1.5 tabular-nums"
              data-qn-tip={t('同一任务派给了 {count} 个执行方，可在审阅里对比', { count: group.length })}>
              {t('同组 {index}/{total}', { index: group.findIndex((item) => item.id === task.id) + 1, total: group.length })}
            </span>
          )}
        </div>
      )}
      {activity !== status && (
        <p className={cn('mt-2 line-clamp-2 wrap-anywhere', statusTone)}>
          {activity}
        </p>
      )}
      {(task.applied || !!task.coordinatorApproved) && (
        <p className="mt-1 flex flex-wrap gap-x-3 text-ui-xs text-qn-muted">
          {task.applied && <span className="wrap-anywhere">{task.applied.mode === 'worker'
            ? t('已应用到执行机分支 {branch}', { branch: task.applied.branch ?? '' }) : task.applied.mode === 'branch'
            ? t('已应用到分支 {branch}', { branch: task.applied.branch ?? '' }) : t('已应用到当前工作区')}</span>}
          {!!task.coordinatorApproved && <span className="text-qn-warn">{t('主控代批 {count} 次', { count: task.coordinatorApproved })}</span>}
        </p>
      )}
      <CardApproval task={task} className="mt-2" />
      <div className="mt-auto pt-3">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-qn-card-divider pt-2">
          {entry && (
            <button type="button" className={cn('qn-button-subtle inline-flex min-h-7 items-center gap-1 px-2 py-0.5 text-ui-sm',
              entry === 'review' && !task.applied && 'bg-qn-accent/12 hover:bg-qn-accent/20')}
              onClick={() => openReview(task.id)}>
              <FileDiff size={13} className={entry === 'review' && !task.applied ? 'text-qn-accent' : undefined} aria-hidden />
              {entry === 'review' ? t('审阅改动') : t('清理工作区')}
            </button>
          )}
          {changes !== undefined && <span className="text-ui-xs text-qn-muted">{t('{count} 个文件', { count: changes })}</span>}
          <div className="ml-auto flex min-h-7 flex-wrap items-center justify-end gap-1">
            {!task.dismissed && delegationNeedsAttention(task) && (
              <button type="button" disabled={updating}
                className="qn-press inline-flex min-h-6 items-center gap-1 whitespace-nowrap rounded-md px-1.5 text-ui-xs text-qn-muted enabled:hover:bg-qn-hover enabled:hover:text-qn-text disabled:opacity-60"
                onClick={() => void updateTask(() => ignoreAttention(task, !task.attentionIgnored))}>
                {task.attentionIgnored ? <BellRing size={13} aria-hidden /> : <BellOff size={13} aria-hidden />}
                {task.attentionIgnored ? t('恢复提醒') : t('忽略提醒')}
              </button>
            )}
            {canOpenWorker(task) && (
              <IconButton size="sm" label={workerOpenLabel(task)} onClick={() => openWorkerThread(task)}>
                <SquareArrowOutUpRight size={13} />
              </IconButton>
            )}
            {(task.originTerminalId ? task.originCwd : task.originThreadId) && (
              <IconButton size="sm" label={task.originTerminalId ? t('打开发起终端') : t('打开发起对话')} onClick={() => openOriginConversation(task)}>
                {task.originTerminalId ? <SquareTerminal size={13} /> : <MessagesSquare size={13} />}
              </IconButton>
            )}
            {done && task.threadId && !task.dismissed && (
              <IconButton size="sm" label={t('继续修改')} aria-pressed={asking} onClick={() => setAsking((value) => !value)}>
                <MessageSquarePlus size={13} />
              </IconButton>
            )}
            {!done && (
              <IconButton size="sm" danger label={t('停止')} onClick={() => void stop(task.id)}>
                <Square size={12} />
              </IconButton>
            )}
            {done && (
              <IconButton size="sm" disabled={updating} label={task.dismissed ? t('恢复到看板') : t('关闭：从看板、托盘和侧栏隐藏，不影响执行方的工作区')}
                onClick={() => void updateTask(() => dismiss(task.id, !task.dismissed))}>
                {task.dismissed ? <ArchiveRestore size={13} /> : <Archive size={13} />}
              </IconButton>
            )}
          </div>
        </div>
      </div>
      {asking && <FollowUpForm taskId={task.id} onDone={() => setAsking(false)} className="mt-2" />}
      {error && <p role="alert" className="mt-1 text-ui-xs text-qn-danger">{error}</p>}
    </article>
  )
}
