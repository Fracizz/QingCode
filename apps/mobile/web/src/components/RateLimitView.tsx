import {
  AGENT_CAPABILITIES,
  openCodeGoProvider,
  openCodeGoView,
  requestOpenCodeGoQuota,
  type OpenCodeGoQuota,
  CLAUDE_WAITING_FOR_QUOTA,
  accountReadErrorText,
  accountUsageChart,
  claudeQuotaReportedAt,
  claudeQuotaResetAt,
  claudeQuotaSource,
  claudeQuotaSummary,
  compactText,
  distinctLongestStreakDays,
  displayedResetCredits,
  formatCachedQuotaTime,
  hasQuotaReading,
  formatTokens,
  formatReset,
  claudeHasWindows,
  parseUsageReports,
  quotaForecastText,
  quotaPace,
  remainingQuotaPercent,
  severity,
  severityForPercent,
  tightestPercent,
  recentUsageDays,
  sumUsageTokens,
  todayAccountUsageMetric,
  windowLabel,
  resetCreditExpiry,
  resetCreditText,
  unlistedResetCredits,
  type AccountUsage,
  type ClaudeRateLimitSnapshot,
  type QuotaPace,
  type RateLimitSnapshot,
  type RateLimitWindow,
  type ResetCredit,
  type UsageReport,
  getLocale,
  t,
} from '@qn/codex-client'
import { ChevronDown } from 'lucide-react'
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import { agentLabel, enabledAgents, sessionKey } from '../agents'
import { getGateway } from '../client'
import { prefsFor, resolveSelection } from '../models'
import { useApp } from '../store'
import { cachedQuotaReading, displayedQuota, quotaReadAt } from '../store/quota'
import { gatewayAvailable } from '../targetConnection'
import type { AgentKind } from '../types'
import { useCcusageInstallHint } from './ccusageInstall'
import { UsageCharts, UsageHistorySection, type UsageInstallHint } from './UsageHistorySection'
import { Badge, Button, Dialog } from './ui'

function useUsageReport(targetId: string, agent: AgentKind, available: boolean, enabled = true) {
  const connection = useApp((s) => gatewayAvailable(s) ? s.connections.find((item) => item.id === s.activeId) : undefined)
  const [revision, setRevision] = useState(0)
  const [reading, setReading] = useState<{ desktopId: string; targetId: string; agent: AgentKind; report?: UsageReport; ccusageMissing?: boolean }>()
  const direct = useApp((s) => s.targets.find((item) => item.id === targetId)?.kind === 'direct')
  const [loading, setLoading] = useState(false)
  const current = reading?.desktopId === connection?.id && reading?.targetId === targetId && reading.agent === agent
    ? reading : undefined
  const report = current?.report

  useEffect(() => {
    if (!enabled || !connection) return
    let active = true
    setLoading(true)
    void getGateway().rpc<unknown>(connection, 'usageReports.list', {
      targetId, agent, preferLive: available, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(revision > 0 ? { refresh: true } : {}),
    }).then((value) => {
      if (!active) return
      const reports = parseUsageReports(value)
      setReading({ desktopId: connection.id, targetId, agent, report: reports[agent], ccusageMissing: reports.ccusageMissing })
      setLoading(false)
    }, () => {
      if (!active) return
      // 首次读取失败也要结束等待，已有的同一目标报表仍可保留。
      setReading((previous) => previous?.desktopId === connection.id && previous.targetId === targetId && previous.agent === agent
        ? previous : { desktopId: connection.id, targetId, agent })
      setLoading(false)
    })
    return () => { active = false }
  }, [connection, targetId, agent, available, enabled, revision])

  const refresh = () => {
    if (connection) setLoading(true)
    setRevision((value) => value + 1)
  }
  const hintFor = useCcusageInstallHint(connection, targetId, direct, refresh)
  const installHint: UsageInstallHint | undefined = report || !available ? undefined : hintFor(agent, current?.ccusageMissing)
  const pending = enabled && !!connection && !current
  return { report, revision, loading: pending || (loading && enabled && !!connection), refresh, installHint }
}

/** 主机页和对话弹窗共用同一条规则。空报表也属于 ccusage，不能用账号数字补齐。 */
export function useAccountUsageFallback(targetId: string, ready: boolean, report: UsageReport | undefined, loading: boolean, revision: number) {
  const refreshUsage = useApp((s) => s.refreshAccountUsage)
  const lastRevision = useRef(revision)
  useEffect(() => {
    if (loading || (!report && !ready)) return
    const manual = revision !== lastRevision.current
    lastRevision.current = revision
    if (!report) void refreshUsage(targetId, manual ? 'manual' : 'automatic')
  }, [loading, ready, report, revision, refreshUsage, targetId])
  return !loading && !report
}

function ClaudeQuotaDetails({ targetId, snapshot, available, reportAvailable, showUsage, label }: {
  targetId: string
  snapshot?: ClaudeRateLimitSnapshot
  available: boolean
  reportAvailable: boolean
  showUsage?: boolean
  label?: string
}) {
  const refreshQuota = useApp((s) => s.refreshClaudeRateLimits)
  const cached = useApp((s) => cachedQuotaReading(s, targetId, 'claude'))
  const readAt = useApp((s) => quotaReadAt(s, targetId, 'claude'))
  const blocked = quotaReached(snapshot)
  const [loading, setLoading] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const usage = useUsageReport(targetId, 'claude', reportAvailable, showUsage === true)
  const reset = claudeQuotaResetAt(snapshot)
  const live = claudeHasWindows(snapshot)
  const source = claudeQuotaSource(snapshot)
  const time = cached ? formatCachedQuotaTime(cached.updatedAt) : claudeQuotaReportedAt(snapshot) ?? t('暂无上报时间')

  useEffect(() => {
    if (available) void refreshQuota(targetId, 'detail')
  }, [available, refreshQuota, targetId])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  async function refresh() {
    if (showUsage && reportAvailable) usage.refresh()
    if (!available) return
    setLoading(true)
    setReadFailed(false)
    try {
      setReadFailed(!await refreshQuota(targetId, 'manual'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="qn-quota">
      <div className="qn-quota-head">
        {label && <h3 className="qn-quota-title">{label}</h3>}
        <Button className="qn-quota-refresh" disabled={(!available && !(showUsage && reportAvailable)) || loading} onClick={() => void refresh()}>
          {loading ? t('刷新中…') : t('刷新')}
        </Button>
      </div>
      {readFailed && available && <p className="text-xs text-qn-danger">{t('读取额度失败')}</p>}
      <div className="qn-surface qn-quota-card">
        {live ? (
          <>
            <WindowRow label={t('5 小时')} window={snapshot?.primary ?? null} readAt={readAt} blocked={blocked} now={now} />
            <WindowRow label={t('每周')} window={snapshot?.secondary ?? null} readAt={readAt} blocked={blocked} now={now} />
          </>
        ) : (
          <div>
            <p className={`text-sm ${toneText(severity(snapshot))}`}>{claudeQuotaSummary(snapshot) ?? CLAUDE_WAITING_FOR_QUOTA}</p>
            {reset !== null && <p className="qn-quota-sub">{formatReset(reset, now)}</p>}
          </div>
        )}
      </div>
      <p className="qn-quota-foot">
        {[source, time].filter(Boolean).join(' · ')}
      </p>
      {showUsage && <UsageHistorySection report={usage.report} loading={usage.loading} installHint={usage.installHint} />}
    </div>
  )
}

function toneText(level: 'ok' | 'warn' | 'danger'): string {
  return level === 'danger' ? 'text-qn-danger' : level === 'warn' ? 'text-qn-warn' : 'text-qn-muted'
}

function barColor(level: 'ok' | 'warn' | 'danger'): string {
  return level === 'danger'
    ? 'var(--color-qn-danger)'
    : level === 'warn'
      ? 'var(--color-qn-warn)'
      : 'var(--color-qn-accent)'
}

function QuotaButton({ agent, summary, level, onClick }: {
  agent: AgentKind
  summary: string | null
  level: ReturnType<typeof severity>
  onClick: () => void
}) {
  const name = agentLabel(agent)
  return (
    <button type="button" className={`qn-badge qn-badge-button ${toneText(level)}`} onClick={onClick}
      aria-haspopup="dialog" aria-label={agent === 'pi' ? t('查看 {agent} 用量详情', { agent: name })
        : summary ? t('{name} 额度详情，{summary}', { name, summary }) : t('{name} 额度详情', { name })}>
      {agent === 'pi' ? t('{agent} 用量', { agent: name }) : `${name} ${summary ?? t('额度')}`}
    </button>
  )
}

export function TargetRateLimits({ targetId, targetName, available }: {
  targetId: string
  targetName: string
  available: boolean
}) {
  const settings = useApp((s) => s.agentSettings)
  const codex = useApp((s) => displayedQuota(s, targetId, 'codex'))
  const claude = useApp((s) => displayedQuota(s, targetId, 'claude'))
  const claudeOpened = useApp((s) => s.sessions[sessionKey(targetId, 'claude')]?.opened === true)
  const [open, setOpen] = useState<AgentKind | null>(null)
  const agents = enabledAgents(settings, targetId)
  const codexSummary = codex?.rateLimitReachedType || codex?.spendControlReached
    ? t('已达额度上限')
    : codex?.primary || codex?.secondary ? compactText(codex, 'remaining') : null
  const claudeSummary = claudeQuotaSummary(claude)
  const showCodex = agents.includes('codex') && (available || codexSummary !== null)
  const showClaude = agents.includes('claude') && (available || claudeOpened || claudeSummary !== null)
  const showPi = agents.includes('pi') && available
  if (!showCodex && !showClaude && !showPi) return null

  return (
    <div className="flex w-full flex-wrap gap-2 pb-1" role="group" aria-label={t('{name} 的 Agent 用量', { name: targetName })}>
      {showCodex && <QuotaButton agent="codex" summary={codexSummary} level={severity(codex)} onClick={() => setOpen('codex')} />}
      {showClaude && <QuotaButton agent="claude" summary={claudeSummary} level={severity(claude)} onClick={() => setOpen('claude')} />}
      {showPi && <QuotaButton agent="pi" summary={null} level="ok" onClick={() => setOpen('pi')} />}
      {open && agents.includes(open) && (
        <Dialog title={`${targetName} · ${t('{agent} 用量', { agent: agentLabel(open) })}`} onClose={() => setOpen(null)}>
          {open === 'codex' && <RateLimitDetails targetId={targetId} available={available} showUsage />}
          {open === 'claude' && <ClaudeQuotaDetails targetId={targetId} snapshot={claude}
            available={available && claudeOpened} reportAvailable={available} showUsage />}
          {open === 'pi' && <PiUsageDetails targetId={targetId} available={available} />}
        </Dialog>
      )}
    </div>
  )
}

export function usePiQuota(targetId: string, available: boolean, revision: number) {
  const key = sessionKey(targetId, 'pi')
  const rpc = useApp((s) => available && AGENT_CAPABILITIES.pi.openCodeGoQuota && s.sessions[key]?.opened
    ? s.sessions[key].rpc : undefined)
  const missingModels = useApp((s) => !!rpc && !s.models[key])
  useEffect(() => {
    if (missingModels) void useApp.getState().loadModels(targetId, 'pi')
  }, [missingModels, targetId])
  const provider = useApp((s) => {
    if (!rpc) return undefined
    const models = s.models[key]?.models ?? []
    const selected = s.selectedAgent === 'pi' && s.selectedTargetId === targetId
    const threadId = selected ? s.selectedThreadId : null
    const thread = threadId ? s.sessions[key]?.state.threads[threadId] : undefined
    const draft = selected && s.selectedLocalDraftId ? s.localDrafts[s.selectedLocalDraftId] : undefined
    const prefs = prefsFor(s.modelPrefs, 'pi', key, threadId, models, thread?.lastTurnConfig ?? thread?.savedConfig)
    const model = draft?.prefs?.model ?? draft?.preset?.model ?? resolveSelection(models, prefs).model?.model
    return openCodeGoProvider(model)
  })
  const [reading, setReading] = useState<{ rpc: typeof rpc; provider: typeof provider; quota: OpenCodeGoQuota | null }>()
  useEffect(() => {
    setReading(undefined)
    if (!rpc || !provider) return
    let active = true
    void requestOpenCodeGoQuota(rpc, provider).then((quota) => {
      if (active) setReading({ rpc, provider, quota })
    })
    return () => { active = false }
  }, [rpc, provider, revision])
  if (!rpc || !provider) return null
  return openCodeGoView(reading?.rpc === rpc && reading.provider === provider ? reading.quota : undefined)
}

export function OpenCodeGoDetails({ view }: { view: NonNullable<ReturnType<typeof usePiQuota>> }) {
  return (
    <section className="qn-quota-section" aria-label="OpenCode Go">
      <h3 className="qn-quota-title">OpenCode Go</h3>
      <div className="qn-surface qn-quota-card">
        {view.message && <p role="status" className="qn-quota-sub">{view.message}</p>}
        {view.rows?.map(({ period, label, value }) =>
          <WindowRow key={period} label={label} window={value} readAt={null} blocked={false} now={Date.now()} />)}
      </div>
    </section>
  )
}

function PiUsageDetails({ targetId, available }: { targetId: string; available: boolean }) {
  const usage = useUsageReport(targetId, 'pi', available)
  const go = usePiQuota(targetId, available, usage.revision)
  return (
    <div className="qn-quota">
      <div className="qn-quota-head">
        <Button className="qn-quota-refresh" disabled={!available} onClick={usage.refresh}>{t('刷新')}</Button>
      </div>
      {go && <OpenCodeGoDetails view={go} />}
      {usage.report || usage.installHint ? <UsageHistorySection report={usage.report} installHint={usage.installHint} /> : !go && <p className="qn-quota-sub">{t('暂无用量数据')}</p>}
    </div>
  )
}

/** 对话的用量命令读取当前目标和 Agent。 */
export function AgentQuota({ targetId, agent, showUsage }: { targetId: string; agent: AgentKind; showUsage?: boolean }) {
  const opened = useApp((s) => s.sessions[sessionKey(targetId, 'codex')]?.opened === true)
  const claudeAvailable = useApp((s) => s.eventsConnected && s.sessions[sessionKey(targetId, 'claude')]?.opened === true)
  const claude = useApp((s) => displayedQuota(s, targetId, 'claude'))
  const reportAvailable = useApp((s) => gatewayAvailable(s) && (targetId === 'local' || s.targetStates[targetId]?.state === 'ready'))
  if (agent === 'codex') {
    return (
      <section className="mb-3" aria-label={t('Codex 额度')}>
        <RateLimitDetails targetId={targetId} available={opened} reportAvailable={reportAvailable} showUsage={showUsage} label={t('额度')} />
      </section>
    )
  }
  if (agent === 'pi') return showUsage ? <PiUsageDetails targetId={targetId} available={reportAvailable} /> : null
  return (
    <section className="mb-3" aria-label={t('Claude 额度')}>
      <ClaudeQuotaDetails targetId={targetId} snapshot={claude} available={claudeAvailable}
        reportAvailable={reportAvailable} showUsage={showUsage} label={t('额度')} />
    </section>
  )
}

export function quotaReached(snapshot: RateLimitSnapshot | null | undefined): boolean {
  return Boolean(snapshot?.rateLimitReachedType || snapshot?.spendControlReached)
}

/** 额度条填充；所剩不多时至少画成一个圆点，避免只剩一丝看不清，用尽时留空。 */
export function quotaFillStyle(remaining: number, background: string): CSSProperties {
  return { minWidth: remaining > 0 ? 6 : undefined, width: `${remaining}%`, background }
}

/** 进度条下方的剩余时间刻度；填充短于刻度表示用得偏快。 */
export function QuotaTimeTick({ pace }: { pace: QuotaPace | null }) {
  return pace && <span className="qn-bar-time" style={{ left: `${pace.timeRemainingPercent}%` }} aria-hidden />
}

/** 刻度的图例，同时给出数值。 */
export function QuotaTimeLabel({ pace }: { pace: QuotaPace | null }) {
  return pace && <span className="qn-bar-time-label">{t('剩余时间 {percent}%', { percent: Math.round(pace.timeRemainingPercent) })}</span>
}

function WindowRow({ label, window, readAt, blocked, now }: {
  label: string; window: RateLimitWindow | null; readAt: number | null; blocked: boolean; now: number
}) {
  if (!window) return (
    <div className="qn-quota-window">
      <div className="qn-quota-window-head">
        <span>{label}</span>
        <span className="text-qn-muted">{t('暂无额度数据')}</span>
      </div>
    </div>
  )
  const level = severityForPercent(window.usedPercent)
  const remaining = remainingQuotaPercent(window.usedPercent)
  const pace = quotaPace(window, readAt, now)
  const forecast = blocked ? null : quotaForecastText(pace, now)
  return (
    <div className="qn-quota-window">
      <div className="qn-quota-window-head">
        <span>{label}</span>
        <span className={`tabular-nums ${toneText(level)}`}>{t('剩余 {percent}%', { percent: Math.round(remaining) })}</span>
      </div>
      <div className="qn-bar-scale">
        <div className="qn-bar">
          <div
            className="qn-bar-fill"
            style={quotaFillStyle(remaining, barColor(level))}
          />
        </div>
        <QuotaTimeTick pace={pace} />
      </div>
      {window.resetsAt !== null && (
        <div className="qn-quota-sub flex flex-wrap justify-between gap-x-3">
          <span>{formatReset(window.resetsAt, now)}</span>
          <QuotaTimeLabel pace={pace} />
        </div>
      )}
      {forecast && <div className="qn-quota-sub" data-pace={pace?.pace}>{forecast}</div>}
    </div>
  )
}

export function RateLimitDetails({ targetId, available, reportAvailable = available, showUsage, label }: {
  targetId: string
  available: boolean
  reportAvailable?: boolean
  showUsage?: boolean
  label?: string
}) {
  const entry = useApp((s) => s.rateLimits[targetId])
  const snapshot = useApp((s) => displayedQuota(s, targetId, 'codex'))
  const cached = useApp((s) => cachedQuotaReading(s, targetId, 'codex'))
  const readAt = useApp((s) => quotaReadAt(s, targetId, 'codex'))
  const session = useApp((s) => s.sessions[sessionKey(targetId, 'codex')])
  const [now, setNow] = useState(() => Date.now())
  const usage = useUsageReport(targetId, 'codex', reportAvailable, showUsage === true)
  const showAccountUsage = useAccountUsageFallback(targetId, !!showUsage && available && !!session?.opened,
    usage.report, usage.loading, usage.revision)

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  const account = entry?.account ?? null
  const level = severity(snapshot)
  const tightest = tightestPercent(snapshot)
  const loading = entry?.loading || session?.opening
  const error = session?.openError ?? entry?.error
  const windows = Boolean(snapshot?.primary || snapshot?.secondary)
  const reached = quotaReached(snapshot)
  const empty = !windows && !reached && !loading && !error

  async function refresh() {
    if (showUsage && reportAvailable) usage.refresh()
    if (!available) return
    const app = useApp.getState()
    if (!app.sessions[sessionKey(targetId, 'codex')]?.opened && !await app.ensureOpen(targetId, 'codex')) return
    if (useApp.getState().activeId !== app.activeId) return
    void app.refreshRateLimits(targetId, 'manual')
  }

  return (
    <div className="qn-quota">
      <div className="qn-quota-head">
        {label && <h3 className="qn-quota-title">{label}</h3>}
        {tightest !== null && (
          <Badge tone={level === 'ok' ? 'muted' : level}>
            {t('最低剩余 {percent}%', { percent: Math.round(remainingQuotaPercent(tightest)) })}
          </Badge>
        )}
        <Button className="qn-quota-refresh" onClick={refresh} disabled={(!available && !(showUsage && reportAvailable)) || loading}>
          {loading ? t('刷新中…') : t('刷新')}
        </Button>
      </div>
      {error && <p className="text-xs text-qn-danger">{accountReadErrorText(error)}</p>}
      {/* 额度窗口与上限提示收进一张卡片，与下方重置卡、总用量同一层级。 */}
      {(windows || empty || reached) && (
        <div className="qn-surface qn-quota-card">
          {snapshot?.primary && (
            <WindowRow label={windowLabel(snapshot.primary.windowDurationMins ?? 300)} window={snapshot.primary}
              readAt={readAt} blocked={reached} now={now} />
          )}
          {snapshot?.secondary && (
            <WindowRow label={windowLabel(snapshot.secondary.windowDurationMins ?? 10080)} window={snapshot.secondary}
              readAt={readAt} blocked={reached} now={now} />
          )}
          {empty && <p className="text-sm text-qn-muted">{t('暂无额度数据')}</p>}
          {reached && (
            <p className="text-xs text-qn-danger">{snapshot?.rateLimitReachedType
              ? t('已达额度上限（{type}）', { type: snapshot.rateLimitReachedType }) : t('已达额度上限')}</p>
          )}
        </div>
      )}
      <ResetCreditsSummary key={targetId} targetId={targetId} available={available} now={now} />
      {showUsage && (showAccountUsage
        ? <AccountUsageSummary key={targetId} targetId={targetId} available={available} now={now} />
        : <UsageHistorySection report={usage.report} loading={usage.loading} installHint={usage.installHint} />)}
      <div className="qn-quota-foot">
        {account ? (
          <>
            <div>{t('账号：{value}', { value: account.email ?? account.type })}</div>
            <div>{t('套餐：{value}', { value: account.planType ?? '—' })}</div>
            {account.workspaceName && <div className="break-words">{t('工作区：{value}', { value: account.workspaceName })}</div>}
          </>
        ) : (
          <div>{t('账号信息不可用')}</div>
        )}
        <div>{cached ? formatCachedQuotaTime(cached.updatedAt) : t('最后更新：{time}', {
          time: entry?.updatedAt ? new Date(entry.updatedAt).toLocaleTimeString(getLocale() === 'en' ? 'en-US' : 'zh-CN') : '—',
        })}</div>
      </div>
    </div>
  )
}

/** Codex 额度重置卡：查看与使用。使用必须经确认框，不做任何自动兑换。 */
export function ResetCreditsSummary({ targetId, available, now }: { targetId: string; available: boolean; now: number }) {
  const entry = useApp((s) => s.rateLimits[targetId])
  const ready = useApp((s) => s.eventsConnected && s.sessions[sessionKey(targetId, 'codex')]?.opened === true)
  const consume = useApp((s) => s.consumeResetCredit)
  const cardsId = useId()
  const [showCards, setShowCards] = useState(false)
  // credit 为 null 表示后端没给明细，由 Codex 选卡。
  const [confirm, setConfirm] = useState<{ targetId: string; credit: ResetCredit | null } | null>(null)
  const cached = useApp((s) => s.quotaReadings[sessionKey(targetId, 'codex')])
  const { summary, stale } = displayedResetCredits(entry?.resetCredits, cached?.resetCredits, now)
  const notice = entry?.resetNotice
  const busy = entry?.resetting === true
  // 有额度但从未读过重置卡时给出提示，避免看起来像没有卡。
  const unread = summary === undefined && (hasQuotaReading(entry?.snapshot) || cached !== undefined) && !entry?.loading
  if (!summary && !notice && !unread) return null
  const unlisted = summary ? unlistedResetCredits(summary) : 0
  const pending = confirm?.targetId === targetId ? confirm : null
  const disabled = !available || !ready || busy || stale
  const collapsible = (summary?.availableCount ?? 0) > 1
  const expanded = !collapsible || showCards
  const count = summary && t('可用 {count} 张', { count: summary.availableCount })

  const redeemButton = (credit: ResetCredit | null, label: string) => (
    <Button className="qn-quota-action" disabled={disabled || credit?.redeeming === true}
      onClick={() => setConfirm({ targetId, credit })}>
      {busy || credit?.redeeming ? t('使用中…') : label}
    </Button>
  )

  return (
    <section className="qn-quota-section" aria-label={t('重置卡')}>
      {collapsible ? (
        <h3 className="qn-quota-title">
          <button type="button" className="group/disclosure qn-quota-section-head min-h-11 w-full rounded-md text-left"
            aria-expanded={expanded} aria-controls={cardsId} onClick={() => setShowCards(!expanded)}>
            <span>{t('重置卡')}</span>
            <span className="flex items-center gap-1.5 tabular-nums">
              {count}<ChevronDown size={14} className="group-hover/disclosure:text-qn-text group-active/disclosure:text-qn-text group-aria-expanded/disclosure:rotate-180" aria-hidden />
            </span>
          </button>
        </h3>
      ) : (
        <div className="qn-quota-section-head">
          <h3 className="qn-quota-title">{t('重置卡')}</h3>
          {count && <span className="tabular-nums">{count}</span>}
        </div>
      )}
      {summary && (summary.credits.length > 0 || unlisted > 0) && (
        <ul id={cardsId} hidden={!expanded} className="qn-surface qn-quota-list">
          {expanded && summary.credits.map((credit) => {
            const { title, description } = resetCreditText(credit)
            return (
              <li key={credit.id} className="qn-quota-item">
                <div className="min-w-0 flex-1">
                  <div className="qn-quota-item-title">{title ?? t('额度重置卡')}</div>
                  {description && <div className="qn-quota-sub">{description}</div>}
                  <div className="qn-quota-sub">{resetCreditExpiry(credit.expiresAt, now)}</div>
                </div>
                {redeemButton(credit, t('使用'))}
              </li>
            )
          })}
          {expanded && unlisted > 0 && (summary.credits.length === 0
            ? <li className="qn-quota-item justify-end">{redeemButton(null, t('使用一张'))}</li>
            : <li className="qn-quota-item qn-quota-sub">{t('另有 {count} 张未列出明细', { count: unlisted })}</li>)}
        </ul>
      )}
      {(unread || (stale && summary && summary.availableCount > 0)) && (
        <p className="text-xs text-qn-muted">
          {unread ? t('重置卡需刷新后查看') : t('这是上次读取的重置卡，刷新后可使用')}
        </p>
      )}
      {notice && <p role="status" className={`text-xs ${notice.tone === 'ok' ? 'text-qn-ok' : toneText(notice.tone)}`}>{notice.text}</p>}
      {pending && (
        <Dialog title={t('使用重置卡？')} onClose={() => setConfirm(null)}>
          <p className="text-sm">{t('将消耗 1 张重置卡来重置当前账号的 Codex 额度，使用后无法撤销。')}</p>
          <div className="mt-2 text-xs text-qn-muted">
            {pending.credit
              ? <>
                <div>{resetCreditText(pending.credit).title ?? t('额度重置卡')}</div>
                <div>{resetCreditExpiry(pending.credit.expiresAt, now)}</div>
              </>
              : <div>{t('由 Codex 选择下一张可用的卡。')}</div>}
            {entry?.account?.email && <div className="break-all">{t('账号：{value}', { value: entry.account.email })}</div>}
          </div>
          <Button variant="primary" className="mt-3 w-full" disabled={disabled}
            onClick={() => {
              setConfirm(null)
              void consume(targetId, pending.credit?.id ?? null)
            }}>
            {t('确认使用')}
          </Button>
        </Dialog>
      )}
    </section>
  )
}

const USAGE_DAYS = 7

/** Codex 账号级总用量（官方 account/usage/read）。打开详情时读一次，之后跟随上方刷新按钮。 */
function AccountUsageSummary({ targetId, available, now }: {
  targetId: string; available: boolean; now: number
}) {
  const usage = useApp((s) => s.rateLimits[targetId]?.usage)
  const loading = useApp((s) => s.rateLimits[targetId]?.usageLoading === true)
  const error = useApp((s) => s.rateLimits[targetId]?.usageError ?? null)
  const updatedAt = useApp((s) => s.rateLimits[targetId]?.usageUpdatedAt)
  const opened = useApp((s) => s.sessions[sessionKey(targetId, 'codex')]?.opened === true)
  const today = todayAccountUsageMetric(usage, undefined, new Date(now))
  const ready = available && opened

  return (
    <section className="qn-quota-section" aria-label={t('Codex 总用量')}>
      <div className="qn-quota-section-head">
        <h3 className="qn-quota-title">{t('账号总用量')}</h3>
        {loading && <span>{t('刷新中…')}</span>}
      </div>
      {error && <p className="text-xs text-qn-danger">{accountReadErrorText(error)}</p>}
      {updatedAt != null && <p className="qn-quota-sub px-1">{formatCachedQuotaTime(updatedAt)}</p>}
      {(usage || today.source) && (
        <div className="qn-surface qn-quota-card"><UsageStats usage={usage} today={today} now={now} /></div>
      )}
      {!usage && !loading && !error && (
        <p className="qn-quota-sub px-1">{ready ? t('暂无用量数据') : t('打开 Codex 后可查看')}</p>
      )}
    </section>
  )
}

function UsageStats({ usage, today, now }: {
  usage: AccountUsage | null | undefined; today: ReturnType<typeof todayAccountUsageMetric>; now: number
}) {
  const days = recentUsageDays(usage, USAGE_DAYS)
  const chart = usage && accountUsageChart(usage.daily, new Date(now))
  const max = Math.max(1, ...days.map((day) => day.tokens))
  const rows: Array<[string, string]> = []
  if (usage?.lifetimeTokens != null) rows.push([t('累计'), `${formatTokens(usage.lifetimeTokens)} tokens`])
  if (days.length > 0) rows.push([t('近 {days} 天', { days: days.length }), `${formatTokens(sumUsageTokens(days))} tokens`])
  if (usage?.peakDailyTokens != null) rows.push([t('单日峰值'), `${formatTokens(usage.peakDailyTokens)} tokens`])
  if (usage?.currentStreakDays != null) {
    const longest = distinctLongestStreakDays(usage)
    rows.push([t('连续使用'), longest !== null
      ? t('{days} 天（最长 {longest} 天）', { days: usage.currentStreakDays, longest })
      : t('{days} 天', { days: usage.currentStreakDays })])
  }
  return (
    <>
      <dl className="qn-quota-stats">
        <dt>{today.label}</dt>
        <dd>
          {today.unit ? `${today.value} ${today.unit}` : today.value}
          {today.source && <span className="qn-quota-sub block">{today.source}</span>}
        </dd>
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {days.length > 1 && (
        <div className="qn-quota-chart" role="img"
          aria-label={t('近 {days} 天每日用量：{list}', {
            days: days.length,
            list: days.map((day) => `${day.date.slice(5)} ${formatTokens(day.tokens)}`).join(', '),
          })}>
          {days.map((day) => (
            <div key={day.date} className="qn-quota-bar" data-empty={day.tokens > 0 ? undefined : 'true'}
              style={{ height: `${Math.max(6, (day.tokens / max) * 100)}%` }} />
          ))}
        </div>
      )}
      {chart?.latest && <UsageCharts chart={chart} />}
    </>
  )
}
