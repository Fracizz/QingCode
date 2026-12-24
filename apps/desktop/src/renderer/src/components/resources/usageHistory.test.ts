import { expect, it } from 'vitest'
import { nearestPoint, recordUsage, trendPath, usageHistory, usageTrend, type UsageSample } from './usageHistory'

const sample = (at: number, cpu: number | null, memory = 50): UsageSample => ({ at, cpu, memory })

it('按时间排布，纵轴不缩放，隐藏窗口留下的空白断开折线', () => {
  const trend = usageTrend([sample(0, 10), sample(5000, 20), sample(10_000, 30), sample(90_000, 40), sample(95_000, 50), sample(100_000, 60)], 'cpu')!
  expect(trend).toMatchObject({ min: 10, max: 60, spanMs: 100_000 })
  expect(trend.segments.map((points) => points.map(({ x }) => x))).toEqual([[0, 5, 10], [90, 95, 100]])
  expect(trendPath(trend.segments[0]!)).toBe('M0.00 90.00L5.00 80.00L10.00 70.00')
  expect(nearestPoint(trend.points, 60)?.value).toBe(40)
})

it('读不到的 CPU 采样跳过，不足两个采样时不画', () => {
  expect(usageTrend([sample(0, null), sample(5000, 20), sample(10_000, 30)], 'cpu')?.spanMs).toBe(5000)
  expect(usageTrend([sample(0, null), sample(5000, 20)], 'cpu')).toBeNull()
  expect(usageTrend([], 'memory')).toBeNull()
})

it('各目标分别累计，只保留最近的采样', () => {
  for (let index = 0; index < 200; index++) recordUsage('history-a', sample(index, 1))
  expect(usageHistory('history-a')).toHaveLength(180)
  expect(usageHistory('history-a')[0]!.at).toBe(20)
  expect(usageHistory('history-b')).toHaveLength(0)
})
