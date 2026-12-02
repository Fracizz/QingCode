import { useEffect, useState } from 'react'
import { RotateCw, Trash2 } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { OfflinePluginTool, RgPluginInfo, RgPluginStatus } from '@qn/protocol'
import type { Target } from '../../../../shared/backendApi'
import { Select } from '../../components/primitives'
import { ErrorNote, IconButton, Modal, Spinner } from '../../components/ui'
import { targetDisplayName } from '../../components/targetName'
import { call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { useTargets } from '../../store/targets'
import { AgentPluginsSection } from './AgentPluginsSection'
import { PluginDistributionDialog, type OfflinePackage } from './PluginDistributionDialog'

const sourceLabel = (status: RgPluginStatus, tool: OfflinePluginTool): string => {
  if (status.source === 'system') return t('系统 {tool} {version}', { tool, version: status.version ?? '' }).trim()
  if (status.source === 'managed') return t('托管 {tool} {version}', { tool, version: status.version ?? '' }).trim()
  return tool === 'rg' ? t('内置搜索') : t('未安装')
}

export function PluginsSection({ visible }: { visible: (itemId: string) => boolean }) {
  const targets = useTargets((state) => state.targets)
  const selected = useTargets((state) => state.selectedId)
  const [selection, setSelection] = useState(selected)
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [installationRevisions, setInstallationRevisions] = useState({ rg: 0, ccusage: 0 })
  const [importing, setImporting] = useState(false)
  const [imported, setImported] = useState<OfflinePackage | null>(null)
  const [distribution, setDistribution] = useState<OfflinePackage | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const target = targets.find((item) => item.id === selection) ?? targets[0]
  const id = target?.id
  const ready = useTargets((state) => id !== undefined && state.states[id]?.state === 'ready')
  const name = target && targetDisplayName(target)
  const showRg = visible('ripgrep')
  const showCcusage = visible('ccusage-tool')

  async function importPackage() {
    setImporting(true)
    setImportError(null)
    try {
      const path = await window.qn.openFile('plugin')
      if (!path) return
      const pack = await call('plugins.import', { path })
      setImported(pack)
      setCatalogRevision((value) => value + 1)
      setDistribution(pack)
    } catch (err) {
      setImported(null)
      setImportError(friendlyError(err))
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="@container space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ui-sm text-qn-muted">{t('插件目标机')}</span>
        <Select aria-label={t('插件目标机')} className="w-60 max-w-full" value={id ?? ''} onValueChange={setSelection}
          options={targets.map((item) => ({ value: item.id, label: targetDisplayName(item) }))} />
        {(showRg || showCcusage) && <button type="button" className="qn-button-subtle" disabled={importing} onClick={() => void importPackage()}>
          {t('导入离线包')}
        </button>}
      </div>
      {(showRg || showCcusage) && <>
        <ErrorNote message={importError} onClose={() => setImportError(null)} />
        {imported && <p className="text-ui-sm text-qn-muted" role="status">
          {t('已导入 {tool} {version} · {platform}', { tool: imported.tool, version: imported.version, platform: imported.platform })}
        </p>}
      </>}
      {visible('agent-plugins') && <AgentPluginsSection targetId={id} targetName={name} ready={ready} />}
      {(showRg || showCcusage) && (
        <div className="space-y-2">
          <h3 className="font-medium">{t('离线工具')}</h3>
          <div className="grid items-start gap-3 @2xl:grid-cols-2">
            {showRg && <OfflineToolCard tool="rg" target={target} targetName={name} ready={ready} catalogRevision={catalogRevision}
              installationRevision={installationRevisions.rg} onDistribute={setDistribution} />}
            {showCcusage && <OfflineToolCard tool="ccusage" target={target} targetName={name} ready={ready} catalogRevision={catalogRevision}
              installationRevision={installationRevisions.ccusage} onDistribute={setDistribution} />}
          </div>
        </div>
      )}
      {distribution && <PluginDistributionDialog pack={distribution} onClose={() => setDistribution(null)}
        onFinished={(tool) => setInstallationRevisions((revisions) => ({ ...revisions, [tool]: revisions[tool] + 1 }))} />}
    </div>
  )
}

type Confirmation =
  | { kind: 'install'; id: string; candidate: RgPluginInfo; installed?: RgPluginInfo }
  | { kind: 'remove'; id: string; installed: RgPluginInfo }

function OfflineToolCard({ target, targetName, ready, catalogRevision, installationRevision, onDistribute, tool }: {
  target?: Target
  targetName?: string
  ready: boolean
  catalogRevision: number
  installationRevision: number
  onDistribute: (pack: OfflinePackage) => void
  tool: OfflinePluginTool
}) {
  const id = target?.id
  const [revision, setRevision] = useState(0)
  const [packages, setPackages] = useState<RgPluginInfo[]>([])
  const [loadingPackages, setLoadingPackages] = useState(true)
  const [inspection, setInspection] = useState<{
    id: string; revision: number; installationRevision: number; status?: RgPluginStatus; error?: string
  }>()
  const [error, setError] = useState<{ message: string; id?: string }>()
  const [pending, setPending] = useState(false)
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const current = ready && inspection?.id === id && inspection?.revision === revision &&
    inspection.installationRevision === installationRevision ? inspection : undefined
  const status = current?.status
  const installed = status?.installed
  const matching = packages.find((item) => item.platform === status?.platform)
  const isRg = tool === 'rg'
  const action = ready && confirmation?.id === id ? confirmation : undefined
  const refresh = () => setRevision((value) => value + 1)

  useEffect(() => {
    let active = true
    setLoadingPackages(true)
    void call(isRg ? 'plugins.list' : 'plugins.ccusageList').then((items) => {
      if (active) setPackages(items)
    }, (err: unknown) => {
      if (active) setError({ message: friendlyError(err) })
    }).finally(() => {
      if (active) setLoadingPackages(false)
    })
    return () => { active = false }
  }, [isRg, catalogRevision])

  useEffect(() => {
    setConfirmation(undefined)
    if (!id || !ready) {
      setInspection(undefined)
      return
    }
    let active = true
    const scope = { id, revision, installationRevision }
    void call('plugins.status', isRg ? { id } : { id, tool }).then((status) => {
      if (active) setInspection({ ...scope, status })
    }, (err: unknown) => {
      if (active) setInspection({ ...scope, error: friendlyError(err) })
    })
    return () => { active = false }
  }, [id, ready, revision, installationRevision, isRg, tool])

  const run = async (task: () => Promise<void>, actionId?: string): Promise<void> => {
    setPending(true)
    setError(undefined)
    try {
      await task()
    } catch (err) {
      setError({ message: friendlyError(err), id: actionId })
    } finally {
      setPending(false)
    }
  }

  const confirm = (item: Confirmation) => {
    setConfirmation(undefined)
    void run(async () => {
      const params = isRg ? { id: item.id } : { id: item.id, tool }
      if (item.kind === 'install') {
        await call('plugins.install', { ...params, info: item.candidate })
      } else {
        await call('plugins.remove', params)
      }
      refresh()
    }, item.id)
  }

  return (
    <section className="min-w-0 space-y-3 rounded-xl bg-qn-card p-4 shadow-[var(--qn-card-shadow)]">
      <header>
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 py-1">
            <h4 className="font-medium">{isRg ? 'ripgrep (rg)' : 'ccusage'}</h4>
            {status?.platform && <span className="font-mono text-ui-xs text-qn-muted">{status.platform}</span>}
          </div>
          <IconButton label={t('刷新 {tool} 状态', { tool })} disabled={!ready || pending} onClick={refresh}>
            <RotateCw size={15} />
          </IconButton>
        </div>
        <p className="text-ui-sm text-qn-muted">
          {isRg ? t('加速目标机上的文件名和内容搜索。') : t('读取目标机的历史用量。')}
        </p>
      </header>
      <ErrorNote message={error && (!error.id || error.id === id) ? error.message : null} onClose={() => setError(undefined)} />
      <ErrorNote message={current?.error ?? null} />
      {!ready && <p className="text-ui-sm text-qn-muted">{t('请先连接目标')}</p>}
      {ready && !current && <Spinner label={t('正在检测 {tool}…', { tool })} />}
      {status && target && <div className="space-y-2.5">
        <dl className="grid grid-cols-[minmax(0,min(50%,10rem))_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-ui-sm [overflow-wrap:anywhere]">
          <dt className="text-qn-muted">{isRg ? t('搜索实际使用') : t('报表实际使用')}</dt>
          <dd>{sourceLabel(status, tool)}</dd>
          <dt className="text-qn-muted">{t('目标机托管版本')}</dt>
          <dd>{installed?.version ?? t('未安装')}</dd>
          <dt className="text-qn-muted">{t('本机匹配的离线包')}</dt>
          <dd>{matching?.version ?? (loadingPackages ? t('正在加载…') : t('暂无匹配的离线包'))}</dd>
        </dl>
        {target.kind === 'direct' ? <p className="text-ui-sm text-qn-muted">{t('直连目标需要由主机管理员安装或移除插件')}</p> : (
          <div className="flex flex-wrap items-center gap-2 empty:hidden">
            {matching && matching.sha256 !== installed?.sha256 && (
              <button type="button" disabled={pending} className="qn-button-subtle"
                onClick={() => setConfirmation({ kind: 'install', id: target.id, candidate: matching, installed })}>
                {installed ? t('替换托管版') : t('安装 {tool} {version}', { tool, version: matching.version })}
              </button>
            )}
            {installed && (
              <button type="button" disabled={pending} className="qn-button-subtle"
                onClick={() => setConfirmation({ kind: 'remove', id: target.id, installed })}>
                {t('移除托管版')}
              </button>
            )}
            {!matching && status.platform && !loadingPackages && <p className="text-ui-sm text-qn-muted">{t('可导入 {platform} 的离线包。', { platform: status.platform })}</p>}
            {!status.platform && <p className="text-ui-sm text-qn-muted">{t('此平台暂无托管插件包。')}</p>}
          </div>
        )}
      </div>}
      {packages.length > 0 && <div className="border-t border-qn-card-divider pt-2">
        <h5 className="text-ui-sm text-qn-muted">{t('本机缓存的离线包')}</h5>
        <ul className="mt-1 divide-y divide-qn-card-divider">
          {packages.map((pack) => (
            <li key={pack.platform} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 py-1">
              <span className="font-mono text-ui-sm text-qn-muted">{pack.platform} · {pack.version}</span>
              <div className="flex items-center gap-2">
                <button type="button" className="qn-button-subtle" disabled={pending || loadingPackages}
                  onClick={() => onDistribute({ ...pack, tool })}>
                  {t('批量分发')}
                </button>
                <IconButton size="sm" disabled={pending} label={t('清除 {platform} 离线包', { platform: pack.platform })} onClick={() => void run(async () => {
                  await call('plugins.forget', isRg ? { platform: pack.platform } : { platform: pack.platform, tool })
                  setPackages((previous) => previous.filter((entry) => entry.platform !== pack.platform))
                })}><Trash2 size={13} /></IconButton>
              </div>
            </li>
          ))}
        </ul>
      </div>}
      {pending && <Spinner label={t('正在处理离线工具…')} />}
      {action && targetName && <Modal
        title={action.kind === 'remove' ? t('移除托管版') : action.installed ? t('替换托管版') : t('安装 {tool} {version}', { tool, version: action.candidate.version })}
        description={action.kind === 'remove'
          ? t('移除 {target} 上的托管 {tool} {version}？', { target: targetName, tool, version: action.installed.version })
          : t('将在 {target} 上运行插件自检。只安装来自可信来源的离线包。', { target: targetName })}
        onClose={() => setConfirmation(undefined)}
        footer={<div className="flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" onClick={() => setConfirmation(undefined)}>{t('取消')}</button>
          <button type="button" className="qn-button" disabled={pending} onClick={() => confirm(action)}>
            {action.kind === 'remove' ? t('移除') : action.installed ? t('替换') : t('安装')}
          </button>
        </div>}>
        {action.kind === 'remove' ? isRg && <p className="text-ui-sm text-qn-muted">
          {t('可用的系统 rg 会继续用于搜索。')}
        </p> : <>
          {action.installed && <p className="text-ui-sm">
            {t('当前托管版本 {current}，离线包版本 {next}', { current: action.installed.version, next: action.candidate.version })}
          </p>}
          <p className="break-all font-mono text-ui-xs text-qn-muted">SHA-256 {action.candidate.sha256}</p>
        </>}
      </Modal>}
    </section>
  )
}
