import { getLocale, t } from '../../protocol/src/i18n'
import type { ImportedUsageDay, UsageReport } from '../../protocol/src/usageReports'
import { localUsageDate, type AccountUsage, type AccountUsageMetric } from './accountUsage'
import { formatTokens } from './contextUsage'
import { reportUsageChart, usageChartStart } from './usageCharts'

export * from '../../protocol/src/usageReports'

export const USAGE_REPORT_RANGES = [3, 7, 15, 30] as const
export type UsageReportRange = typeof USAGE_REPORT_RANGES[number]

export function usageReportSource(report: UsageReport): string {
  return 'source' in report ? t('来源 ccusage') : t('来源 ccusage 导入报表')
}

export function usageReportTime(report: UsageReport): string {
  const live = 'source' in report
  const time = new Date(live ? report.readAt : report.importedAt).toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN')
  const label = live ? t('读取时间 {time}', { time }) : t('导入时间 {time}', { time })
  return live && report.timeZone ? `${label} · ${t('统计时区 {timeZone}', { timeZone: report.timeZone })}` : label
}

/** 报表说明按「名称、值」分行，便于窄弹窗对齐显示。 */
export function usageReportDetails(report: UsageReport, summary: { first?: string; last?: string }): Pick<AccountUsageMetric, 'label' | 'value'>[] {
  const live = 'source' in report
  const time = new Date(live ? report.readAt : report.importedAt).toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN',
    { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return [
    ...(summary.first ? [{ label: t('记录范围'), value: `${summary.first} – ${summary.last}` }] : []),
    { label: live ? t('读取时间') : t('导入时间'), value: time },
    ...(live && report.timeZone ? [{ label: t('统计时区'), value: report.timeZone }] : []),
  ]
}

function sumReportTokens(days: ImportedUsageDay[]) {
  return days.reduce((sum, row) => ({
    totalTokens: sum.totalTokens + row.totalTokens,
    inputTokens: sum.inputTokens + row.inputTokens,
    outputTokens: sum.outputTokens + row.outputTokens,
    cacheReadTokens: sum.cacheReadTokens + row.cacheReadTokens,
    cacheCreationTokens: sum.cacheCreationTokens + row.cacheCreationTokens,
  }), { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 })
}

export function importedUsageSummary(report: UsageReport, now = new Date(), range: UsageReportRange = 7) {
  const until = localUsageDate(now)
  const since = usageChartStart(now, range)
  const rows = report.daily.filter(({ date }) => date >= since && date <= until)
  return {
    range, since, until,
    daily: rows.map(({ date, totalTokens }) => ({ date, tokens: totalTokens })),
    chart: reportUsageChart(rows, since, until),
    first: report.daily[0]?.date,
    last: report.daily.at(-1)?.date,
    today: rows.find(({ date }) => date === until)?.totalTokens,
    rangeTotals: sumReportTokens(rows),
    totals: sumReportTokens(report.daily),
  }
}

export function todayAccountUsageMetric(usage: AccountUsage | null | undefined, report?: UsageReport, now = new Date()): AccountUsageMetric {
  const today = localUsageDate(now)
  const accountTokens = usage?.daily.find(({ date }) => date.slice(0, 10) === today)?.tokens
  // ccusage 只统计目标机，降级时单独标注范围和来源。
  const targetTokens = accountTokens === undefined ? report?.daily.find(({ date }) => date === today)?.totalTokens : undefined
  const source = targetTokens !== undefined && report ? usageReportSource(report) : undefined
  const tokens = accountTokens ?? targetTokens
  return {
    label: source ? t('目标机今日用量') : t('账号今日用量'),
    value: tokens === undefined ? '—' : formatTokens(tokens),
    unit: tokens === undefined ? '' : 'tokens',
    source,
  }
}

export function importedUsageMetrics(summary: ReturnType<typeof importedUsageSummary>) {
  const metric = (label: string, tokens?: number) => ({ label, value: tokens === undefined ? '—' : formatTokens(tokens), unit: tokens === undefined ? '' : 'tokens' })
  const { totals, rangeTotals, range, daily, today, first } = summary
  const todayMetric = metric(t('目标机今日用量'), today)
  return {
    tiles: [
      today === undefined ? { ...todayMetric, value: t('暂无记录') } : todayMetric,
      metric(t('近 {days} 天合计', { days: range }), daily.length ? rangeTotals.totalTokens : undefined),
      metric(t('全部记录合计'), first ? totals.totalTokens : undefined),
    ],
    breakdownTitle: t('近 {days} 天明细', { days: range }),
    breakdown: daily.length ? [
      metric(t('输入 token'), rangeTotals.inputTokens),
      metric(t('输出 token'), rangeTotals.outputTokens),
      metric(t('缓存读取'), rangeTotals.cacheReadTokens),
      metric(t('缓存写入'), rangeTotals.cacheCreationTokens),
    ] : [],
  }
}
