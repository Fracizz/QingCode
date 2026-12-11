// 跨目标派发（T55）的纯逻辑：设置编辑、任务排序与唤醒主控的判断和文案。
import { defaultScheduleAccess, isTerminalDelegationStatus, scheduleAccessModes, type AgentKind, type ScheduleAccessMode } from '@qn/protocol'
import { t } from '@qn/codex-client'
import type { DelegatedTask, DelegationSettings, DelegationWorker } from '../../../../shared/backendApi'

export const DELEGATION_AGENTS: readonly AgentKind[] = ['codex', 'claude', 'pi']
export const MAX_RUNNING_RANGE = [1, 8] as const
/** 唤醒消息里结果摘要的长度上限：完整结果由主控用 read 取，避免把长输出塞进主控上下文。 */
export const WAKE_RESULT_LIMIT = 1200

export const DEFAULT_DELEGATION_SETTINGS: DelegationSettings = {
  enabled: false, coordinators: [], workers: [], maxRunning: 4,
}

export function setCoordinator(settings: DelegationSettings, targetId: string, on: boolean): DelegationSettings {
  const rest = settings.coordinators.filter((id) => id !== targetId)
  return { ...settings, coordinators: on ? [...rest, targetId] : rest }
}

export function workerOf(settings: DelegationSettings, targetId: string): DelegationWorker | undefined {
  return settings.workers.find((worker) => worker.targetId === targetId)
}

/** 新加入的执行方默认只开放 Codex，档位取各 Agent 的默认档位（不在这里放权）。 */
export function setWorker(settings: DelegationSettings, targetId: string, on: boolean): DelegationSettings {
  const rest = settings.workers.filter((worker) => worker.targetId !== targetId)
  return { ...settings, workers: on ? [...rest, workerOf(settings, targetId) ?? { targetId, agents: ['codex'] }] : rest }
}

export function setWorkerAgent(settings: DelegationSettings, targetId: string, agent: AgentKind, on: boolean): DelegationSettings {
  return updateWorker(settings, targetId, (worker) => {
    const agents = worker.agents.filter((item) => item !== agent)
    return { ...worker, agents: on ? DELEGATION_AGENTS.filter((item) => item === agent || agents.includes(item)) : agents }
  })
}

export function workerAccess(worker: DelegationWorker, agent: AgentKind): ScheduleAccessMode {
  const value = worker.access?.[agent]
  return value && scheduleAccessModes(agent).includes(value) ? value : defaultScheduleAccess(agent)
}

export function setWorkerAccess(settings: DelegationSettings, targetId: string, agent: AgentKind, access: ScheduleAccessMode): DelegationSettings {
  return updateWorker(settings, targetId, (worker) => ({ ...worker, access: { ...worker.access, [agent]: access } }))
}

function updateWorker(settings: DelegationSettings, targetId: string, change: (worker: DelegationWorker) => DelegationWorker): DelegationSettings {
  return { ...settings, workers: settings.workers.map((worker) => worker.targetId === targetId ? change(worker) : worker) }
}

export function clampMaxRunning(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DELEGATION_SETTINGS.maxRunning
  return Math.min(MAX_RUNNING_RANGE[1], Math.max(MAX_RUNNING_RANGE[0], Math.round(value)))
}

/** 进行中的排前面，其余按更新时间倒序。 */
export function sortTasks(tasks: Iterable<DelegatedTask>): DelegatedTask[] {
  return [...tasks].sort((a, b) => {
    const done = Number(isTerminalDelegationStatus(a.status)) - Number(isTerminalDelegationStatus(b.status))
    return done || b.updatedAt - a.updatedAt
  })
}

/**
 * 任务从未结束进入终态、且知道主控会话时才唤醒；同一任务每进入一次终态最多唤醒一次。
 * 用 id + 轮次做去重键：主控 send 追问后的新一轮结束时还要再唤醒。
 */
export function wakeKey(task: DelegatedTask): string {
  return `${task.id}:${task.turns}`
}

export function shouldWake(previous: DelegatedTask | undefined, task: DelegatedTask, woken: ReadonlySet<string>): boolean {
  if (!task.originThreadId || !isTerminalDelegationStatus(task.status) || woken.has(wakeKey(task))) return false
  return !previous || !isTerminalDelegationStatus(previous.status) || previous.turns !== task.turns
}

/** 终态且工作区还在时才能清理；运行中的任务由执行方拒绝，这里只决定是否显示入口。 */
export function canCleanup(task: DelegatedTask): boolean {
  return !!task.worktree?.path && isTerminalDelegationStatus(task.status)
}

export function statusLabel(status: DelegatedTask['status']): string {
  switch (status) {
    case 'starting': return t('启动中')
    case 'running': return t('运行中')
    case 'waiting': return t('等待你处理')
    case 'completed': return t('已完成')
    case 'failed': return t('失败')
    case 'interrupted': return t('已中断')
  }
}

export function clip(text: string, limit: number): string {
  const trimmed = text.trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed
}

/**
 * 唤醒主控的消息：给 Agent 读，固定用英文，和派发工具说明一致；
 * 摘要截断，提示用 read 拿完整结果。
 */
export function wakeText(task: DelegatedTask, workerName: string): string {
  const lines = [
    `[QingCode delegation] Task ${task.id} on ${workerName} (${task.agent}) finished with status: ${task.status}.`, // i18n-ignore: 发给 Agent 的固定英文
  ]
  if (task.error) lines.push(`Error: ${clip(task.error, 300)}`) // i18n-ignore: 发给 Agent 的固定英文
  if (task.result) lines.push('Result summary:', clip(task.result, WAKE_RESULT_LIMIT)) // i18n-ignore: 发给 Agent 的固定英文
  if (task.worktree) {
    // worktree 任务的代码改动经补丁交接（任务卡 §7），提示主控用 diff 取回。
    lines.push(`Worktree branch: ${task.worktree.branch}, changed files: ${task.changes ?? 0}. Use \`diff ${task.id} --out <file>\` and apply it with \`git apply --3way\` to review the changes.`) // i18n-ignore: 发给 Agent 的固定英文
  }
  lines.push(`Use the QingCode agents tool \`read ${task.id}\` for the full result, or \`send ${task.id}\` to follow up.`) // i18n-ignore: 发给 Agent 的固定英文
  return lines.join('\n')
}
