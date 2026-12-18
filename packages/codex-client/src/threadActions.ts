import { t } from '../../protocol/src/i18n'
import type { ThreadGoal, ThreadGoalSetParams, ThreadGoalStatus } from './codex-types'
import { CodexRpcError, type CodexRpc } from './rpc'

export type ThreadActionRpc = Pick<CodexRpc, 'request' | 'onNotification'>
export type GoalChanges = Pick<ThreadGoalSetParams, 'objective' | 'tokenBudget'> & { status?: 'active' | 'paused' }

export function watchThreadGoal(rpc: ThreadActionRpc, threadId: string, onGoal: (goal: ThreadGoal | null) => void, onError: (error: unknown) => void) {
  let disposed = false
  let revision = 0
  const publish = (goal: ThreadGoal | null) => {
    if (disposed) return
    revision++
    onGoal(goal)
  }
  const unsubscribe = rpc.onNotification((note) => {
    if (note.method === 'thread/goal/updated' && note.params.threadId === threadId) publish(note.params.goal)
    else if (note.method === 'thread/goal/cleared' && note.params.threadId === threadId) publish(null)
  })
  return {
    async load() {
      const before = revision
      try {
        const { goal } = await rpc.request('thread/goal/get', { threadId })
        if (revision === before) publish(goal)
      } catch (error) {
        if (revision === before && !disposed) onError(error)
      }
    },
    async update(changes: GoalChanges | null) {
      const before = revision
      // 只有用户在表单中显式提交时才声明 user 来源。
      let goal: ThreadGoal | null = null
      if (changes) ({ goal } = await rpc.request('thread/goal/set', { threadId, ...changes, origin: 'user' }))
      else await rpc.request('thread/goal/clear', { threadId, origin: 'user' })
      if (revision === before) publish(goal)
    },
    dispose() { disposed = true; unsubscribe() },
  }
}

export function goalStatusLabel(status: ThreadGoalStatus): string {
  switch (status) {
    case 'active': return t('进行中')
    case 'paused': return t('已暂停')
    case 'blocked': return t('目标受阻')
    case 'usageLimited': return t('当前额度已用完')
    case 'budgetLimited': return t('目标预算已用完')
    case 'complete': return t('已完成')
  }
}

export function goalDraftChanges(objective: string, budget: string, goal: ThreadGoal | null): GoalChanges | undefined {
  const text = objective.trim()
  const tokenBudget = budget.trim() ? Number(budget) : null
  if (!text || [...text].length > 4000 || (tokenBudget !== null && (!/^\d+$/.test(budget.trim()) || !Number.isSafeInteger(tokenBudget) || tokenBudget < 1))) return
  if (!goal || text !== goal.objective) return { objective: text, tokenBudget, status: 'active' }
  return tokenBudget !== goal.tokenBudget ? { tokenBudget } : undefined
}

export function threadActionError(error: unknown): string {
  if (error instanceof CodexRpcError && error.code === -32601) return t('当前目标的 Codex 版本暂不支持此操作')
  return error instanceof Error && error.message ? error.message : t('对话操作失败')
}
