import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AGENT_CAPABILITIES,
  CODEX_QUOTA_REFRESH_OPTIONS,
  codexQuotaRefreshLabel,
  isCodexQuotaRefreshMinutes,
  MAX_USAGE_REPORT_BYTES,
  parseImportedUsageReports,
  t,
  USAGE_REPORT_AGENTS,
  type AgentKind,
  type CcusageReport,
  type ImportedUsageReports,
} from '@qn/codex-client'
import { isAgentKind } from '@qn/protocol'
import { DesktopAccount } from '../../components/DesktopAccount'
import { TargetUsageSummary } from '../../components/AccountUsageSummary'
import { AccountQuota, OpenCodeGoQuotaDetails, usePiQuota, useQuotaEntry } from '../../components/AgentQuota'
import { CcusageInstallHint } from '../../components/CcusageInstallHint'
import { RefreshIcon } from '../../components/LoadingIcon'
import { Select } from '../../components/primitives'
import { ErrorNote, Spinner } from '../../components/ui'
import { agentLabel, sessionKey } from '../../lib/agents'
import { call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { useCodex } from '../../store/codex'
import { useRateLimits } from '../../store/rateLimits'
import { useTargets } from '../../store/targets'
import { SettingRow, TargetPicker, useSettingsTarget } from './fields'
import { settingText } from './settingsModel'
import { useSettings } from './settingsStore'

const codexQuotaRefreshOptions = CODEX_QUOTA_REFRESH_OPTIONS.map((minutes) => ({
  value: String(minutes), label: codexQuotaRefreshLabel(minutes),
}))
const usageAgentOptions = USAGE_REPORT_AGENTS.map((value) => ({ value, label: agentLabel(value) }))

export function UsageReportsSection({ visible }: { visible: (itemId: string) => boolean }) {
  const { targets, target, select } = useSettingsTarget()
  const targetId = target?.id
  const ready = useTargets((state) => targetId !== undefined && state.states[targetId]?.state === 'ready')
  const quotaRefresh = useSettings((state) => state.settings.general.codexQuotaRefreshMinutes)
  const update = useSettings((state) => state.update)
  const showQuota = visible('subscription-quota')
  const showReports = visible('ccusage-reports')

  return (
    <div>
      {visible('codexQuotaRefreshMinutes') && (
        <SettingRow {...settingText('codexQuotaRefreshMinutes')}>
          <Select
            aria-label={settingText('codexQuotaRefreshMinutes').title}
            value={String(quotaRefresh)}
            options={codexQuotaRefreshOptions}
            onValueChange={(value) => {
              const minutes = Number(value)
              if (isCodexQuotaRefreshMinutes(minutes)) void update({ general: { codexQuotaRefreshMinutes: minutes } })
            }}
          />
        </SettingRow>
      )}
      {(showQuota || showReports) && (
        <div className="qn-setting-row space-y-3 py-3">
          {target && <TargetUsagePanel key={target.id} targetId={target.id} ready={ready} direct={target.kind === 'direct'}
            showQuota={showQuota} showReports={showReports}>
            <TargetPicker targets={targets} value={targetId} onChange={select} />
          </TargetUsagePanel>}
        </div>
      )}
    </div>
  )
}

function TargetUsagePanel({ targetId, ready, direct, showQuota, showReports, children }: {
  targetId: string; ready: boolean; direct: boolean; showQuota: boolean; showReports: boolean
  children: ReactNode
}) {
  const [agent, setAgent] = useState<AgentKind>('claude')
  const [pending, setPending] = useState(false)
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {children}
        <Select aria-label={t('智能体')} className="w-40" value={agent} disabled={pending} onValueChange={(value) => {
          if (isAgentKind(value)) setAgent(value)
        }} options={usageAgentOptions} />
      </div>
      {showQuota && <TargetQuotaPanel key={agent} targetId={targetId} ready={ready} agent={agent} />}
      {showReports && <UsageReportPanel targetId={targetId} ready={ready} direct={direct} agent={agent}
        pending={pending} setPending={setPending} />}
    </>
  )
}

function TargetQuotaPanel({ targetId, ready, agent }: { targetId: string; ready: boolean; agent: AgentKind }) {
  const entry = useQuotaEntry(targetId, agent)
  const key = sessionKey(targetId, agent)
  const opened = useCodex((state) => state.sessions[key]?.opened === true)
  const opening = useCodex((state) => state.sessions[key]?.opening === true)
  const openError = useCodex((state) => agent === 'codex' ? state.sessions[key]?.openError : null)
  const refresh = useRateLimits((state) => state.refresh)
  const [revision, setRevision] = useState(0)
  const [now, setNow] = useState(Date.now)
  const go = usePiQuota(ready && AGENT_CAPABILITIES[agent].openCodeGoQuota ? targetId : null, undefined, revision)
  const busy = opening || entry?.loading === true
  const refreshable = ready && (agent === 'pi' ? Boolean(go) : opened || agent === 'codex')

  useEffect(() => {
    if (ready && opened && !opening && agent !== 'pi') {
      void refresh(targetId, agent, agent === 'claude' ? 'detail' : 'automatic')
    }
  }, [agent, opened, opening, ready, refresh, targetId])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  async function refreshQuota() {
    if (agent === 'pi') {
      setRevision((value) => value + 1)
      return
    }
    if (agent === 'codex' && !opened && !await useCodex.getState().ensureOpen(targetId, agent)) return
    await refresh(targetId, agent, 'manual')
  }

  const canOpenCodex = ready && !opened && agent === 'codex'
  const empty = busy ? t('正在读取额度…') : canOpenCodex ? t('Codex 尚未打开，点击刷新额度') : undefined

  return (
    <section className="space-y-2 border-t border-qn-card-divider pt-3" aria-label={settingText('subscription-quota').title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-md font-medium text-qn-text">{settingText('subscription-quota').title}</h3>
        <button type="button" className="qn-button-subtle qn-button-sm flex items-center gap-1"
          disabled={!refreshable || busy} onClick={() => void refreshQuota()}>
          <RefreshIcon size={12} loading={busy} /> {t('刷新额度')}
        </button>
      </div>
      <DesktopAccount targetId={targetId} agent={agent} />
      {openError && <p role="status" className="text-ui-sm text-qn-danger">{openError}</p>}
      {agent !== 'pi' ? <AccountQuota agent={agent} entry={entry} now={now} empty={empty} />
        : go ? <OpenCodeGoQuotaDetails go={go} now={now} />
          : <p className="rounded-lg bg-qn-inset px-3 py-2 text-ui-sm text-qn-muted">
            {go === null ? t('暂无额度数据') : t('Pi 额度仅在使用 OpenCode Go 模型时可查询。')}
          </p>}
    </section>
  )
}

function UsageReportPanel({ targetId, ready, direct, agent, pending, setPending }: {
  targetId: string; ready: boolean; direct: boolean; agent: AgentKind
  pending: boolean; setPending: (value: boolean) => void
}) {
  const [reports, setReports] = useState<ImportedUsageReports>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [live, setLive] = useState<{ agent: AgentKind; report: CcusageReport | null; ccusageMissing: boolean }>()
  const [reading, setReading] = useState(false)
  const [revision, setRevision] = useState(0)
  const fileInput = useRef<HTMLInputElement>(null)
  const report = reports[agent]
  const displayedReport = (ready && live?.agent === agent ? live.report : null) ?? report
  const showInstallHint = ready && !reading && live?.agent === agent && live.ccusageMissing
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone

  useEffect(() => {
    let active = true
    void call('usageReports.list', { targetId }).then((next) => {
      if (active) setReports(parseImportedUsageReports(next))
    }, (err: unknown) => {
      if (active) setError(friendlyError(err))
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [targetId])

  useEffect(() => {
    if (!ready) return
    let active = true
    setReading(true)
    void call('usageReports.read', {
      targetId, agent, timeZone, ...(revision > 0 ? { refresh: true } : {}),
    }).catch(() => null).then(async (report) => {
      if (!active) return
      const status = report || agent === 'codex' ? undefined
        : await call('plugins.status', { id: targetId, tool: 'ccusage' }).catch(() => undefined)
      if (active) setLive({ agent, report, ccusageMissing: status?.source === 'missing' })
    }).finally(() => {
      if (active) setReading(false)
    })
    return () => { active = false }
  }, [targetId, agent, ready, revision, timeZone])

  async function update(file?: File) {
    setPending(true)
    setError(null)
    try {
      if (file) {
        if (file.size > MAX_USAGE_REPORT_BYTES) throw new Error(t('请选择不超过 4 MB 的 ccusage JSON 报表'))
        const bytes = new Uint8Array(await file.arrayBuffer())
        // Windows PowerShell 5.1 的重定向会生成带 BOM 的 UTF-16LE 文件。
        const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : 'utf-8'
        const text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
        const next = await call('usageReports.import', { targetId, agent, text })
        setReports((previous) => ({ ...previous, [agent]: next }))
      } else {
        await call('usageReports.remove', { targetId, agent })
        setReports((previous) => ({ ...previous, [agent]: undefined }))
      }
    } catch (err) {
      setError(friendlyError(err))
    } finally {
      setPending(false)
    }
  }

  return (
    <section className="space-y-3 border-t border-qn-card-divider pt-3" aria-label={t('ccusage 用量报表')}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-ui-md font-medium text-qn-text">{settingText('ccusage-reports').title}</h3>
          <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{settingText('ccusage-reports').description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="qn-button-subtle" disabled={!ready || reading} onClick={() => setRevision((value) => value + 1)}>
            {t('刷新用量报表')}
          </button>
          <button type="button" className="qn-button-subtle" disabled={pending || loading} onClick={() => fileInput.current?.click()}>
            {report ? t('替换报表') : t('导入报表')}
          </button>
          {report && <button type="button" className="qn-button-subtle" disabled={pending} onClick={() => void update()}>
            {t('移除报表')}
          </button>}
          <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file) void update(file)
          }} />
        </div>
      </div>
      <div className="min-w-0 space-y-3">
        <p className="break-all font-mono text-ui-xs text-qn-muted">{`ccusage ${agent} daily --json --offline --no-cost --timezone ${timeZone} > ${agent}-usage.json`}</p>
        <ErrorNote message={error} onClose={() => setError(null)} />
        {(loading || pending || (ready && reading)) && <Spinner label={t('正在处理用量报表…')} />}
        {showInstallHint && <CcusageInstallHint targetId={targetId} agent={agent} direct={direct}
          onInstalled={() => setRevision((value) => value + 1)} />}
        {displayedReport && <div className="border-t border-qn-card-divider pt-3"><TargetUsageSummary key={agent} report={displayedReport} /></div>}
      </div>
    </section>
  )
}
