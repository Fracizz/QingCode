// 侧栏子行（T55 §12.3）：派出的任务缩进挂在发起它的对话（或项目）下面，点击打开执行方对话。
import { useEffect } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { FileDiff } from 'lucide-react'
import { t, threadDisplayStatus } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { targetDisplayName } from '../../components/targetName'
import { IconButton } from '../../components/ui'
import { agentLabel, sessionKey } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useAgentTerminalBusy, useAgentTerminalLink, useTerminalSeen, useTerminalStatus } from '../terminal/agentTerminals'
import { terminalThreadStatus } from '../terminal/terminalStatus'
import { canOpenWorker, reviewEntry, taskActivity, taskTitle, tasksForProject, tasksForTerminal, tasksForThread, wakeKey, workerRowStatus } from './delegationModel'
import { openWorkerThread, useDelegation } from './delegationStore'
import { DelegationStatusIcon } from './DelegationStatusIcon'

/** 只显示最近几条，避免一个对话派出很多任务时把侧栏撑长；完整列表在对话托盘里。 */
const SIDEBAR_LIMIT = 5

export function ThreadDelegationRows({ targetId, threadId, agent }: { targetId: string; threadId: string; agent: AgentKind }) {
  const terminal = useAgentTerminalLink(targetId, agent, threadId)
  const tasks = useDelegation(useShallow((state) => tasksForThread(Object.values(state.tasks), targetId, threadId, terminal?.termId)))
  return <DelegationRows tasks={tasks} />
}

export function TerminalDelegationRows({ targetId, terminalId }: { targetId: string; terminalId: string }) {
  const tasks = useDelegation(useShallow((state) => tasksForTerminal(Object.values(state.tasks), targetId, terminalId)))
  return <DelegationRows tasks={tasks} />
}

export function ProjectDelegationRows({ targetId, cwd }: { targetId: string; cwd: string }) {
  const tasks = useDelegation(useShallow((state) => tasksForProject(Object.values(state.tasks), targetId, cwd)))
  return <DelegationRows tasks={tasks} />
}

function DelegationRows({ tasks }: { tasks: DelegatedTask[] }) {
  if (!tasks.length) return null
  const shown = tasks.slice(0, SIDEBAR_LIMIT)
  return (
    <div role="group" aria-label={t('派出的任务')} className="flex flex-col">
      {shown.map((task) => <DelegationRow key={task.id} task={task} />)}
      {tasks.length > shown.length && (
        <span className="py-0.5 pl-[calc(var(--qn-tree-title-start)+1.25rem)] text-[length:var(--qn-session-detail-font-size)] text-qn-muted">
          {t('另有 {count} 个任务', { count: tasks.length - shown.length })}
        </span>
      )}
    </div>
  )
}

function DelegationRow({ task }: { task: DelegatedTask }) {
  const target = useTargets((state) => state.targets.find((item) => item.id === task.workerTargetId))
  const openReview = useDelegation((state) => state.openReview)
  const name = target ? targetDisplayName(target) : task.workerTargetId
  const label = `${name} · ${agentLabel(task.agent)}`
  const status = useWorkerRowStatus(task)
  // 执行方会话正在主区打开时标为当前行，和普通会话行一致。
  const current = useCodex((s) => !!task.threadId && s.currentTargetId === task.workerTargetId
    && s.currentAgent === task.agent && s.currentThreadId === task.threadId)
  // 和普通会话行一致：看过（打开过或正在看）的完成结果不再显示绿勾，失败、中断等仍保留提示。
  const seen = useDelegation((state) => state.seen[wakeKey(task)] === true)
  const markSeen = useDelegation((state) => state.markSeen)
  useEffect(() => {
    if (current) markSeen(task)
  }, [current, task, markSeen])
  const showIcon = !(status === 'completed' && (seen || current))
  return (
    <div className="group/delegation relative flex items-center">
      <button
        type="button"
        disabled={!canOpenWorker(task)}
        onClick={() => openWorkerThread(task)}
        aria-current={current ? 'true' : undefined}
        aria-label={t('{worker}：{activity}', { worker: label, activity: taskActivity(task) })}
        className={cn(
          'flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-lg py-0.5 pr-2 pl-(--qn-tree-title-start) text-left',
          'font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-detail-font-size)] leading-tight outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover',
          current ? 'bg-qn-nav-selected' : task.status === 'waiting' ? 'bg-qn-warn/8 hover:bg-qn-hover' : 'hover:bg-qn-hover',
        )}
      >
        {showIcon ? <DelegationStatusIcon status={status} size={12} /> : <span className="size-(--qn-tree-icon-size) shrink-0" aria-hidden />}
        <AgentIcon agent={task.agent} size={11} />
        <span className="shrink-0 text-qn-text">{name}</span>
        {/* 平时显示任务名，执行方最近的动作放在提示里；等你处理时直接显示要处理什么。 */}
        <span className={cn('min-w-0 flex-1 truncate', task.status === 'waiting' ? 'text-qn-warn' : 'text-qn-muted')}
          data-qn-tip={task.status === 'waiting' ? task.prompt : taskActivity(task)}>
          {task.status === 'waiting' ? taskActivity(task) : taskTitle(task.prompt, task.title)}
        </span>
      </button>
      {reviewEntry(task) && (
        <IconButton size="sm" label={reviewEntry(task) === 'review' ? t('审阅改动') : t('清理工作区')} onClick={() => openReview(task.id)}
          className="absolute right-1 opacity-0 group-hover/delegation:opacity-100 focus-visible:opacity-100">
          <FileDiff size={13} />
        </IconButton>
      )}
    </div>
  )
}

/** 执行方会话在终端或对话里的实时状态，任务结束后用户接着让它干活时由此显示为运行中或待处理。 */
function useWorkerRowStatus(task: DelegatedTask): DelegatedTask['status'] {
  const targetId = task.workerTargetId
  const threadId = task.threadId ?? ''
  const link = useAgentTerminalLink(targetId, task.agent, threadId)
  // 终端执行方（Claude）自带终端 id，优先按它读终端状态。
  const termId = task.termId ?? link?.termId
  const busy = useAgentTerminalBusy(targetId, termId)
  const terminal = terminalThreadStatus(useTerminalStatus(targetId, termId), useTerminalSeen(targetId, termId)) ?? (busy ? 'running' : null)
  const chat = useCodex((s) => threadId ? threadDisplayStatus(s.sessions[sessionKey(targetId, task.agent)]?.state.threads, threadId) : null)
  return workerRowStatus(task.status, terminal ?? chat)
}
