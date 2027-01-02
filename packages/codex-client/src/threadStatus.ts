import { t } from '../../protocol/src/i18n'
import { isBackgroundCommand } from '../../protocol/src/messages'
import type { ThreadView } from './conversation'

export type ThreadOutcome = 'completed' | 'failed' | 'interrupted'
export type ThreadActivity = ThreadOutcome | 'idle' | 'running' | 'pending' | 'input'
/** waiting 表示本轮已结束，仍在等后台任务、定时唤醒或子代理，只用于显示。只剩后台命令时不算。 */
export type SessionStatus = ThreadActivity | 'unread' | 'waiting'

export const sessionStatusLabels: Record<SessionStatus, string> = {
  idle: t('空闲'),
  running: t('运行中'),
  waiting: t('等待中'),
  pending: t('待审批'),
  input: t('待回答'),
  completed: t('已完成'),
  failed: t('失败'),
  interrupted: t('已中断'),
  unread: t('有新结果'),
}

const runtimeActivity: Record<ThreadView['status'], ThreadActivity> = {
  idle: 'idle', running: 'running', error: 'failed',
}

export function isThreadOutcome(value: unknown): value is ThreadOutcome {
  return value === 'completed' || value === 'failed' || value === 'interrupted'
}

/** 仍有工作在进行，包括本轮结束后的等待。 */
export function isWorkingStatus(value: SessionStatus | null): boolean {
  return value === 'running' || value === 'waiting'
}

export function isActiveThread(value: SessionStatus): boolean {
  return isWorkingStatus(value) || value === 'pending' || value === 'input'
}

export function threadActivityFromStatus(value: unknown): ThreadActivity | undefined {
  const raw = typeof value === 'object' && value !== null ? value as { type?: unknown; activeFlags?: unknown } : null
  switch (raw?.type ?? value) {
    case 'active': {
      const flags = Array.isArray(raw?.activeFlags) ? raw.activeFlags : []
      if (flags.includes('waitingOnApproval')) return 'pending'
      return flags.includes('waitingOnUserInput') ? 'input' : 'running'
    }
    case 'systemError': return 'failed'
    case 'idle':
    case 'notLoaded': return 'idle'
    default: return undefined
  }
}

function isQuestion(approval: unknown): boolean {
  const questions = typeof approval === 'object' && approval !== null ? (approval as { questions?: unknown }).questions : undefined
  return Array.isArray(questions) && questions.length > 0
}

type SessionView = Pick<ThreadView, 'activity' | 'status' | 'backgroundTasks' | 'turns' | 'acknowledgedTurnId'> &
  { pendingApprovals: readonly unknown[] }
type SessionThreads = Readonly<Record<string, ThreadView>>

const activeSubagentParents = new WeakMap<SessionThreads, ReadonlySet<string>>()

function hasActiveSubagent(threads: SessionThreads | undefined, threadId: string): boolean {
  if (!threads) return false
  let parents = activeSubagentParents.get(threads)
  if (!parents) {
    const active = new Set<string>()
    for (const child of Object.values(threads)) {
      // 委派卡片中的状态是工具返回时的快照，不能用来判断子会话现在是否还在运行。
      if (child.subagent && isActiveThread(sessionStatus(child))) active.add(child.subagent.parentThreadId)
    }
    activeSubagentParents.set(threads, active)
    parents = active
  }
  return parents.has(threadId)
}

/** 后台任务统一在右上角查看，消息区只提示仍在运行的独立子会话。 */
export function subagentProgressLabel(threads: SessionThreads | undefined, threadId: string | null): string | undefined {
  if (threadId && hasActiveSubagent(threads, threadId)) return t('子代理仍在处理…')
}

export function sessionStatus(
  view?: SessionView,
  listed?: ThreadActivity,
  unread = false,
): SessionStatus {
  // 只剩 Agent 提问时是在等用户回答，不是审批，与卡片上的“等待回答”保持一致。
  if (view?.pendingApprovals.length) return view.pendingApprovals.every(isQuestion) ? 'input' : 'pending'
  const activity = view?.activity ?? (view ? runtimeActivity[view.status] : listed) ?? 'idle'
  if (unread && (activity === 'idle' || activity === 'completed')) return 'unread'
  return activity
}

/** 会话是否仍有工作，包括只剩后台命令。归档、删除等会结束这些工作的操作据此确认。 */
export function threadHasActivity(status: SessionStatus, view?: Pick<ThreadView, 'backgroundTasks'>): boolean {
  return isActiveThread(status) || !!view?.backgroundTasks?.length
}

/** 会话状态包括后台任务，发送和中断仍依据当前轮次。只剩后台命令时照常显示本轮结果。 */
export function sessionDisplayStatus(view?: SessionView, listed?: ThreadActivity, unread = false): SessionStatus {
  // 中途接回时可能只收到后台任务或单个条目的完成通知。此时视图的默认 idle 不能覆盖列表里的轮次状态。
  const latest = view?.turns?.at(-1)
  const partial = view?.status === 'idle' && view.activity === undefined && !view.pendingApprovals.length &&
    (view.backgroundTasks || (latest && !latest.outcome))
  const status = sessionStatus(partial ? undefined : view, listed, unread)
  if (!isActiveThread(status) && view?.backgroundTasks?.some((task) => !isBackgroundCommand(task.type))) return 'waiting'
  if (!unread && view?.acknowledgedTurnId && isThreadOutcome(status)) {
    if (status === latest?.outcome && (view.acknowledgedTurnId === latest.id ||
      view.acknowledgedTurnId === latest.promptSuggestionTurnId)) return 'idle'
  }
  return status
}

export function threadDisplayStatus(threads: SessionThreads | undefined, threadId: string, listed?: ThreadActivity, unread = false): SessionStatus {
  const status = sessionDisplayStatus(threads?.[threadId], listed, unread)
  return !isActiveThread(status) && hasActiveSubagent(threads, threadId) ? 'waiting' : status
}
