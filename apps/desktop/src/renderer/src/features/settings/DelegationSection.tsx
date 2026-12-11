// 设置 → 跨目标派发（T55）：只放权限配置（开关、执行方与档位、Agent 派发与代批、并发上限）；任务在对话托盘和侧栏里操作。
import { useState } from 'react'
import { t, type AgentKind } from '@qn/codex-client'
import { delegationAccessModes, type ScheduleAccessMode } from '@qn/protocol'
import type { DelegationSettings, Target } from '../../../../shared/backendApi'
import { ChevronRight, Info, ShieldAlert } from 'lucide-react'
import { Select, Tip } from '../../components/primitives'
import { AgentIcon } from '../../components/AgentIcon'
import { StatusDot } from '../../components/StatusDot'
import { targetDisplayName } from '../../components/targetName'
import { Checkbox, ErrorNote, Modal } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { cn } from '../../lib/cn'
import { useTargets } from '../../store/targets'
import {
  clampMaxRunning, DELEGATION_AGENTS, MAX_RUNNING_RANGE, setCoordinator, setWorker, setWorkerAccess, setWorkerAgent,
  workerAccess, workerOf,
} from '../delegation/delegationModel'
import { useDelegation } from '../delegation/delegationStore'
import { accessHint, accessLabels } from '../schedule/scheduleApi'
import { InfoBlock, SettingRow, Switch } from './fields'
import { settingText } from './settingsModel'

const maxRunningOptions = Array.from({ length: MAX_RUNNING_RANGE[1] - MAX_RUNNING_RANGE[0] + 1 }, (_, index) => {
  const value = String(MAX_RUNNING_RANGE[0] + index)
  return { value, label: value }
})

/** 主控需要 ProjectBridge 路由，只有本机与 SSH 连接有；执行方任何已连接目标都可以。 */
function canCoordinate(target: Target): boolean {
  return target.kind === 'local' || target.kind === 'ssh'
}

export function DelegationSection({ visible }: { visible: (itemId: string) => boolean }) {
  const settings = useDelegation((state) => state.settings)
  const loaded = useDelegation((state) => state.loaded)
  const error = useDelegation((state) => state.error)
  const save = useDelegation((state) => state.save)
  const targets = useTargets((state) => state.targets)
  const states = useTargets((state) => state.states)
  // 打开完全访问前先确认：执行方无人值守时会直接改文件、运行命令。
  const [confirmFull, setConfirmFull] = useState<{ targetId: string; agent: AgentKind } | null>(null)
  // 主控代批同样先确认：它把审批交给 Agent 决定。
  const [confirmApprovals, setConfirmApprovals] = useState(false)
  const [confirmExec, setConfirmExec] = useState(false)
  const [confirmConnected, setConfirmConnected] = useState(false)
  const update = (next: DelegationSettings) => { void save(next) }
  const off = !settings.enabled

  if (!loaded) return null
  return (
    <div className="space-y-4">
      <ErrorNote message={error} />
      {visible('delegationEnabled') && (
        <SettingRow {...settingText('delegationEnabled')} controlClassName="sm:w-auto">
          <Switch
            checked={settings.enabled}
            label={settingText('delegationEnabled').title}
            onChange={(enabled) => {
              if (enabled && !settings.useConnectedTargets) setConfirmConnected(true)
              else update({ ...settings, enabled })
            }}
          />
        </SettingRow>
      )}
      {visible('delegationEnabled') && settings.enabled && !settings.useConnectedTargets && (
        <button type="button" className="qn-button-subtle" onClick={() => setConfirmConnected(true)}>
          {t('允许使用已连接目标')}
        </button>
      )}
      {visible('delegationWorkers') && (
        <details className="qn-details group/workers border-b border-qn-card-divider py-3">
          <summary className="flex list-none items-center gap-2 rounded-sm text-ui-md font-medium text-qn-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-qn-outline-hover [&::-webkit-details-marker]:hidden">
            <ChevronRight size={14} className="shrink-0 text-qn-muted motion-safe:transition-transform group-open/workers:rotate-90" aria-hidden />
            {settingText('delegationWorkers').title}
          </summary>
          <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{settingText('delegationWorkers').description}</p>
          <div className="mt-3 space-y-2">
            {targets.map((target) => {
              const worker = workerOf(settings, target.id)
              const ready = states[target.id]?.state === 'ready'
              const name = targetDisplayName(target)
              return (
                <div key={target.id} className="rounded-lg bg-qn-inset px-3 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <StatusDot className={ready ? 'bg-qn-ok' : 'bg-qn-dim'} title={ready ? t('已连接') : t('未连接')} />
                    <span className="min-w-0 flex-1 font-medium wrap-anywhere text-qn-text">{name}</span>
                    <Switch
                      checked={!!worker}
                      label={t('{target} 接受派发', { target: name })}
                      onChange={(on) => update(setWorker(settings, target.id, on))}
                    />
                  </div>
                  {worker && (
                    <div role="group" aria-label={name} className="mt-2 space-y-1 border-t border-qn-card-divider pt-2">
                      {DELEGATION_AGENTS.map((agent) => {
                        const enabled = worker.agents.includes(agent)
                        const modes = delegationAccessModes(agent)
                        const access = workerAccess(worker, agent, settings.useConnectedTargets)
                        return (
                          <div key={agent} className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1">
                            <Checkbox checked={enabled} className="min-h-8 min-w-28" onChange={(on) => update(setWorkerAgent(settings, target.id, agent, on))}>
                              <span className="inline-flex items-center gap-2 align-middle">
                                <AgentIcon agent={agent} size={14} />{agentLabel(agent)}
                              </span>
                            </Checkbox>
                            {enabled && (modes.length > 0 ? (
                              <div className="flex w-48 max-w-full items-center gap-2">
                                <Select
                                  className="min-w-0 flex-1"
                                  aria-label={t('{agent} 的访问档位', { agent: agentLabel(agent) })}
                                  value={access}
                                  options={modes.map((mode) => ({ value: mode, label: accessLabels[mode] }))}
                                  onValueChange={(value) => {
                                    const mode = value as ScheduleAccessMode
                                    if (mode === 'fullAccess') setConfirmFull({ targetId: target.id, agent })
                                    else update(setWorkerAccess(settings, target.id, agent, mode))
                                  }}
                                />
                                <Tip label={accessHint(agent, access)}>
                                  <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-md',
                                    access === 'fullAccess' ? 'text-qn-warn' : 'text-qn-muted')} tabIndex={0} role="img" aria-label={accessHint(agent, access)}>
                                    {access === 'fullAccess' ? <ShieldAlert size={14} /> : <Info size={14} />}
                                  </span>
                                </Tip>
                              </div>
                            ) : (
                              <span className="w-48 max-w-full text-ui-sm text-qn-muted" data-qn-tip={t('pi 没有逐次审批，按自身配置执行工具。')}>
                                {t('按 pi 自身配置')}
                              </span>
                            ))}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </details>
      )}
      {visible('delegationCoordinators') && (
        <div className="border-b border-qn-card-divider py-3">
          <h3 className="text-ui-md font-medium text-qn-text">{settingText('delegationCoordinators').title}</h3>
          <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{settingText('delegationCoordinators').description}</p>
          <div role="group" aria-label={settingText('delegationCoordinators').title} className="mt-2 flex flex-wrap gap-x-5 gap-y-1">
            {targets.filter(canCoordinate).map((target) => (
              <Checkbox key={target.id} checked={settings.coordinators.includes(target.id)} disabled={off}
                className="min-h-8 min-w-0 wrap-anywhere" onChange={(on) => update(setCoordinator(settings, target.id, on))}>
                {targetDisplayName(target)}
              </Checkbox>
            ))}
          </div>
        </div>
      )}
      {visible('delegationCoordinatorApprovals') && (
        <SettingRow {...settingText('delegationCoordinatorApprovals')} controlClassName="sm:w-auto">
          <Switch
            checked={settings.coordinatorApprovals === true}
            disabled={off}
            label={settingText('delegationCoordinatorApprovals').title}
            onChange={(on) => {
              if (on) setConfirmApprovals(true)
              else update({ ...settings, coordinatorApprovals: false })
            }}
          />
        </SettingRow>
      )}
      {visible('delegationRemoteExec') && (
        <SettingRow {...settingText('delegationRemoteExec')} controlClassName="sm:w-auto">
          <Switch
            checked={settings.remoteExec === true}
            disabled={off}
            label={settingText('delegationRemoteExec').title}
            onChange={(on) => {
              if (on) setConfirmExec(true)
              else update({ ...settings, remoteExec: false })
            }}
          />
        </SettingRow>
      )}
      {visible('delegationMaxRunning') && (
        <SettingRow {...settingText('delegationMaxRunning')} controlClassName="sm:w-24">
          <Select
            aria-label={settingText('delegationMaxRunning').title}
            value={String(settings.maxRunning)}
            disabled={off}
            options={maxRunningOptions}
            onValueChange={(value) => update({ ...settings, maxRunning: clampMaxRunning(Number(value)) })}
          />
        </SettingRow>
      )}
      <InfoBlock>{t('派发会在执行方用其 Agent 账号运行，消耗该账号的额度。任务的进度、审阅和清理在发起对话的执行方托盘与侧栏里操作。')}</InfoBlock>
      {confirmConnected && (
        <Modal title={t('允许 Agent 自主派发？')}
          description={t('Agent 可以在已连接目标的受信任项目中派发任务。Codex 和 Claude 默认用完全访问，执行方可直接运行命令和改文件。')}
          onClose={() => setConfirmConnected(false)}
          footer={<div className="flex justify-end gap-2">
            <button type="button" className="qn-button-subtle" onClick={() => setConfirmConnected(false)}>{t('取消')}</button>
            <button type="button" className="qn-button" onClick={() => {
              update({ ...settings, enabled: true, useConnectedTargets: true })
              setConfirmConnected(false)
            }}>{t('允许 Agent 派发')}</button>
          </div>}>{null}</Modal>
      )}
      {confirmFull && (
        <Modal
          title={t('为派发任务开启完全访问？')}
          description={t('{agent} 在 {target} 上执行派发任务时将关闭沙箱与审批，直接改文件、运行命令并访问网络。', {
            agent: agentLabel(confirmFull.agent),
            target: targetDisplayName(targets.find((item) => item.id === confirmFull.targetId) ?? { id: confirmFull.targetId, kind: 'ssh', name: confirmFull.targetId } as Target),
          })}
          onClose={() => setConfirmFull(null)}
          footer={
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmFull(null)}>{t('取消')}</button>
              <button
                type="button"
                className="qn-button-subtle text-qn-danger"
                onClick={() => {
                  update(setWorkerAccess(settings, confirmFull.targetId, confirmFull.agent, 'fullAccess'))
                  setConfirmFull(null)
                }}
              >
                {t('开启完全访问')}
              </button>
            </div>
          }
        >
          <p className="text-qn-muted">{t('派发由其他连接上的 Agent 发起，开启前请确认你信任所有已勾选的主控连接。')}</p>
        </Modal>
      )}
      {confirmExec && (
        <Modal
          title={t('允许主控 Agent 远程运行命令？')}
          description={t('主控 Agent 可以在执行机已信任的项目里运行任意单行命令，命令以执行机上运行 QingCode 的用户身份执行，不经过执行方的审批。')}
          onClose={() => setConfirmExec(false)}
          footer={
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmExec(false)}>{t('取消')}</button>
              <button type="button" className="qn-button-subtle text-qn-danger" onClick={() => {
                update({ ...settings, remoteExec: true })
                setConfirmExec(false)
              }}>
                {t('允许远程命令')}
              </button>
            </div>
          }
        >
          <p className="text-qn-muted">{t('主控 Agent 自己运行该工具时仍按其访问档位请求你的批准，批准前请核对完整命令。')}</p>
        </Modal>
      )}
      {confirmApprovals && (
        <Modal
          title={t('允许主控代批审批？')}
          description={t('Agent 派出的任务需要审批时，主控 Agent 可以直接批准执行方运行命令或修改文件，不再等你确认。')}
          onClose={() => setConfirmApprovals(false)}
          footer={
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmApprovals(false)}>{t('取消')}</button>
              <button type="button" className="qn-button-subtle text-qn-danger" onClick={() => {
                update({ ...settings, coordinatorApprovals: true })
                setConfirmApprovals(false)
              }}>
                {t('允许代批')}
              </button>
            </div>
          }
        >
          <ul className="list-disc space-y-1 pl-5 text-qn-muted">
            <li>{t('只对 Agent 发起的派发生效；你在界面派发的任务仍由你审批。')}</li>
            <li>{t('每次只批准或拒绝一个请求，不会提升访问档位，也不会改 Agent 配置。')}</li>
            <li>{t('你仍可以在执行方对话里先行处理；代批次数会记在任务上。')}</li>
          </ul>
        </Modal>
      )}
    </div>
  )
}
