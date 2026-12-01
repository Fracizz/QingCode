import { useEffect, useState } from 'react'
import { t } from '@qn/codex-client'
import type { OfflinePluginTool, RgPluginInfo } from '@qn/protocol'
import type { Target } from '../../../../shared/backendApi'
import { targetDisplayName } from '../../components/targetName'
import { Checkbox, Modal, Spinner } from '../../components/ui'
import { call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { useTargets } from '../../store/targets'

export type OfflinePackage = RgPluginInfo & { tool: OfflinePluginTool }

type InstallResult = { state: 'installing' | 'installed' } | { state: 'failed'; message: string }
type DistributionTarget = { target: Target } & (
  | { kind: 'unavailable'; reason: string }
  | { kind: 'candidate'; version?: string; selected: boolean; result?: InstallResult }
)

async function inspectTargets({ tool, platform, sha256, version }: OfflinePackage): Promise<DistributionTarget[]> {
  const { states, targets } = useTargets.getState()
  return Promise.all(targets.map(async (target): Promise<DistributionTarget> => {
    const unavailable = (reason: string): DistributionTarget => ({ target, kind: 'unavailable', reason })
    if (target.kind === 'direct') return unavailable(t('纯直连，仅可查看'))
    if (states[target.id]?.state !== 'ready') return unavailable(t('未连接'))
    try {
      const status = await call('plugins.status', { id: target.id, tool })
      if (!status.platform) return unavailable(t('此平台暂无托管插件包。'))
      if (status.platform !== platform) return unavailable(t('平台不匹配 · {platform}', { platform: status.platform }))
      if (status.installed?.sha256 === sha256 && status.installed.version === version) {
        return unavailable(t('已安装此版本'))
      }
      return { target, kind: 'candidate', version: status.installed?.version, selected: true }
    } catch (error) {
      return unavailable(t('检测失败 · {error}', { error: friendlyError(error) }))
    }
  }))
}

export function PluginDistributionDialog({ pack, onClose, onFinished }: {
  pack: OfflinePackage
  onClose: () => void
  onFinished: (tool: OfflinePluginTool) => void
}) {
  const [rows, setRows] = useState<DistributionTarget[] | null>(null)
  const [revision, setRevision] = useState(0)
  const [phase, setPhase] = useState<'selecting' | 'installing' | 'finished'>('selecting')
  const candidates = rows?.filter((row) => row.kind === 'candidate') ?? []
  const selected = candidates.filter((row) => row.selected)
  const allSelected = selected.length === candidates.length

  useEffect(() => {
    let active = true
    void inspectTargets(pack).then((result) => {
      if (active) setRows(result)
    })
    return () => { active = false }
  }, [pack, revision])

  function select(checked: boolean, id?: string) {
    setRows((current) => current?.map((row) => row.kind === 'candidate' && (!id || row.target.id === id)
      ? { ...row, selected: checked }
      : row) ?? null)
  }

  function updateResult(id: string, result: InstallResult) {
    setRows((current) => current?.map((row) => row.kind === 'candidate' && row.target.id === id
      ? { ...row, result }
      : row) ?? null)
  }

  async function distribute() {
    const { tool, ...info } = pack
    setPhase('installing')
    // 逐台复用安装入口，限制大文件传输开销，单台失败后继续分发。
    for (const { target: { id } } of selected) {
      updateResult(id, { state: 'installing' })
      try {
        await call('plugins.install', { id, tool, info })
        updateResult(id, { state: 'installed' })
      } catch (error) {
        updateResult(id, { state: 'failed', message: friendlyError(error) })
      }
    }
    onFinished(tool)
    setPhase('finished')
  }

  function recheck() {
    setRows(null)
    setPhase('selecting')
    setRevision((value) => value + 1)
  }

  return <Modal title={t('批量分发 {tool} {version}', { tool: pack.tool, version: pack.version })}
    description={t('将在选中的目标上运行插件自检。只安装来自可信来源的离线包。')}
    onClose={phase === 'installing' ? undefined : onClose}
    footer={<div className="flex flex-wrap items-center justify-end gap-2">
      {phase === 'installing' ? <Spinner label={t('正在批量分发…')} /> : <>
        {rows && <button type="button" className="qn-button-subtle" onClick={recheck}>{t('重新检测')}</button>}
        {phase === 'finished' ? <button type="button" className="qn-button" onClick={onClose}>{t('完成')}</button> :
          <>
            <button type="button" className="qn-button-subtle" onClick={onClose}>{t('取消')}</button>
            <button type="button" className="qn-button" disabled={selected.length === 0} onClick={() => void distribute()}>
              {t('分发到 {count} 个目标', { count: selected.length })}
            </button>
          </>}
      </>}
    </div>}>
    <div className="space-y-3">
      <p className="break-all font-mono text-ui-xs text-qn-muted">{pack.platform} · SHA-256 {pack.sha256}</p>
      {!rows ? <Spinner label={t('正在检测分发目标…')} /> : <>
        {phase === 'selecting' && (candidates.length > 0 ?
          <Checkbox checked={allSelected} onChange={(checked) => select(checked)}>{t('选择所有可安装目标')}</Checkbox> :
          <p className="text-qn-muted">{t('没有可安装此离线包的目标。')}</p>)}
        <ul className="space-y-1.5">
          {rows.map((row) => (
            <li key={row.target.id} className="min-w-0 space-y-0.5 rounded-lg bg-qn-inset px-3 py-2">
              {row.kind === 'candidate' && phase === 'selecting' ?
                <Checkbox checked={row.selected} onChange={(checked) => select(checked, row.target.id)}>
                  {targetDisplayName(row.target)}
                </Checkbox> : <p className="break-words">{targetDisplayName(row.target)}</p>}
              {row.target.kind === 'ssh' && <p className="break-all font-mono text-ui-xs text-qn-muted">
                {row.target.username}@{row.target.host}:{row.target.port}
              </p>}
              <p className="break-words text-ui-sm text-qn-muted">{distributionStatus(row, phase)}</p>
            </li>
          ))}
        </ul>
        {phase === 'finished' && <p role="status">
          {t('安装成功 {success} 个，失败 {failed} 个', {
            success: selected.filter((row) => row.result?.state === 'installed').length,
            failed: selected.filter((row) => row.result?.state === 'failed').length,
          })}
        </p>}
      </>}
    </div>
  </Modal>
}

function distributionStatus(row: DistributionTarget, phase: 'selecting' | 'installing' | 'finished'): string {
  if (row.kind === 'unavailable') return row.reason
  if (phase === 'selecting') return row.version
    ? t('替换托管版本 {version}', { version: row.version })
    : t('可安装')
  if (!row.selected) return t('未选中')
  if (row.result?.state === 'failed') return t('安装失败 · {error}', { error: row.result.message })
  if (row.result?.state === 'installed') return t('安装成功')
  return row.result?.state === 'installing' ? t('正在安装…') : t('等待安装')
}
