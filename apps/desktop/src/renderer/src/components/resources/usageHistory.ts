/** 底栏每次采样的整机占用（百分比）。 */
export type UsageSample = { at: number; cpu: number | null; memory: number }
export type UsageMetric = 'cpu' | 'memory'

const MAX_SAMPLES = 180
/** 窗口隐藏或断线期间没有采样，间隔超过这个倍数时断开折线，不把空白画成平稳。 */
const GAP_FACTOR = 3

const histories = new Map<string, readonly UsageSample[]>()

/** 只在本次运行期间保留，切换对话或目标再回来时仍能接着看。 */
export function recordUsage(targetId: string, sample: UsageSample): void {
  histories.set(targetId, [...histories.get(targetId) ?? [], sample].slice(-MAX_SAMPLES))
}

const NO_SAMPLES: readonly UsageSample[] = []
export const usageHistory = (targetId: string): readonly UsageSample[] => histories.get(targetId) ?? NO_SAMPLES

export type TrendPoint = { at: number; value: number; x: number }
/** x 和 y 都归一到 0–100，纵轴固定为 0–100%，不随数据缩放。每段是一条连续的折线。 */
export type UsageTrend = { segments: TrendPoint[][]; points: TrendPoint[]; min: number; max: number; spanMs: number }

export function usageTrend(samples: readonly UsageSample[], metric: UsageMetric): UsageTrend | null {
  const known = samples.flatMap((sample) => sample[metric] === null ? [] : [{ at: sample.at, value: sample[metric]! }])
  const first = known[0]
  const last = known.at(-1)
  if (!first || !last || last.at <= first.at) return null
  const spanMs = last.at - first.at
  const intervals = known.slice(1).map(({ at }, index) => at - known[index]!.at).sort((a, b) => a - b)
  // 以中位间隔为准，个别长空白不会抬高判断标准。
  const gap = intervals[Math.floor((intervals.length - 1) / 2)]! * GAP_FACTOR
  const segments: TrendPoint[][] = []
  let previous = -Infinity
  for (const { at, value } of known) {
    if (at - previous > gap) segments.push([])
    segments.at(-1)!.push({ at, value, x: (at - first.at) / spanMs * 100 })
    previous = at
  }
  const values = known.map(({ value }) => value)
  return { segments, points: segments.flat(), min: Math.min(...values), max: Math.max(...values), spanMs }
}

export function trendPath(points: readonly TrendPoint[]): string {
  // 单独一个采样点画成极短的线段，配合圆头线帽显示为点。
  if (points.length === 1) return `M${points[0]!.x} ${100 - points[0]!.value}h0.01`
  return points.map(({ x, value }, index) => `${index ? 'L' : 'M'}${x.toFixed(2)} ${(100 - value).toFixed(2)}`).join('')
}

export function nearestPoint(points: readonly TrendPoint[], x: number): TrendPoint | undefined {
  return points.reduce<TrendPoint | undefined>((best, point) =>
    !best || Math.abs(point.x - x) < Math.abs(best.x - x) ? point : best, undefined)
}
