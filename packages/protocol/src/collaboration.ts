import type { AgentKind } from './messages'
import type { ScheduleRuntime } from './schedule'

/** Agents that can start other chats and be started by them. Both have per-request approvals. */
export const COLLABORATION_AGENTS = ['codex', 'claude'] as const
export type CollaborationAgent = (typeof COLLABORATION_AGENTS)[number]

export const isCollaborationAgent = (value: unknown): value is CollaborationAgent =>
  COLLABORATION_AGENTS.includes(value as CollaborationAgent)

export type CollaborationStatus =
  | 'starting' | 'running'
  /** An approval or question is waiting for the user. */
  | 'waiting'
  | 'completed' | 'failed' | 'interrupted' | 'rateLimited'

export type CollaborationChild = {
  id: string
  agent: CollaborationAgent
  /** Missing until the Agent has created the chat. */
  threadId?: string
  title: string
  status: CollaborationStatus
  at: number
}

/** What the user sees for one chat. The grant that its Agent uses is never part of it. */
export type CollaborationState = {
  enabled: boolean
  children: CollaborationChild[]
  /** The chat that started this one. */
  parent?: { agent: CollaborationAgent; threadId: string }
}

export type CollaborationSetParams = {
  agent: AgentKind
  threadId: string
  cwd: string
  enabled: boolean
  /** Added by the desktop backend. Only these Agents can be started, each with the user's own configuration. */
  runtimes?: Partial<Record<CollaborationAgent, ScheduleRuntime>>
}

/** Reply to the `qn chat` commands. */
export type CollaborationReadResult = CollaborationChild & { result?: string; truncated?: boolean; reason?: string }
