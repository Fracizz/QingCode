import { useEffect, useId, useState } from 'react'
import {
  t,
  accountReadErrorText,
  claudeQuotaReportedAt,
  claudeQuotaResetAt,
  claudeQuotaSource,
  formatCachedQuotaTime,
  formatReset,
  claudeHasWindows,
  hasQuotaReading,
  remainingQuotaPercent,
  remainingWindowParts,
  severity,
  severityForPercent,
  tightestPercent,
  windowLabel,
  type RateLimitWindow,
} from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { agentPrefs } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { claudeRateLimitStatus } from '../lib/claudeUsage'
import {
  severityBarClass,
  severityTextClass,
  updatedAtText,
} from '../lib/rateLimitView'
import { entryFor, type RateLimitEntry } from '../lib/rateLimitsEntry'
import { agentLabel, DEFAULT_AGENT, sessionKey } from '../lib/agents'
import { useCodex } from '../store/codex'
import { quotaReadingKey, useRateLimits } from '../store/rateLimits'
import { AccountUsageSummary } from './AccountUsageSummary'
import { AgentIcon } from './AgentIcon'
import { RefreshIcon } from './LoadingIcon'
import { ProgressRing } from './ProgressRing'
import { ResetCredits } from './ResetCredits'
import { PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'

function percentClass(percent: number): string {
  const level = severityForPercent(percent)
  if (level === 'danger') return 'text-qn-quota-danger'
  if (level === 'warn') return 'text-qn-quota-warn'
  return ''
}

type DisplayQuotaEntry = RateLimitEntry & { cached?: true }

function useQuotaEntry(targetId: string | null, agent: AgentKind): DisplayQuotaEntry | undefined {
  const cacheKey = useSettings(({ settings, loaded }) => targetId && loaded
    ? quotaReadingKey(targetId, agent, agentPrefs(settings, targetId, agent).configDir)
    : null)
  const entry = useRateLimits((s) => entryFor(s.byTarget, s.byAgent, targetId, agent))
  const cached = useRateLimits((s) => cacheKey ? s.quotaReadings[cacheKey] : undefined)
  if (hasQuotaReading(entry?.snapshot) || !cached) return entry
  return { account: null, loading: false, error: null, costByThread: {}, ...entry, ...cached, cached: true }
}

function WindowRow({
  label,
  value,
  now,
}: {
  label: string
  value: RateLimitWindow | null
  now: number
}) {
  if (!value) return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-2 rounded-lg bg-qn-inset px-3 py-2">
      <span>{label}</span>
      <span className="text-ui-sm text-qn-muted">{t('暂无额度数据')}</span>
    </div>
  )
  const remaining = remainingQuotaPercent(value.usedPercent)
  return (
    <div className="rounded-lg bg-qn-inset px-3 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span>{label}</span>
        <span className={`font-mono ${percentClass(value.usedPercent)}`}>
          {t('剩余 {percent}%', { percent: Math.round(remaining) })}
        </span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-qn-fg/10">
        <div
          className={`h-full ${severityBarClass(severityForPercent(value.usedPercent))}`}
          style={{ width: `${remaining}%` }}
        />
      </div>
      {value.resetsAt !== null && (
        <div className="mt-1.5 text-ui-sm leading-4 text-qn-muted">
          {formatReset(value.resetsAt, now)}
        </div>
      )}
    </div>
  )
}

function Body({
  targetId,
  agent,
  entry,
  now,
  popoverTitleId,
}: {
  targetId: string
  agent: AgentKind
  entry: DisplayQuotaEntry | undefined
  now: number
  popoverTitleId?: string
}) {
  const snapshot = entry?.snapshot ?? null
  const liveClaude = claudeHasWindows(snapshot)
  const singleReset = claudeQuotaResetAt(snapshot)
  const reportedAt = claudeQuotaReportedAt(snapshot)
  const updatedAt = entry?.updatedAt
  const time = entry?.cached && updatedAt != null
    ? formatCachedQuotaTime(updatedAt)
    : reportedAt ?? (agent === 'claude' ? t('暂无上报时间') : updatedAtText(updatedAt, now))
  const source = claudeQuotaSource(snapshot)
  const opened = useCodex((state) => state.sessions[sessionKey(targetId, agent)]?.opened === true)
  const opening = useCodex((state) => state.sessions[sessionKey(targetId, agent)]?.opening === true)
  const refresh = useRateLimits((s) => s.refresh)
  const refreshUsage = useRateLimits((s) => s.refreshAccountUsage)
  const [reportRevision, setReportRevision] = useState(0)
  const busy = entry?.loading === true || entry?.usageLoading === true || opening

  useEffect(() => {
    if (agent === 'codex' && opened && !opening) void refreshUsage(targetId)
    if (agent === 'claude' && opened && !opening) void refresh(targetId, agent, 'detail')
  }, [agent, opened, opening, refresh, refreshUsage, targetId])

  async function refreshManually() {
    if (agent === 'codex') setReportRevision((revision) => revision + 1)
    if (agent === 'codex' && !opened && !await useCodex.getState().ensureOpen(targetId, agent)) return
    await Promise.all([
      refresh(targetId, agent, 'manual'),
      agent === 'codex' ? refreshUsage(targetId, 'manual') : undefined,
    ])
  }

  return (
    <div className="flex min-h-0 flex-col text-ui">
      <div className={`flex shrink-0 items-center justify-between gap-2 ${popoverTitleId ? 'px-4 pb-2 pt-3' : 'mb-2'}`}>
        <h2 id={popoverTitleId} className="font-semibold">
          {agent === 'codex' ? t('Codex 用量') : `${agentLabel(agent)} ${t('额度')}`}
        </h2>
        <button
          type="button"
          className="qn-button-subtle flex shrink-0 items-center gap-1 px-2 py-1 text-ui-sm"
          disabled={busy || (agent === 'claude' && !opened)}
          onClick={() => void refreshManually()}
        >
          <RefreshIcon size={12} loading={busy} /> {t('刷新')}
        </button>
      </div>

      <div className={popoverTitleId ? 'qn-scroll min-h-0 overflow-y-auto overscroll-contain px-4 pb-4' : undefined}>
        {agent === 'claude' ? (
          <div className="space-y-2">
            {liveClaude ? (
              <>
                <WindowRow label={t('5 小时')} value={snapshot?.primary ?? null} now={now} />
                <WindowRow label={t('每周')} value={snapshot?.secondary ?? null} now={now} />
              </>
            ) : (
              <div className="rounded-lg bg-qn-inset p-2">
                <div className="flex items-center justify-between">
                  <span>{t('额度状态')}</span>
                  <span className={percentClass(snapshot?.primary?.usedPercent ?? 0)}>
                    {claudeRateLimitStatus(snapshot)}
                  </span>
                </div>
                {singleReset !== null && (
                  <div className="mt-1.5 text-ui-sm text-qn-muted">
                    {formatReset(singleReset, now)}
                  </div>
                )}
              </div>
            )}
            {source && <p className="text-ui-sm text-qn-muted">{source}</p>}
            {entry?.error && <p className="text-ui-sm text-qn-danger">{accountReadErrorText(entry.error)}</p>}
            <p className="text-ui-sm text-qn-muted">{time}</p>
          </div>
        ) : (
          <div className="space-y-4">
            <section className="space-y-2" aria-label={t('额度')}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <h3 className="font-semibold">{t('额度')}</h3>
                <span className="text-ui-xs text-qn-muted">{time}</span>
              </div>
              {snapshot?.primary || snapshot?.secondary ? (
                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
                  {snapshot.primary && (
                    <WindowRow
                      label={windowLabel(snapshot.primary.windowDurationMins ?? 300)}
                      value={snapshot.primary}
                      now={now}
                    />
                  )}
                  {snapshot.secondary && (
                    <WindowRow
                      label={windowLabel(snapshot.secondary.windowDurationMins ?? 10080)}
                      value={snapshot.secondary}
                      now={now}
                    />
                  )}
                </div>
              ) : (
                <div className="rounded-lg bg-qn-inset px-3 py-2 text-ui-sm text-qn-muted">
                  {t('暂无额度数据')}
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
              <ResetCredits key={targetId} targetId={targetId} entry={entry} opened={opened} now={now} />
            </section>

            <AccountUsageSummary key={targetId} entry={entry} opened={opened}
              targetId={targetId} now={now} reportRevision={reportRevision} />
            {entry?.account && (
              <section className="space-y-2" aria-label={t('账号')}>
                <h3 className="font-semibold">{t('账号')}</h3>
                <dl className="divide-y divide-qn-border rounded-lg bg-qn-inset px-3 text-ui-sm">
                  <div className="flex justify-between gap-3 py-2">
                    <dt className="shrink-0 text-qn-muted">{t('账号')}</dt>
                    <dd className="min-w-0 text-right wrap-anywhere">{entry.account.email ?? entry.account.type}</dd>
                  </div>
                  <div className="flex justify-between gap-3 py-2">
                    <dt className="shrink-0 text-qn-muted">{t('套餐')}</dt>
                    <dd className="min-w-0 text-right wrap-anywhere">{entry.account.planType ?? t('未知')}</dd>
                  </div>
                  {entry.account.workspaceName && (
                    <div className="flex justify-between gap-3 py-2">
                      <dt className="shrink-0 text-qn-muted">{t('工作区')}</dt>
                      <dd className="min-w-0 text-right wrap-anywhere">{entry.account.workspaceName}</dd>
                    </div>
                  )}
                </dl>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export function RateLimitDetails({ targetId, agent }: {
  targetId: string; agent: AgentKind
}) {
  const entry = useQuotaEntry(targetId, agent)
  return <Body targetId={targetId} agent={agent} entry={entry} now={Date.now()} />
}

export function RateLimitBadge({
  targetId,
  agent = DEFAULT_AGENT,
}: {
  targetId: string | null
  agent?: AgentKind
}) {
  const entry = useQuotaEntry(targetId, agent)
  const [open, setOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const titleId = useId()

  useEffect(() => {
    if (!open) return
    // 倒计时与"最后更新"需要在弹层停留时继续走动。
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [open])

  if (!targetId) return null
  // pi 没有额度接口：保留同尺寸的静态占位，切换 Agent 时右侧不跳动；不可点，避免打开空弹层。
  if (agent === 'pi') {
    return (
      <span className="flex h-6 items-center gap-1.5 rounded-md bg-qn-quota-badge px-2 text-ui-sm leading-4 text-qn-muted">
        <AgentIcon agent={agent} size={13} />
        {t('暂无额度数据')}
      </span>
    )
  }
  const snapshot = entry?.snapshot ?? null
  const level = severity(snapshot)
  // Claude 已触顶或只有单个上报值时沿用整句状态；有窗口数据时与 Codex 一样逐窗口展示。
  const claudeStatus = agent === 'claude' && (snapshot?.rateLimitReachedType || snapshot?.spendControlReached || !claudeHasWindows(snapshot))
  const parts = claudeStatus ? [] : remainingWindowParts(snapshot)
  const used = agent === 'codex' ? tightestPercent(snapshot) : null
  const remaining = used === null ? null : Math.round(remainingQuotaPercent(used))

  return (
    <PopoverRoot
      open={open}
      onOpenChange={(value) => {
        if (value) setNow(Date.now())
        setOpen(value)
      }}
    >
      <PopoverTrigger asChild>
        {/* 不带下拉箭头：胶囊只打开额度详情，带箭头会被误认为目标切换器。 */}
        <button
          type="button"
          className="flex h-6 items-center gap-1.5 rounded-md bg-qn-quota-badge px-2 text-ui-sm leading-4 text-qn-muted hover:bg-qn-quota-badge-active data-[state=open]:bg-qn-quota-badge-active"
          aria-label={t('查看 {agent} 额度详情', { agent: agentLabel(agent) })}
        >
          <AgentIcon agent={agent} size={13} />
          {remaining !== null && <ProgressRing percent={remaining} size={13} />}
          {parts.length > 0 ? parts.map((part, index) => (
            <span key={part.label} className="flex items-center gap-1.5">
              {index > 0 && <span className="text-qn-dim">·</span>}
              {/* 每个窗口按自身用量着色，避免一个窗口告急把整串都染成警告色。 */}
              <span className={percentClass(part.usedPercent)}>
                {t('{label} 剩 {percent}%', { label: part.label, percent: part.remaining })}
              </span>
            </span>
          )) : (
            <span className={severityTextClass(level)}>
              {claudeStatus ? claudeRateLimitStatus(snapshot) : t('暂无额度数据')}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-labelledby={titleId}
        className={`flex max-h-[min(600px,var(--radix-popover-content-available-height))] max-w-[calc(100vw-16px)] flex-col overflow-hidden ${agent === 'codex' ? 'w-[26rem]' : 'w-80'}`}>
        <Body targetId={targetId} agent={agent} entry={entry} now={now} popoverTitleId={titleId} />
      </PopoverContent>
    </PopoverRoot>
  )
}
