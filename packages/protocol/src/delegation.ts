import { isAgentKind, type AgentKind } from './messages'
import { isAbsoluteTargetPath } from './projectDirs'
import type { ScheduleAccessMode, ScheduleRuntime } from './schedule'

export const DELEGATION = {
  run: 'delegation.run',
  send: 'delegation.send',
  stop: 'delegation.stop',
  read: 'delegation.read',
  list: 'delegation.list',
  diff: 'delegation.diff',
  cleanup: 'delegation.cleanup',
  update: 'delegation.update',
} as const

export type DelegationStatus = 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted'

export type DelegationTask = {
  id: string
  agent: AgentKind
  cwd: string
  threadId?: string
  status: DelegationStatus
  result?: string
  error?: string
  turns: number
  createdAt: number
  updatedAt: number
  worktree?: { path: string; branch: string; base: string }
  changes?: number
}

export type DelegationRunParams = {
  id: string
  agent: AgentKind
  cwd: string
  prompt: string
  access?: ScheduleAccessMode
  model?: string | null
  effort?: string | null
  runtime: ScheduleRuntime
  worktree?: { base?: string }
}

export type DelegationDiff = {
  /** encoding 为 base64 时是补丁原始字节的 base64（补丁含非 UTF-8 文本时）。 */
  patch: string
  base: string
  head: string
  files: number
  encoding?: 'base64'
  truncated?: true
}

export type DelegationSendParams = Pick<DelegationRunParams, 'id' | 'prompt'> &
  Partial<Pick<DelegationRunParams, 'runtime' | 'access' | 'model' | 'effort'>>

export interface DelegationMethods {
  'delegation.run': { params: DelegationRunParams; result: DelegationTask }
  'delegation.send': { params: DelegationSendParams; result: DelegationTask }
  'delegation.stop': { params: { id: string }; result: DelegationTask }
  'delegation.read': { params: { id: string }; result: DelegationTask }
  'delegation.list': { params: Record<string, never>; result: DelegationTask[] }
  'delegation.diff': { params: { id: string }; result: DelegationDiff }
  'delegation.cleanup': { params: { id: string }; result: DelegationTask }
}

export type DelegationBridgeAction =
  | { operation: 'targets' }
  | { operation: 'start'; target: string; agent: AgentKind; cwd: string; prompt: string; worktree?: { base?: string } }
  | { operation: 'read'; id: string }
  | { operation: 'send'; id: string; prompt: string }
  | { operation: 'stop'; id: string }
  | { operation: 'diff'; id: string }
  | { operation: 'list' }

const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && value.trim() !== '' && !value.includes('\0')

export function parseDelegationBridgeAction(value: unknown): DelegationBridgeAction | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { operation, target, agent, cwd, prompt, id, worktree } = value as Record<string, unknown>
  if (operation === 'targets' || operation === 'list') return { operation }
  if (operation === 'start' && bounded(target, 128) && isAgentKind(agent) &&
      bounded(cwd, 4096) && cwd.trim() === cwd && isAbsoluteTargetPath(cwd) && bounded(prompt, 32000)) {
    if (worktree === undefined) return { operation, target, agent, cwd, prompt }
    if (!worktree || typeof worktree !== 'object' || Array.isArray(worktree)) return
    const { base } = worktree as Record<string, unknown>
    if (base !== undefined && (!bounded(base, 250) || base.startsWith('-'))) return
    return { operation, target, agent, cwd, prompt, worktree: base === undefined ? {} : { base } }
  }
  if (!bounded(id, 128)) return
  if (operation === 'read' || operation === 'stop' || operation === 'diff') return { operation, id }
  if (operation === 'send' && bounded(prompt, 32000)) return { operation, id, prompt }
}

export function isTerminalDelegationStatus(status: DelegationStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted'
}

export function parseDelegationTask(value: unknown): DelegationTask | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { id, agent, cwd, threadId, status, result, error, turns, createdAt, updatedAt, worktree, changes } = value as Record<string, unknown>
  if (!bounded(id, 128) || !isAgentKind(agent) || !bounded(cwd, 4096) ||
      (status !== 'starting' && status !== 'running' && status !== 'waiting' && status !== 'completed' &&
       status !== 'failed' && status !== 'interrupted') ||
      (threadId !== undefined && !bounded(threadId, 4096)) ||
      (result !== undefined && (typeof result !== 'string' || result.length > 8000)) ||
      (error !== undefined && !bounded(error, 4096)) ||
      typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 0 ||
      typeof createdAt !== 'number' || !Number.isFinite(createdAt) ||
      typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) ||
      (changes !== undefined && (typeof changes !== 'number' || !Number.isSafeInteger(changes) || changes < 0))) return
  const task: DelegationTask = { id, agent, cwd, threadId, status, result, error, turns, createdAt, updatedAt }
  if (worktree !== undefined) {
    if (!worktree || typeof worktree !== 'object' || Array.isArray(worktree)) return
    const { path, branch, base } = worktree as Record<string, unknown>
    if ((path !== '' && (!bounded(path, 4096) || !isAbsoluteTargetPath(path))) ||
        !bounded(branch, 255) || !bounded(base, 250)) return
    task.worktree = { path, branch, base }
  }
  if (changes !== undefined) task.changes = changes
  return task
}

/** 两端只在业务字段变化时推送，保留时间戳用于乱序保护。 */
export function sameDelegationTaskState(a: DelegationTask, b: DelegationTask): boolean {
  return a.status === b.status && a.result === b.result && a.error === b.error && a.turns === b.turns && a.changes === b.changes &&
    a.worktree?.path === b.worktree?.path && a.worktree?.branch === b.worktree?.branch && a.worktree?.base === b.worktree?.base
}

export const AGENT_TOOL_GUIDE_START = '<qingcode-agent-tool>'
export const AGENT_TOOL_GUIDE_END = '</qingcode-agent-tool>'

export function withoutAgentToolGuide(text: string): string {
  return text.replace(/(?:^|\n)<qingcode-agent-tool>\n[\s\S]*?\n<\/qingcode-agent-tool>(?=\n|$)/g, '')
}
