import { asRecord, finite, type Json } from '../agentV2'
import type { ClaudeStatusLine } from './statusLine'
import type { ClaudeUsageWindows } from './usageCli'

export const CLAUDE_CLI_USAGE_LIMIT_ID = 'claude-cli-usage'

export function emptyRateLimitsResponse(): Json {
  const snapshot = rateLimitSnapshot()
  return {
    ordinaryUsageAllowed: null,
    rateLimits: snapshot,
    rateLimitsByLimitId: { claude: snapshot },
    rateLimitResetCredits: null,
    accountId: null,
    rateLimitUpsell: null,
  }
}

export function rateLimitSnapshot(info: unknown = null): Json {
  const record = asRecord(info)
  // 没有限额事件时按 v2 契约返回全 null 快照，不能虚构利用率。
  if (!record) {
    return {
      limitId: null,
      limitName: null,
      normalModelSlug: null,
      primary: null,
      secondary: null,
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: null,
      rateLimitReachedType: null,
    }
  }
  const rejectedType = record.status === 'rejected' ? 'rate_limit_reached' : null
  // 新版 CLI 每轮都在同一事件的 unifiedWindows 里带上 5h/7d 利用率（SDK 公开类型尚未声明），
  // 只读取事件自带字段，缺失或格式不符时退回顶层 utilization。
  const windows = asRecord(record.unifiedWindows)
  const fiveHour = sdkWindow(windows?.five_hour, 300)
  const sevenDay = sdkWindow(windows?.seven_day, 10080)
  if (fiveHour || sevenDay) {
    return {
      limitId: CLAUDE_SDK_WINDOWS_LIMIT_ID,
      limitName: 'Claude SDK 限额窗口',
      normalModelSlug: null,
      primary: fiveHour,
      secondary: sevenDay,
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: null,
      rateLimitReachedType: rejectedType,
    }
  }
  const type = typeof record.rateLimitType === 'string' ? record.rateLimitType : ''
  const mins = type === 'five_hour' ? 300 : type.startsWith('seven_day') ? 10080 : null
  // 旧版只在接近/触发限额时上报顶层 utilization，缺省窗口不虚构百分比。
  const primary = sdkWindow(record, mins, true)
  return {
    limitId: 'claude',
    limitName: 'Claude（仅接近/触发限额时上报）',
    normalModelSlug: null,
    primary,
    secondary: null,
    credits: null,
    individualLimit: null,
    spendControlReached: null,
    planType: null,
    rateLimitReachedType: rejectedType,
  }
}

export const CLAUDE_SDK_WINDOWS_LIMIT_ID = 'claude-sdk-windows'

function windowResetsAt(value: unknown): number | null {
  return finite(asRecord(value)?.resetsAt)
}

/** 去掉已过重置时间的窗口；两个窗口都失效时返回 null。 */
export function activeSdkWindows(snapshot: Json, now = Date.now()): Json | null {
  const live = (value: unknown) => {
    const reset = windowResetsAt(value)
    return reset !== null && reset * 1000 > now ? value : null
  }
  const primary = live(snapshot.primary)
  const secondary = live(snapshot.secondary)
  return primary || secondary ? { ...snapshot, primary, secondary } : null
}

/** 下一个窗口重置的时间（秒），用于到点重新推送快照。 */
export function nextSdkWindowReset(snapshot: Json, now = Date.now()): number | null {
  const resets = [windowResetsAt(snapshot.primary), windowResetsAt(snapshot.secondary)]
    .filter((reset): reset is number => reset !== null && reset * 1000 > now)
  return resets.length ? Math.min(...resets) : null
}

/** utilization 为 0~1 的比例；resetsAt 兼容秒与毫秒。allowNullReset 仅用于旧版顶层字段。 */
function sdkWindow(value: unknown, windowDurationMins: number | null, allowNullReset = false): Json | null {
  const row = asRecord(value)
  const utilization = finite(row?.utilization)
  if (utilization === null || utilization < 0) return null
  const reset = finite(row?.resetsAt)
  const resetsAt = reset === null || reset <= 0 ? null : Math.abs(reset) > 1e11 ? reset / 1000 : reset
  if (resetsAt === null && !allowNullReset) return null
  // 比例换算成百分比时消除浮点误差（0.58 * 100 = 57.99…）
  return { usedPercent: Math.min(100, Math.round(utilization * 10_000) / 100), windowDurationMins, resetsAt }
}

/** 每个配置目录独立保留 SDK 限额，并与对应 CLI 状态栏读数合并。 */
export class ClaudeQuota {
  private sdkRateLimits = rateLimitSnapshot()
  private sdkObservedAt: number | null = null
  private sdkResetsAt: number | null = null
  private sdkResetTimer?: ReturnType<typeof setTimeout>
  private usage: (ClaudeUsageWindows & { observedAt: number }) | null = null
  private usageResetTimer?: ReturnType<typeof setTimeout>

  constructor(
    readonly statusLine: ClaudeStatusLine,
    private readonly onChange: () => void,
  ) {}

  close(): void {
    clearTimeout(this.sdkResetTimer)
    clearTimeout(this.usageResetTimer)
  }

  snapshot(): Json {
    const rejected = this.sdkRateLimits.rateLimitReachedType
    const active = this.sdkResetsAt === null || this.sdkResetsAt * 1000 > Date.now()
    if (rejected && active) {
      return { ...this.sdkRateLimits, observedAt: this.sdkObservedAt, rejectionResetsAt: this.sdkResetsAt }
    }
    const sdkWindows = this.sdkRateLimits.limitId === CLAUDE_SDK_WINDOWS_LIMIT_ID
      ? activeSdkWindows(this.sdkRateLimits)
      : null
    const line = this.statusLine.snapshot()
    const usage = this.usageSnapshot()
    // 状态栏、`/usage` 与 SDK 事件都是官方 CLI 的读数，取最新的一份。
    const cli = [
      line.primary || line.secondary ? { limitId: 'claude-statusline', limitName: 'Claude CLI 状态栏', ...line } : null,
      usage ? { limitId: CLAUDE_CLI_USAGE_LIMIT_ID, limitName: 'Claude CLI /usage', ...usage } : null,
    ].filter((source) => source !== null).sort((a, b) => (b.observedAt ?? 0) - (a.observedAt ?? 0))[0]
    if (cli && (!sdkWindows || (cli.observedAt ?? 0) > (this.sdkObservedAt ?? 0))) {
      return { ...rateLimitSnapshot(), ...cli }
    }
    if (sdkWindows) return { ...sdkWindows, observedAt: this.sdkObservedAt }
    return active && this.sdkRateLimits.limitId !== CLAUDE_SDK_WINDOWS_LIMIT_ID && this.sdkRateLimits.primary
      ? { ...this.sdkRateLimits, observedAt: this.sdkObservedAt }
      : rateLimitSnapshot()
  }

  /** 官方 CLI `/usage` 读到的订阅窗口；过了重置时间的窗口不再显示。 */
  ingestUsage(windows: ClaudeUsageWindows): void {
    this.usage = { ...windows, observedAt: Date.now() }
    this.scheduleUsageReset()
    this.onChange()
  }

  private usageSnapshot(): (ClaudeUsageWindows & { observedAt: number }) | null {
    if (!this.usage) return null
    const now = Date.now()
    const live = <T extends { resetsAt: number }>(window: T | null) => window && window.resetsAt * 1000 > now ? window : null
    const primary = live(this.usage.primary)
    const secondary = live(this.usage.secondary)
    return primary || secondary ? { primary, secondary, observedAt: this.usage.observedAt } : null
  }

  private scheduleUsageReset(): void {
    clearTimeout(this.usageResetTimer)
    const now = Date.now()
    const delay = Math.min(...[this.usage?.primary, this.usage?.secondary]
      .map((window) => window ? window.resetsAt * 1000 - now : Infinity)
      .filter((ms) => ms > 0))
    if (!Number.isFinite(delay) || delay > 2_147_483_647) return
    this.usageResetTimer = setTimeout(() => {
      this.onChange()
      this.scheduleUsageReset()
    }, Math.ceil(delay))
    this.usageResetTimer.unref()
  }

  ingest(info: unknown): void {
    const reset = finite(asRecord(info)?.resetsAt)
    this.sdkRateLimits = rateLimitSnapshot(info)
    this.sdkObservedAt = Date.now()
    this.sdkResetsAt = reset === null ? null : Math.abs(reset) > 1e11 ? reset / 1000 : reset
    this.scheduleSdkReset()
    this.onChange()
  }

  /** 到达拒绝或窗口的重置时间时重新推送，让界面移除过期读数。 */
  private scheduleSdkReset(): void {
    clearTimeout(this.sdkResetTimer)
    const limits = this.sdkRateLimits
    const now = Date.now()
    const candidates: number[] = []
    if (limits.limitId === CLAUDE_SDK_WINDOWS_LIMIT_ID) {
      const next = nextSdkWindowReset(limits, now)
      if (next !== null) candidates.push(next)
    }
    if (this.sdkResetsAt !== null && (limits.rateLimitReachedType || limits.primary)) candidates.push(this.sdkResetsAt)
    const delay = Math.min(...candidates.map((at) => at * 1000 - now).filter((ms) => ms > 0))
    if (!Number.isFinite(delay) || delay > 2_147_483_647) return
    this.sdkResetTimer = setTimeout(() => {
      this.onChange()
      this.scheduleSdkReset()
    }, Math.ceil(delay))
    this.sdkResetTimer.unref()
  }
}
