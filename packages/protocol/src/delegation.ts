import { isAgentKind, type AgentKind } from './messages'
import { isAbsoluteTargetPath } from './projectDirs'
import type { ScheduleAccessMode, ScheduleRuntime } from './schedule'

export const DELEGATION = {
  run: 'delegation.run',
  send: 'delegation.send',
  stop: 'delegation.stop',
  read: 'delegation.read',
  list: 'delegation.list',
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
}

export type DelegationSendParams = Pick<DelegationRunParams, 'id' | 'prompt'> &
  Partial<Pick<DelegationRunParams, 'runtime' | 'access' | 'model' | 'effort'>>

export interface DelegationMethods {
  'delegation.run': { params: DelegationRunParams; result: DelegationTask }
  'delegation.send': { params: DelegationSendParams; result: DelegationTask }
  'delegation.stop': { params: { id: string }; result: DelegationTask }
  'delegation.read': { params: { id: string }; result: DelegationTask }
  'delegation.list': { params: Record<string, never>; result: DelegationTask[] }
}

export type DelegationBridgeAction =
  | { operation: 'targets' }
  | { operation: 'start'; target: string; agent: AgentKind; cwd: string; prompt: string }
  | { operation: 'read'; id: string }
  | { operation: 'send'; id: string; prompt: string }
  | { operation: 'stop'; id: string }
  | { operation: 'list' }

const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && value.trim() !== '' && !value.includes('\0')

export function parseDelegationBridgeAction(value: unknown): DelegationBridgeAction | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { operation, target, agent, cwd, prompt, id } = value as Record<string, unknown>
  if (operation === 'targets' || operation === 'list') return { operation }
  if (operation === 'start' && bounded(target, 128) && isAgentKind(agent) &&
      bounded(cwd, 4096) && cwd.trim() === cwd && isAbsoluteTargetPath(cwd) && bounded(prompt, 32000)) {
    return { operation, target, agent, cwd, prompt }
  }
  if (!bounded(id, 128)) return
  if (operation === 'read' || operation === 'stop') return { operation, id }
  if (operation === 'send' && bounded(prompt, 32000)) return { operation, id, prompt }
}

export function isTerminalDelegationStatus(status: DelegationStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted'
}

export function parseDelegationTask(value: unknown): DelegationTask | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { id, agent, cwd, threadId, status, result, error, turns, createdAt, updatedAt } = value as Record<string, unknown>
  if (!bounded(id, 128) || !isAgentKind(agent) || !bounded(cwd, 4096) ||
      (status !== 'starting' && status !== 'running' && status !== 'waiting' && status !== 'completed' &&
       status !== 'failed' && status !== 'interrupted') ||
      (threadId !== undefined && !bounded(threadId, 4096)) ||
      (result !== undefined && (typeof result !== 'string' || result.length > 8000)) ||
      (error !== undefined && !bounded(error, 4096)) ||
      typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 0 ||
      typeof createdAt !== 'number' || !Number.isFinite(createdAt) ||
      typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return
  return { id, agent, cwd, threadId, status, result, error, turns, createdAt, updatedAt }
}

export const AGENT_TOOL_GUIDE_START = '<qingcode-agent-tool>'
export const AGENT_TOOL_GUIDE_END = '</qingcode-agent-tool>'

export function withoutAgentToolGuide(text: string): string {
  return text.replace(/(?:^|\n)<qingcode-agent-tool>\n[\s\S]*?\n<\/qingcode-agent-tool>(?=\n|$)/g, '')
}
