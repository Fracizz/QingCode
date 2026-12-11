// 发起对话或终端里的执行方托盘。完整说明和结果在任务详情里查看。
import { useId, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ChevronDown, ChevronRight, FileDiff, LayoutDashboard, MessageSquarePlus, Minimize2, Square, SquareArrowOutUpRight, Users,
} from 'lucide-react'
import { isTerminalDelegationStatus } from '@qn/protocol'
import { formatDuration, t } from '@qn/codex-client'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { targetDisplayName } from '../../components/targetName'
import { IconButton } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { useTargets } from '../../store/targets'
import { canOpenWorker, reviewEntry, runsInTerminal, statusLabel, taskActivity, taskElapsed, taskTitle, tasksForTerminal, tasksForThread, traySummary, workerOpenLabel } from './delegationModel'
import { CardApproval } from './CardApproval'
import { openDelegationBoard, openWorkerThread, useDelegation } from './delegationStore'
import { DelegationStatusIcon } from './DelegationStatusIcon'
import { FollowUpForm } from './FollowUpForm'
import { useTaskClock } from './useTaskClock'

type WorkerTrayProps = { targetId: string; contentWidthClassName?: string } & (
  { threadId: string; terminalId?: never } | { terminalId: string; threadId?: never }
)

export function WorkerTray({ targetId, threadId, terminalId, contentWidthClassName }: WorkerTrayProps) {
  const tasks = useDelegation(useShallow((state) => terminalId === undefined
    ? tasksForThread(Object.values(state.tasks), targetId, threadId)
    : tasksForTerminal(Object.values(state.tasks), targetId, terminalId)))
  const summary = useMemo(() => traySummary(tasks), [tasks])
  const [open, setOpen] = useState<boolean | null>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const listId = useId()
  const floating = terminalId !== undefined
  const expanded = open ?? (summary.waiting > 0 || summary.active > 0)
  const now = useTaskClock(expanded && (summary.active > 0 || summary.waiting > 0))
  if (!tasks.length) return null

  const counts = [
    { count: summary.waiting, label: t('{count} 个等你处理', { count: summary.waiting }), tone: 'bg-qn-warn/10 text-qn-warn' },
    { count: summary.active, label: t('{count} 个运行中', { count: summary.active }), tone: 'bg-qn-hover text-qn-text' },
    { count: summary.done, label: t('{count} 个已完成', { count: summary.done }), tone: 'text-qn-ok' },
    { count: summary.failed, label: t('{count} 个未完成', { count: summary.failed }), tone: 'text-qn-muted' },
  ]

  const tray = (
    <aside aria-label={t('执行方')} className={cn('flex min-h-0 flex-col overflow-hidden rounded-xl border bg-qn-panel',
      floating && 'absolute right-4 top-2 z-20 max-h-[75%] max-w-[calc(100%-2rem)] shadow-dialog',
      floating && expanded && 'w-80', summary.waiting ? 'border-qn-warn/50' : 'border-qn-card-divider')}
      onKeyDown={(event) => {
        if (floating && expanded && event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
          event.stopPropagation()
          setOpen(false)
          toggleRef.current?.focus()
        }
      }}>
      <div className="flex min-w-0 shrink-0 items-center gap-1 pr-1.5">
        <button ref={toggleRef} type="button" aria-expanded={expanded} aria-controls={listId} onClick={() => setOpen(!expanded)}
          className="flex min-h-8 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-2.5 py-1 text-left text-ui-sm outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-qn-outline-hover">
          <span className="flex items-center gap-1.5 font-medium text-qn-text">
            {floating && expanded ? <Minimize2 size={13} aria-hidden />
              : expanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            <Users size={14} className="text-qn-muted" aria-hidden />
            {t('{count} 个执行方', { count: summary.total })}
          </span>
          <span className="flex flex-wrap items-center gap-x-1 text-ui-xs tabular-nums">
            {counts.filter(({ count }) => count > 0).map(({ label, tone }) => (
              <span key={label} className={cn('rounded-md px-1.5 py-0.5', tone)}>{label}</span>
            ))}
          </span>
        </button>
        <IconButton size="sm" label={t('打开派发看板')} onClick={openDelegationBoard}>
          <LayoutDashboard size={14} />
        </IconButton>
      </div>

      <ul id={listId} className={cn('qn-scroll min-h-0 gap-1.5 overflow-y-auto px-1.5 pb-1.5',
        expanded ? floating ? 'flex flex-col' : 'grid max-h-64 grid-cols-[repeat(auto-fill,minmax(min(100%,16rem),1fr))] items-start' : 'hidden')}>
        {expanded && tasks.map((task) => <TrayCard key={task.id} task={task} now={now} />)}
      </ul>
    </aside>
  )
  return floating ? tray : <div className={cn('mx-auto w-full px-4 pb-1.5', contentWidthClassName)}>{tray}</div>
}

function TrayCard({ task, now }: { task: DelegatedTask; now: number }) {
  const target = useTargets((state) => state.targets.find((item) => item.id === task.workerTargetId))
  const stop = useDelegation((state) => state.stop)
  const openReview = useDelegation((state) => state.openReview)
  const openDetail = useDelegation((state) => state.openTaskDetail)
  const wakeNow = useDelegation((state) => state.wakeNow)
  const pendingWake = useDelegation((state) => !!state.pendingWakes[task.id])
  const entry = reviewEntry(task)
  const [asking, setAsking] = useState(false)
  const done = isTerminalDelegationStatus(task.status)
  const waiting = task.status === 'waiting'
  const failed = task.status === 'failed'
  const name = target ? targetDisplayName(target) : task.workerTargetId
  const activity = taskActivity(task)
  const status = statusLabel(task.status)

  return (
    <li className={cn('flex min-w-0 shrink-0 flex-col gap-1 rounded-lg px-2.5 py-2',
      waiting ? 'bg-qn-warn/10' : failed ? 'bg-qn-danger/8' : 'bg-qn-segment-track/60',
      asking && 'col-span-full')}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
        <span className={cn('flex min-w-0 items-center gap-1 text-ui-xs',
          waiting ? 'text-qn-warn' : failed ? 'text-qn-danger' : task.status === 'completed' ? 'text-qn-ok' : 'text-qn-muted')}>
          <DelegationStatusIcon status={task.status} decorative />{status}
        </span>
        <span className="text-ui-xs tabular-nums text-qn-muted" data-qn-tip={t('用时')}>{formatDuration(taskElapsed(task, now))}</span>
      </div>
      <button type="button" aria-haspopup="dialog" onClick={() => openDetail(task.id)}
        className="w-fit min-w-0 max-w-full truncate rounded-sm text-left text-ui-sm font-semibold text-qn-text hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover">
        {taskTitle(task.prompt, task.title)}
      </button>
      {activity !== status && (
        <p className={cn('line-clamp-2 min-w-0 wrap-anywhere text-ui-xs',
          waiting ? 'text-qn-warn' : failed ? 'text-qn-danger' : 'text-qn-muted')}>{activity}</p>
      )}
      <CardApproval task={task} className="mt-0.5" />
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-1 gap-y-0.5">
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-ui-xs text-qn-muted">
          <AgentIcon agent={task.agent} size={12} />
          <span className="min-w-0 truncate text-qn-text" data-qn-tip={name}>{name}</span>
          <span className="shrink-0">{agentLabel(task.agent)}</span>
        </span>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-0.5">
          {pendingWake && (
            <button type="button" className="qn-button-subtle px-2 py-0.5 text-ui-xs" onClick={() => void wakeNow(task.id)}>{t('通知主控')}</button>
          )}
          {entry && (
            <button type="button" className="qn-button-subtle inline-flex items-center gap-1 px-2 py-0.5 text-ui-xs" onClick={() => openReview(task.id)}>
              <FileDiff size={12} aria-hidden />{entry === 'review' ? t('审阅改动') : t('清理工作区')}
            </button>
          )}
          {canOpenWorker(task) && (waiting && !runsInTerminal(task) ? (
            <button type="button" className="qn-button-subtle px-2 py-0.5 text-ui-xs font-medium text-qn-warn" onClick={() => openWorkerThread(task)}>
              {t('处理待办')}
            </button>
          ) : (
            <IconButton size="sm" label={workerOpenLabel(task)} onClick={() => openWorkerThread(task)}>
              <SquareArrowOutUpRight size={13} />
            </IconButton>
          ))}
          {done && task.threadId && (
            <IconButton size="sm" label={t('继续修改')} aria-pressed={asking} onClick={() => setAsking((value) => !value)}>
              <MessageSquarePlus size={13} />
            </IconButton>
          )}
          {!done && (
            <IconButton size="sm" danger label={t('停止')} onClick={() => void stop(task.id)}>
              <Square size={12} />
            </IconButton>
          )}
        </div>
      </div>
      {(!!task.coordinatorApproved || (task.worktree && task.changes !== undefined && done)) && (
        <div className="flex flex-wrap items-center gap-x-2 text-ui-xs text-qn-muted">
          {!!task.coordinatorApproved && <span className="text-qn-warn">{t('主控代批 {count} 次', { count: task.coordinatorApproved })}</span>}
          {task.worktree && task.changes !== undefined && done && <span>{t('{count} 个文件', { count: task.changes })}</span>}
        </div>
      )}
      {asking && done && <FollowUpForm taskId={task.id} onDone={() => setAsking(false)} className="pt-1" />}
    </li>
  )
}
