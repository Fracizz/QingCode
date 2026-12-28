import { useDisplayTargets } from '../devices'
import {
  CLAUDE_WAITING_FOR_QUOTA,
  accountReadErrorText,
  accountUsageChart,
  accountUsageMetrics,
  claudeHasWindows,
  claudeQuotaReportedAt,
  claudeQuotaResetAt,
  claudeQuotaSource,
  claudeQuotaSummary,
  formatCachedQuotaTime,
  formatReset,
  formatResetShort,
  getLocale,
  isTargetDisabled,
  parseUsageReports,
  quotaForecastText,
  quotaPace,
  recentUsageDays,
  remainingQuotaPercent,
  severity,
  severityForPercent,
  t,
  tightestPercent,
  todayAccountUsageMetric,
  translateMessage,
  windowLabel,
  type AccountUsage,
  type UsageReports,
  type RateLimitSeverity,
  type RateLimitSnapshot,
  type RateLimitWindow,
} from '@qn/codex-client'
import { ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { agentLabel, enabledAgents, sessionKey } from '../agents'
import { getGateway } from '../client'
import { formatConnectionAddress, isHubHost } from '../link'
import { pageName } from '../names'
import { NativeRequestError } from '../native'
import { defaultAgentFor, useApp, type AppState } from '../store'
import { cachedQuotaReading, displayedQuota, quotaReadAt } from '../store/quota'
import { displayTargetState, gatewayAvailable, targetStateLabel, targetStateTone } from '../targetConnection'
import type { AgentKind, Target } from '../types'
import { PullToRefresh } from './PullToRefresh'
import { OpenCodeGoDetails, usePiQuota, quotaFillStyle, quotaReached, QuotaTimeLabel, QuotaTimeTick, ResetCreditsSummary, useAccountUsageFallback } from './RateLimitView'
import { useCcusageInstallHint } from './ccusageInstall'
import { DailyChart, UsageCharts, UsageHistorySection } from './UsageHistorySection'
import { AgentTag, Button, Dialog, Empty, Loading, Note, StatusDot } from './ui'

type QuotaAgent = 'codex' | 'claude'

/** 切换页面与下拉刷新的防抖间隔。 */
const REFRESH_DEBOUNCE_MS = 5_000
const USAGE_DAYS = 7

const refreshedAt = new Map<string, number>()

/** 间隔内的重复触发直接忽略；切页自动刷新与下拉刷新用不同的键，互不吞掉。 */
async function debounced(key: string, run: () => Promise<void>): Promise<void> {
  const now = Date.now()
  const last = refreshedAt.get(key)
  if (last !== undefined && now - last < REFRESH_DEBOUNCE_MS) return
  refreshedAt.set(key, now)
  await run()
}

/**
 * 读取一台主机已打开会话的额度，不为此启动 Agent（适配规范 R9）。
 * 这里只刷新订阅额度。账号总用量等目标机报表返回后再决定是否读取。
 */
async function readQuota(targetId: string, manual: boolean, selected?: QuotaAgent): Promise<boolean> {
  const app = useApp.getState()
  const agents = enabledAgents(app.agentSettings, targetId)
  const opened = (agent: QuotaAgent) => (!selected || selected === agent) && agents.includes(agent) && app.sessions[sessionKey(targetId, agent)]?.opened === true
  const reason = manual ? 'manual' : 'automatic'
  const codex = opened('codex') ? app.refreshRateLimits(targetId, reason) : null
  const claude = opened('claude') ? app.refreshClaudeRateLimits(targetId, !manual && selected ? 'detail' : reason) : null
  const [claudeOk] = await Promise.all([claude, codex])
  return claudeOk === false
}

async function refreshHosts(manual: boolean): Promise<void> {
  const app = useApp.getState()
  const reason = manual ? 'refresh' : 'reuse'
  await Promise.all([app.loadTargets(reason), app.loadAgentSettings(reason)])
  const state = useApp.getState()
  await Promise.all(state.targets.filter((target) => targetAvailable(state, target))
    .map((target) => readQuota(target.id, manual)))
}

const toneText: Record<RateLimitSeverity, string> = {
  ok: 'text-qn-muted',
  warn: 'text-qn-warn',
  danger: 'text-qn-danger',
}
const barColor: Record<RateLimitSeverity, string> = {
  ok: 'var(--color-qn-accent)',
  warn: 'var(--color-qn-warn)',
  danger: 'var(--color-qn-danger)',
}

function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}

/** 目标是否可读额度：与「目标与额度」页的判断保持一致。 */
function targetAvailable(app: AppState, target: Target): boolean {
  const state = app.targetStates[target.id]?.state ?? 'idle'
  return !isTargetDisabled(target) && gatewayAvailable(app) &&
    (state === 'ready' || (target.kind === 'local' && state !== 'connecting' && state !== 'deploying'))
}

function useUsageConnection(target: Target) {
  const online = useApp((s) => gatewayAvailable(s) && s.targets.some(({ id }) => id === target.id))
  const state = useApp((s) => displayTargetState(online, s.targetStates[target.id]?.state))
  const available = useApp((s) => online && targetAvailable(s, target))
  const detail = useApp((s) => s.targetErrors[target.id] ?? s.targetStates[target.id]?.detail)
  const error = state === 'error' ? detail || targetStateLabel.error : undefined
  const progress = state === 'connecting' || state === 'deploying' ? targetStateLabel[state] : undefined
  const disabled = isTargetDisabled(target)
  const canConnect = !disabled && online && target.kind !== 'local' && !available && !progress
  return { available, canConnect, state, progress, error, disabled } as const
}

function useUsageAgents(targetId: string): AgentKind[] {
  const settings = useApp((s) => s.agentSettings)
  const knownClaude = useApp((s) => !s.legacyAgentSettings && Boolean(s.quotaReadings[sessionKey(targetId, 'claude')]))
  const agents = enabledAgents(settings, targetId)
  return !settings && knownClaude ? [...agents, 'claude'] : agents
}

function targetKindLabel(target: Target): string {
  if (target.kind === 'direct' && isHubHost(target.host)) return 'Hub'
  return target.kind === 'ssh' ? t('远端') : target.kind === 'direct' ? t('直连') : t('本机')
}

/** 「用量」标签页：每台主机一张卡片，概览已启用 Agent 的额度状态。 */
export function UsageHome() {
  const targets = useDisplayTargets('available')
  const activeId = useApp((s) => s.activeId)
  const eventsConnected = useApp((s) => s.eventsConnected)
  const eventsError = useApp((s) => s.eventsError)
  const error = useApp((s) => s.error)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const selected = targets.find((target) => target.id === selectedId)

  const onList = !selected
  // 切到用量页或从详情返回时自动刷新。
  useEffect(() => {
    if (onList && eventsConnected) void debounced(`auto:${activeId}`, () => refreshHosts(false))
  }, [onList, eventsConnected, activeId])
  const refresh = useCallback(() => debounced(`pull:${activeId}`, () => refreshHosts(true)), [activeId])

  return (
    <>
      <PullToRefresh className="qn-body qn-scroll qn-workspace qn-workspace-home" label={pageName('usage')}
        disabled={!activeId || !!selected} onRefresh={refresh} scrollKey={JSON.stringify(['workspace', 'usage', activeId])}>
        {targets.length === 0 ? (eventsError || error ? <Empty>{t('没有可用的目标。')}</Empty> : <Loading text={t('正在读取目标…')} />) : (
          <>
            <div className="qn-list-label"><span>{t('{count} 台主机', { count: targets.length })}</span></div>
            <div className="qn-usage-hosts">
              {targets.map((target) => <UsageHostCard key={target.id} target={target} onOpen={() => setSelectedId(target.id)} />)}
            </div>
          </>
        )}
      </PullToRefresh>
      {selected && <UsageDetail key={JSON.stringify([activeId, selected.id])} target={selected} onClose={() => setSelectedId(null)} />}
    </>
  )
}

function UsageHostCard({ target, onOpen }: { target: Target; onOpen: () => void }) {
  const codex = useApp((s) => displayedQuota(s, target.id, 'codex'))
  const claude = useApp((s) => displayedQuota(s, target.id, 'claude'))
  const { canConnect, state, progress, error, disabled } = useUsageConnection(target)
  const agents = useUsageAgents(target.id)
  const now = useNow()
  return (
    <div className="qn-usage-host">
      <div className="qn-usage-host-head">
        <StatusDot tone={targetStateTone[state]} label={disabled ? t('已禁用') : targetStateLabel[state]} />
        <button type="button" className="qn-usage-host-open" onClick={onOpen}
          aria-label={t('查看 {name} 的用量', { name: target.name })}>
          <span className="min-w-0 flex-1">
            <span className="qn-usage-host-name">{target.name}</span>
            {target.kind !== 'local' && <span className="qn-subtitle block truncate">{formatConnectionAddress(target.host, target.port)}</span>}
          </span>
          {/* 本机目标的名称就是「本机」，再加来源标签只是重复。 */}
          {target.kind !== 'local' && <span className="qn-source-tag" data-kind={target.kind}>{targetKindLabel(target)}</span>}
        </button>
        {canConnect && <Button className="qn-pill-action qn-usage-host-connect" data-accent aria-label={t('连接 {name}', { name: target.name })}
          onClick={() => useApp.getState().requestConnect(target.id)}>{t('连接')}</Button>}
        {(disabled || progress) && <span className="qn-usage-note shrink-0" role="status">{disabled ? t('已禁用') : progress}</span>}
        <ChevronRight size={18} className="shrink-0 text-qn-muted" aria-hidden />
      </div>
      {agents.length > 0 ? (
        <div className="qn-usage-host-meters">
          {agents.map((agent) => agent === 'pi' ? (
            <div key={agent} className="qn-usage-meter">
              <div className="qn-usage-meter-head">
                <span className="qn-usage-meter-name">{agentLabel(agent)}</span>
                <span className="qn-usage-meter-value text-qn-muted">{t('查看用量详情')}</span>
              </div>
            </div>
          ) : <HostMeter key={agent} targetId={target.id} agent={agent} snapshot={agent === 'codex' ? codex : claude} now={now} />)}
        </div>
      ) : <span className="qn-usage-host-empty">{t('未启用 Agent')}</span>}
      {!disabled && error && <p className="qn-usage-error wrap-anywhere" role="status">{translateMessage(error)}</p>}
    </div>
  )
}

/** 主机卡片里一个 Agent 的额度：每个窗口一行，直接写明剩余比例和重置时间。 */
function HostMeter({ targetId, agent, snapshot, now }: {
  targetId: string; agent: QuotaAgent; snapshot?: RateLimitSnapshot | null; now: number
}) {
  const cached = useApp((s) => cachedQuotaReading(s, targetId, agent))
  const readAt = useApp((s) => quotaReadAt(s, targetId, agent))
  const reached = quotaReached(snapshot)
  const hasWindows = agent === 'claude' ? claudeHasWindows(snapshot) : Boolean(snapshot?.primary || snapshot?.secondary)
  const windows = hasWindows ? [[snapshot?.primary, 300], [snapshot?.secondary, 10_080]] as const : []
  const note = reached ? t('已达额度上限')
    : !hasWindows ? (agent === 'claude' && claudeQuotaSummary(snapshot)) || t('暂无数据')
      : cached ? formatCachedQuotaTime(cached.updatedAt) : null
  return (
    <div className="qn-usage-meter">
      <div className="qn-usage-meter-head">
        <span className="qn-usage-meter-name">{agentLabel(agent)}</span>
        {note && <span className={`qn-usage-meter-value ${hasWindows && !reached ? 'text-qn-muted' : toneText[severity(snapshot)]}`}>{note}</span>}
      </div>
      {windows.map(([window, minutes]) => window && (
        <HostWindow key={minutes} label={windowLabel(window.windowDurationMins ?? minutes)} window={window} readAt={readAt} now={now} />
      ))}
    </div>
  )
}

function HostWindow({ label, window, readAt, now }: { label: string; window: RateLimitWindow; readAt: number | null; now: number }) {
  const level = severityForPercent(window.usedPercent)
  const remaining = remainingQuotaPercent(window.usedPercent)
  const percent = Math.round(remaining)
  return (
    <div className="qn-usage-meter-window">
      <span>{label}</span>
      <span className="qn-bar-scale" aria-hidden>
        <span className="qn-bar block">
          <span className="qn-bar-fill block" style={quotaFillStyle(remaining, barColor[level])} />
        </span>
        <QuotaTimeTick pace={quotaPace(window, readAt, now)} />
      </span>
      <span className={`qn-usage-meter-percent ${level === 'ok' ? '' : toneText[level]}`}>
        <span className="sr-only">{t('剩余 {percent}%', { percent })}</span><span aria-hidden>{percent}%</span>
      </span>
      <span className="qn-usage-meter-reset">{window.resetsAt === null ? '' : formatResetShort(window.resetsAt, now)}</span>
    </div>
  )
}

function UsageDetail({ target, onClose }: { target: Target; onClose: () => void }) {
  const agents = useUsageAgents(target.id)
  const preferred = useApp((s) => defaultAgentFor(s, target.id))
  const [choice, setChoice] = useState<AgentKind>()
  const agent = choice && agents.includes(choice) ? choice : agents.length ? preferred : undefined
  return (
    <Dialog title={target.name} onClose={onClose} className="qn-usage-sheet"
      subtitle={target.kind === 'local' ? undefined : `${targetKindLabel(target)} · ${formatConnectionAddress(target.host, target.port)}`}>
      {agents.length > 1 && (
        <div className="qn-segment qn-usage-agents mx-4" role="group" aria-label="Agent">
          {agents.map((item) => (
            <button key={item} type="button" aria-pressed={agent === item} onClick={() => setChoice(item)}>
              {agentLabel(item)}
            </button>
          ))}
        </div>
      )}
      <AgentUsage key={agent} target={target} agent={agent} />
    </Dialog>
  )
}

function AgentUsage({ target, agent }: { target: Target; agent?: AgentKind }) {
  const opened = useApp((s) => !!agent && s.sessions[sessionKey(target.id, agent)]?.opened === true)
  const { available, canConnect, progress, error, disabled } = useUsageConnection(target)
  const [claudeFailed, setClaudeFailed] = useState(false)
  const reportConnection = useApp((s) => gatewayAvailable(s) ? s.connections.find((item) => item.id === s.activeId) : undefined)
  const [reports, setReports] = useState<UsageReports>()
  const [reportReadFailed, setReportReadFailed] = useState(false)
  const [readingReports, setReadingReports] = useState(false)
  const reportsLoading = !!reportConnection && (readingReports || !reports)
  const [reportRevision, setReportRevision] = useState(0)
  const go = usePiQuota(target.id, available && agent === 'pi', reportRevision)
  const showAccountUsage = useAccountUsageFallback(target.id, agent === 'codex' && available && opened,
    reports?.codex, reportsLoading, reportRevision)

  useEffect(() => {
    // 打开详情时补读已打开会话的额度。
    if (!available || !opened || !agent || agent === 'pi') return
    void debounced(`auto:${target.id}:${agent}`, async () => { await readQuota(target.id, false, agent) })
  }, [available, opened, agent, target.id])

  useEffect(() => {
    if (!reportConnection || !agent) return
    let active = true
    setReadingReports(true)
    void getGateway().rpc<unknown>(reportConnection, 'usageReports.list', {
      targetId: target.id, agent, preferLive: true, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(reportRevision > 0 ? { refresh: true } : {}),
    }).then((value) => {
      if (!active) return
      setReports(parseUsageReports(value))
      setReportReadFailed(false)
      setReadingReports(false)
    }, (error: unknown) => {
      // 老版本电脑尚未开放读取，保留原用量界面。
      if (!active) return
      setReadingReports(false)
      setReports((previous) => ({ ...previous, ccusageMissing: undefined }))
      setReportReadFailed(!(error instanceof NativeRequestError && error.code === 'forbidden'))
    })
    return () => { active = false }
  }, [reportConnection, reportRevision, target.id, agent, available])

  const refresh = () => debounced(JSON.stringify(['manual', useApp.getState().activeId, target.id, agent]), async () => {
    if (reportConnection) setReadingReports(true)
    setReportRevision((value) => value + 1)
    if (!available || !agent || agent === 'pi') return
    setClaudeFailed(false)
    const app = useApp.getState()
    // 用户点击读取或下拉刷新时，才打开尚未运行的 Codex。
    if (agent === 'codex' && !opened) await app.ensureOpen(target.id, 'codex')
    if (useApp.getState().activeId !== app.activeId) return
    setClaudeFailed(await readQuota(target.id, true, agent))
  })

  const hintFor = useCcusageInstallHint(reportConnection, target.id, target.kind === 'direct',
    () => setReportRevision((value) => value + 1))
  const installHint = (agent: 'claude' | 'pi') => available ? hintFor(agent, reports?.ccusageMissing) : undefined

  return (
    <PullToRefresh className="qn-body qn-scroll qn-usage-detail qn-rise" label={pageName('usage')}
      disabled={!agent || (!reportConnection && (!available || agent === 'pi'))} onRefresh={refresh}>
      {!available && <div>
        <Note message={disabled ? t('目标已禁用，请在电脑的连接设置中启用。') : progress ?? error ?? t('主机未连接，显示的是上次读取的数据。')}
          tone={!disabled && error ? 'error' : 'muted'} actionLabel={canConnect ? t('连接主机') : undefined}
          onAction={() => useApp.getState().requestConnect(target.id)} />
        {progress && target.kind === 'ssh' && <p className="qn-usage-note">{t('首次连接或 SSH 指纹变化时，请在电脑上确认指纹。')}</p>}
      </div>}
      {!agent && <Empty>{t('未启用 Agent')}</Empty>}
      {reportReadFailed && <p className="qn-usage-error" role="status">{t('无法读取已导入的用量报表')}</p>}
      {agent === 'codex' && (
        <UsageCard agent="codex">
          <CodexQuotaSection targetId={target.id} available={available} opened={opened} onRead={refresh} />
          {showAccountUsage
            ? <CodexUsageSection targetId={target.id} opened={opened} />
            : <UsageHistorySection report={reports?.codex} loading={reportsLoading} />}
          <CodexAccountSection targetId={target.id} />
        </UsageCard>
      )}
      {agent === 'claude' && (
        <UsageCard agent="claude">
          <ClaudeQuotaSection targetId={target.id} opened={opened} failed={claudeFailed && available} />
          <UsageHistorySection report={reports?.claude} loading={reportsLoading} installHint={installHint('claude')} />
        </UsageCard>
      )}
      {agent === 'pi' && (
        <UsageCard agent="pi">
          <UsageSection agent="pi" title={t('额度')}>
            {go ? <OpenCodeGoDetails view={go} /> : <p className="qn-usage-empty-text">{t('打开使用 OpenCode Go 的 pi 对话后，可在此查看额度。')}</p>}
          </UsageSection>
          <UsageHistorySection report={reports?.pi} loading={reportsLoading} installHint={installHint('pi')} />
        </UsageCard>
      )}
    </PullToRefresh>
  )
}

function UsageCard({ agent, children }: { agent: AgentKind; children: ReactNode }) {
  return <section className="qn-usage-card" aria-label={agentLabel(agent)}>{children}</section>
}

function UsageSection({ agent, title, badge, children }: { agent?: AgentKind; title: string; badge?: ReactNode; children: ReactNode }) {
  return (
    <section className="qn-usage-section">
      <header className="qn-usage-card-head">
        {agent && <AgentTag agent={agent} />}
        <h2>{title}</h2>
        {badge}
      </header>
      {children}
    </section>
  )
}

function SeverityBadge({ level, children }: { level: RateLimitSeverity; children: ReactNode }) {
  return <span className="qn-usage-badge" data-level={level}>{children}</span>
}

/** 单个额度窗口：大号剩余百分比 + 进度条 + 重置时间。 */
function QuotaWindow({ label, window, readAt, blocked, now }: {
  label: string; window: RateLimitWindow | null; readAt: number | null; blocked: boolean; now: number
}) {
  if (!window) return (
    <div className="qn-usage-window">
      <div className="qn-usage-window-top">
        <span className="qn-usage-window-label">{label}</span>
        <span className="qn-usage-note">{t('暂无额度数据')}</span>
      </div>
    </div>
  )
  const level = severityForPercent(window.usedPercent)
  const remaining = remainingQuotaPercent(window.usedPercent)
  const pace = quotaPace(window, readAt, now)
  const forecast = blocked ? null : quotaForecastText(pace, now)
  return (
    <div className="qn-usage-window">
      <div className="qn-usage-window-top">
        <span className="qn-usage-window-label">{label}</span>
        <span className="qn-usage-window-value">
          <strong className={level === 'ok' ? undefined : toneText[level]}>{Math.round(remaining)}</strong>
          <span>{t('% 剩余')}</span>
        </span>
      </div>
      <div className="qn-bar-scale">
        <div className="qn-bar qn-usage-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(remaining)}
          aria-label={t('{label}剩余 {percent}%', { label, percent: Math.round(remaining) })}>
          <div className="qn-bar-fill" style={quotaFillStyle(remaining, barColor[level])} />
        </div>
        <QuotaTimeTick pace={pace} />
      </div>
      <div className="qn-usage-window-foot">
        <span>{t('已用 {percent}%', { percent: Math.round(window.usedPercent) })}</span>
        <QuotaTimeLabel pace={pace} />
      </div>
      {(window.resetsAt !== null || forecast) && (
        <div className="qn-usage-window-foot">
          {window.resetsAt !== null && <span>{formatReset(window.resetsAt, now)}</span>}
          {forecast && <span data-pace={pace?.pace}>{forecast}</span>}
        </div>
      )}
    </div>
  )
}

function CodexQuotaSection({ targetId, available, opened, onRead }: {
  targetId: string; available: boolean; opened: boolean; onRead: () => Promise<void>
}) {
  const entry = useApp((s) => s.rateLimits[targetId])
  const snapshot = useApp((s) => displayedQuota(s, targetId, 'codex'))
  const cached = useApp((s) => cachedQuotaReading(s, targetId, 'codex'))
  const readAt = useApp((s) => quotaReadAt(s, targetId, 'codex'))
  const blocked = quotaReached(snapshot)
  const session = useApp((s) => s.sessions[sessionKey(targetId, 'codex')])
  const now = useNow()
  const tightest = tightestPercent(snapshot)
  const level = severity(snapshot)
  const error = session?.openError ?? entry?.error
  const loading = entry?.loading || session?.opening
  const hasWindows = Boolean(snapshot?.primary || snapshot?.secondary)
  return (
    <UsageSection agent="codex" title={t('额度')} badge={tightest !== null && (
      <SeverityBadge level={level}>{t('最低剩余 {percent}%', { percent: Math.round(remainingQuotaPercent(tightest)) })}</SeverityBadge>
    )}>
      {error && <p className="qn-usage-error">{accountReadErrorText(error)}</p>}
      {snapshot?.primary && <QuotaWindow label={windowLabel(snapshot.primary.windowDurationMins ?? 300)} window={snapshot.primary}
        readAt={readAt} blocked={blocked} now={now} />}
      {snapshot?.secondary && <QuotaWindow label={windowLabel(snapshot.secondary.windowDurationMins ?? 10080)} window={snapshot.secondary}
        readAt={readAt} blocked={blocked} now={now} />}
      {!hasWindows && !error && (
        <div className="qn-usage-empty">
          <p className="min-w-0">{loading ? t('正在读取额度…') : opened ? t('暂无额度数据') : t('Codex 尚未打开，点击读取额度')}</p>
          {!opened && !loading && (
            <Button className="ms-auto px-3 py-1.5 text-sm" disabled={!available} onClick={() => void onRead()}>
              {t('读取额度')}
            </Button>
          )}
        </div>
      )}
      {(snapshot?.rateLimitReachedType || snapshot?.spendControlReached === true) && (
        <p className="qn-usage-error">{snapshot.rateLimitReachedType
          ? t('已达额度上限（{type}）', { type: snapshot.rateLimitReachedType }) : t('已达额度上限')}</p>
      )}
      {cached && <p className="qn-usage-note">{formatCachedQuotaTime(cached.updatedAt)}</p>}
      {!cached && entry?.updatedAt != null && <p className="qn-usage-note">{t('最后更新：{time}', {
        time: new Date(entry.updatedAt).toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN'),
      })}</p>}
      <ResetCreditsSummary targetId={targetId} available={available} now={now} />
    </UsageSection>
  )
}

function CodexUsageSection({ targetId, opened }: { targetId: string; opened: boolean }) {
  const usage = useApp((s) => s.rateLimits[targetId]?.usage)
  const loading = useApp((s) => s.rateLimits[targetId]?.usageLoading === true)
  const error = useApp((s) => s.rateLimits[targetId]?.usageError ?? null)
  const now = useNow()
  const updatedAt = useApp((s) => s.rateLimits[targetId]?.usageUpdatedAt)
  const today = todayAccountUsageMetric(usage, undefined, new Date(now))
  return (
    <UsageSection title={t('账号总用量')} badge={loading && <span className="qn-usage-note ml-auto">{t('刷新中…')}</span>}>
      {error && <p className="qn-usage-error">{accountReadErrorText(error)}</p>}
      {updatedAt != null && <p className="qn-usage-note">{formatCachedQuotaTime(updatedAt)}</p>}
      {usage && <UsageStats usage={usage} today={today} now={now} />}
      {!usage && !loading && !error && (
        <p className="qn-usage-empty-text">{opened ? t('暂无用量数据') : t('打开 Codex 后可查看')}</p>
      )}
    </UsageSection>
  )
}

function UsageStats({ usage, today, now }: {
  usage: AccountUsage; today: ReturnType<typeof todayAccountUsageMetric>; now: number
}) {
  const days = recentUsageDays(usage, USAGE_DAYS)
  const chart = accountUsageChart(usage.daily, new Date(now))
  const metrics = accountUsageMetrics(usage, days)
  return (
    <>
      <dl className="qn-usage-stats">
        <div className="qn-usage-stat qn-usage-stat-today">
          <dt>{today.label}</dt>
          <dd><strong>{today.unit ? today.value : t('暂无记录')}</strong>{today.unit && <span>{today.unit}</span>}</dd>
        </div>
        {metrics.map((tile) => (
          <div key={tile.label} className="qn-usage-stat">
            <dt>{tile.label}</dt>
            <dd><strong>{tile.value}</strong>{tile.unit && <span>{tile.unit}</span>}</dd>
          </div>
        ))}
      </dl>
      {days.length > 0 && <DailyChart days={days} now={now} />}
      {chart.latest && <UsageCharts chart={chart} />}
    </>
  )
}

function CodexAccountSection({ targetId }: { targetId: string }) {
  const entry = useApp((s) => s.rateLimits[targetId])
  const account = entry?.account ?? null
  const rows: Array<[string, string]> = account ? [
    [t('账号'), account.email ?? account.type],
    [t('套餐'), account.planType ?? '—'],
    ...(account.workspaceName ? [[t('工作区'), account.workspaceName] as [string, string]] : []),
  ] : []
  const accountUpdatedAt = entry?.accountUpdatedAt
  const updated = accountUpdatedAt ? new Date(accountUpdatedAt).toLocaleTimeString(getLocale() === 'en' ? 'en-US' : 'zh-CN') : '—'
  return (
    <UsageSection title={t('账号')}>
      {account ? (
        <dl className="qn-usage-rows">
          {rows.map(([label, value]) => (
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
          ))}
          <div><dt>{t('最后更新')}</dt><dd>{updated}</dd></div>
        </dl>
      ) : <p className="qn-usage-empty-text">{t('账号信息不可用')}</p>}
    </UsageSection>
  )
}

function ClaudeQuotaSection({ targetId, opened, failed }: { targetId: string; opened: boolean; failed: boolean }) {
  const snapshot = useApp((s) => displayedQuota(s, targetId, 'claude'))
  const cached = useApp((s) => cachedQuotaReading(s, targetId, 'claude'))
  const readAt = useApp((s) => quotaReadAt(s, targetId, 'claude'))
  const blocked = quotaReached(snapshot)
  const now = useNow()
  const live = claudeHasWindows(snapshot)
  const reset = claudeQuotaResetAt(snapshot)
  const source = claudeQuotaSource(snapshot)
  const tightest = live ? tightestPercent(snapshot) : null
  const level = severity(snapshot)
  return (
    <UsageSection agent="claude" title={t('额度')} badge={tightest !== null && (
      <SeverityBadge level={level}>{t('最低剩余 {percent}%', { percent: Math.round(remainingQuotaPercent(tightest)) })}</SeverityBadge>
    )}>
      {failed && <p className="qn-usage-error">{t('读取额度失败')}</p>}
      {live ? (
        <>
          <QuotaWindow label={t('5 小时')} window={snapshot?.primary ?? null} readAt={readAt} blocked={blocked} now={now} />
          <QuotaWindow label={t('每周')} window={snapshot?.secondary ?? null} readAt={readAt} blocked={blocked} now={now} />
        </>
      ) : (
        <div className="qn-usage-empty">
          <p className={toneText[level]}>{claudeQuotaSummary(snapshot) ?? (opened ? CLAUDE_WAITING_FOR_QUOTA : t('Claude 对话打开后上报额度'))}</p>
          {reset !== null && <p className="qn-usage-note">{formatReset(reset, now)}</p>}
        </div>
      )}
      {(source || snapshot) && (
        <p className="qn-usage-note">{[source, cached ? formatCachedQuotaTime(cached.updatedAt) : claudeQuotaReportedAt(snapshot)]
          .filter(Boolean).join(' · ')}</p>
      )}
    </UsageSection>
  )
}
