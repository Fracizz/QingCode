import { getLocale, t } from '../../protocol/src/i18n'
import type { ImportedUsageDay } from '../../protocol/src/usageReports'
import { formatUsageDay, localUsageDate, type AccountUsageDay } from './accountUsage'
import { formatTokens } from './contextUsage'

const categories = ['input', 'output', 'cacheRead', 'cacheWrite', 'other'] as const
type UsageCategory = typeof categories[number]
type UsageBreakdown = Record<UsageCategory, number>

type ChartRecord = AccountUsageDay & { breakdown?: UsageBreakdown }

/** 用原始总量校验缓存是否已经计入输入，兼容没有 Agent 标识的历史报表。 */
export function chartUsageBreakdown(row: ImportedUsageDay): UsageBreakdown {
  const { totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = row
  const input = totalTokens - outputTokens - cacheReadTokens - cacheCreationTokens
  if (input >= 0) {
    const overlap = inputTokens - input
    if (overlap === 0 || overlap === cacheReadTokens || overlap === cacheCreationTokens ||
      overlap === cacheReadTokens + cacheCreationTokens) {
      return { input, output: outputTokens, cacheRead: cacheReadTokens, cacheWrite: cacheCreationTokens, other: 0 }
    }
    if (overlap < 0) {
      return { input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens, cacheWrite: cacheCreationTokens, other: -overlap }
    }
  }
  // 数字无法对账时保留日总量，避免任意截断某一类或让堆叠超过总量。
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, other: totalTokens }
}

function calendarDate(date: string): Date {
  return new Date(`${date}T00:00:00Z`)
}

export function usageChartStart(now: Date, days: number): string {
  const start = calendarDate(localUsageDate(now))
  start.setUTCDate(start.getUTCDate() - days + 1)
  return start.toISOString().slice(0, 10)
}

/** 逐日补齐日历坐标，缺失日没有 tokens。使用 UTC 日期运算避免跨夏令时跳日。 */
function buildUsageChart(records: ChartRecord[], since: string, until: string) {
  const byDate = new Map(records.map((day) => [day.date.slice(0, 10), day]))
  const first = calendarDate(since)
  const end = calendarDate(until)
  const days = []
  let max = 0
  let latest: string | undefined
  for (const cursor = new Date(first); cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    const date = cursor.toISOString().slice(0, 10)
    const record = byDate.get(date)
    const tokens = record?.tokens
    if (tokens !== undefined) {
      latest = date
      max = Math.max(max, tokens)
    }
    days.push({ date, tokens, breakdown: record?.breakdown })
  }
  return {
    days: days.map((day) => ({
      ...day,
      level: day.tokens === undefined ? 'missing' : day.tokens === 0 ? 'zero' : Math.ceil(day.tokens / max * 4),
    })),
    max,
    latest,
    firstColumn: (first.getUTCDay() + 6) % 7 + 1,
  }
}

export function accountUsageChart(days: AccountUsageDay[], now: Date) {
  return buildUsageChart(days, usageChartStart(now, 30), localUsageDate(now))
}

export function reportUsageChart(rows: ImportedUsageDay[], since: string, until: string) {
  return buildUsageChart(rows.map((row) => ({
    date: row.date, tokens: row.totalTokens, breakdown: chartUsageBreakdown(row),
  })), since, until)
}

export type UsageChart = ReturnType<typeof buildUsageChart>
export type UsageChartDay = UsageChart['days'][number]

export function usageChartDayText({ date, tokens }: UsageChartDay): string {
  return `${formatUsageDay(date)} · ${tokens === undefined ? t('暂无记录') : `${formatTokens(tokens)} tokens`}`
}

export function usageChartSelectedDay(chart: UsageChart, date: string | null): UsageChartDay | undefined {
  return chart.days.find((day) => day.date === (date ?? chart.latest)) ??
    chart.days.find((day) => day.date === chart.latest) ?? chart.days.at(-1)
}

export function usageChartWeekdays(): string[] {
  const formatter = new Intl.DateTimeFormat(getLocale() === 'en' ? 'en-US' : 'zh-CN', { weekday: 'short', timeZone: 'UTC' })
  return Array.from({ length: 7 }, (_, index) => formatter.format(Date.UTC(2026, 0, 5 + index)))
}

export function usageChartLegend(chart: UsageChart) {
  const labels = {
    input: t('未缓存输入'),
    output: t('输出 token'),
    cacheRead: t('缓存读取'),
    cacheWrite: t('缓存写入'),
    other: t('未分类 token'),
  }
  return categories.filter((category) => category !== 'other' ||
    chart.days.some((day) => (day.breakdown?.other ?? 0) > 0))
    .map((category) => ({ category, label: labels[category] }))
}

export function usageChartStackText(day: UsageChartDay, legend: ReturnType<typeof usageChartLegend>): string {
  const { breakdown } = day
  const parts = breakdown ? legend.map(({ category, label }) => `${label} ${formatTokens(breakdown[category])}`) : []
  return [usageChartDayText(day), ...parts].join(' · ')
}

/** 横向长图只滚动柱列表，保留页面和弹层的位置。 */
export function revealSelectedUsageBar(
  stack: { scrollLeft: number; clientWidth: number } | null,
  bar: { offsetLeft: number; offsetWidth: number } | null,
): void {
  if (!stack || !bar) return
  const left = bar.offsetLeft
  const right = left + bar.offsetWidth
  if (left < stack.scrollLeft) stack.scrollLeft = left
  else if (right > stack.scrollLeft + stack.clientWidth) stack.scrollLeft = right - stack.clientWidth
}
