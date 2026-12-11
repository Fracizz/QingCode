import { isTerminalDelegationStatus } from '@qn/protocol'
import type { DelegatedTask } from './backendApi'

/** 有独立工作区记录、已结束、且不是已知没有改动的任务才能审阅。 */
export function canReview(task: DelegatedTask): boolean {
  return !!task.worktree && isTerminalDelegationStatus(task.status) && task.changes !== 0 && !!task.worktree.path
}

export function delegationNeedsAttention(task: DelegatedTask): boolean {
  return task.status === 'waiting' || task.status === 'failed' ||
    (task.status === 'completed' && (task.initiator === 'user' || !!task.workerBranch) && canReview(task) && !task.applied)
}

/** 只忽略当前这一轮的提醒。没有审批 ID 的提问和终端提示用当前摘要区分。 */
export function delegationAttentionKey(task: DelegatedTask): string | null {
  if (!delegationNeedsAttention(task)) return null
  const requestId = task.pendingApproval?.requestId
  if (task.status === 'waiting') {
    return JSON.stringify([task.status, task.turns, requestId, requestId === undefined ? task.activity : undefined])
  }
  return JSON.stringify([task.status, task.turns, task.status === 'failed' ? task.error : undefined])
}
