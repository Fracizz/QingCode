import { formatTokens } from './contextUsage'
import { getLocale, t } from '../../protocol/src/i18n'
import { USAGE_MIN_INTERVAL_MS } from '../../protocol/src/quotaActivity'

// Codex `account/usage/read` 的账号级 token 用量。协议类型把计数标成 bigint，
// 但经 JSON 传输后实际是 number（极端情况下可能是字符串），这里统一归一成 number。

export const ACCOUNT_USAGE_MIN_INTERVAL_MS = USAGE_MIN_INTERVAL_MS

export type AccountUsageDay = { date: string; tokens: number }
export type AccountUsageMetric = { label: string; value: string; unit: string; source?: string }

export type AccountUsage = {
  lifetimeTokens: number | null
  peakDailyTokens: number | null
  currentStreakDays: number | null
  longestStreakDays: number | null
  /** 按日期升序。 */
  daily: AccountUsageDay[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): number | null {
  const n = typeof value === 'number' ? value
    : typeof value === 'bigint' ? Number(value)
      : typeof value === 'string' && value.trim() !== '' ? Number(value)
        : NaN
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** 解析响应；summary 缺失或所有字段都为空时返回 null，界面显示"暂无"。 */
export function pickAccountUsage(value: unknown): AccountUsage | null {
  if (!isRecord(value) || !isRecord(value.summary)) return null
  const summary = value.summary
  const daily: AccountUsageDay[] = []
  if (Array.isArray(value.dailyUsageBuckets)) {
    for (const bucket of value.dailyUsageBuckets) {
      if (!isRecord(bucket) || typeof bucket.startDate !== 'string') continue
      const tokens = count(bucket.tokens)
      if (tokens !== null) daily.push({ date: bucket.startDate, tokens })
    }
  }
  // startDate 是 ISO 日期，按字符串排序即按时间排序。
  daily.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const usage: AccountUsage = {
    lifetimeTokens: count(summary.lifetimeTokens),
    peakDailyTokens: count(summary.peakDailyTokens),
    currentStreakDays: count(summary.currentStreakDays),
    longestStreakDays: count(summary.longestStreakDays),
    daily,
  }
  const empty = usage.lifetimeTokens === null && usage.peakDailyTokens === null
    && usage.currentStreakDays === null && usage.longestStreakDays === null && daily.length === 0
  return empty ? null : usage
}

/** 取最近 days 个日桶（不补零：后端未返回的日子视为无数据）。 */
export function recentUsageDays(usage: AccountUsage | null | undefined, days: number): AccountUsageDay[] {
  if (!usage || days <= 0) return []
  return usage.daily.slice(-days)
}

export function sumUsageTokens(days: AccountUsageDay[]): number {
  return days.reduce((total, day) => total + day.tokens, 0)
}

/** 最长纪录与当前天数相同，则只展示当前天数。 */
export function distinctLongestStreakDays(usage: AccountUsage): number | null {
  return usage.longestStreakDays === usage.currentStreakDays ? null : usage.longestStreakDays
}

export function accountUsageMetrics(usage: AccountUsage, days: AccountUsageDay[]) {
  const metrics: AccountUsageMetric[] = []
  if (usage.lifetimeTokens !== null) metrics.push({ label: t('累计'), value: formatTokens(usage.lifetimeTokens), unit: 'tokens' })
  if (days.length > 0) metrics.push({ label: t('近 {days} 天', { days: days.length }), value: formatTokens(sumUsageTokens(days)), unit: 'tokens' })
  if (usage.peakDailyTokens !== null) metrics.push({ label: t('单日峰值'), value: formatTokens(usage.peakDailyTokens), unit: 'tokens' })
  if (usage.currentStreakDays !== null) {
    const longest = distinctLongestStreakDays(usage)
    metrics.push({
      label: longest !== null ? t('连续使用（最长 {days} 天）', { days: longest }) : t('连续使用'),
      value: String(usage.currentStreakDays),
      unit: t('天'),
    })
  }
  return metrics
}

export function localUsageDate(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, '0')).join('-')
}

export function formatUsageDay(date: string, style: 'date' | 'weekday' = 'date'): string {
  const [year, month, day] = date.slice(0, 10).split('-').map(Number)
  if (!year || !month || !day) return style === 'date' ? date : date.slice(5)
  const value = new Date(year, month - 1, day)
  const locale = getLocale() === 'en' ? 'en-US' : 'zh-CN'
  if (style === 'weekday') return value.toLocaleDateString(locale, { weekday: 'narrow' })
  return locale === 'en-US' ? value.toLocaleDateString(locale, { month: 'short', day: 'numeric' }) : `${month}/${day}`
}
