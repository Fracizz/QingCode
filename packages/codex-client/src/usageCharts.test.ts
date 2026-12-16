import { expect, it } from 'vitest'
import { accountUsageChart, chartUsageBreakdown, reportUsageChart, revealSelectedUsageBar, usageChartSelectedDay } from './usageCharts'

const row = { date: '2026-12-01', totalTokens: 27, inputTokens: 12, outputTokens: 4, cacheReadTokens: 10, cacheCreationTokens: 1 }

it.each([12, 22, 13, 23])('兼容缓存独立与计入输入，堆叠分项与总量对账（输入 %s）', (inputTokens) => {
  const breakdown = chartUsageBreakdown({ ...row, inputTokens })
  expect(breakdown).toEqual({ input: 12, output: 4, cacheRead: 10, cacheWrite: 1, other: 0 })
  expect(Object.values(breakdown).reduce((sum, tokens) => sum + tokens, 0)).toBe(row.totalTokens)
})

it('保留未分类差额，分项无法对账时仍保留原始总量', () => {
  expect(chartUsageBreakdown({ ...row, totalTokens: 30 }))
    .toEqual({ input: 12, output: 4, cacheRead: 10, cacheWrite: 1, other: 3 })
  expect(chartUsageBreakdown({ ...row, totalTokens: 25 }))
    .toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, other: 25 })
  expect(chartUsageBreakdown({ ...row, totalTokens: 1 }))
    .toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, other: 1 })
})

it('按周一对齐连续日历坐标，跨年时区分缺失、零用量和用量强度', () => {
  const chart = reportUsageChart([
    { ...row, date: '2026-12-30' },
    { ...row, date: '2027-01-01', totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    { ...row, date: '2027-01-02', totalTokens: 108 },
    { ...row, date: '2027-01-04', totalTokens: 1000 },
  ], '2026-12-30', '2027-01-03')
  expect(chart.firstColumn).toBe(3)
  expect(chart.max).toBe(108)
  expect(chart.days.map(({ date, tokens, level }) => [date, tokens, level])).toEqual([
    ['2026-12-30', 27, 1],
    ['2026-12-31', undefined, 'missing'],
    ['2027-01-01', 0, 'zero'],
    ['2027-01-02', 108, 4],
    ['2027-01-03', undefined, 'missing'],
  ])
  expect(usageChartSelectedDay(chart, null)?.date).toBe('2027-01-02')
  expect(usageChartSelectedDay(chart, '2026-12-31')?.tokens).toBeUndefined()
  expect(usageChartSelectedDay(chart, '2026-01-01')?.date).toBe('2027-01-02')
})

it('账号日桶只含总量，近 30 个日历日含今天与闰日', () => {
  const chart = accountUsageChart([
    { date: '2024-02-29T00:00:00Z', tokens: 8 },
    { date: '2024-03-10', tokens: 0 },
  ], new Date(2024, 2, 10, 12))
  expect(chart.days).toHaveLength(30)
  expect(chart.days.at(0)?.date).toBe('2024-02-10')
  expect(chart.days.find(({ date }) => date === '2024-02-29')).toMatchObject({ tokens: 8, breakdown: undefined })
  expect(chart.days.at(-1)).toMatchObject({ date: '2024-03-10', level: 'zero' })
})

it('堆叠图只滚动到足以完整显示选中的柱子', () => {
  const stack = { clientWidth: 250, scrollLeft: 0 }
  revealSelectedUsageBar(stack, { offsetLeft: 294, offsetWidth: 40 })
  expect(stack.scrollLeft).toBe(84)
  revealSelectedUsageBar(stack, { offsetLeft: 160, offsetWidth: 40 })
  expect(stack.scrollLeft).toBe(84)
  revealSelectedUsageBar(stack, { offsetLeft: 42, offsetWidth: 40 })
  expect(stack.scrollLeft).toBe(42)
})
