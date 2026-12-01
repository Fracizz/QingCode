import type { AgentKind } from './messages'

export const QUOTA_ACTIVITY_EVENT = 'agent.quotaActivity'
export const CLAUDE_USAGE_MIN_INTERVAL_MS = 2 * 60_000

export type QuotaActivityEvent = {
  agent: AgentKind
  active: boolean
  /** 目标机计算出的空闲时长，避免两台设备的时钟差影响判断。 */
  idleForMs: number | null
  attached: boolean
}
