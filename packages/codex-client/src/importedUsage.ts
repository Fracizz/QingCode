import { getLocale, t } from '../../protocol/src/i18n'
import type { UsageReport } from '../../protocol/src/usageReports'
import { localUsageDate, type AccountUsage, type AccountUsageMetric } from './accountUsage'
import { formatTokens } from './contextUsage'

export * from '../../protocol/src/usageReports'

export function usageReportSource(report: UsageReport): string {
  return 'source' in report ? t('来源 ccusage') : t('来源 ccusage 导入报表')
}

export function usageReportTime(report: UsageReport): string {
  const live = 'source' in report
  const time = new Date(live ? report.readAt : report.importedAt).toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN')
  return live ? t('读取时间 {time}', { time }) : t('导入时间 {time}', { time })
}

export function importedUsageSummary(report: UsageReport, now = new Date()) {
  const today = localUsageDate(now)
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6)
  const since = localUsageDate(start)
  const daily = report.daily.filter(({ date }) => date >= since && date <= today)
    .map(({ date, totalTokens }) => ({ date, tokens: totalTokens }))
  const first = report.daily[0]?.date
  const last = report.daily.at(-1)?.date
  const totals = report.daily.reduce((sum, row) => ({
    totalTokens: sum.totalTokens + row.totalTokens,
    inputTokens: sum.inputTokens + row.inputTokens,
    outputTokens: sum.outputTokens + row.outputTokens,
    cacheReadTokens: sum.cacheReadTokens + row.cacheReadTokens,
    cacheCreationTokens: sum.cacheCreationTokens + row.cacheCreationTokens,
  }), { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 })
  return { daily, first, last, today: daily.find(({ date }) => date === today)?.tokens, totals }
}

export function todayAccountUsageMetric(usage: AccountUsage | null | undefined, report?: UsageReport, now = new Date()): AccountUsageMetric {
  const today = localUsageDate(now)
  const accountTokens = usage?.daily.find(({ date }) => date.slice(0, 10) === today)?.tokens
  // ccusage 只统计目标机，降级时单独标注范围和来源。
  const targetTokens = accountTokens === undefined ? report?.daily.find(({ date }) => date === today)?.totalTokens : undefined
  const source = targetTokens !== undefined && report ? usageReportSource(report) : undefined
  const tokens = accountTokens ?? targetTokens
  return {
    label: source ? t('目标机今日用量') : t('今日用量'),
    value: tokens === undefined ? '—' : formatTokens(tokens),
    unit: tokens === undefined ? '' : 'tokens',
    source,
  }
}

export function importedUsageMetrics(summary: ReturnType<typeof importedUsageSummary>) {
  const metric = (label: string, tokens?: number) => ({ label, value: tokens === undefined ? '—' : formatTokens(tokens), unit: tokens === undefined ? '' : 'tokens' })
  const { totals, daily, today, first } = summary
  return {
    tiles: [
      metric(t('今日用量'), today),
      metric(t('近 {days} 天', { days: 7 }), daily.length ? daily.reduce((total, day) => total + day.tokens, 0) : undefined),
      metric(t('报表合计'), first ? totals.totalTokens : undefined),
    ],
    breakdown: first ? [
      metric(t('输入 token'), totals.inputTokens),
      metric(t('输出 token'), totals.outputTokens),
      metric(t('缓存读取'), totals.cacheReadTokens),
      metric(t('缓存写入'), totals.cacheCreationTokens),
    ] : [],
  }
}
