// 执行方托盘（T55 §12.3）：发起对话的输入框上方汇总本对话派出的任务，展开后每个执行方一张卡片，看状态、打开、停止、追问和审阅。
import { useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { Check, ChevronDown, ChevronUp, Copy, FileDiff, MessageSquarePlus, Square, SquareArrowOutUpRight, Users } from 'lucide-react'
import { isTerminalDelegationStatus } from '@qn/protocol'
import { t } from '@qn/codex-client'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { targetDisplayName } from '../../components/targetName'
import { IconButton } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { copyText } from '../../lib/clipboard'
import { useTargets } from '../../store/targets'
import { reviewEntry, statusLabel, taskActivity, taskTitle, tasksForTerminal, tasksForThread, traySummary } from './delegationModel'
import { openWorkerThread, useDelegation } from './delegationStore'
import { DelegationStatusIcon } from './DelegationStatusIcon'
import { FollowUpForm } from './FollowUpForm'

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

function TrayCard({ task }: { task: DelegatedTask }) {
  const target = useTargets((state) => state.targets.find((item) => item.id === task.workerTargetId))
  const stop = useDelegation((state) => state.stop)
  const openReview = useDelegation((state) => state.openReview)
  const wakeNow = useDelegation((state) => state.wakeNow)
  // Agent 派发的任务结束时主控会话未加载，自动通知没送达，由用户手动补发。
  const pendingWake = useDelegation((state) => !!state.pendingWakes[task.id])
  const entry = reviewEntry(task)
  const [asking, setAsking] = useState(false)
  // 悬浮只给紧凑预览；点任务标题展开整行查看完整说明。
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const done = isTerminalDelegationStatus(task.status)
  const name = target ? targetDisplayName(target) : task.workerTargetId
  const activity = taskActivity(task)

  return (
    <li className={cn('group/tray flex min-w-0 flex-col rounded-lg px-2.5 py-2', task.status === 'waiting' ? 'bg-qn-warn/10' : 'bg-qn-segment-track/60',
      (asking || expanded) && 'col-span-full')}>
      <div className="flex min-w-0 items-center gap-1.5">
        <DelegationStatusIcon status={task.status} />
        <AgentIcon agent={task.agent} size={12} />
        <span className="min-w-0 truncate text-ui-sm font-semibold text-qn-text">{name}</span>
        <span className="shrink-0 text-ui-xs text-qn-muted">{agentLabel(task.agent)}</span>
        <span className="flex-1" />
        <span className={cn('shrink-0 text-ui-xs', task.status === 'waiting' ? 'text-qn-warn' : 'text-qn-muted')}>{statusLabel(task.status)}</span>
      </div>
      {/* 卡片标题下先显示任务本身，再显示执行方最近在做什么，一眼区分各执行方的分工。 */}
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}
        className="mt-1 line-clamp-1 min-w-0 rounded-sm text-left text-ui-sm text-qn-text hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover"
        data-qn-tip={expanded ? undefined : task.prompt} data-qn-tip-align="start" data-qn-tip-size="compact">
        {taskTitle(task.prompt, task.title)}
      </button>
      {expanded && (
        <div className="relative mt-1 rounded-md border border-qn-border bg-qn-bg/60">
          <p className="qn-scroll max-h-64 overflow-auto overscroll-contain whitespace-pre-wrap wrap-anywhere py-1.5 pl-2 pr-8 text-ui-sm text-qn-text select-text">{task.prompt}</p>
          <IconButton size="sm" className="absolute right-1 top-1" label={copied ? t('已复制任务说明') : t('复制任务说明')}
            onClick={(event) => {
              void copyText(task.prompt, event.currentTarget).then((ok) => {
                if (!ok) return
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              })
            }}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </IconButton>
        </div>
      )}
      <p className={cn('mt-0.5 line-clamp-2 min-h-[2lh] text-ui-xs', task.status === 'waiting' ? 'text-qn-warn' : 'text-qn-muted')}>{activity}</p>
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
        {task.threadId && (
          <IconButton size="sm" label={task.status === 'waiting' ? t('打开执行方对话处理审批') : t('打开执行方对话')} onClick={() => openWorkerThread(task)}>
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
