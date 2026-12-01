import { expect, it } from 'vitest'
import { pickAccountUsage } from './accountUsage'
import { importedUsageMetrics, importedUsageSummary, parseCcusageDaily, todayAccountUsageMetric } from './importedUsage'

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
  expect(importedUsageMetrics(summary).tiles.map(({ value }) => value)).toEqual(['—', '20', '60'])
  const withZero = importedUsageSummary({ ...report, daily: [day('2026-12-01', 0)] }, now)
  expect(importedUsageMetrics(withZero).tiles[0]?.value).toBe('0')
})

it('今日优先取账号日桶，目标机报表缺省时用破折号', () => {
  const now = new Date(2026, 11, 1, 0, 5)
  const usage = pickAccountUsage({
    summary: { lifetimeTokens: 100 },
    dailyUsageBuckets: [{ startDate: '2026-11-30', tokens: 100 }],
  })!
  const report = { importedAt: now.getTime(), daily: [day('2026-12-01', 25)] }
  expect(todayAccountUsageMetric({ ...usage, daily: [...usage.daily, { date: '2026-12-01', tokens: 0 }] }, report, now))
    .toMatchObject({ label: '今日用量', value: '0', unit: 'tokens', source: undefined })
  expect(todayAccountUsageMetric(usage, report, now))
    .toMatchObject({ label: '目标机今日用量', value: '25', unit: 'tokens', source: '来源 ccusage 导入报表' })
  expect(todayAccountUsageMetric(null, { source: 'ccusage', readAt: now.getTime(), daily: [day('2026-12-01', 0)] }, now))
    .toMatchObject({ label: '目标机今日用量', value: '0', unit: 'tokens', source: '来源 ccusage' })
  expect(todayAccountUsageMetric(usage, report, new Date(2026, 11, 2, 0, 5)))
    .toMatchObject({ label: '今日用量', value: '—', unit: '', source: undefined })
})
