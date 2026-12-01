import { asRecord, finite, type Json } from '../agentV2'
import type { ClaudeStatusLine } from './statusLine'
import { CLAUDE_USAGE_PROBE_MIN_INTERVAL_MS, type ClaudeUsageWindows } from './usageCli'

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
  const type = typeof record.rateLimitType === 'string' ? record.rateLimitType : ''
  if (fiveHour || sevenDay) {
    return {
      limitId: CLAUDE_SDK_WINDOWS_LIMIT_ID,
      limitName: 'Claude SDK 限额窗口',
      normalModelSlug: null,
      primary: fiveHour ?? (type === 'five_hour' ? sdkWindow(record, 300) : null),
      secondary: sevenDay ?? (type === 'seven_day' ? sdkWindow(record, 10080) : null),
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: null,
      rateLimitReachedType: rejectedType,
    }
  }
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

const quotaSources = {
  sdk: { limitId: CLAUDE_SDK_WINDOWS_LIMIT_ID, limitName: 'Claude SDK 限额窗口' },
  statusLine: { limitId: 'claude-statusline', limitName: 'Claude CLI 状态栏' },
  usage: { limitId: CLAUDE_CLI_USAGE_LIMIT_ID, limitName: 'Claude CLI /usage' },
}

type QuotaWindow = {
  value: Json
  source: keyof typeof quotaSources
  observedAt: number
  expiresAt: number
}

/** 每个配置目录独立保留限额。各窗口的更新和过期互不影响。 */
export class ClaudeQuota {
  private sdkRateLimits = rateLimitSnapshot()
  private sdkObservedAt: number | null = null
  private sdkResetsAt: number | null = null
  private windows: Record<'primary' | 'secondary', QuotaWindow | null> = { primary: null, secondary: null }
  private resetTimer?: ReturnType<typeof setTimeout>

  constructor(
    readonly statusLine: ClaudeStatusLine,
    private readonly onChange: () => void,
  ) {}

  close(): void {
    clearTimeout(this.resetTimer)
  }

  snapshot(): Json {
    const now = Date.now()
    const rejected = this.sdkRateLimits.rateLimitReachedType
    const active = this.sdkResetsAt === null || this.sdkResetsAt * 1000 > now
    if (rejected && active) {
      return { ...this.sdkRateLimits, observedAt: this.sdkObservedAt, rejectionResetsAt: this.sdkResetsAt }
    }
    const line = this.statusLine.snapshot(now)
    const latest = (key: 'primary' | 'secondary') => {
      const cached = this.windows[key]
      const live = cached && cached.expiresAt > now ? cached : null
      const reading = line[key]
      return reading && (!live || reading.at > live.observedAt)
        ? { value: reading.window, source: 'statusLine' as const, observedAt: reading.at }
        : live
    }
    const primary = latest('primary')
    const secondary = latest('secondary')
    const newest = primary && secondary
      ? (primary.observedAt >= secondary.observedAt ? primary : secondary)
      : primary ?? secondary
    if (newest) {
      return {
        ...rateLimitSnapshot(),
        ...quotaSources[newest.source],
        primary: primary?.value ?? null,
        secondary: secondary?.value ?? null,
        observedAt: newest.observedAt,
        ...(primary && secondary && primary.source !== secondary.source ? { mixedSources: true } : {}),
      }
    }
    return active && this.sdkRateLimits.limitId !== CLAUDE_SDK_WINDOWS_LIMIT_ID && this.sdkRateLimits.primary
      ? { ...this.sdkRateLimits, observedAt: this.sdkObservedAt }
      : rateLimitSnapshot()
  }

  ingestUsage(windows: ClaudeUsageWindows): void {
    const now = Date.now()
    this.rememberWindow('primary', windows.primary, 'usage', now)
    this.rememberWindow('secondary', windows.secondary, 'usage', now)
    this.scheduleReset()
    this.onChange()
  }

  private rememberWindow(key: 'primary' | 'secondary', raw: unknown, source: 'sdk' | 'usage', now: number): void {
    const value = asRecord(raw)
    if (!value) return
    const reset = finite(value.resetsAt)
    if (reset === null && source !== 'usage') return
    // 重置时间未知的读数只展示到下一次允许补查的时间。
    const expiresAt = reset === null ? now + CLAUDE_USAGE_PROBE_MIN_INTERVAL_MS : reset * 1000
    if (expiresAt > now) this.windows[key] = { value, source, observedAt: now, expiresAt }
  }

  ingest(info: unknown): void {
    const record = asRecord(info)
    const reset = finite(record?.resetsAt)
    this.sdkRateLimits = rateLimitSnapshot(info)
    this.sdkObservedAt = Date.now()
    this.sdkResetsAt = reset === null ? null : Math.abs(reset) > 1e11 ? reset / 1000 : reset
    const { limitId, primary, secondary } = this.sdkRateLimits
    const hasBothKinds = limitId === CLAUDE_SDK_WINDOWS_LIMIT_ID
    // 旧版顶层 SDK 事件只有一个窗口，仅补入明确属于全账户的五小时或每周读数。
    const fiveHour = hasBothKinds || record?.rateLimitType === 'five_hour' ? primary : null
    const sevenDay = hasBothKinds ? secondary : record?.rateLimitType === 'seven_day' ? primary : null
    this.rememberWindow('primary', fiveHour, 'sdk', this.sdkObservedAt)
    this.rememberWindow('secondary', sevenDay, 'sdk', this.sdkObservedAt)
    this.scheduleReset()
    this.onChange()
  }

  /** 到达拒绝或窗口的重置时间时重新推送，让界面移除过期读数。 */
  private scheduleReset(): void {
    clearTimeout(this.resetTimer)
    const now = Date.now()
    const { rateLimitReachedType, limitId, primary } = this.sdkRateLimits
    const needsSdkReset = rateLimitReachedType || (limitId === 'claude' && primary)
    const sdkReset = needsSdkReset && this.sdkResetsAt !== null ? this.sdkResetsAt * 1000 : undefined
    const delay = Math.min(...[this.windows.primary?.expiresAt, this.windows.secondary?.expiresAt, sdkReset]
      .filter((at): at is number => at !== undefined && at > now).map((at) => at - now))
    if (!Number.isFinite(delay) || delay > 2_147_483_647) return
    this.resetTimer = setTimeout(() => {
      this.onChange()
      this.scheduleReset()
    }, Math.ceil(delay))
    this.resetTimer.unref()
  }
}
