import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { isAgentKind, type AgentKind } from '../../protocol/src/messages'
import { CLAUDE_USAGE_MIN_INTERVAL_MS, type QuotaActivityEvent } from '../../protocol/src/quotaActivity'
import { CodexRpcError } from './rpc'
import { claudeQuotaBlocked, type ClaudeRateLimitSnapshot } from './rateLimits'

export { QUOTA_ACTIVITY_EVENT } from '../../protocol/src/quotaActivity'

export const QUOTA_IDLE_MS = 10 * 60_000
const MIN_READ_INTERVAL_MS = 60_000
export type QuotaRefreshReason = 'automatic' | 'manual'
export type ClaudeQuotaRefreshReason = QuotaRefreshReason | 'detail'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export async function requestClaudeRateLimits(
  rpc: { request(method: 'account/rateLimits/read' | 'qingcode/claude/quota/read', params: { mode: 'cache' | 'detail' } | Record<string, never>): Promise<unknown> },
  reason: ClaudeQuotaRefreshReason,
  snapshot: ClaudeRateLimitSnapshot | null | undefined,
): Promise<unknown> {
  if (reason === 'manual') return rpc.request('account/rateLimits/read', {})
  try {
    return await rpc.request('qingcode/claude/quota/read', { mode: reason === 'detail' ? 'detail' : 'cache' })
  } catch (error) {
    // 旧 daemon 或旧手机网关只支持原读取方法，且可能为此启动 CLI。
    if (!(error instanceof CodexRpcError) || (error.code !== -32601 && record(error.data)?.code !== 'forbidden')) throw error
    const hasCurrentWindow = [snapshot?.primary, snapshot?.secondary]
      .some((window) => window?.resetsAt != null && window.resetsAt * 1000 > Date.now())
    if (reason === 'detail' && !hasCurrentWindow && !claudeQuotaBlocked(snapshot)) return rpc.request('account/rateLimits/read', {})
    return undefined
  }
}

export function readQuotaActivity(value: unknown): QuotaActivityEvent | null {
  const data = record(value)
  if (!data || !isAgentKind(data.agent) || typeof data.active !== 'boolean' || typeof data.attached !== 'boolean') return null
  const age = data.idleForMs
  if (age !== null && (typeof age !== 'number' || !Number.isFinite(age) || age < 0)) return null
  return { agent: data.agent, active: data.active, idleForMs: age, attached: data.attached }
}

/** 每个调用方使用自己的会话键，自动资格和请求间隔独立于额度快照的年龄。 */
export class QuotaRefreshPolicy {
  private readonly activity = new Map<string, number>()
  private readonly reported = new Set<string>()
  private readonly lastRead = new Map<string, number>()
  private readonly lastDetailRead = new Map<string, number>()

  observe(key: string, event: QuotaActivityEvent, now = Date.now()): void {
    this.reported.add(key)
    const age = event.idleForMs
    this.activity.set(key, event.active ? Infinity : age === null ? -Infinity : now + QUOTA_IDLE_MS - age)
  }

  /** 旧 daemon 只使用协议里明确给出的轮次时间，接收回放本身不是活动。 */
  observeLegacyTurn(key: string, value: unknown, now = Date.now()): boolean {
    if (this.reported.has(key)) return false
    const note = record(value)
    if (note?.method !== 'turn/started' && note?.method !== 'turn/completed') return false
    const turn = record(record(note.params)?.turn)
    const timestamp = note.method === 'turn/started' ? turn?.startedAt : turn?.completedAt
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return false
    const time = timestamp * 1000
    if (time > now + 60_000 || time + QUOTA_IDLE_MS <= now) return false
    const until = Math.min(time, now) + QUOTA_IDLE_MS
    if (until <= (this.activity.get(key) ?? -Infinity)) return false
    this.activity.set(key, until)
    return true
  }

  allows(key: string, agent: AgentKind, reason: ClaudeQuotaRefreshReason, visible: boolean, now = Date.now()): boolean {
    if (!AGENT_CAPABILITIES[agent].rateLimits) return false
    if (reason === 'manual') return true
    if (reason === 'detail') return agent === 'claude' && visible
    return visible && (this.activity.get(key) ?? -Infinity) > now
  }

  begin(key: string, agent: AgentKind, reason: ClaudeQuotaRefreshReason, visible: boolean, now = Date.now()): boolean {
    if (!this.allows(key, agent, reason, visible, now)) return false
    const reads = reason === 'detail' ? this.lastDetailRead : this.lastRead
    const interval = reason === 'detail' ? CLAUDE_USAGE_MIN_INTERVAL_MS : MIN_READ_INTERVAL_MS
    if (reason !== 'manual' && now - (reads.get(key) ?? -Infinity) < interval) return false
    reads.set(key, now)
    if (agent === 'claude' && reason === 'manual') this.lastDetailRead.set(key, now)
    return true
  }

  detach(key: string): void {
    this.activity.delete(key)
    this.reported.delete(key)
  }

  reset(key: string): void {
    this.detach(key)
    this.lastRead.delete(key)
    this.lastDetailRead.delete(key)
  }

  clear(): void {
    this.activity.clear()
    this.reported.clear()
    this.lastRead.clear()
    this.lastDetailRead.clear()
  }
}
