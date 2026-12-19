import { useEffect, useRef, useState } from 'react'
import {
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
import { TargetUsageSummary } from '../../components/AccountUsageSummary'
import { CcusageInstallHint } from '../../components/CcusageInstallHint'
import { Select } from '../../components/primitives'
import { ErrorNote, Spinner } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { useTargets } from '../../store/targets'
import { SettingRow, TargetPicker, useSettingsTarget } from './fields'
import { settingText } from './settingsModel'
import { useSettings } from './settingsStore'

const codexQuotaRefreshOptions = CODEX_QUOTA_REFRESH_OPTIONS.map((minutes) => ({
  value: String(minutes), label: codexQuotaRefreshLabel(minutes),
}))

export function UsageReportsSection({ visible }: { visible: (itemId: string) => boolean }) {
  const { targets, target, select } = useSettingsTarget()
  const targetId = target?.id
  const ready = useTargets((state) => targetId !== undefined && state.states[targetId]?.state === 'ready')
  const quotaRefresh = useSettings((state) => state.settings.general.codexQuotaRefreshMinutes)
  const update = useSettings((state) => state.update)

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
      {visible('ccusage-reports') && (
        <section className="qn-setting-row @container space-y-3 py-3" aria-label={t('ccusage 用量报表')}>
          <div>
            <h3 className="text-ui-md font-medium text-qn-text">{settingText('ccusage-reports').title}</h3>
            <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{settingText('ccusage-reports').description}</p>
          </div>
          {/* 面板的操作按钮与目标机同排，宽度不足时换行。 */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <TargetPicker targets={targets} value={targetId} onChange={select} />
            {target && <UsageReportPanel key={target.id} targetId={target.id} ready={ready} direct={target.kind === 'direct'} />}
          </div>
        </section>
      )}
    </div>
  )
}

function UsageReportPanel({ targetId, ready, direct }: { targetId: string; ready: boolean; direct: boolean }) {
  const [agent, setAgent] = useState<(typeof USAGE_REPORT_AGENTS)[number]>('claude')
  const [reports, setReports] = useState<ImportedUsageReports>({})
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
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
    <>
      <div className="flex flex-wrap items-center gap-2 @3xl:ms-auto">
        <Select aria-label={t('报表 Agent')} className="w-40" value={agent} disabled={pending} onValueChange={(value) => {
          if (isAgentKind(value)) setAgent(value)
        }} options={USAGE_REPORT_AGENTS.map((value) => ({ value, label: agentLabel(value) }))} />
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
      <div className="min-w-0 basis-full space-y-3">
        <p className="break-all font-mono text-ui-xs text-qn-muted">{`ccusage ${agent} daily --json --offline --no-cost --timezone ${timeZone} > ${agent}-usage.json`}</p>
        <ErrorNote message={error} onClose={() => setError(null)} />
        {(loading || pending || (ready && reading)) && <Spinner label={t('正在处理用量报表…')} />}
        {showInstallHint && <CcusageInstallHint targetId={targetId} agent={agent} direct={direct}
          onInstalled={() => setRevision((value) => value + 1)} />}
        {displayedReport && <div className="border-t border-qn-card-divider pt-3"><TargetUsageSummary key={agent} report={displayedReport} /></div>}
      </div>
    </>
  )
}
