import {
  formatTokens,
  formatUsageDay,
  importedUsageMetrics,
  importedUsageSummary,
  localUsageDate,
  revealSelectedUsageBar,
  t,
  USAGE_REPORT_RANGES,
  usageChartDayText,
  usageChartLegend,
  usageChartSelectedDay,
  usageChartStackText,
  usageChartWeekdays,
  type UsageChart,
  type UsageChartDay,
  usageReportSource,
  usageReportTime,
  type AccountUsageDay,
  type UsageReport,
  type UsageReportRange,
} from '@qn/codex-client'
import { useLayoutEffect, useRef, useState } from 'react'
import '../../../../../packages/codex-client/src/usageCharts.css'
import { Button, Loading } from './ui'

/** loading 为 true 时：尚无报表就显示加载行，已有报表则在标题旁提示刷新中，避免查询慢时卡片空白或跳动。 */
export type UsageInstallHint = { text: string; action?: { label: string; busy: boolean; onClick: () => void } }

export function UsageHistorySection({ report, installHint, loading }: { report?: UsageReport; installHint?: UsageInstallHint; loading?: boolean }) {
  if (!report && !installHint && !loading) return null
  return (
    <section className="qn-usage-section" aria-label={t('目标机历史用量')}>
      <header className="qn-usage-card-head">
        <h2>{t('目标机历史用量')}</h2>
        {loading && report && <span className="qn-usage-note ml-auto" role="status">{t('刷新中…')}</span>}
        {!(loading && report) && report && <span className="qn-usage-note ml-auto">{usageReportSource(report)}</span>}
      </header>
      {loading && !report && <Loading text={t('正在读取历史用量…')} />}
      {installHint && <p className="qn-usage-empty-text" role="status">{installHint.text}
        {installHint.action && <Button variant="ghost" className="ml-2" disabled={installHint.action.busy} onClick={installHint.action.onClick}>
          {installHint.action.label}
        </Button>}
      </p>}
      {report && <ImportedUsageDetails report={report} />}
    </section>
  )
}

function ImportedUsageDetails({ report }: { report: UsageReport }) {
  const [range, setRange] = useState<UsageReportRange>(7)
  const summary = importedUsageSummary(report, new Date(), range)
  const { tiles, breakdown, breakdownTitle } = importedUsageMetrics(summary)
  return (
    <>
      <p className="qn-usage-note">{usageReportTime(report)}</p>
      {summary.first && <p className="qn-usage-note">{t('记录范围 {range}', { range: `${summary.first} – ${summary.last}` })}</p>}
      {report.daily.length === 0 ? <p className="qn-usage-empty-text">{t('报表中没有用量记录')}</p> : <>
        <div role="group" aria-label={t('统计范围')} className="grid grid-cols-4 gap-1">
          {USAGE_REPORT_RANGES.map((days) => <Button key={days} variant={range === days ? 'primary' : 'ghost'}
            className="min-w-0 px-1" aria-pressed={range === days} onClick={() => setRange(days)}>
            {t('近 {days} 天', { days })}
          </Button>)}
        </div>
        <p className="qn-usage-note">{summary.since} – {summary.until}</p>
        <dl className="qn-usage-stats">
          {tiles.map(({ label, value, unit }, index) => <div key={label} className={index === 0 ? 'qn-usage-stat qn-usage-stat-today' : 'qn-usage-stat'}>
            <dt>{label}</dt><dd><strong>{value}</strong>{unit && <span>{unit}</span>}</dd>
          </div>)}
        </dl>
        {summary.daily.length > 0 && <DailyChart days={summary.daily} />}
        <UsageCharts chart={summary.chart} stacked />
        {summary.daily.length > 0 ? <>
          <p className="qn-usage-note">{breakdownTitle}</p>
          <dl className="qn-usage-rows">
            {breakdown.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
        </> : <p className="qn-usage-empty-text">{t('所选范围暂无用量记录')}</p>}
      </>}
    </>
  )
}

export function UsageCharts({ chart, stacked = false }: { chart: UsageChart; stacked?: boolean }) {
  const [selected, setSelected] = useState<string | null>(null)
  const stack = useRef<HTMLDivElement>(null)
  const selectedBar = useRef<HTMLButtonElement>(null)
  const shown = usageChartSelectedDay(chart, selected)
  useLayoutEffect(() => revealSelectedUsageBar(stack.current, selectedBar.current), [shown?.date, chart.days.length])
  if (!shown) return null
  const legend = stacked ? usageChartLegend(chart) : []
  const selectDay = (day: UsageChartDay) => ({
    'aria-pressed': day.date === shown.date,
    onClick: () => setSelected(day.date),
  })
  return (
    <>
      <figure className="qn-usage-visual" aria-label={t('用量日历')}>
        <figcaption><strong>{t('用量日历')}</strong><span>{usageChartDayText(shown)}</span></figcaption>
        <div className="qn-usage-calendar">
          {usageChartWeekdays().map((weekday, index) => <span key={index} aria-hidden>{weekday}</span>)}
          {chart.days.map((day, index) => (
            <button key={day.date} type="button" aria-label={usageChartDayText(day)} {...selectDay(day)}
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
      {stacked && <figure className="qn-usage-visual" aria-label={t('每日分类用量')}>
        <figcaption><strong>{t('每日分类用量')}</strong><span>{usageChartDayText(shown)}</span></figcaption>
        <div className="qn-usage-stack" ref={stack}>
          {chart.days.map((day) => (
            <button key={day.date} type="button" ref={day.date === shown.date ? selectedBar : undefined}
              aria-label={usageChartStackText(day, legend)} {...selectDay(day)}>
              <span className="qn-usage-stack-slot" aria-hidden>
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
              <span aria-hidden>{formatUsageDay(day.date)}</span>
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
    </>
  )
}

/** 近几天每日 token 柱状图：单系列不需要图例；点按柱子查看当天数值。 */
export function DailyChart({ days, now = Date.now() }: { days: AccountUsageDay[]; now?: number }) {
  const [active, setActive] = useState<string | null>(null)
  const max = Math.max(1, ...days.map((day) => day.tokens))
  const shown = days.find(({ date }) => date === active)
  const today = localUsageDate(new Date(now))
  const longRange = days.length > 7
  return (
    <figure className="qn-usage-chart">
      <figcaption>
        <span>{t('每日用量')}</span>
        <span className="tabular-nums">{shown ? `${formatUsageDay(shown.date)} · ${formatTokens(shown.tokens)} tokens` : t('点按柱子查看当天')}</span>
      </figcaption>
      <div className="min-w-0 overflow-x-auto">
        <div className="grid gap-2" style={{ minWidth: longRange ? days.length * 40 : undefined }}>
          <div className="qn-usage-bars" role="img" aria-label={t('近 {days} 天每日用量：{list}', {
            days: days.length,
            list: days.map((day) => `${formatUsageDay(day.date)} ${formatTokens(day.tokens)}`).join(', '),
          })}>
            {days.map((day) => (
              <button type="button" key={day.date} className="qn-usage-bar-slot" aria-pressed={active === day.date}
                aria-label={`${formatUsageDay(day.date)} ${formatTokens(day.tokens)} tokens`}
                onClick={() => setActive(active === day.date ? null : day.date)}>
                <span className="qn-usage-bar-col" data-empty={day.tokens === 0 || undefined}
                  style={{ height: `${Math.max(4, (day.tokens / max) * 100)}%` }} />
              </button>
            ))}
          </div>
          <div className="qn-usage-axis" aria-hidden>
            {days.map(({ date }) => (
              <span key={date} data-active={active === date || undefined}>
                {date.slice(0, 10) === today ? t('今天') : formatUsageDay(date, longRange ? 'date' : 'weekday')}
              </span>
            ))}
          </div>
        </div>
      </div>
    </figure>
  )
}
