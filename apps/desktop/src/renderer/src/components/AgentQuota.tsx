import { useEffect, useState, type ReactNode } from 'react'
import {
  accountReadErrorText,
  cachedQuotaReadAt,
  claudeHasWindows,
  claudeQuotaReportedAt,
  claudeQuotaResetAt,
  claudeQuotaSource,
  formatCachedQuotaTime,
  formatReset,
  hasQuotaReading,
  openCodeGoView,
  quotaForecastText,
  quotaPace,
  remainingQuotaPercent,
  severityForPercent,
  t,
  watchOpenCodeGoQuota,
  windowLabel,
  type AgentKind,
  type OpenCodeGoQuota,
  type RateLimitWindow,
} from '@qn/codex-client'
import { agentPrefs } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { sessionKey } from '../lib/agents'
import { claudeRateLimitStatus } from '../lib/claudeUsage'
import { severityBarClass, updatedAtText } from '../lib/rateLimitView'
import { entryFor, type RateLimitEntry } from '../lib/rateLimitsEntry'
import { useCodex } from '../store/codex'
import { useModels } from '../store/models'
import { piQuotaProvider, quotaReadingKey, useRateLimits } from '../store/rateLimits'

export function percentClass(percent: number): string {
  const level = severityForPercent(percent)
  if (level === 'danger') return 'text-qn-quota-danger'
  if (level === 'warn') return 'text-qn-quota-warn'
  return ''
}

export type DisplayQuotaEntry = RateLimitEntry & { cached?: true }

export function useQuotaEntry(targetId: string | null, agent: AgentKind): DisplayQuotaEntry | undefined {
  const cacheKey = useSettings(({ settings, loaded }) => targetId && loaded
    ? quotaReadingKey(targetId, agent, agentPrefs(settings, targetId, agent).configDir)
    : null)
  const entry = useRateLimits((s) => entryFor(s.byTarget, s.byAgent, targetId, agent))
  const cached = useRateLimits((s) => cacheKey ? s.quotaReadings[cacheKey] : undefined)
  if (!cached) return entry
  const { snapshot, updatedAt, resetCredits: cachedResetCredits } = cached
  // 额度推送不含重置卡，有实时额度时也可能要用缓存的卡。
  if (entry && hasQuotaReading(entry.snapshot)) return { ...entry, cachedResetCredits }
  return {
    account: null, loading: false, error: null, costByThread: {}, ...entry,
    snapshot, updatedAt, cachedResetCredits, cached: true,
  }
}

/** 剩余时间刻度与图例共用的小三角。 */
const TIME_TICK_CLASS = 'h-1 w-1.75 bg-qn-muted [clip-path:polygon(50%_0,100%_100%,0_100%)]'

function WindowRow({
  label,
  value,
  readAt,
  blocked,
  now,
}: {
  label: string
  value: RateLimitWindow | null
  readAt: number | null
  blocked: boolean
  now: number
}) {
  if (!value) return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 rounded-lg bg-qn-inset px-3 py-2">
      <span>{label}</span>
      <span className="text-ui-sm text-qn-muted">{t('暂无额度数据')}</span>
    </div>
  )
  const remaining = remainingQuotaPercent(value.usedPercent)
  const pace = quotaPace(value, readAt, now)
  const forecast = blocked ? null : quotaForecastText(pace, now)
  return (
    <div className="rounded-lg bg-qn-inset px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span>{label}</span>
        <span className={`font-mono ${percentClass(value.usedPercent)}`}>
          {t('剩余 {percent}%', { percent: Math.round(remaining) })}
        </span>
      </div>
      <div className={`relative mt-1.5 ${pace ? 'mb-2.5' : ''}`}>
        <div className="h-1.5 overflow-hidden rounded-full bg-qn-fg/10">
          <div
            className={`h-full rounded-full ${severityBarClass(severityForPercent(value.usedPercent))}`}
            style={{ width: `${remaining}%`, minWidth: remaining > 0 ? 6 : undefined }}
          />
        </div>
        {/* 刻度从下方指向进度条，不压住填充；填充短于刻度表示用得偏快。 */}
        {pace && <span data-quota-time className={`absolute top-full mt-0.5 -translate-x-1/2 ${TIME_TICK_CLASS}`}
          style={{ left: `${pace.timeRemainingPercent}%` }} aria-hidden />}
      </div>
      {value.resetsAt !== null && (
        <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-3 text-ui-sm leading-4 text-qn-muted">
          <span>{formatReset(value.resetsAt, now)}</span>
          {pace && <span className="flex items-baseline gap-1.5">
            <span className={`self-center ${TIME_TICK_CLASS}`} aria-hidden />
            {t('剩余时间 {percent}%', { percent: Math.round(pace.timeRemainingPercent) })}
          </span>}
        </div>
      )}
      {forecast && <div className={`mt-1 text-ui-sm leading-4 ${pace?.pace === 'fast' ? 'text-qn-text' : 'text-qn-muted'}`}>{forecast}</div>}
    </div>
  )
}

export function usePiQuota(targetId: string | null, threadId?: string | null, reportRevision?: number) {
  const piKey = targetId ? sessionKey(targetId, 'pi') : null
  const piRpc = useCodex((s) => piKey && s.sessions[piKey]?.opened
    ? s.sessions[piKey]?.rpc : undefined)
  const currentThread = useCodex((s) => s.currentTargetId === targetId && s.currentAgent === 'pi' ? s.currentThreadId : null)
  const provider = useModels((s) => {
    if (!piRpc || !targetId) return undefined
    return piQuotaProvider(s, targetId, threadId === undefined ? currentThread : threadId)
  })
  const [reading, setReading] = useState<{ rpc: typeof piRpc; provider: typeof provider; quota: OpenCodeGoQuota | null }>()
  const go = piRpc && provider && openCodeGoView(reading?.rpc === piRpc && reading.provider === provider ? reading.quota : undefined)
  useEffect(() => {
    setReading(undefined)
    if (!piRpc || !provider) return
    return watchOpenCodeGoQuota(piRpc, provider,
      reportRevision === undefined ? null : reportRevision > 0 ? 0 : useSettings.getState().settings.general.codexQuotaRefreshMinutes,
      (quota) => setReading({ rpc: piRpc, provider, quota }))
  }, [piRpc, provider, reportRevision])
  return go
}

export function AccountQuota({ agent, entry, now, title, empty, children }: {
  agent: 'codex' | 'claude'
  entry: DisplayQuotaEntry | undefined
  now: number
  title?: string
  empty?: string
  children?: ReactNode
}) {
  const snapshot = entry?.snapshot ?? null
  const reportedAt = claudeQuotaReportedAt(snapshot)
  const updatedAt = entry?.updatedAt
  // 缓存读数同样按产生时间判断，过久时由 quotaPace 停止比较。
  const readAt = entry?.cached && snapshot && updatedAt != null
    ? cachedQuotaReadAt(agent, { snapshot, updatedAt })
    : updatedAt ?? null
  const blocked = Boolean(snapshot?.rateLimitReachedType || snapshot?.spendControlReached)
  const time = entry?.cached && updatedAt != null
    ? formatCachedQuotaTime(updatedAt)
    : reportedAt ?? (agent === 'claude' ? t('暂无上报时间') : updatedAtText(updatedAt, now))

  if (agent === 'claude') {
    const reset = claudeQuotaResetAt(snapshot)
    const source = claudeQuotaSource(snapshot)
    return (
      <div className="space-y-2">
        {claudeHasWindows(snapshot) ? (
          <>
            <WindowRow label={t('5 小时')} value={snapshot?.primary ?? null} readAt={readAt} blocked={blocked} now={now} />
            <WindowRow label={t('每周')} value={snapshot?.secondary ?? null} readAt={readAt} blocked={blocked} now={now} />
          </>
        ) : (
          <div className="rounded-lg bg-qn-inset px-3 py-2">
            <div className="flex items-center justify-between">
              <span>{t('额度状态')}</span>
              <span className={percentClass(snapshot?.primary?.usedPercent ?? 0)}>
                {snapshot ? claudeRateLimitStatus(snapshot) : empty ?? claudeRateLimitStatus(null)}
              </span>
            </div>
            {reset !== null && (
              <div className="mt-1.5 text-ui-sm text-qn-muted">
                {formatReset(reset, now)}
              </div>
            )}
          </div>
        )}
        {source && <p className="text-ui-sm text-qn-muted">{source}</p>}
        {entry?.error && <p className="text-ui-sm text-qn-danger">{accountReadErrorText(entry.error)}</p>}
        <p className="text-ui-sm text-qn-muted">{time}</p>
      </div>
    )
  }

  return (
    <section className="space-y-2" aria-label={t('额度')}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        {title && <h3 className="font-semibold">{title}</h3>}
        <span className="text-ui-xs text-qn-muted">{time}</span>
      </div>
      {snapshot?.primary || snapshot?.secondary ? (
        <div className="space-y-2">
          {snapshot.primary && (
            <WindowRow
              label={windowLabel(snapshot.primary.windowDurationMins ?? 300)}
              value={snapshot.primary}
              readAt={readAt}
              blocked={blocked}
              now={now}
            />
          )}
          {snapshot.secondary && (
            <WindowRow
              label={windowLabel(snapshot.secondary.windowDurationMins ?? 10080)}
              value={snapshot.secondary}
              readAt={readAt}
              blocked={blocked}
              now={now}
            />
          )}
        </div>
      ) : (
        <div className="rounded-lg bg-qn-inset px-3 py-2 text-ui-sm text-qn-muted">
          {empty ?? t('暂无额度数据')}
        </div>
      )}

      {(snapshot?.rateLimitReachedType || snapshot?.spendControlReached === true) && (
        <div className="mt-2 text-ui-sm text-qn-danger">
          {snapshot.rateLimitReachedType
            ? t('已达额度上限（{type}）', { type: snapshot.rateLimitReachedType })
            : t('已达额度上限')}
        </div>
      )}
      {entry?.error && <p className="text-ui-sm text-qn-danger">{accountReadErrorText(entry.error)}</p>}
      {children}
    </section>
  )
}

export function OpenCodeGoQuotaDetails({ go, now }: {
  go: NonNullable<ReturnType<typeof usePiQuota>>
  now: number
}) {
  return (
    <section className="space-y-2" aria-label="OpenCode Go">
      <h3 className="font-semibold">OpenCode Go</h3>
      {go.message && <p role="status" className="text-ui-sm text-qn-muted">{go.message}</p>}
      {go.rows?.map(({ period, label, value }) =>
        <WindowRow key={period} label={label} value={value} readAt={null} blocked={false} now={now} />)}
    </section>
  )
}
