import {
  CLAUDE_WAITING_FOR_QUOTA,
  accountReadErrorText,
  accountUsageMetrics,
  claudeHasWindows,
  claudeQuotaReportedAt,
  claudeQuotaResetAt,
  claudeQuotaSource,
  claudeQuotaSummary,
  formatCachedQuotaTime,
  formatReset,
  formatTokens,
  formatUsageDay,
  getLocale,
  importedUsageMetrics,
  importedUsageSummary,
  localUsageDate,
  parseUsageReports,
  recentUsageDays,
  remainingQuotaPercent,
  severity,
  severityForPercent,
  t,
  tightestPercent,
  todayAccountUsageMetric,
  translateMessage,
  usageReportSource,
  usageReportTime,
  windowLabel,
  type AccountUsage,
  type UsageReport,
  type UsageReports,
  type RateLimitSeverity,
  type RateLimitSnapshot,
  type RateLimitWindow,
} from '@qn/codex-client'
import { ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { agentLabel, enabledAgents, sessionKey } from '../agents'
import { getGateway } from '../client'
import { formatAddress } from '../link'
import { pageName } from '../names'
import { NativeRequestError } from '../native'
import { useApp, type AppState } from '../store'
import { cachedQuotaReading, displayedQuota } from '../store/quota'
import { displayTargetState, gatewayAvailable, targetStateLabel, targetStateTone } from '../targetConnection'
import type { AgentKind, Target } from '../types'
import { registerBackHandler } from '../workspace'
import { PullToRefresh } from './PullToRefresh'
import { ResetCreditsSummary } from './RateLimitView'
import { AgentTag, Button, Empty, Header, Loading, Note, StatusDot } from './ui'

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
 * 账号总用量只在详情或明确刷新时读取；返回 Claude 是否读取失败。
 */
async function readQuota(targetId: string, manual: boolean, detail = false): Promise<boolean> {
  const app = useApp.getState()
  const agents = enabledAgents(app.agentSettings, targetId)
  const opened = (agent: QuotaAgent) => agents.includes(agent) && app.sessions[sessionKey(targetId, agent)]?.opened === true
  const tasks: Promise<void>[] = []
  const reason = manual ? 'manual' : 'automatic'
  if (opened('codex')) {
    tasks.push(app.refreshRateLimits(targetId, reason))
    if (detail) tasks.push(app.refreshAccountUsage(targetId, reason))
  }
  const claude = opened('claude') ? app.refreshClaudeRateLimits(targetId, !manual && detail ? 'detail' : reason) : null
  const [claudeOk] = await Promise.all([claude, ...tasks])
  return claudeOk === false
}

async function refreshHosts(manual: boolean): Promise<void> {
  const app = useApp.getState()
  const reason = manual ? 'refresh' : 'reuse'
  await Promise.all([app.loadTargets(reason), app.loadAgentSettings(reason)])
  const state = useApp.getState()
  await Promise.all(state.targets.filter((target) => targetAvailable(state, target))
    .map((target) => readQuota(target.id, manual, manual)))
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
  return gatewayAvailable(app) && (state === 'ready' || (target.kind === 'local' && state !== 'connecting' && state !== 'deploying'))
}

function useUsageConnection(target: Target) {
  const online = useApp((s) => gatewayAvailable(s) && s.targets.some(({ id }) => id === target.id))
  const state = useApp((s) => displayTargetState(online, s.targetStates[target.id]?.state))
  const available = useApp((s) => online && targetAvailable(s, target))
  const detail = useApp((s) => s.targetErrors[target.id] ?? s.targetStates[target.id]?.detail)
  const error = state === 'error' ? detail || targetStateLabel.error : undefined
  const progress = state === 'connecting' || state === 'deploying' ? targetStateLabel[state] : undefined
  const canConnect = online && target.kind !== 'local' && !available && !progress
  return { available, canConnect, state, progress, error } as const
}

function useUsageAgents(targetId: string): AgentKind[] {
  const settings = useApp((s) => s.agentSettings)
  const knownClaude = useApp((s) => !s.legacyAgentSettings && Boolean(s.quotaReadings[sessionKey(targetId, 'claude')]))
  const agents = enabledAgents(settings, targetId)
  return !settings && knownClaude ? [...agents, 'claude'] : agents
}

function targetKindLabel(target: Target): string {
  return target.kind === 'ssh' ? t('远端') : target.kind === 'direct' ? t('直连') : t('本机')
}

/** 「用量」标签页：每台主机一张卡片，概览已启用 Agent 的额度状态。 */
export function UsageHome() {
  const targets = useApp((s) => s.targets.length > 0 ? s.targets : s.cachedQuotaTargets)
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
  // 详情是标签页内的二级视图，系统返回键先回到主机列表。
  useEffect(() => selected ? registerBackHandler(() => setSelectedId(null)) : undefined, [selected])

  if (selected) return <UsageDetail key={JSON.stringify([activeId, selected.id])} target={selected} onBack={() => setSelectedId(null)} />

  return (
    <PullToRefresh className="qn-body qn-scroll qn-workspace qn-workspace-home" label={pageName('usage')}
      disabled={!activeId} onRefresh={refresh} scrollKey={JSON.stringify(['workspace', 'usage', activeId])}>
      {targets.length === 0 ? (eventsError || error ? <Empty>{t('没有可用的目标。')}</Empty> : <Loading text={t('正在读取目标…')} />) : (
        <>
          <div className="qn-list-label"><span>{t('{count} 台主机', { count: targets.length })}</span></div>
          <div className="qn-usage-hosts">
            {targets.map((target) => <UsageHostCard key={target.id} target={target} onOpen={() => setSelectedId(target.id)} />)}
          </div>
        </>
      )}
    </PullToRefresh>
  )
}

function UsageHostCard({ target, onOpen }: { target: Target; onOpen: () => void }) {
  const codex = useApp((s) => displayedQuota(s, target.id, 'codex'))
  const claude = useApp((s) => displayedQuota(s, target.id, 'claude'))
  const { canConnect, state, progress, error } = useUsageConnection(target)
  const agents = useUsageAgents(target.id)
  return (
    <div className="qn-usage-host">
      <div className="qn-usage-host-head">
        <button type="button" className="qn-usage-host-open" onClick={onOpen}
          aria-label={t('查看 {name} 的用量', { name: target.name })}>
          <span className="min-w-0 flex-1">
            <span className="qn-usage-host-name">{target.name}</span>
            {target.kind !== 'local' && <span className="qn-subtitle block truncate">{formatAddress(target.host, target.port)}</span>}
          </span>
          {/* 本机目标的名称就是「本机」，再加来源标签只是重复。 */}
          {target.kind !== 'local' && <span className="qn-source-tag" data-kind={target.kind}>{targetKindLabel(target)}</span>}
          <ChevronRight size={18} className="shrink-0 text-qn-muted" aria-hidden />
        </button>
        {canConnect && <Button className="qn-usage-host-connect" aria-label={t('连接 {name}', { name: target.name })}
          onClick={() => useApp.getState().requestConnect(target.id)}>{t('连接')}</Button>}
        {progress && <span className="qn-usage-note shrink-0" role="status">{progress}</span>}
        <StatusDot tone={targetStateTone[state]} label={targetStateLabel[state]} />
      </div>
      {agents.length > 0 ? (
        <span className="qn-usage-host-meters">
          {agents.map((agent) => agent === 'pi' ? (
            <span key={agent} className="qn-usage-meter">
              <span className="qn-usage-meter-name">{agentLabel(agent)}</span>
              <span className="qn-usage-meter-value ms-auto text-qn-muted">{t('不提供额度数据')}</span>
            </span>
          ) : <HostMeter key={agent} agent={agent} snapshot={agent === 'codex' ? codex : claude} />)}
        </span>
      ) : <span className="qn-usage-host-empty">{t('未启用 Agent')}</span>}
      {error && <p className="qn-usage-error wrap-anywhere" role="status">{translateMessage(error)}</p>}
    </div>
  )
}

/** 主机卡片里的一行迷你额度条：显示最紧张窗口的剩余比例。 */
function HostMeter({ agent, snapshot }: { agent: QuotaAgent; snapshot?: RateLimitSnapshot | null }) {
  const tightest = agent === 'claude' && !claudeHasWindows(snapshot) ? null : tightestPercent(snapshot)
  const level = severity(snapshot)
  const reached = Boolean(snapshot?.rateLimitReachedType || snapshot?.spendControlReached)
  const remaining = tightest === null ? null : remainingQuotaPercent(tightest)
  const text = reached ? t('已达额度上限')
    : remaining !== null ? t('剩余 {percent}%', { percent: Math.round(remaining) })
      : agent === 'claude' ? claudeQuotaSummary(snapshot) ?? t('暂无数据') : t('暂无数据')
  return (
    <span className="qn-usage-meter">
      <span className="qn-usage-meter-name">{agentLabel(agent)}</span>
      <span className="qn-bar flex-1" aria-hidden>
        <span className="qn-bar-fill block" style={{ width: `${reached ? 0 : remaining ?? 0}%`, background: barColor[level] }} />
      </span>
      <span className={`qn-usage-meter-value ${remaining === null && !reached ? 'text-qn-muted' : toneText[level]}`}>{text}</span>
    </span>
  )
}

function UsageDetail({ target, onBack }: { target: Target; onBack: () => void }) {
  const codexOpened = useApp((s) => s.sessions[sessionKey(target.id, 'codex')]?.opened === true)
  const claudeOpened = useApp((s) => s.sessions[sessionKey(target.id, 'claude')]?.opened === true)
  const { available, canConnect, progress, error } = useUsageConnection(target)
  const agents = useUsageAgents(target.id)
  const codexEnabled = agents.includes('codex')
  const claudeEnabled = agents.includes('claude')
  const [claudeFailed, setClaudeFailed] = useState(false)
  const reportConnection = useApp((s) => gatewayAvailable(s) ? s.connections.find((item) => item.id === s.activeId) : undefined)
  const [reports, setReports] = useState<UsageReports>({})
  const [reportReadFailed, setReportReadFailed] = useState(false)
  const [reportRevision, setReportRevision] = useState(0)

  useEffect(() => {
    // 打开详情即用户主动查看：补读已打开会话的额度和总用量。
    if (!available || (!codexOpened && !claudeOpened)) return
    void debounced(`auto:${target.id}:${codexOpened}:${claudeOpened}`, async () => { await readQuota(target.id, false, true) })
  }, [available, codexOpened, claudeOpened, target.id])

  useEffect(() => {
    if (!reportConnection) return
    let active = true
    void getGateway().rpc<unknown>(reportConnection, 'usageReports.list', { targetId: target.id, preferLive: true }).then((value) => {
      if (!active) return
      setReports(parseUsageReports(value))
      setReportReadFailed(false)
    }, (error: unknown) => {
      // 老版本电脑尚未开放读取，保留原用量界面。
      if (!active) return
      setReports((previous) => previous.ccusageMissing ? { ...previous, ccusageMissing: undefined } : previous)
      setReportReadFailed(!(error instanceof NativeRequestError && error.code === 'forbidden'))
    })
    return () => { active = false }
  }, [reportConnection, reportRevision, target.id, available])

  const refresh = () => debounced(JSON.stringify(['manual', useApp.getState().activeId, target.id]), async () => {
    setReportRevision((value) => value + 1)
    if (!available) return
    setClaudeFailed(false)
    const app = useApp.getState()
    // 用户点击读取或下拉刷新时，才打开尚未运行的 Codex。
    if (codexEnabled && !codexOpened) await app.ensureOpen(target.id, 'codex')
    if (useApp.getState().activeId !== app.activeId) return
    setClaudeFailed(await readQuota(target.id, true, true))
  })

  const installHint = (agent: 'claude' | 'pi') => {
    if (!available || !reportConnection || !reports.ccusageMissing) return undefined
    const recommendation = t('未检测到可用的 ccusage。建议优先安装 ccusage，查看 {agent} 的历史用量。', { agent: agentLabel(agent) })
    const instructions = target.kind === 'direct' ? t('请让目标机管理员安装 ccusage。')
      : t('在电脑端「设置 → 插件」选择此目标机并安装。')
    return `${recommendation} ${instructions}`
  }

  return (
    <>
      <Header title={target.name} onBack={onBack}
        subtitle={target.kind === 'local' ? undefined : `${targetKindLabel(target)} · ${formatAddress(target.host, target.port)}`} />
      <PullToRefresh className="qn-body qn-scroll qn-usage-detail qn-rise" label={pageName('usage')}
        disabled={!reportConnection && (!available || (!codexEnabled && !claudeEnabled))} onRefresh={refresh}>
        {!available && <div>
          <Note message={progress ?? error ?? t('主机未连接，显示的是上次读取的数据。')}
            tone={error ? 'error' : 'muted'} actionLabel={canConnect ? t('连接主机') : undefined}
            onAction={() => useApp.getState().requestConnect(target.id)} />
          {progress && target.kind === 'ssh' && <p className="qn-usage-note">{t('首次连接或 SSH 指纹变化时，请在电脑上确认指纹。')}</p>}
        </div>}
        {agents.length === 0 && <Empty>{t('未启用 Agent')}</Empty>}
        {reportReadFailed && <p className="qn-usage-error" role="status">{t('无法读取已导入的用量报表')}</p>}
        {codexEnabled && (
          <UsageCard agent="codex">
            <CodexQuotaSection targetId={target.id} available={available} opened={codexOpened} onRead={refresh} />
            <CodexUsageSection targetId={target.id} opened={codexOpened} report={reports.codex} />
            <CodexAccountSection targetId={target.id} />
            <UsageHistorySection report={reports.codex} />
          </UsageCard>
        )}
        {claudeEnabled && (
          <UsageCard agent="claude">
            <ClaudeQuotaSection targetId={target.id} opened={claudeOpened} failed={claudeFailed && available} />
            <UsageHistorySection report={reports.claude} installHint={installHint('claude')} />
          </UsageCard>
        )}
        {agents.includes('pi') && (
          <UsageCard agent="pi">
            <UsageSection agent="pi" title={t('额度')}>
              <p className="qn-usage-empty-text">{t('不提供账号额度数据。会话用量可在对话中查看。')}</p>
            </UsageSection>
            <UsageHistorySection report={reports.pi} installHint={installHint('pi')} />
          </UsageCard>
        )}
      </PullToRefresh>
    </>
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
function QuotaWindow({ label, window, now }: { label: string; window: RateLimitWindow | null; now: number }) {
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
  return (
    <div className="qn-usage-window">
      <div className="qn-usage-window-top">
        <span className="qn-usage-window-label">{label}</span>
        <span className="qn-usage-window-value">
          <strong className={level === 'ok' ? undefined : toneText[level]}>{Math.round(remaining)}</strong>
          <span>{t('% 剩余')}</span>
        </span>
      </div>
      <div className="qn-bar qn-usage-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(remaining)}
        aria-label={t('{label}剩余 {percent}%', { label, percent: Math.round(remaining) })}>
        <div className="qn-bar-fill" style={{ width: `${remaining}%`, background: barColor[level] }} />
      </div>
      <div className="qn-usage-window-foot">
        <span>{t('已用 {percent}%', { percent: Math.round(window.usedPercent) })}</span>
        {window.resetsAt !== null && <span>{formatReset(window.resetsAt, now)}</span>}
      </div>
    </div>
  )
}

function CodexQuotaSection({ targetId, available, opened, onRead }: {
  targetId: string; available: boolean; opened: boolean; onRead: () => Promise<void>
}) {
  const entry = useApp((s) => s.rateLimits[targetId])
  const snapshot = useApp((s) => displayedQuota(s, targetId, 'codex'))
  const cached = useApp((s) => cachedQuotaReading(s, targetId, 'codex'))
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
      {snapshot?.primary && <QuotaWindow label={windowLabel(snapshot.primary.windowDurationMins ?? 300)} window={snapshot.primary} now={now} />}
      {snapshot?.secondary && <QuotaWindow label={windowLabel(snapshot.secondary.windowDurationMins ?? 10080)} window={snapshot.secondary} now={now} />}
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

function CodexUsageSection({ targetId, opened, report }: { targetId: string; opened: boolean; report?: UsageReport }) {
  const usage = useApp((s) => s.rateLimits[targetId]?.usage)
  const loading = useApp((s) => s.rateLimits[targetId]?.usageLoading === true)
  const error = useApp((s) => s.rateLimits[targetId]?.usageError ?? null)
  const now = useNow()
  const today = todayAccountUsageMetric(usage, report, new Date(now))
  return (
    <UsageSection title={t('总用量')} badge={loading && <span className="qn-usage-note ml-auto">{t('刷新中…')}</span>}>
      {error && <p className="qn-usage-error">{accountReadErrorText(error)}</p>}
      {(usage || today.source) && <UsageStats usage={usage} today={today} now={now} />}
      {!usage && !loading && !error && (
        <p className="qn-usage-empty-text">{opened ? t('暂无用量数据') : t('打开 Codex 后可查看')}</p>
      )}
    </UsageSection>
  )
}

function UsageStats({ usage, today, now }: {
  usage: AccountUsage | null | undefined; today: ReturnType<typeof todayAccountUsageMetric>; now: number
}) {
  const days = recentUsageDays(usage, USAGE_DAYS)
  const metrics = usage ? accountUsageMetrics(usage, days) : []
  return (
    <>
      <dl className="qn-usage-stats">
        <div className="qn-usage-stat qn-usage-stat-today">
          <dt>{today.label}</dt>
          <dd><strong>{today.value}</strong>{today.unit && <span>{today.unit}</span>}</dd>
          {today.source && <dd className="qn-usage-note">{today.source}</dd>}
        </div>
        {metrics.map((tile) => (
          <div key={tile.label} className="qn-usage-stat">
            <dt>{tile.label}</dt>
            <dd><strong>{tile.value}</strong>{tile.unit && <span>{tile.unit}</span>}</dd>
          </div>
        ))}
      </dl>
      {days.length > 0 && <DailyChart days={days} now={now} />}
    </>
  )
}

function UsageHistorySection({ report, installHint }: { report?: UsageReport; installHint?: string }) {
  if (!report && !installHint) return null
  return (
    <UsageSection title={t('目标机历史用量')} badge={report && <span className="qn-usage-note ml-auto">{usageReportSource(report)}</span>}>
      {installHint && <p className="qn-usage-empty-text" role="status">{installHint}</p>}
      {report && <ImportedUsageDetails report={report} />}
    </UsageSection>
  )
}

function ImportedUsageDetails({ report }: { report: UsageReport }) {
  const summary = importedUsageSummary(report)
  const { tiles, breakdown } = importedUsageMetrics(summary)
  return (
    <>
      <p className="qn-usage-note">{usageReportTime(report)}</p>
      {summary.first && <p className="qn-usage-note">{summary.first} – {summary.last}</p>}
      {report.daily.length === 0 ? <p className="qn-usage-empty-text">{t('报表中没有用量记录')}</p> : <>
        <dl className="qn-usage-stats">
          {tiles.map(({ label, value, unit }) => <div key={label} className="qn-usage-stat">
            <dt>{label}</dt><dd><strong>{value}</strong>{unit && <span>{unit}</span>}</dd>
          </div>)}
        </dl>
        {summary.daily.length > 0 && <DailyChart days={summary.daily} />}
        <dl className="qn-usage-rows">
          {breakdown.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </>}
    </>
  )
}

/** 近几天每日 token 柱状图：单系列不需要图例；点按柱子查看当天数值。 */
function DailyChart({ days, now = Date.now() }: { days: AccountUsage['daily']; now?: number }) {
  const [active, setActive] = useState<string | null>(null)
  const max = Math.max(1, ...days.map((day) => day.tokens))
  const shown = days.find(({ date }) => date === active)
  const today = localUsageDate(new Date(now))
  return (
    <figure className="qn-usage-chart">
      <figcaption>
        <span>{t('每日用量')}</span>
        <span className="tabular-nums">{shown ? `${formatUsageDay(shown.date)} · ${formatTokens(shown.tokens)} tokens` : t('点按柱子查看当天')}</span>
      </figcaption>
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
            {date.slice(0, 10) === today ? t('今天') : formatUsageDay(date, 'weekday')}
          </span>
        ))}
      </div>
    </figure>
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
          <QuotaWindow label={t('5 小时')} window={snapshot?.primary ?? null} now={now} />
          <QuotaWindow label={t('每周')} window={snapshot?.secondary ?? null} now={now} />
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
