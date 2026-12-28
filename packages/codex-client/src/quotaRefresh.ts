import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import { isAgentKind, type AgentKind } from '../../protocol/src/messages'
import { USAGE_MIN_INTERVAL_MS, type QuotaActivityEvent } from '../../protocol/src/quotaActivity'
import { CodexRpcError } from './rpc'
import { claudeQuotaBlocked, type ClaudeRateLimitSnapshot } from './rateLimits'

export { QUOTA_ACTIVITY_EVENT } from '../../protocol/src/quotaActivity'

export const QUOTA_IDLE_MS = 15 * 60_000
export const QUOTA_POLL_CHECK_MS = 60_000
export const DEFAULT_CODEX_QUOTA_REFRESH_MINUTES = 30
const CODEX_MANUAL_QUOTA_INTERVAL_MS = 5 * 60_000
export const CODEX_QUOTA_REFRESH_OPTIONS = [5, 10, 15, 30, 45, 60, 90, 120, 180, 240, 360] as const
const CLAUDE_CACHE_IDLE_MS = 10 * 60_000
export type QuotaRefreshReason = 'automatic' | 'manual' | 'revalidate'
export type ClaudeQuotaRefreshReason = QuotaRefreshReason | 'detail'

const claudeRefreshPriority: Record<ClaudeQuotaRefreshReason, number> = {
  automatic: 0,
  detail: 1,
  manual: 2,
  revalidate: 2,
}

/** 同级或低优先级读取复用在途结果。更高优先级等待后再判断读取资格。 */
export function needsClaudeQuotaFollowup(requested: ClaudeQuotaRefreshReason, pending: ClaudeQuotaRefreshReason): boolean {
  return claudeRefreshPriority[requested] > claudeRefreshPriority[pending]
}

export function isCodexQuotaRefreshMinutes(value: unknown): value is number {
  return CODEX_QUOTA_REFRESH_OPTIONS.some((minutes) => minutes === value)
}

export function codexQuotaRefreshLabel(minutes: number): string {
  if (minutes === DEFAULT_CODEX_QUOTA_REFRESH_MINUTES) return t('{minutes} 分钟（默认）', { minutes })
  if (minutes === 60) return t('1 小时')
  if (minutes % 60 === 0) return t('{hours} 小时', { hours: minutes / 60 })
  return t('{minutes} 分钟', { minutes })
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export async function requestClaudeRateLimits(
  rpc: { request(method: 'account/rateLimits/read' | 'qingcode/claude/quota/read', params: { mode: 'cache' | 'detail' } | Record<string, never>): Promise<unknown> },
  reason: ClaudeQuotaRefreshReason,
  snapshot: ClaudeRateLimitSnapshot | null | undefined,
): Promise<unknown> {
  if (reason === 'manual' || reason === 'revalidate') return rpc.request('account/rateLimits/read', {})
  try {
    return await rpc.request('qingcode/claude/quota/read', { mode: reason === 'detail' ? 'detail' : 'cache' })
  } catch (error) {
    // 旧 daemon、直连白名单或手机网关只支持原读取方法，且可能为此启动 CLI。
    if (!(error instanceof CodexRpcError) ||
      (error.code !== -32601 && !(error.code === -32000 && error.data === 'forbidden') &&
        record(error.data)?.code !== 'forbidden')) throw error
    const now = Date.now()
    const hasBothCurrentWindows = [snapshot?.primary, snapshot?.secondary]
      .every((window) => window?.resetsAt != null && window.resetsAt * 1000 > now)
    if (reason === 'detail' && !hasBothCurrentWindows && !claudeQuotaBlocked(snapshot, now)) return rpc.request('account/rateLimits/read', {})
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

  constructor(private readonly codexRefreshMinutes = () => DEFAULT_CODEX_QUOTA_REFRESH_MINUTES) {}

  observe(key: string, event: QuotaActivityEvent, now = Date.now()): void {
    this.reported.add(key)
    const age = event.idleForMs
    const idleLimit = event.agent === 'claude' ? CLAUDE_CACHE_IDLE_MS : QUOTA_IDLE_MS
    this.activity.set(key, event.active ? Infinity : age === null ? -Infinity : now + idleLimit - age)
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
    if (!AGENT_CAPABILITIES[agent].rateLimits && !(AGENT_CAPABILITIES[agent].openCodeGoQuota && reason === 'automatic')) return false
    if (reason === 'manual' || reason === 'revalidate') return true
    if (reason === 'detail') return agent === 'claude' && visible
    return visible && (this.activity.get(key) ?? -Infinity) > now
  }

  begin(key: string, agent: AgentKind, reason: ClaudeQuotaRefreshReason, visible: boolean, now = Date.now()): boolean {
    if (!this.allows(key, agent, reason, visible, now)) return false
    const reads = reason === 'detail' ? this.lastDetailRead : this.lastRead
    const interval = agent !== 'claude'
      ? (reason === 'automatic' ? this.codexRefreshMinutes() * 60_000 : CODEX_MANUAL_QUOTA_INTERVAL_MS)
      : USAGE_MIN_INTERVAL_MS
    // 兑换或窗口重置后的确认需要立即读取；Claude 的手动探测由 daemon 统一节流。
    if (reason !== 'revalidate' && (agent === 'codex' || reason !== 'manual')
      && now - (reads.get(key) ?? -Infinity) < interval) return false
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
