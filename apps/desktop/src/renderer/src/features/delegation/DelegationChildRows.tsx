// 侧栏子行（T55 §12.3）：派出的任务缩进挂在发起它的对话（或项目）下面，点击打开执行方对话。
import { useShallow } from 'zustand/react/shallow'
import { FileDiff } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { AgentKind } from '@qn/protocol'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { AgentIcon } from '../../components/AgentIcon'
import { targetDisplayName } from '../../components/targetName'
import { IconButton } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { useTargets } from '../../store/targets'
import { useAgentTerminalLink } from '../terminal/agentTerminals'
import { reviewEntry, taskActivity, taskTitle, tasksForProject, tasksForTerminal, tasksForThread } from './delegationModel'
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
  return (
    <div className="group/delegation relative flex items-center">
      <button
        type="button"
        disabled={!task.threadId}
        onClick={() => openWorkerThread(task)}
        aria-label={t('{worker}：{activity}', { worker: label, activity: taskActivity(task) })}
        className={cn(
          'flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-lg py-0.5 pr-2 pl-(--qn-tree-title-start) text-left',
          'font-(family-name:--qn-session-font-family) text-[length:var(--qn-session-detail-font-size)] leading-tight outline-none hover:bg-qn-hover focus-visible:ring-1 focus-visible:ring-qn-outline-hover',
          task.status === 'waiting' && 'bg-qn-warn/8',
        )}
      >
        <DelegationStatusIcon status={task.status} size={12} />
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
