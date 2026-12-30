import { useEffect, useId, useRef, useState } from 'react'
import {
  AGENT_CAPABILITIES,
  t,
  claudeQuotaBlocked,
  claudeHasWindows,
  remainingQuotaPercent,
  remainingWindowParts,
  severity,
  type ClaudeRateLimitSnapshot,
  type UsageReport,
} from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { call } from '../lib/backend'
import { claudeRateLimitStatus } from '../lib/claudeUsage'
import { severityTextClass } from '../lib/rateLimitView'
import { agentLabel, DEFAULT_AGENT, sessionKey } from '../lib/agents'
import { useCodex } from '../store/codex'
import { useRateLimits } from '../store/rateLimits'
import { useTargets } from '../store/targets'
import { AccountUsageSummary, TargetUsageSummary } from './AccountUsageSummary'
import { AgentIcon } from './AgentIcon'
import { AccountQuota, OpenCodeGoQuotaDetails, percentClass, usePiQuota, useQuotaEntry, type DisplayQuotaEntry } from './AgentQuota'
import { CcusageInstallHint } from './CcusageInstallHint'
import { CodexAccountChange } from './CodexAccountChange'
import { RefreshIcon } from './LoadingIcon'
import { ProgressRing } from './ProgressRing'
import { ResetCredits } from './ResetCredits'
import { PopoverContent, PopoverRoot, PopoverTrigger } from './primitives'

function Body({
  targetId,
  agent,
  entry,
  now,
  popoverTitleId,
  threadId,
}: {
  targetId: string
  agent: AgentKind
  entry: DisplayQuotaEntry | undefined
  now: number
  popoverTitleId?: string
  threadId?: string | null
}) {
  const opened = useCodex((state) => state.sessions[sessionKey(targetId, agent)]?.opened === true)
  const opening = useCodex((state) => state.sessions[sessionKey(targetId, agent)]?.opening === true)
  const refresh = useRateLimits((s) => s.refresh)
  const refreshUsage = useRateLimits((s) => s.refreshAccountUsage)
  const ready = useTargets((s) => s.states[targetId]?.state === 'ready')
  const [report, setReport] = useState<UsageReport>()
  const [ccusageMissing, setCcusageMissing] = useState(false)
  const direct = useTargets((s) => s.targets.find((item) => item.id === targetId)?.kind === 'direct')
  const [reportLoading, setReportLoading] = useState(true)
  const [reportRevision, setReportRevision] = useState(0)
  const go = usePiQuota(ready && AGENT_CAPABILITIES[agent].openCodeGoQuota ? targetId : null, threadId, reportRevision)
  const manualUsage = useRef(false)
  const busy = entry?.loading === true || (!report && entry?.usageLoading === true) || opening
  const hasQuota = AGENT_CAPABILITIES[agent].rateLimits

  useEffect(() => {
    if (agent === 'claude' && opened && !opening) void refresh(targetId, agent, 'detail')
  }, [agent, opened, opening, refresh, targetId])

  useEffect(() => {
    if (agent !== 'codex' || reportLoading) return
    if (report) {
      manualUsage.current = false
      return
    }
    if (!opened || opening) return
    void refreshUsage(targetId, manualUsage.current ? 'manual' : 'automatic')
    manualUsage.current = false
  }, [agent, opened, opening, reportLoading, report, refreshUsage, targetId])

  useEffect(() => {
    let active = true
    setReportLoading(true)
    void call('usageReports.list', {
      targetId, agent, preferLive: ready, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(reportRevision > 0 ? { refresh: true } : {}),
    }).then((reports) => {
      if (!active) return
      setReport(reports[agent])
      setCcusageMissing(reports.ccusageMissing === true)
    }).catch(() => {}).finally(() => {
      if (active) setReportLoading(false)
    })
    return () => { active = false }
  }, [targetId, agent, ready, reportRevision])

  async function refreshManually() {
    manualUsage.current = true
    setReportLoading(true)
    setReportRevision((revision) => revision + 1)
    if (!hasQuota || (agent === 'claude' && !opened)) return
    if (agent === 'codex' && !opened && !await useCodex.getState().ensureOpen(targetId, agent)) return
    await refresh(targetId, agent, 'manual')
  }

  return (
    <div className="flex min-h-0 flex-col text-ui">
      <div className={`flex shrink-0 items-center justify-between gap-2 ${popoverTitleId ? 'px-4 pb-2 pt-3' : 'mb-2'}`}>
        <h2 id={popoverTitleId} className="font-semibold">
          {t('{agent} 用量', { agent: agentLabel(agent) })}
        </h2>
        <button
          type="button"
          className="qn-button-subtle qn-button-sm flex shrink-0 items-center gap-1"
          disabled={busy || reportLoading || (!ready && agent !== 'codex' && !opened)}
          onClick={() => void refreshManually()}
        >
          <RefreshIcon size={12} loading={busy || reportLoading} /> {t('刷新')}
        </button>
      </div>

      <div className={`space-y-4 ${popoverTitleId ? 'qn-scroll min-h-0 overflow-y-auto overscroll-contain px-4 pb-4' : ''}`}>
        {agent === 'claude' ? (
          <AccountQuota agent="claude" entry={entry} now={now} />
        ) : agent === 'codex' && (
          <div className="space-y-4">
            {AGENT_CAPABILITIES[agent].accountSync && <CodexAccountChange targetId={targetId} revision={reportRevision} />}
            <AccountQuota agent="codex" entry={entry} now={now} title={t('额度')}>
              <ResetCredits key={targetId} targetId={targetId} entry={entry} opened={opened} now={now} />
            </AccountQuota>

            {/* 等目标机报表返回，避免先把账号合计显示在本机用量的位置。 */}
            {!report && (reportLoading
              ? <p role="status" className="text-ui-sm text-qn-muted">{t('正在处理用量报表…')}</p>
              : <AccountUsageSummary entry={entry} opened={opened} now={now} />)}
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
        {go && <OpenCodeGoQuotaDetails go={go} now={now} />}
        {report && <div className={hasQuota || go ? 'border-t border-qn-border pt-4' : undefined}><TargetUsageSummary report={report} now={now} /></div>}
        {ccusageMissing && !report && agent !== 'codex' && ready && !reportLoading &&
          <CcusageInstallHint targetId={targetId} agent={agent} direct={direct} onInstalled={() => setReportRevision((revision) => revision + 1)} />}
        {!hasQuota && !go && !report && <p role="status" className="text-ui-sm text-qn-muted">
          {reportLoading ? t('正在处理用量报表…') : t('暂无用量数据')}
        </p>}
      </div>
    </div>
  )
}

export function RateLimitDetails({ targetId, agent, threadId }: {
  targetId: string; agent: AgentKind; threadId?: string | null
}) {
  const entry = useQuotaEntry(targetId, agent)
  return <Body key={JSON.stringify([targetId, agent])} targetId={targetId} agent={agent} entry={entry} now={Date.now()} threadId={threadId} />
}

export function RateLimitBadge({
  targetId,
  agent = DEFAULT_AGENT,
  terminalQuota,
}: {
  targetId: string | null
  agent?: AgentKind
  terminalQuota?: ClaudeRateLimitSnapshot
}) {
  const reported = useQuotaEntry(targetId, agent)
  const go = usePiQuota(AGENT_CAPABILITIES[agent].openCodeGoQuota ? targetId : null)
  // 屏幕读数仅补足当前标题栏缺少的窗口，不写入账号缓存，也不用它判断是否阻断发送。
  const entry = agent === 'claude' && terminalQuota && !claudeQuotaBlocked(reported?.snapshot) &&
    (reported?.cached || !claudeHasWindows(reported?.snapshot))
    ? { account: null, loading: false, error: null, costByThread: {}, ...reported,
        snapshot: terminalQuota, updatedAt: null, cached: undefined }
    : reported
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
  const hasQuota = AGENT_CAPABILITIES[agent].rateLimits
  const snapshot = entry?.snapshot ?? null
  const level = severity(snapshot)
  // Claude 已触顶或只有单个上报值时沿用整句状态；有窗口数据时与 Codex 一样逐窗口展示。
  const claudeStatus = agent === 'claude' && (snapshot?.rateLimitReachedType || snapshot?.spendControlReached || !claudeHasWindows(snapshot))
  const parts = agent === 'pi'
    ? (['rolling', 'weekly', 'monthly'] as const).flatMap((period) => {
        const value = go?.rows?.find((row) => row.period === period)?.value
        if (!value) return []
        const label = period === 'rolling' ? '5h' : period === 'weekly' ? t('周') : t('月')
        return [{ label, usedPercent: value.usedPercent, remaining: Math.round(remainingQuotaPercent(value.usedPercent)) }]
      })
    : claudeStatus ? [] : remainingWindowParts(snapshot)
  const remaining = agent !== 'claude' && parts.length ? Math.min(...parts.map((part) => part.remaining)) : null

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
          className="flex h-6 items-center gap-1.5 rounded-md px-2 text-ui-sm leading-4 text-qn-muted hover:bg-qn-active data-[state=open]:bg-qn-active"
          aria-label={t('查看 {agent} 用量详情', { agent: agentLabel(agent) })}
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
              {!hasQuota ? t('用量') : claudeStatus ? claudeRateLimitStatus(snapshot) : t('暂无额度数据')}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-labelledby={titleId}
        className="flex max-h-[min(600px,var(--radix-popover-content-available-height))] w-[26rem] max-w-[calc(100vw-16px)] flex-col overflow-hidden">
        <Body key={JSON.stringify([targetId, agent])} targetId={targetId} agent={agent} entry={entry} now={now} popoverTitleId={titleId} />
      </PopoverContent>
    </PopoverRoot>
  )
}
