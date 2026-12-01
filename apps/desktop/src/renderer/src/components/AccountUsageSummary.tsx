import { useState } from 'react'
import {
  accountReadErrorText,
  accountUsageMetrics,
  formatCachedQuotaTime,
  formatTokens,
  formatUsageDay,
  recentUsageDays,
  t,
  type AccountUsageDay,
} from '@qn/codex-client'
import type { RateLimitEntry } from '../lib/rateLimitsEntry'

function dayValue(day: AccountUsageDay): string {
  return `${formatUsageDay(day.date)} · ${formatTokens(day.tokens)} tokens`
}

export function DailyUsageChart({ days }: { days: AccountUsageDay[] }) {
  const [selected, setSelected] = useState<string | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const shown = days.find((day) => day.date === (hovered ?? selected)) ?? days[days.length - 1]!
  const max = Math.max(1, ...days.map((day) => day.tokens))
  return (
    <figure className="rounded-lg bg-qn-inset px-3 pb-2 pt-2.5">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-2 text-ui-sm">
        <span className="font-medium">{t('每日用量')}</span>
        <span className="tabular-nums text-qn-muted">{dayValue(shown)}</span>
      </figcaption>
      <div className="mt-2 flex gap-1" onMouseLeave={() => setHovered(null)}>
        {days.map((day) => (
          <button key={day.date} type="button"
            className="flex min-w-0 flex-1 flex-col items-center gap-1 rounded-sm focus-visible:outline-qn-outline-hover"
            aria-label={dayValue(day)} aria-pressed={selected === day.date}
            onMouseEnter={() => setHovered(day.date)}
            onFocus={() => setHovered(day.date)} onBlur={() => setHovered(null)}
            onClick={() => setSelected(day.date)}>
            <span className="flex h-15 w-full items-end justify-center border-b border-qn-border px-0.5" aria-hidden>
              <span className={`w-full max-w-7 rounded-t-sm ${day.tokens === 0 ? 'bg-qn-muted' : shown.date === day.date ? 'bg-qn-accent' : 'bg-qn-accent/80'}`}
                style={{ height: day.tokens === 0 ? '2px' : `max(3px, ${day.tokens / max * 100}%)` }} />
            </span>
            <span className={`text-ui-xs ${shown.date === day.date ? 'text-qn-text' : 'text-qn-muted'}`} aria-hidden>
              {formatUsageDay(day.date, 'weekday')}
            </span>
          </button>
        ))}
      </div>
    </figure>
  )
}

export function AccountUsageSummary({ entry, opened }: { entry: RateLimitEntry | undefined; opened: boolean }) {
  const usage = entry?.usage
  const days = recentUsageDays(usage, 7)
  return (
    <section className="space-y-2" aria-label={t('总用量')} aria-busy={entry?.usageLoading === true}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h3 className="font-semibold">{t('总用量')}</h3>
        {entry?.usageUpdatedAt != null && (
          <span className="text-ui-xs text-qn-muted">{formatCachedQuotaTime(entry.usageUpdatedAt)}</span>
        )}
      </div>
      {usage && (
        <>
          <dl className="grid grid-cols-2 gap-2">
            {accountUsageMetrics(usage, days).map(({ label, value, unit }) => (
              <div key={label} className="min-w-0 rounded-lg bg-qn-inset px-3 py-2">
                <dt className="text-ui-sm text-qn-muted">{label}</dt>
                <dd className="flex flex-wrap items-baseline gap-x-1.5">
                  <span className="text-ui-lg font-semibold tabular-nums">{value}</span>
                  <span className="text-ui-sm text-qn-muted">{unit}</span>
                </dd>
              </div>
            ))}
          </dl>
          {days.length > 0 && <DailyUsageChart days={days} />}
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
