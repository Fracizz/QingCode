// 执行方托盘（T55 §12.3）：发起对话的输入框上方汇总本对话派出的任务，展开后逐行看状态、打开、停止、追问和审阅。
import { useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ChevronDown, ChevronUp, FileDiff, MessageSquarePlus, Square, SquareArrowOutUpRight, Users } from 'lucide-react'
import { isTerminalDelegationStatus } from '@qn/protocol'
import { t } from '@qn/codex-client'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { targetDisplayName } from '../../components/targetName'
import { IconButton, Spinner } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { useTargets } from '../../store/targets'
import { reviewEntry, taskActivity, tasksForThread, traySummary } from './delegationModel'
import { openWorkerThread, useDelegation } from './delegationStore'
import { DelegationStatusIcon } from './DelegationStatusIcon'

export function WorkerTray({ targetId, threadId, contentWidthClassName }: { targetId: string; threadId: string; contentWidthClassName: string }) {
  const tasks = useDelegation(useShallow((state) => tasksForThread(Object.values(state.tasks), targetId, threadId)))
  const summary = useMemo(() => traySummary(tasks), [tasks])
  const [open, setOpen] = useState<boolean | null>(null)
  if (!tasks.length) return null
  // 有需要处理或正在运行的任务时默认展开，全部结束后默认收起。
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
          <ul className="qn-scroll max-h-56 overflow-y-auto border-t border-qn-card-divider py-1">
            {tasks.map((task) => <TrayRow key={task.id} task={task} />)}
          </ul>
        )}
      </div>
    </div>
  )
}

function TrayRow({ task }: { task: DelegatedTask }) {
  const target = useTargets((state) => state.targets.find((item) => item.id === task.workerTargetId))
  const stop = useDelegation((state) => state.stop)
  const send = useDelegation((state) => state.send)
  const openReview = useDelegation((state) => state.openReview)
  const wakeNow = useDelegation((state) => state.wakeNow)
  // Agent 派发的任务结束时主控会话未加载，自动通知没送达，由用户手动补发。
  const pendingWake = useDelegation((state) => !!state.pendingWakes[task.id])
  const entry = reviewEntry(task)
  const [asking, setAsking] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const done = isTerminalDelegationStatus(task.status)
  const name = target ? targetDisplayName(target) : task.workerTargetId

  const submit = async () => {
    if (!text.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await send(task.id, text.trim())
      setText('')
      setAsking(false)
    } catch (reason) {
      setError(friendlyError(reason, t('追问失败')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <li className={cn('group/tray px-2', task.status === 'waiting' && 'bg-qn-warn/8')}>
      <div className="flex min-h-8 items-center gap-2 px-1">
        <DelegationStatusIcon status={task.status} />
        <span className="flex shrink-0 items-center gap-1 text-ui-sm text-qn-text">
          {name}<span className="text-qn-dim">·</span><AgentIcon agent={task.agent} size={11} />{agentLabel(task.agent)}
        </span>
        <span className={cn('min-w-0 flex-1 truncate text-ui-sm', task.status === 'waiting' ? 'text-qn-warn' : 'text-qn-muted')}
          data-qn-tip={task.prompt}>
          {taskActivity(task)}
        </span>
        {!!task.coordinatorApproved && (
          <span className="shrink-0 text-ui-xs text-qn-warn">{t('主控代批 {count} 次', { count: task.coordinatorApproved })}</span>
        )}
        {task.worktree && task.changes !== undefined && done && (
          <span className="shrink-0 text-ui-xs text-qn-muted">{t('{count} 个文件', { count: task.changes })}</span>
        )}
        <span className="flex shrink-0 items-center gap-0.5">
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
        </span>
      </div>
      {asking && (
        <form className="flex items-center gap-2 px-1 pb-1.5 pl-8" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          <input className="qn-input min-w-0 flex-1 text-ui-sm" autoFocus value={text} maxLength={32000} disabled={busy}
            placeholder={t('告诉执行方还要改什么')} onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape') setAsking(false) }} />
          <button type="submit" className="qn-button px-2.5 py-1 text-ui-sm" disabled={!text.trim() || busy}>
            {busy ? <Spinner /> : t('发送')}
          </button>
        </form>
      )}
      {error && <p role="alert" className="px-1 pb-1.5 pl-8 text-ui-sm text-qn-danger">{error}</p>}
    </li>
  )
}
