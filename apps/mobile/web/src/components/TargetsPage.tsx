import { useDisplayTargets } from '../devices'
import { isTargetDisabled, t, translateMessage } from '@qn/codex-client'
import { ChevronRight, FolderOpen, PlugZap, Unplug } from 'lucide-react'
import { useEffect, useState } from 'react'
import { formatAddress } from '../link'
import { connectionName } from '../names'
import { useApp } from '../store'
import { displayTargetState, gatewayAvailable, targetStateLabel, targetStateTone } from '../targetConnection'
import { Badge, Button, Dialog, Empty, Header, Loading, Note, SheetAction, StatusDot } from './ui'
import { TargetRateLimits } from './RateLimitView'
import { WorkspaceIcon } from './WorkspaceHome'

export function TargetsPage() {
  const conn = useApp((s) => s.connections.find((item) => item.id === s.activeId))
  const targets = useDisplayTargets()
  const states = useApp((s) => s.targetStates)
  const errors = useApp((s) => s.targetErrors)
  const connectingId = useApp((s) => s.connectingId)
  const online = useApp(gatewayAvailable)
  const eventsError = useApp((s) => s.eventsError)
  const error = useApp((s) => s.error)
  const goBack = useApp((s) => s.goBack)
  const loadTargets = useApp((s) => s.loadTargets)
  const loadAgentSettings = useApp((s) => s.loadAgentSettings)
  const requestConnect = useApp((s) => s.requestConnect)
  const disconnectTarget = useApp((s) => s.disconnectTarget)
  const selectTarget = useApp((s) => s.selectTarget)
  const repair = useApp((s) => s.activeId ? s.needsRepair[s.activeId] : undefined)
  const beginRepair = useApp((s) => s.beginRepair)
  const [menu, setMenu] = useState<string | null>(null)
  const selected = targets.find((target) => target.id === menu)
  const connectingTarget = targets.find((target) => target.id === connectingId)

  useEffect(() => { void loadAgentSettings('reuse') }, [loadAgentSettings])

  return (
    <>
      <Header title={t('目标与额度')} subtitle={conn && connectionName(conn.name)} onBack={goBack}
        right={<Button variant="ghost" onClick={() => void Promise.all([loadTargets(), loadAgentSettings()])}
          aria-label={t('刷新目标')}><WorkspaceIcon name="refresh" /></Button>} />
      <div className="qn-body qn-scroll">
        {repair && conn && <Note tone="error" message={conn.accountNode ? t('账户登录失败，设备可能已移出账户') : t('请重新配对这台电脑。')} actionLabel={conn.accountNode ? t('重新登录') : t('重新配对')} onAction={() => beginRepair(conn.id)} />}
        {connectingTarget?.kind === 'ssh' && <Note message={t('首次连接或 SSH 指纹变化时，请在电脑上确认指纹。')} />}
        {targets.length === 0 ? (error || repair || eventsError ? <Empty>{t('没有可用的目标。')}</Empty> : <Loading text={t('正在读取目标…')} />) : (
          <div className="qn-list-group">
            {targets.map((target) => {
              const state = displayTargetState(online, states[target.id]?.state)
              const disabled = isTargetDisabled(target)
              const canOpen = target.kind === 'local' || state === 'ready'
              const busy = state === 'connecting' || state === 'deploying'
              return (
                <div key={target.id} className="qn-list-row qn-row flex-wrap gap-y-1">
                  <button className="qn-row-trigger" type="button" disabled={disabled || busy || !online}
                    onClick={() => canOpen ? void selectTarget(target.id) : requestConnect(target.id)}>
                    <span className="qn-row-copy">
                      <span className="qn-list-primary">{target.name}</span>
                      {target.kind !== 'local' && <span className="qn-subtitle block">
                        {target.kind === 'direct' && t('直连 · ')}{formatAddress(target.host, target.port)}
                      </span>}
                    </span>
                    {disabled || busy ? <Badge tone={targetStateTone[state]}>{disabled ? t('已禁用') : targetStateLabel[state]}</Badge>
                      : <span className={`qn-target-open${canOpen ? '' : ' text-qn-accent'}`}>
                        {canOpen ? t('查看项目') : t('连接')}<ChevronRight size={16} className="shrink-0" aria-hidden />
                      </span>}
                  </button>
                  <Button variant="ghost" className="qn-list-action" onClick={() => setMenu(target.id)}
                    aria-label={t('{name} 的目标操作', { name: target.name })}><WorkspaceIcon name="more" /></Button>
                  <StatusDot tone={targetStateTone[state]} label={disabled ? t('已禁用') : targetStateLabel[state]} />
                  <TargetRateLimits targetId={target.id} targetName={target.name} available={!disabled && online && canOpen && !busy} />
                  {!disabled && state === 'error' && <p className="w-full select-text whitespace-pre-wrap wrap-anywhere text-xs text-qn-danger">
                    {translateMessage(errors[target.id] ?? states[target.id]?.detail ?? targetStateLabel.error)}
                  </p>}
                </div>
              )
            })}
          </div>
        )}
      </div>
      {selected && (
        <Dialog title={selected.name} onClose={() => setMenu(null)}>
          {selected.kind !== 'local' && <p className="mb-2 text-xs text-qn-muted">
            {selected.kind === 'ssh' ? `${selected.username}@` : t('直连 · ')}{formatAddress(selected.host, selected.port)}
          </p>}
          {isTargetDisabled(selected) && <Note message={t('目标已禁用，请在电脑的连接设置中启用。')} />}
          <div className="qn-sheet-actions">
            <SheetAction icon={FolderOpen} onClick={() => { setMenu(null); void selectTarget(selected.id) }} disabled={!online}>{t('查看项目')}</SheetAction>
            {online && states[selected.id]?.state === 'ready' ? (
              <SheetAction icon={Unplug} onClick={() => { setMenu(null); void disconnectTarget(selected.id) }}>{t('断开目标')}</SheetAction>
            ) : (
              <SheetAction icon={PlugZap} onClick={() => { setMenu(null); requestConnect(selected.id) }}
                disabled={isTargetDisabled(selected) || !online || connectingId === selected.id}>{t('连接')}</SheetAction>
            )}
          </div>
        </Dialog>
      )}
    </>
  )
}
