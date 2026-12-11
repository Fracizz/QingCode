// 派发看板（T55 §12.7）：主区按「需要你 / 运行中 / 已完成」三栏集中查看所有派发任务，可筛选、审阅、追问、关闭。
import { useCallback, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  Archive, ArchiveRestore, FileDiff, FolderGit2, GitBranch, MessageSquarePlus, MessagesSquare, Square, SquareArrowOutUpRight, SquareTerminal, X,
} from 'lucide-react'
import { isTerminalDelegationStatus } from '@qn/protocol'
import { formatDuration, projectPathKey, t } from '@qn/codex-client'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { SearchField } from '../../components/SearchField'
import { Select } from '../../components/primitives'
import { targetDisplayName } from '../../components/targetName'
import { EmptyState, IconButton } from '../../components/ui'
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
]

export function DelegationBoard() {
  const tasks = useDelegation(useShallow((state) => Object.values(state.tasks)))
  const enabled = useDelegation((state) => state.settings.enabled)
  const error = useDelegation((state) => state.error)
  const targets = useTargets((state) => state.targets)
  const byTarget = useProjects((state) => state.byTarget)
  const [filter, setFilter] = useState<BoardFilter>({ project: ALL, target: ALL, closed: false })
  const searchInput = useRef<HTMLInputElement>(null)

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
  const now = useTaskClock(columns.running.length > 0 || columns.attention.some((task) => task.status === 'waiting'))
  const filtered = !!filter.query?.trim() || filter.project !== ALL || filter.target !== ALL
  const noMatches = filtered && COLUMNS.every(({ id }) => columns[id].length === 0)

  return <section className="qn-scroll @container flex min-h-0 min-w-0 flex-1 flex-col overflow-auto" aria-label={t('派发看板')}>
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-4 py-5 text-ui @min-[48rem]:px-6">
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="min-w-0 flex-1 text-lg font-semibold text-qn-text">{t('派发看板')}</h1>
        <IconButton label={t('返回对话')} onClick={() => transitionLayout('view', () => useDock.getState().setView('chat'))}>
          <X size={15} />
        </IconButton>
      </header>

      {!enabled && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-qn-panel px-4 py-3 text-ui">
          <p className="min-w-0 flex-1 text-qn-muted">{t('Agent 自主派发已关闭。')}</p>
          <button type="button" className="qn-button-subtle" onClick={() => openSettings('delegation')}>{t('打开派发设置')}</button>
        </div>
      )}
      {error && <p role="alert" className="text-ui-sm text-qn-danger">{error}</p>}

      <div className="flex flex-wrap items-center gap-2">
        <SearchField ref={searchInput} boxed label={t('搜索派发任务')} placeholder={t('搜索派发任务')}
          className="w-full @min-[48rem]:min-w-48 @min-[48rem]:flex-1" value={filter.query ?? ''}
          onChange={(event) => {
            const query = event.currentTarget.value
            setFilter((value) => ({ ...value, query }))
          }}
          onClear={filter.query ? () => {
            setFilter((value) => ({ ...value, query: '' }))
            searchInput.current?.focus()
          } : undefined} />
        <Select aria-label={t('项目')} value={filter.project} options={projectOptions} className="w-56 max-w-full"
          onValueChange={(project) => setFilter((value) => ({ ...value, project }))} />
        <Select aria-label={t('执行方')} value={filter.target} options={targetOptions} className="w-48 max-w-full"
          onValueChange={(target) => setFilter((value) => ({ ...value, target }))} />
        <button type="button" aria-pressed={filter.closed} disabled={!closedCount && !filter.closed}
          onClick={() => setFilter((value) => ({ ...value, closed: !value.closed }))}
          className={cn('inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-ui-sm outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:opacity-60',
            filter.closed ? 'border-qn-accent bg-qn-accent/12 text-qn-text' : 'border-qn-outline text-qn-muted hover:bg-qn-hover hover:text-qn-text')}>
          <Archive size={13} aria-hidden />{t('已关闭 {count}', { count: closedCount })}
        </button>
      </div>

      {!tasks.length ? (
        <EmptyState>{t('还没有派发任务。在对话输入框旁点「派发给其他 Agent」开始。')}</EmptyState>
      ) : noMatches ? (
        <EmptyState className="rounded-xl bg-qn-panel">
          <p role="status">{t('没有符合筛选条件的任务')}</p>
          <button type="button" className="qn-button-subtle mt-2" onClick={() => {
            setFilter((value) => ({ project: ALL, target: ALL, closed: value.closed && closedCount > 0 }))
            searchInput.current?.focus()
          }}>{t('重置筛选')}</button>
        </EmptyState>
      ) : (
        <div className="grid items-start gap-3 @min-[48rem]:grid-cols-3">
          {COLUMNS.map((column) => (
            <section key={column.id} aria-label={column.title()} className="flex min-w-0 flex-col gap-2 rounded-xl bg-qn-panel p-2">
              <h2 className={cn('flex items-center gap-2 px-1 text-ui-sm font-medium',
                column.id === 'attention' && columns.attention.length ? 'text-qn-warn' : 'text-qn-text')}>
                {column.title()}<span className="rounded bg-qn-fg/6 px-1.5 tabular-nums text-qn-muted">{columns[column.id].length}</span>
              </h2>
              {columns[column.id].length === 0
                ? <p className="px-1 pb-2 text-ui-sm text-qn-muted">{column.empty()}</p>
                : columns[column.id].map((task) => (
                  <BoardCard key={task.id} task={task} now={now} tasks={tasks}
                    project={projectName(task)} worker={targetName(task.workerTargetId)} />
                ))}
            </section>
          ))}
        </div>
      )}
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
  const [asking, setAsking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const done = isTerminalDelegationStatus(task.status)
  const entry = reviewEntry(task)
  const group = task.groupId ? groupOf(tasks, task) : []
  const waiting = task.status === 'waiting'
  const status = statusLabel(task.status)
  const activity = taskActivity(task)

  const toggleClosed = async () => {
    setError(null)
    try {
      await dismiss(task.id, !task.dismissed)
    } catch (reason) {
      setError(friendlyError(reason, t('操作失败')))
    }
  }

  return (
    <article className={cn('min-w-0 rounded-lg border bg-qn-card px-3 py-2.5 text-ui-sm',
      waiting ? 'border-qn-warn/60' : 'border-qn-card-divider', task.dismissed && 'opacity-70')}>
      <h3>
        <button type="button" aria-haspopup="dialog" onClick={() => openTaskDetail(task.id)}
          className="line-clamp-2 w-full rounded-sm text-left font-semibold text-qn-text wrap-anywhere hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover">
          {taskTitle(task.prompt, task.title)}
        </button>
      </h3>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-ui-xs">
        <span className={cn('inline-flex items-center gap-1', waiting ? 'text-qn-warn' : task.status === 'failed' ? 'text-qn-danger' : 'text-qn-muted')}>
          <DelegationStatusIcon status={task.status} decorative />{status}
        </span>
        <span className="flex-1" />
        {group.length > 1 && (
          <span className="shrink-0 rounded bg-qn-hover px-1.5 text-qn-muted"
            data-qn-tip={t('同一任务派给了 {count} 个执行方，可在审阅里对比', { count: group.length })}>
            {t('同组 {index}/{total}', { index: group.findIndex((item) => item.id === task.id) + 1, total: group.length })}
          </span>
        )}
        <span className="shrink-0 tabular-nums text-qn-muted" data-qn-tip={t('用时')}>{formatDuration(taskElapsed(task, now))}</span>
      </div>
      <div className="mt-1.5 space-y-1 text-ui-xs text-qn-muted">
        <p className="flex min-w-0 items-center gap-1.5">
          <AgentIcon agent={task.agent} size={12} />
          <span className="truncate" data-qn-tip={worker}>{worker}</span>
          <span aria-hidden>·</span><span className="shrink-0">{agentLabel(task.agent)}</span>
        </p>
        <p className="flex min-w-0 items-center gap-1.5">
          <FolderGit2 size={12} className="shrink-0" aria-hidden />
          <span className="truncate" data-qn-tip={task.originCwd}>{project}</span>
        </p>
        {task.worktree && (
          <p className="flex min-w-0 items-center gap-1.5">
            <GitBranch size={12} className="shrink-0" aria-hidden />
            <span className="truncate font-mono" data-qn-tip={task.worktree.branch}>{task.worktree.branch}</span>
          </p>
        )}
      </div>
      {activity !== status && (
        <p className={cn('mt-2 line-clamp-2 wrap-anywhere', waiting ? 'text-qn-warn' : task.status === 'failed' ? 'text-qn-danger' : 'text-qn-muted')}>
          {activity}
        </p>
      )}
      {(task.changes !== undefined && task.worktree || task.applied || !!task.coordinatorApproved) && (
        <p className="mt-1 flex flex-wrap gap-x-3 text-ui-xs text-qn-muted">
          {task.worktree && task.changes !== undefined && done && <span>{t('{count} 个文件', { count: task.changes })}</span>}
          {task.applied && <span className="text-qn-ok wrap-anywhere">{task.applied.mode === 'branch'
            ? t('已应用到分支 {branch}', { branch: task.applied.branch ?? '' }) : t('已应用到当前工作区')}</span>}
          {!!task.coordinatorApproved && <span className="text-qn-warn">{t('主控代批 {count} 次', { count: task.coordinatorApproved })}</span>}
        </p>
      )}
      <CardApproval task={task} className="mt-2" />
      <div className="mt-2 flex flex-wrap items-center gap-1">
        {entry && (
          <button type="button" className={cn('inline-flex items-center gap-1 px-2 py-0.5 text-ui-xs', entry === 'review' && !task.applied ? 'qn-button' : 'qn-button-subtle')}
            onClick={() => openReview(task.id)}>
            <FileDiff size={12} aria-hidden />{entry === 'review' ? t('审阅改动') : t('清理工作区')}
          </button>
        )}
        <span className="flex-1" />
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
          <IconButton size="sm" label={task.dismissed ? t('恢复到看板') : t('关闭：从看板、托盘和侧栏隐藏，不影响执行方的工作区')}
            onClick={() => void toggleClosed()}>
            {task.dismissed ? <ArchiveRestore size={13} /> : <Archive size={13} />}
          </IconButton>
        )}
      </div>
      {asking && <FollowUpForm taskId={task.id} onDone={() => setAsking(false)} className="mt-2" />}
      {error && <p role="alert" className="mt-1 text-ui-xs text-qn-danger">{error}</p>}
    </article>
  )
}
