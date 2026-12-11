// 执行方托盘（T55 §12.3）：发起对话的输入框上方汇总本对话派出的任务，展开后每个执行方一张卡片，看状态、打开、停止、追问和审阅。
// 终端里改为右上角悬浮卡片（参照 Orca 编排面板），收起成一枚小标签，不挤占 CLI 的行数。
import { useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ChevronDown, ChevronUp, FileDiff, MessageSquarePlus, Minimize2, Square, SquareArrowOutUpRight, Users } from 'lucide-react'
import { isTerminalDelegationStatus } from '@qn/protocol'
import { t } from '@qn/codex-client'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { targetDisplayName } from '../../components/targetName'
import { IconButton } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { useTargets } from '../../store/targets'
import { canOpenWorker, reviewEntry, statusLabel, taskActivity, taskTitle, tasksForTerminal, tasksForThread, traySummary, workerOpenLabel } from './delegationModel'
import { CardApproval } from './CardApproval'
import { openWorkerThread, useDelegation } from './delegationStore'
import { DelegationStatusIcon } from './DelegationStatusIcon'
import { FollowUpForm } from './FollowUpForm'
import { cardBodyProps, TaskHoverCard } from './TaskHoverCard'

type WorkerTrayProps = { targetId: string; contentWidthClassName?: string } & (
  { threadId: string; terminalId?: never } | { terminalId: string; threadId?: never }
)

export function WorkerTray({ targetId, threadId, terminalId, contentWidthClassName }: WorkerTrayProps) {
  const tasks = useDelegation(useShallow((state) => terminalId === undefined
    ? tasksForThread(Object.values(state.tasks), targetId, threadId)
    : tasksForTerminal(Object.values(state.tasks), targetId, terminalId)))
  const summary = useMemo(() => traySummary(tasks), [tasks])
  const [open, setOpen] = useState<boolean | null>(null)
  if (!tasks.length) return null
  // 尚有任务在跑或等你处理时默认展开卡片；终端里卡片区限高，给 CLI 留出空间。
  const expanded = open ?? (summary.waiting > 0 || summary.active > 0)
  const parts = [
    summary.waiting && t('{count} 个等你处理', { count: summary.waiting }),
    summary.active && t('{count} 个运行中', { count: summary.active }),
    summary.done && t('{count} 个已完成', { count: summary.done }),
    summary.failed && t('{count} 个未完成', { count: summary.failed }),
  ].filter(Boolean)
  if (terminalId !== undefined) {
    return <FloatingTray tasks={tasks} total={summary.total} waiting={summary.waiting > 0} detail={parts.join(' · ')}
      expanded={expanded} onToggle={() => setOpen(!expanded)} />
  }
  return (
    <div className={cn('mx-auto w-full px-4 pb-1.5', contentWidthClassName)}>
      <div className={cn('rounded-xl border bg-qn-panel', summary.waiting ? 'border-qn-warn/50' : 'border-qn-card-divider')}>
        <button type="button" aria-expanded={expanded} onClick={() => setOpen(!expanded)}
          className="flex w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left text-ui-sm outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover">
          <Users size={14} className="shrink-0 text-qn-muted" aria-hidden />
          <span className="shrink-0 font-medium text-qn-text">{t('{count} 个执行方', { count: summary.total })}</span>
          <span className={cn('min-w-0 flex-1 truncate', summary.waiting ? 'text-qn-warn' : 'text-qn-muted')}>{parts.join(' · ')}</span>
          {expanded ? <ChevronDown size={14} aria-hidden /> : <ChevronUp size={14} aria-hidden />}
        </button>
        {expanded && (
          <ul className={cn('qn-scroll grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-1.5 overflow-y-auto px-1.5 pb-1.5',
            terminalId ? 'max-h-40' : 'max-h-72')}>
            {tasks.map((task) => <TrayCard key={task.id} task={task} />)}
          </ul>
        )}
      </div>
    </div>
  )
}

function FloatingTray({ tasks, total, waiting, detail, expanded, onToggle }: {
  tasks: DelegatedTask[]; total: number; waiting: boolean; detail: string; expanded: boolean; onToggle: () => void
}) {
  // 外层铺满终端区但不拦截点击，只有卡片和标签接收鼠标，其余区域仍可选中终端文字。
  return (
    <div className="pointer-events-none absolute inset-0 z-20" onKeyDown={(event) => {
      if (expanded && event.key === 'Escape') { event.stopPropagation(); onToggle() }
    }}>
      {expanded ? (
        <aside aria-label={t('执行方')}
          // 最高占终端区的四分之三，底部留给 CLI 的输入行。
          className={cn('pointer-events-auto absolute right-4 top-2 flex max-h-[75%] w-80 max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-xl border bg-qn-panel shadow-dialog',
            waiting ? 'border-qn-warn/50' : 'border-qn-card-divider')}>
          <div className="flex shrink-0 items-center gap-2 border-b border-qn-card-divider py-1 pl-3 pr-1 text-ui-sm">
            <Users size={14} className="shrink-0 text-qn-muted" aria-hidden />
            <span className="shrink-0 font-medium text-qn-text">{t('{count} 个执行方', { count: total })}</span>
            <span className={cn('min-w-0 flex-1 truncate', waiting ? 'text-qn-warn' : 'text-qn-muted')}>{detail}</span>
            <IconButton size="sm" label={t('收起执行方')} aria-expanded onClick={onToggle}>
              <Minimize2 size={14} />
            </IconButton>
          </div>
          <ul className="qn-scroll flex min-h-0 flex-col gap-1.5 overflow-y-auto p-1.5">
            {tasks.map((task) => <TrayCard key={task.id} task={task} />)}
          </ul>
        </aside>
      ) : (
        <button type="button" aria-expanded={false} onClick={onToggle} title={detail}
          className={cn('pointer-events-auto absolute right-4 top-2 flex max-w-[min(20rem,calc(100%-2rem))] items-center gap-1.5 rounded-full border bg-qn-panel px-2.5 py-1 text-ui-sm shadow-dialog outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover',
            waiting ? 'border-qn-warn/50' : 'border-qn-card-divider')}>
          <Users size={14} className="shrink-0 text-qn-muted" aria-hidden />
          <span className="shrink-0 font-medium text-qn-text">{t('{count} 个执行方', { count: total })}</span>
          <span className={cn('min-w-0 truncate', waiting ? 'text-qn-warn' : 'text-qn-muted')}>{detail}</span>
        </button>
      )}
    </div>
  )
}

function TrayCard({ task }: { task: DelegatedTask }) {
  const target = useTargets((state) => state.targets.find((item) => item.id === task.workerTargetId))
  const stop = useDelegation((state) => state.stop)
  const openReview = useDelegation((state) => state.openReview)
  const wakeNow = useDelegation((state) => state.wakeNow)
  // Agent 派发的任务结束时主控会话未加载，自动通知没送达，由用户手动补发。
  const pendingWake = useDelegation((state) => !!state.pendingWakes[task.id])
  const entry = reviewEntry(task)
  const [asking, setAsking] = useState(false)
  const done = isTerminalDelegationStatus(task.status)
  const name = target ? targetDisplayName(target) : task.workerTargetId
  const activity = taskActivity(task)
  const openThread = canOpenWorker(task) ? () => openWorkerThread(task) : undefined

  return (
    <li className={cn('group/tray flex min-w-0 flex-col rounded-lg px-2.5 py-2', task.status === 'waiting' ? 'bg-qn-warn/10' : 'bg-qn-segment-track/60',
      asking && 'col-span-full')}>
      {/* 整块（状态、任务名、动态）是悬浮详情的触发区；点击打开执行方对话。底部操作按钮在触发区外，悬停它们不弹卡片。 */}
      <TaskHoverCard task={task} workerName={name} disabled={asking} trigger={
        <div {...cardBodyProps(openThread, workerOpenLabel(task))}
          className="-mx-1 -mt-1 min-w-0 rounded-md px-1 pt-1 outline-none hover:bg-qn-hover/60 focus-visible:ring-1 focus-visible:ring-qn-outline-hover">
          <div className="flex min-w-0 items-center gap-1.5">
            <DelegationStatusIcon status={task.status} />
            <AgentIcon agent={task.agent} size={12} />
            <span className="min-w-0 truncate text-ui-sm font-semibold text-qn-text">{name}</span>
            <span className="shrink-0 text-ui-xs text-qn-muted">{agentLabel(task.agent)}</span>
            <span className="flex-1" />
            <span className={cn('shrink-0 text-ui-xs', task.status === 'waiting' ? 'text-qn-warn' : 'text-qn-muted')}>{statusLabel(task.status)}</span>
          </div>
          {/* 卡片标题下先显示任务本身，再显示执行方最近在做什么，一眼区分各执行方的分工。 */}
          <p className="mt-1 line-clamp-1 text-ui-sm text-qn-text">{taskTitle(task.prompt, task.title)}</p>
          <p className={cn('mt-0.5 line-clamp-2 min-h-[2lh] text-ui-xs', task.status === 'waiting' ? 'text-qn-warn' : 'text-qn-muted')}>{activity}</p>
        </div>
      } />
      <CardApproval task={task} className="mt-1.5" />
      <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1">
        {!!task.coordinatorApproved && (
          <span className="text-ui-xs text-qn-warn">{t('主控代批 {count} 次', { count: task.coordinatorApproved })}</span>
        )}
        {task.worktree && task.changes !== undefined && done && (
          <span className="text-ui-xs text-qn-muted">{t('{count} 个文件', { count: task.changes })}</span>
        )}
        <span className="flex-1" />
        {pendingWake && (
          <button type="button" className="qn-button-subtle px-2 py-0.5 text-ui-xs" onClick={() => void wakeNow(task.id)}>{t('通知主控')}</button>
        )}
        {entry && (
          <button type="button" className="qn-button-subtle inline-flex items-center gap-1 px-2 py-0.5 text-ui-xs" onClick={() => openReview(task.id)}>
            <FileDiff size={12} aria-hidden />{entry === 'review' ? t('审阅改动') : t('清理工作区')}
          </button>
        )}
        {canOpenWorker(task) && (
          <IconButton size="sm" label={workerOpenLabel(task)} onClick={() => openWorkerThread(task)}>
            <SquareArrowOutUpRight size={13} />
          </IconButton>
        )}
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
      {asking && <FollowUpForm taskId={task.id} onDone={() => setAsking(false)} className="pt-1.5" />}
    </li>
  )
}
