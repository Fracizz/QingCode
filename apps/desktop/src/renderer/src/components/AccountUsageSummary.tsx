import { useLayoutEffect, useRef, useState } from 'react'
import {
  accountReadErrorText,
  accountUsageChart,
  accountUsageMetrics,
  formatCachedQuotaTime,
  formatTokens,
  formatUsageDay,
  importedUsageMetrics,
  importedUsageSummary,
  localUsageDate,
  recentUsageDays,
  revealSelectedUsageBar,
  t,
  todayAccountUsageMetric,
  USAGE_REPORT_RANGES,
  usageChartDayText,
  usageChartLegend,
  usageChartSelectedDay,
  usageChartStackText,
  usageChartWeekdays,
  type UsageChart,
  type UsageChartDay,
  usageReportSource,
  usageReportDetails,
  type AccountUsageDay,
  type UsageReport,
  type UsageReportRange,
} from '@qn/codex-client'
import '../../../../../../packages/codex-client/src/usageCharts.css'
import { Segmented } from '../features/settings/fields'
import type { RateLimitEntry } from '../lib/rateLimitsEntry'

function dayValue(day: AccountUsageDay): string {
  return `${formatUsageDay(day.date)} · ${formatTokens(day.tokens)} tokens`
}

export function DailyUsageChart({ days, now = Date.now() }: { days: AccountUsageDay[]; now?: number }) {
  const [selected, setSelected] = useState<string | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const shown = days.find((day) => day.date === (hovered ?? selected)) ?? days[days.length - 1]!
  const max = Math.max(1, ...days.map((day) => day.tokens))
  const today = localUsageDate(new Date(now))
  const longRange = days.length > 7
  return (
    <figure className="rounded-lg bg-qn-inset px-3 pb-2 pt-2.5">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-2 text-ui-sm">
        <span className="font-medium">{t('每日用量')}</span>
        <span className="tabular-nums text-qn-muted">{dayValue(shown)}</span>
      </figcaption>
      <div className="mt-2 flex gap-1 overflow-x-auto" onMouseLeave={() => setHovered(null)}>
        {days.map((day) => (
          <button key={day.date} type="button"
            className={`flex flex-1 flex-col items-center gap-1 rounded-sm focus-visible:outline-qn-outline-hover ${longRange ? 'min-w-10' : 'min-w-0'}`}
            aria-label={dayValue(day)} aria-pressed={selected === day.date}
            onMouseEnter={() => setHovered(day.date)}
            onFocus={() => setHovered(day.date)} onBlur={() => setHovered(null)}
            onClick={() => setSelected(day.date)}>
            <span className="flex h-15 w-full items-end justify-center border-b border-qn-border px-0.5" aria-hidden>
              <span className={`w-full max-w-7 rounded-t-sm ${day.tokens === 0 ? 'bg-qn-muted' : shown.date === day.date ? 'bg-qn-accent' : 'bg-qn-accent/80'}`}
                style={{ height: day.tokens === 0 ? '2px' : `max(3px, ${day.tokens / max * 100}%)` }} />
            </span>
            <span className={`text-ui-xs ${shown.date === day.date ? 'text-qn-text' : 'text-qn-muted'}`} aria-hidden>
              {day.date.slice(0, 10) === today ? t('今天') : formatUsageDay(day.date, longRange ? 'date' : 'weekday')}
            </span>
          </button>
        ))}
      </div>
    </figure>
  )
}

function UsageCharts({ chart, stacked = false }: { chart: UsageChart; stacked?: boolean }) {
  const [selected, setSelected] = useState<string | null>(null)
  const stack = useRef<HTMLDivElement>(null)
  const selectedBar = useRef<HTMLButtonElement>(null)
  const shown = usageChartSelectedDay(chart, selected)
  useLayoutEffect(() => revealSelectedUsageBar(stack.current, selectedBar.current), [shown?.date, chart.days.length])
  if (!shown) return null
  const legend = stacked ? usageChartLegend(chart) : []
  // 宽布局把全部柱子压进一屏，日期放不下时从最近一天起按间隔标注。
  const labelStep = chart.days.length > 15 ? 5 : chart.days.length > 7 ? 3 : 1
  const selectDay = (day: UsageChartDay) => ({
    'aria-pressed': day.date === shown.date,
    onClick: () => setSelected(day.date),
  })
  // usageCharts.css 不在 cascade layer 内，覆盖它的工具类需加 !。
  return (
    <div className={stacked ? 'grid gap-2 @xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]' : undefined}>
      <figure className="qn-usage-visual content-between" aria-label={t('用量日历')}>
        <figcaption><strong>{t('用量日历')}</strong><span>{usageChartDayText(shown)}</span></figcaption>
        <div className="qn-usage-calendar">
          {usageChartWeekdays().map((weekday, index) => <span key={index} aria-hidden>{weekday}</span>)}
          {chart.days.map((day, index) => (
            <button key={day.date} type="button" className="@xl:min-h-9!" aria-label={usageChartDayText(day)} {...selectDay(day)}
              style={index === 0 ? { gridColumnStart: chart.firstColumn } : undefined}>
              <span className="qn-usage-key-swatch" data-level={day.level} aria-hidden />
              <span aria-hidden>{day.date.endsWith('-01') ? formatUsageDay(day.date) : Number(day.date.slice(-2))}</span>
            </button>
          ))}
        </div>
        <ul className="qn-usage-visual-key">
          <li><span className="qn-usage-key-swatch" data-level="missing" aria-hidden />{t('暂无记录')}</li>
          <li><span className="qn-usage-key-swatch" data-level="zero" aria-hidden />{t('零用量')}</li>
          <li>
            {t('用量低')}
            {[1, 2, 3, 4].map((level) => <span key={level} className="qn-usage-key-swatch" data-level={level} aria-hidden />)}
            {t('用量高')}
          </li>
        </ul>
      </figure>
      {stacked && <figure className="qn-usage-visual @xl:grid-rows-[auto_1fr_auto]" aria-label={t('每日分类用量')}>
        <figcaption><strong>{t('每日分类用量')}</strong><span>{usageChartDayText(shown)}</span></figcaption>
        <div className="qn-usage-stack @xl:auto-cols-fr! @xl:overflow-visible!" ref={stack}>
          {chart.days.map((day, index) => (
            <button key={day.date} type="button" ref={day.date === shown.date ? selectedBar : undefined}
              className="grid-cols-[minmax(0,1fr)] @xl:grid-rows-[1fr_auto]"
              aria-label={usageChartStackText(day, legend)} {...selectDay(day)}>
              <span className="qn-usage-stack-slot @xl:h-auto! @xl:min-h-21" aria-hidden>
                {day.tokens && day.breakdown ? (
                  <span className="qn-usage-stack-col" style={{ height: `max(3px, ${day.tokens / chart.max * 100}%)` }}>
                    {legend.map(({ category }) => {
                      const tokens = day.breakdown?.[category] ?? 0
                      return tokens > 0 && <span key={category} data-category={category}
                        style={{ flex: tokens }} />
                    })}
                  </span>
                ) : <span className="qn-usage-stack-col h-1" data-level={day.level} />}
              </span>
              <span className={(chart.days.length - 1 - index) % labelStep ? '@xl:invisible' : undefined} aria-hidden>{formatUsageDay(day.date)}</span>
            </button>
          ))}
        </div>
        <ul className="qn-usage-visual-key">
          {legend.map(({ category, label }) => (
            <li key={category}>
              <span className="qn-usage-key-swatch" data-category={category} aria-hidden />{label}
              {shown.breakdown && <strong className="tabular-nums text-qn-text">{formatTokens(shown.breakdown[category])}</strong>}
            </li>
          ))}
        </ul>
      </figure>}
    </div>
  )
}

export function TargetUsageSummary({ report, now = Date.now() }: { report: UsageReport; now?: number }) {
  const [range, setRange] = useState<UsageReportRange>(7)
  const summary = importedUsageSummary(report, new Date(now), range)
  const { tiles, breakdown, breakdownTitle } = importedUsageMetrics(summary)
  return (
    <section className="@container space-y-2" aria-label={t('目标机历史用量')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="font-semibold">{t('目标机历史用量')}</h3>
        <span className="ms-auto text-ui-xs text-qn-muted @2xl:order-last">{usageReportSource(report)}</span>
        {report.daily.length > 0 && <div className="flex basis-full flex-wrap items-center gap-x-3 gap-y-1 @2xl:basis-auto">
          <Segmented<UsageReportRange> value={range} onChange={setRange} ariaLabel={t('统计范围')}
            options={USAGE_REPORT_RANGES.map((days) => ({ value: days, label: t('近 {days} 天', { days }) }))} />
          <span className="text-ui-xs text-qn-muted">{summary.since} – {summary.until}</span>
        </div>}
      </div>
      {report.daily.length === 0 ? <p className="text-ui-sm text-qn-muted">{t('报表中没有用量记录')}</p> : <>
        <dl className="grid grid-cols-2 gap-2 @xl:grid-cols-3">
          {tiles.map(({ label, value, unit }, index) => (
            <div key={label} className={`min-w-0 rounded-lg bg-qn-inset px-3 py-2 ${index === 0 ? 'col-span-full @xl:col-span-1' : ''}`}>
              <dt className="text-ui-sm text-qn-muted">{label}</dt>
              <dd className="flex flex-wrap items-baseline gap-x-1.5">
                <strong className="text-ui-lg tabular-nums">{value}</strong>
                {unit && <span className="text-ui-sm text-qn-muted">{unit}</span>}
              </dd>
            </div>
          ))}
        </dl>
        {/* 分类图的柱高就是每日总量，不再单独画一张总量图。 */}
        <UsageCharts chart={summary.chart} stacked />
        {summary.daily.length > 0 ? <div className="flex flex-col gap-x-6 gap-y-2 @3xl:flex-row @3xl:items-baseline">
          <h4 className="shrink-0 text-ui-sm text-qn-muted">{breakdownTitle}</h4>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-ui-sm @xl:grid-cols-4 @3xl:flex-1 @xl:gap-x-6">
            {breakdown.map(({ label, value }) => <div key={label} className="flex flex-wrap justify-between gap-x-1">
              <dt className="text-qn-muted">{label}</dt><dd className="tabular-nums">{value}</dd>
            </div>)}
          </dl>
        </div> : <p className="text-ui-sm text-qn-muted">{t('所选范围暂无用量记录')}</p>}
      </>}
      <dl className="flex flex-col gap-x-6 gap-y-1 border-t border-qn-border pt-2 text-ui-xs text-qn-muted @xl:flex-row @xl:flex-wrap" aria-label={t('报表信息')}>
        {usageReportDetails(report, summary).map(({ label, value }) => (
          <div key={label} className="flex items-baseline justify-between gap-x-3">
            <dt className="shrink-0">{label}</dt><dd className="min-w-0 text-end tabular-nums wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

export function AccountUsageSummary({ entry, opened, now, report }: {
  entry: RateLimitEntry | undefined
  opened: boolean
  now: number
  report?: UsageReport
}) {
  const usage = entry?.usage
  const days = recentUsageDays(usage, 7)
  const chart = usage && accountUsageChart(usage.daily, new Date(now))
  const today = todayAccountUsageMetric(usage, report, new Date(now))
  const metrics = usage ? accountUsageMetrics(usage, days) : []
  return (
    <section className="space-y-2" aria-label={t('账号总用量')} aria-busy={entry?.usageLoading === true}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h3 className="font-semibold">{t('账号总用量')}</h3>
        {entry?.usageUpdatedAt != null && (
          <span className="text-ui-xs text-qn-muted">{formatCachedQuotaTime(entry.usageUpdatedAt)}</span>
        )}
      </div>
      {(usage || today.source) && (
        <>
          <dl className="grid grid-cols-2 gap-2">
            <div className="col-span-full flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 rounded-lg bg-qn-inset px-3 py-2">
              <dt className="text-ui-sm font-medium">{today.label}</dt>
              <dd className="ms-auto flex flex-wrap items-baseline justify-end gap-x-1.5">
                <span className="text-ui-lg font-semibold tabular-nums">{today.value}</span>
                {today.unit && <span className="text-ui-sm text-qn-muted">{today.unit}</span>}
              </dd>
              {today.source && <dd className="basis-full text-ui-xs text-qn-muted">{today.source}</dd>}
            </div>
            {metrics.map(({ label, value, unit }) => (
              <div key={label} className="min-w-0 rounded-lg bg-qn-inset px-3 py-2 last:even:col-span-full">
                <dt className="text-ui-sm text-qn-muted">{label}</dt>
                <dd className="flex flex-wrap items-baseline gap-x-1.5">
                  <span className="text-ui-lg font-semibold tabular-nums">{value}</span>
                  {unit && <span className="text-ui-sm text-qn-muted">{unit}</span>}
                </dd>
              </div>
            ))}
          </dl>
          {days.length > 0 && <DailyUsageChart days={days} now={now} />}
          {chart?.latest && <UsageCharts chart={chart} />}
        </>
      )}
      {entry?.usageError && <p role="status" className="rounded-lg bg-qn-inset px-3 py-2 text-ui-sm text-qn-danger">
        {accountReadErrorText(entry.usageError)}
      </p>}
      {!usage && !entry?.usageError && (
        <p role="status" className="rounded-lg bg-qn-inset px-3 py-2 text-ui-sm text-qn-muted">
          {entry?.usageLoading ? t('正在读取总用量…')
            : !opened ? t('打开 Codex 后可查看')
              : usage === null ? t('暂无用量数据') : t('点击刷新查看总用量')}
        </p>
      )}
    </section>
  )
}
