import { t } from '../../protocol/src/i18n'
import type { ThreadView } from './conversation'

export type ThreadOutcome = 'completed' | 'failed' | 'interrupted'
export type ThreadActivity = ThreadOutcome | 'idle' | 'running' | 'pending' | 'input'
export type SessionStatus = ThreadActivity | 'unread'

export const sessionStatusLabels: Record<SessionStatus, string> = {
  idle: t('空闲'),
  running: t('运行中'),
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

export function isActiveThread(value: SessionStatus): boolean {
  return value === 'running' || value === 'pending' || value === 'input'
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

export function backgroundWorkLabel(threads: SessionThreads | undefined, threadId: string | null): string | undefined {
  if (!threadId) return undefined
  const tasks = threads?.[threadId]?.backgroundTasks
  if (tasks?.some(({ type }) => type === 'local_agent' || type === 'remote_agent') || hasActiveSubagent(threads, threadId)) {
    return t('子代理仍在处理…')
  }
  const wakeup = tasks?.find(({ type }) => type === 'claude_wakeup')
  if (wakeup) return wakeup.description
  if (tasks?.length) return t('后台任务仍在运行…')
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

/** 会话状态包括后台任务，发送和中断仍依据当前轮次。 */
export function sessionDisplayStatus(view?: SessionView, listed?: ThreadActivity, unread = false): SessionStatus {
  // 后台任务可能在读取对话前到达。只有任务的视图仍借用会话列表的轮次状态。
  const onlyBackground = view?.backgroundTasks && view.activity === undefined && view.status === 'idle' && !view.pendingApprovals.length
  const status = sessionStatus(onlyBackground ? undefined : view, listed, unread)
  if (view?.backgroundTasks?.length && status !== 'pending' && status !== 'input') return 'running'
  if (!unread && view?.acknowledgedTurnId && isThreadOutcome(status)) {
    const latest = view.turns?.at(-1)
    if (status === latest?.outcome && (view.acknowledgedTurnId === latest.id ||
      view.acknowledgedTurnId === latest.promptSuggestionTurnId)) return 'idle'
  }
  return status
}

export function threadDisplayStatus(threads: SessionThreads | undefined, threadId: string, listed?: ThreadActivity, unread = false): SessionStatus {
  const status = sessionDisplayStatus(threads?.[threadId], listed, unread)
  return !isActiveThread(status) && hasActiveSubagent(threads, threadId) ? 'running' : status
}
