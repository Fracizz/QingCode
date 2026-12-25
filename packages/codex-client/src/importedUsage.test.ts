import { expect, it } from 'vitest'
import { pickAccountUsage } from './accountUsage'
import { importedUsageMetrics, importedUsageSummary, parseCcusageDaily, parseCcusageReport, parseUsageTimeZone, todayAccountUsageMetric } from './importedUsage'

const day = (date: string, totalTokens: number) => ({
  date, totalTokens, inputTokens: totalTokens, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
})

it('只保留逐日报表的日期和 token，使用报表原始总量', () => {
  const usage = { ...day('2024-02-29', 42), inputTokens: 20, cacheReadTokens: 10 }
  const raw = { daily: [{ ...day('2024-03-01', 1), modelBreakdowns: [{ cost: 2 }] }, usage], totals: { totalTokens: 1000 } }
  expect(parseCcusageDaily(raw)).toEqual([usage, day('2024-03-01', 1)])
  expect(parseCcusageDaily({ daily: [] })).toEqual([])
})

it('拒绝合并报表、重复日期、无效日期和不安全的计数', () => {
  const valid = day('2026-12-01', 1)
  for (const rows of [
    [{ ...valid, agent: 'all', period: valid.date }],
    [valid, valid],
    [day('2026-02-29', 1)],
    [day('2026-12-01', -1)],
    [day('2026-12-01', 0.5)],
    [day('2026-12-01', Number.MAX_SAFE_INTEGER), day('2026-12-02', 1)],
  ]) expect(parseCcusageDaily({ daily: rows })).toBeNull()
  expect(parseCcusageDaily({ session: [], totals: {} })).toBeNull()
})

it('按日历日跨月筛选，缺失当天与报表的零值有区别', () => {
  const now = new Date(2026, 11, 1)
  const report = { importedAt: now.getTime(), daily: [day('2026-11-24', 10), day('2026-11-25', 20), day('2026-12-02', 30)] }
  const summary = importedUsageSummary(report, now)
  expect(summary.daily).toEqual([{ date: '2026-11-25', tokens: 20 }])
  expect(summary.totals.totalTokens).toBe(60)
  expect(importedUsageMetrics(summary).tiles.map(({ value }) => value)).toEqual(['暂无记录', '20', '60'])
  const withZero = importedUsageSummary({ ...report, daily: [day('2026-12-01', 0)] }, now)
  expect(importedUsageMetrics(withZero).tiles[0]).toMatchObject({ label: '目标机今日用量', value: '0' })
})

it('最近 3、7、15、30 天共用日历边界，明细随范围变化', () => {
  const now = new Date(2026, 11, 2)
  const report = { importedAt: now.getTime(), daily: [
    day('2026-11-02', 100), day('2026-11-03', 80), day('2026-11-18', 40), day('2026-11-26', 20),
    day('2026-11-30', 3), { ...day('2026-12-02', 12), inputTokens: 3, outputTokens: 2, cacheReadTokens: 6, cacheCreationTokens: 1 },
    day('2026-12-03', 100),
  ] }
  for (const [range, since, sum, input, count] of [
    [3, '2026-11-30', 15, 6, 2], [7, '2026-11-26', 35, 26, 3],
    [15, '2026-11-18', 75, 66, 4], [30, '2026-11-03', 155, 146, 5],
  ] as const) {
    const summary = importedUsageSummary(report, now, range)
    expect(summary).toMatchObject({ since, until: '2026-12-02', today: 12, rangeTotals: { totalTokens: sum } })
    expect(summary.daily).toHaveLength(count)
    expect(importedUsageMetrics(summary).tiles.map(({ value }) => value)).toEqual(['12', String(sum), '355'])
    expect(importedUsageMetrics(summary).breakdown.map(({ value }) => value)).toEqual([String(input), '2', '6', '1'])
  }
})

it('实时报告保留有效 IANA 时区，旧报表和非法时区仍按原日期读取', () => {
  const report = { source: 'ccusage', readAt: 1, daily: [] }
  expect(parseCcusageReport({ ...report, timeZone: 'Asia/Shanghai' })).toEqual({ ...report, timeZone: 'Asia/Shanghai' })
  expect(parseCcusageReport({ ...report, timeZone: '--config' })).toEqual(report)
  expect(parseCcusageReport(report)).toEqual(report)
  expect(parseUsageTimeZone('Not/AZone')).toBeUndefined()
  expect(parseUsageTimeZone('+08:00')).toBeUndefined()
})
it('今日优先取账号日桶，目标机报表缺省时用破折号', () => {
  const now = new Date(2026, 11, 1, 0, 5)
  const usage = pickAccountUsage({
    summary: { lifetimeTokens: 100 },
    dailyUsageBuckets: [{ startDate: '2026-11-30', tokens: 100 }],
  })!
  const report = { importedAt: now.getTime(), daily: [day('2026-12-01', 25)] }
  expect(todayAccountUsageMetric({ ...usage, daily: [...usage.daily, { date: '2026-12-01', tokens: 0 }] }, report, now))
    .toMatchObject({ label: '账号今日用量', value: '0', unit: 'tokens', source: undefined })
  expect(todayAccountUsageMetric(usage, report, now))
    .toMatchObject({ label: '目标机今日用量', value: '25', unit: 'tokens', source: '来源 ccusage 导入报表' })
  expect(todayAccountUsageMetric(null, { source: 'ccusage', readAt: now.getTime(), daily: [day('2026-12-01', 0)] }, now))
    .toMatchObject({ label: '目标机今日用量', value: '0', unit: 'tokens', source: '来源 ccusage' })
  expect(todayAccountUsageMetric(usage, report, new Date(2026, 11, 2, 0, 5)))
    .toMatchObject({ label: '账号今日用量', value: '—', unit: '', source: undefined })
})
