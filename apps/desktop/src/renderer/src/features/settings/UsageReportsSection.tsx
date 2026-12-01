import { useEffect, useRef, useState } from 'react'
import {
  importedUsageMetrics,
  importedUsageSummary,
  MAX_USAGE_REPORT_BYTES,
  parseImportedUsageReports,
  t,
  usageReportSource,
  usageReportTime,
  USAGE_REPORT_AGENTS,
  type AgentKind,
  type CcusageReport,
  type ImportedUsageReports,
  type UsageReport,
} from '@qn/codex-client'
import { isAgentKind } from '@qn/protocol'
import { DailyUsageChart } from '../../components/AccountUsageSummary'
import { Select } from '../../components/primitives'
import { targetDisplayName } from '../../components/targetName'
import { ErrorNote, Spinner } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { useTargets } from '../../store/targets'

export function UsageReportsSection() {
  const targets = useTargets((state) => state.targets)
  const selected = useTargets((state) => state.selectedId)
  const [selection, setSelection] = useState(selected)
  const target = targets.find((target) => target.id === selection) ?? targets[0]
  const targetId = target?.id
  const ready = useTargets((state) => targetId !== undefined && state.states[targetId]?.state === 'ready')

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ui-sm text-qn-muted">{t('报表目标机')}</span>
        <Select aria-label={t('报表目标机')} className="w-72 max-w-full" value={targetId ?? ''}
          onValueChange={setSelection} options={targets.map((target) => ({ value: target.id, label: targetDisplayName(target) }))} />
      </div>
      {target && <UsageReportPanel key={target.id} targetId={target.id} ready={ready} direct={target.kind === 'direct'} />}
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
    void call('usageReports.read', { targetId, agent }).catch(() => null).then(async (report) => {
      if (!active) return
      const status = report || agent === 'codex' ? undefined
        : await call('plugins.status', { id: targetId, tool: 'ccusage' }).catch(() => undefined)
      if (active) setLive({ agent, report, ccusageMissing: status?.source === 'missing' })
    }).finally(() => {
      if (active) setReading(false)
    })
    return () => { active = false }
  }, [targetId, agent, ready, revision])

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
    <section className="space-y-3 rounded-lg bg-qn-inset p-4" aria-label={t('ccusage 用量报表')}>
      <div>
        <h3 className="font-medium">{t('ccusage 用量报表')}</h3>
        <p className="text-ui-sm text-qn-muted">{t('优先读取所选目标机已安装的 ccusage，也可导入逐日 JSON 报表。')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label={t('报表 Agent')} value={agent} disabled={pending} onValueChange={(value) => {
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
      <p className="break-all font-mono text-ui-xs text-qn-muted">{`ccusage ${agent} daily --json --offline --no-cost > ${agent}-usage.json`}</p>
      <ErrorNote message={error} onClose={() => setError(null)} />
      {(loading || pending || (ready && reading)) && <Spinner label={t('正在处理用量报表…')} />}
      {showInstallHint && <p className="rounded-lg bg-qn-panel p-3 text-ui-sm text-qn-muted" role="status">
        {t('未检测到可用的 ccusage。建议优先安装 ccusage，查看 {agent} 的历史用量。', { agent: agentLabel(agent) })}{' '}
        {direct ? t('请让目标机管理员安装 ccusage。') : t('在电脑端「设置 → 插件」选择此目标机并安装。')}
      </p>}
      {displayedReport && <ImportedUsageDetails key={agent} report={displayedReport} />}
    </section>
  )
}

function ImportedUsageDetails({ report }: { report: UsageReport }) {
  const summary = importedUsageSummary(report)
  const { tiles, breakdown } = importedUsageMetrics(summary)
  return (
    <div className="space-y-2 rounded-lg bg-qn-panel p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h4 className="font-medium">{t('目标机历史用量')}</h4>
        <span className="text-ui-xs text-qn-muted">{usageReportSource(report)} · {usageReportTime(report)}</span>
      </div>
      {summary.first && <p className="text-ui-xs text-qn-muted">{summary.first} – {summary.last}</p>}
      {report.daily.length === 0 ? <p className="text-ui-sm text-qn-muted">{t('报表中没有用量记录')}</p> : <>
        <dl className="grid grid-cols-3 gap-2">
          {tiles.map(({ label, value, unit }) => <div key={label} className="min-w-0 rounded-lg bg-qn-inset px-3 py-2">
            <dt className="text-ui-xs text-qn-muted">{label}</dt>
            <dd className="flex flex-wrap items-baseline gap-x-1 tabular-nums"><strong>{value}</strong><span className="text-ui-xs text-qn-muted">{unit}</span></dd>
          </div>)}
        </dl>
        {summary.daily.length > 0 && <DailyUsageChart days={summary.daily} />}
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-ui-sm">
          {breakdown.map(({ label, value }) => <div key={label} className="flex justify-between gap-1">
            <dt className="text-qn-muted">{label}</dt><dd className="tabular-nums">{value}</dd>
          </div>)}
        </dl>
      </>}
    </div>
  )
}
