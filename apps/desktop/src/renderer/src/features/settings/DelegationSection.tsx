// 设置 → 跨目标派发（T55）：开关、主控与执行方、执行方档位，以及最近的派发任务。
import { useState } from 'react'
import { t, type AgentKind } from '@qn/codex-client'
import { isTerminalDelegationStatus, scheduleAccessModes, type ScheduleAccessMode } from '@qn/protocol'
import type { DelegatedTask, DelegationSettings, Target } from '../../../../shared/backendApi'
import { Select } from '../../components/primitives'
import { targetDisplayName } from '../../components/targetName'
import { Badge, Checkbox, EmptyState, ErrorNote, Modal } from '../../components/ui'
import { agentLabel } from '../../lib/agents'
import { useTargets } from '../../store/targets'
import {
  canCleanup, clampMaxRunning, clip, DELEGATION_AGENTS, MAX_RUNNING_RANGE, setCoordinator, setWorker, setWorkerAccess, setWorkerAgent,
  sortTasks, statusLabel, workerAccess, workerOf,
} from '../delegation/delegationModel'
import { openWorkerThread, useDelegation } from '../delegation/delegationStore'
import { accessHint, accessLabels } from '../schedule/scheduleApi'
import { InfoBlock, SettingRow, Switch } from './fields'
import { settingText } from './settingsModel'

const maxRunningOptions = Array.from({ length: MAX_RUNNING_RANGE[1] - MAX_RUNNING_RANGE[0] + 1 }, (_, index) => {
  const value = String(MAX_RUNNING_RANGE[0] + index)
  return { value, label: value }
})

const statusTone: Record<DelegatedTask['status'], 'muted' | 'accent' | 'danger' | 'warn' | 'ok'> = {
  starting: 'muted', running: 'accent', waiting: 'warn', completed: 'ok', failed: 'danger', interrupted: 'muted',
}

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
  // 打开完全访问前先确认：执行方无人值守时会直接改文件、运行命令。
  const [confirmFull, setConfirmFull] = useState<{ targetId: string; agent: AgentKind } | null>(null)
  const update = (next: DelegationSettings) => { void save(next) }

  if (!loaded) return null
  return (
    <div className="space-y-4">
      <ErrorNote message={error} />
      {visible('delegationEnabled') && (
        <SettingRow {...settingText('delegationEnabled')}>
          <Switch
            checked={settings.enabled}
            label={settingText('delegationEnabled').title}
            onChange={(enabled) => update({ ...settings, enabled })}
          />
        </SettingRow>
      )}
      {visible('delegationCoordinators') && (
        <SettingRow {...settingText('delegationCoordinators')}>
          <div className="flex flex-col gap-1.5">
            {targets.filter(canCoordinate).map((target) => (
              <Checkbox
                key={target.id}
                checked={settings.coordinators.includes(target.id)}
                disabled={!settings.enabled}
                onChange={(on) => update(setCoordinator(settings, target.id, on))}
              >
                {targetDisplayName(target)}
              </Checkbox>
            ))}
          </div>
        </SettingRow>
      )}
      {visible('delegationWorkers') && (
        <div className="border-b border-qn-card-divider py-3">
          <div className="text-ui-md font-medium text-qn-text">{settingText('delegationWorkers').title}</div>
          <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{settingText('delegationWorkers').description}</p>
          <div className="mt-3 space-y-3">
            {targets.map((target) => {
              const worker = workerOf(settings, target.id)
              return (
                <div key={target.id} className="rounded-lg border border-qn-card-divider px-3 py-2">
                  <Checkbox
                    checked={!!worker}
                    disabled={!settings.enabled}
                    onChange={(on) => update(setWorker(settings, target.id, on))}
                  >
                    {targetDisplayName(target)}
                  </Checkbox>
                  {worker && (
                    <div className="mt-2 space-y-2 pl-6">
                      {DELEGATION_AGENTS.map((agent) => {
                        const enabled = worker.agents.includes(agent)
                        const modes = scheduleAccessModes(agent)
                        const access = workerAccess(worker, agent)
                        return (
                          <div key={agent} className="flex flex-wrap items-center gap-x-4 gap-y-1">
                            <div className="w-24">
                              <Checkbox
                                checked={enabled}
                                disabled={!settings.enabled}
                                onChange={(on) => update(setWorkerAgent(settings, target.id, agent, on))}
                              >
                                {agentLabel(agent)}
                              </Checkbox>
                            </div>
                            {enabled && (modes.length > 0 ? (
                              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                                <Select
                                  className="w-40"
                                  aria-label={t('{agent} 的访问档位', { agent: agentLabel(agent) })}
                                  value={access}
                                  disabled={!settings.enabled}
                                  options={modes.map((mode) => ({ value: mode, label: accessLabels[mode] }))}
                                  onValueChange={(value) => {
                                    const mode = value as ScheduleAccessMode
                                    if (mode === 'fullAccess') setConfirmFull({ targetId: target.id, agent })
                                    else update(setWorkerAccess(settings, target.id, agent, mode))
                                  }}
                                />
                                <span className={access === 'fullAccess' ? 'text-ui-sm text-qn-warn' : 'text-ui-sm text-qn-muted'}>
                                  {accessHint(agent, access)}
                                </span>
                              </div>
                            ) : (
                              <span className="text-ui-sm text-qn-muted">{t('pi 没有逐次审批，按自身配置执行工具。')}</span>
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
        </div>
      )}
      {visible('delegationMaxRunning') && (
        <SettingRow {...settingText('delegationMaxRunning')}>
          <Select
            aria-label={settingText('delegationMaxRunning').title}
            value={String(settings.maxRunning)}
            disabled={!settings.enabled}
            options={maxRunningOptions}
            onValueChange={(value) => update({ ...settings, maxRunning: clampMaxRunning(Number(value)) })}
          />
        </SettingRow>
      )}
      {visible('delegationTasks') && <DelegationTasks />}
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
    </div>
  )
}

function DelegationTasks() {
  const tasks = useDelegation((state) => state.tasks)
  const pendingWakes = useDelegation((state) => state.pendingWakes)
  const stop = useDelegation((state) => state.stop)
  const wakeNow = useDelegation((state) => state.wakeNow)
  const cleanup = useDelegation((state) => state.cleanup)
  const [confirmCleanup, setConfirmCleanup] = useState<DelegatedTask | null>(null)
  const [cleaning, setCleaning] = useState(false)
  const targets = useTargets((state) => state.targets)
  const nameOf = (id: string) => {
    const target = targets.find((item) => item.id === id)
    return target ? targetDisplayName(target) : id
  }
  const list = sortTasks(Object.values(tasks))
  return (
    <div className="py-3">
      <div className="text-ui-md font-medium text-qn-text">{settingText('delegationTasks').title}</div>
      <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{settingText('delegationTasks').description}</p>
      {list.length === 0 ? (
        <EmptyState className="mt-3">{t('还没有派发任务')}</EmptyState>
      ) : (
        <ul className="mt-3 divide-y divide-qn-card-divider rounded-xl bg-qn-card px-3 shadow-[var(--qn-card-shadow)]">
          {list.map((task) => (
            <li key={task.id} className="flex flex-wrap items-start justify-between gap-2 py-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={statusTone[task.status]}>{statusLabel(task.status)}</Badge>
                  <span className="text-qn-text">
                    {t('{origin} → {worker} · {agent}', {
                      origin: nameOf(task.originTargetId), worker: nameOf(task.workerTargetId), agent: agentLabel(task.agent),
                    })}
                  </span>
                  <span className="text-ui-sm text-qn-muted">{new Date(task.updatedAt).toLocaleString()}</span>
                </div>
                <p className="mt-1 truncate text-ui-sm text-qn-muted" title={task.prompt}>{clip(task.prompt, 160)}</p>
                {task.worktree && (
                  <p className="mt-1 text-ui-sm text-qn-muted">
                    <span className="font-mono">{task.worktree.branch}</span>
                    {' · '}
                    {task.worktree.path ? t('{count} 个文件有改动', { count: task.changes ?? 0 }) : t('工作区已清理，分支保留')}
                  </p>
                )}
                {task.error && <p className="mt-1 text-ui-sm text-qn-danger">{clip(task.error, 300)}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {pendingWakes[task.id] && (
                  <button type="button" className="qn-button-subtle" onClick={() => void wakeNow(task.id)}>{t('通知主控')}</button>
                )}
                {task.threadId && (
                  <button type="button" className="qn-button-subtle" onClick={() => openWorkerThread(task)}>{t('打开对话')}</button>
                )}
                {canCleanup(task) && (
                  <button type="button" className="qn-button-subtle" onClick={() => setConfirmCleanup(task)}>{t('清理工作区')}</button>
                )}
                {!isTerminalDelegationStatus(task.status) && (
                  <button type="button" className="qn-button-subtle text-qn-danger" onClick={() => void stop(task.id)}>{t('停止')}</button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <InfoBlock>{t('派发会在执行方用其 Agent 账号运行，消耗该账号的额度。审批和提问仍需你在 QingCode 中处理。')}</InfoBlock>
      {confirmCleanup && (
        <Modal
          title={t('清理独立工作区？')}
          description={t('删除 {path}，保留分支 {branch}。有未提交、未跟踪或被忽略的文件时会拒绝清理。', {
            path: confirmCleanup.worktree?.path ?? '', branch: confirmCleanup.worktree?.branch ?? '',
          })}
          onClose={() => { if (!cleaning) setConfirmCleanup(null) }}
          footer={
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" disabled={cleaning} onClick={() => setConfirmCleanup(null)}>{t('取消')}</button>
              <button
                type="button"
                className="qn-button-subtle text-qn-danger"
                disabled={cleaning}
                onClick={() => {
                  setCleaning(true)
                  void cleanup(confirmCleanup.id).then(() => {
                    setCleaning(false)
                    setConfirmCleanup(null)
                  })
                }}
              >
                {t('清理工作区')}
              </button>
            </div>
          }
        >
          <p className="text-qn-muted">{t('需要的改动请先让主控用 diff 取回，或在执行方提交到分支。')}</p>
        </Modal>
      )}
    </div>
  )
}
