import { useMemo, useState, type PointerEvent } from 'react'
import { formatDuration, getLocale, t } from '@qn/codex-client'
import { nearestPoint, trendPath, usageTrend, type UsageMetric, type UsageSample } from './usageHistory'

const percent = (value: number) => `${value.toFixed(1)}%`

/** 整机占用的走势。纵轴固定 0–100%，悬停查看某一时刻的读数。 */
export function UsageTrendLine({ samples, metric, label }: { samples: readonly UsageSample[]; metric: UsageMetric; label: string }) {
  const trend = useMemo(() => usageTrend(samples, metric), [samples, metric])
  const [hover, setHover] = useState<number | null>(null)
  if (!trend) return null
  const span = formatDuration(trend.spanMs)
  const point = hover === null ? undefined : nearestPoint(trend.points, hover)
  const onMove = (event: PointerEvent<HTMLDivElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect()
    if (width) setHover((event.clientX - left) / width * 100)
  }
  return (
    <div className="space-y-0.5 text-ui-xs tabular-nums text-qn-muted">
      <div role="img" className="relative h-8" onPointerMove={onMove} onPointerLeave={() => setHover(null)}
        aria-label={t('{label}最近 {span}：最低 {min}，最高 {max}', { label, span, min: percent(trend.min), max: percent(trend.max) })}>
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="block size-full overflow-visible" fill="none" aria-hidden>
          <path d="M0 100H100" className="stroke-qn-border" vectorEffect="non-scaling-stroke" />
          {trend.segments.map((segment) => <path key={segment[0]!.at} d={trendPath(segment)} className="stroke-qn-accent"
            strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />)}
        </svg>
        {point && <>
          <span className="pointer-events-none absolute inset-y-0 w-px bg-qn-outline" style={{ left: `${point.x}%` }} aria-hidden />
          <span className="pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-qn-accent ring-2 ring-qn-elevated"
            style={{ left: `${point.x}%`, top: `${100 - point.value}%` }} aria-hidden />
        </>}
      </div>
      <div className="flex justify-between gap-2" aria-hidden>
        <span>{t('最近 {span}', { span })}</span>
        <span>{point ? `${new Date(point.at).toLocaleTimeString(getLocale() === 'en' ? 'en-US' : 'zh-CN', { hour12: false })} · ${percent(point.value)}`
          : t('最高 {value}', { value: percent(trend.max) })}</span>
      </div>
    </div>
  )
}
