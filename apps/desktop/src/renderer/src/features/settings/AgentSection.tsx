import { useEffect, useRef, useState } from 'react'
import { Check, ChevronRight, CircleAlert, Monitor, Server, TriangleAlert } from 'lucide-react'
import type { ServerParams, WorkspaceMethods } from '@qn/protocol'
import { t, translateMessage } from '@qn/codex-client'
import type {
  AgentPrefs,
  SettingsAgentKind,
  Target,
} from '../../../../shared/backendApi'
import { configuredAgentRuntime } from '../../../../shared/agentOpenConfig'
import { AgentIcon } from '../../components/AgentIcon'
import { RefreshIcon } from '../../components/LoadingIcon'
import { Select } from '../../components/primitives'
import { StatusDot } from '../../components/StatusDot'
import { Badge, Checkbox, ErrorNote, Modal } from '../../components/ui'
import { useTargets } from '../../store/targets'
import { BackendCallError, call } from '../../lib/backend'
import { friendlyError } from '../../lib/errors'
import { targetDotClass, targetStateLabel } from '../../lib/targetStatus'
import { serverCall } from '../workspace/serverCall'
import {
  DEFAULT_AGENT_OPTIONS,
  SETTINGS_AGENT_INFO,
  agentPrefs,
  isSettingsAgent,
  type SettingsAgentInfo,
} from './settingsModel'
import { useSettings } from './settingsStore'
import { AgentPresetsSection } from './AgentPresetsSection'
import { targetDisplayName } from '../../components/targetName'
import { DeferredInput, FieldLabel, SettingRow } from './fields'

type ProbeResult = WorkspaceMethods['agent.probe']['result']
type ProbeState = { busy: boolean; result?: ProbeResult; error?: string }

const disclosureClass = 'flex min-h-10 list-none cursor-default items-center gap-2 rounded-lg px-3 py-2 text-ui hover:bg-qn-fg/[0.06] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-qn-outline-hover [&::-webkit-details-marker]:hidden'

function targetAddress(target: Target): string | undefined {
  if (target.kind === 'local') return undefined
  const host = target.host.includes(':') && !target.host.startsWith('[') ? `[${target.host}]` : target.host
  const address = `${host}:${target.port}`
  return target.kind === 'ssh' ? `${target.username}@${address}` : address
}

function AgentRow({
  targetId,
  targetName,
  info,
  prefs,
  connected,
  restartAllowed,
  settingsLoaded,
  expanded,
  onPatch,
}: {
  targetId: string
  targetName: string
  info: SettingsAgentInfo
  prefs: AgentPrefs
  connected: boolean
  restartAllowed: boolean
  settingsLoaded: boolean
  expanded: boolean
  onPatch: (prefs: Partial<AgentPrefs>) => void
}) {
  const [pathDraft, setPathDraft] = useState(prefs.path ?? '')
  const [configDraft, setConfigDraft] = useState(prefs.configDir ?? '')
  const [probe, setProbe] = useState<ProbeState>({ busy: false })
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [restart, setRestart] = useState<{ busy?: boolean; done?: boolean; error?: string }>({})
  const restartButton = useRef<HTMLButtonElement>(null)
  const canRestart = connected && restartAllowed && settingsLoaded

  useEffect(() => setPathDraft(prefs.path ?? ''), [prefs.path])
  useEffect(() => setConfigDraft(prefs.configDir ?? ''), [prefs.configDir])

  const detect = async () => {
    setProbe({ busy: true })
    try {
      const path = pathDraft.trim()
      const result = await serverCall(targetId, 'agent.probe', {
        agent: info.id,
        ...(path ? { path } : {}),
      })
      setProbe({ busy: false, result })
    } catch (err) {
      setProbe({ busy: false, error: translateMessage(friendlyError(err, t('检测失败'))) })
    }
  }

  const restartAgent = async () => {
    const params: ServerParams<'agent.restart'> = {
      agent: info.id, ...configuredAgentRuntime(info.id, { path: pathDraft, configDir: configDraft }),
    }
    setRestart({ busy: true })
    try {
      await call('server.req', { targetId, method: 'agent.restart', params })
      setRestart({ done: true })
      setProbe({ busy: false })
      setConfirmRestart(false)
    } catch (error) {
      setRestart({ error: error instanceof BackendCallError && error.code === 'method'
        ? t('请升级目标服务后再重启 Agent')
        : friendlyError(error, t('重启 Agent 失败')) })
    }
  }

  return (
    <details className="qn-details group/agent rounded-lg bg-qn-inset" open={expanded}>
      <summary className={disclosureClass}>
        <ChevronRight size={14} className="shrink-0 text-qn-muted transition-transform group-open/agent:rotate-90" aria-hidden />
        <AgentIcon agent={info.id} size={15} />
        <span className="flex-1 font-medium text-qn-text">{info.label}</span>
        <Badge>
          <StatusDot className={`mr-1.5 ${targetDotClass[prefs.enabled ? 'ready' : 'idle']}`} />
          {prefs.enabled ? t('已启用') : t('已停用')}
        </Badge>
      </summary>
      <div className="space-y-3 border-t border-qn-card-divider p-3">
        <Checkbox checked={prefs.enabled} onChange={(value) => onPatch({ enabled: value })}>
          {t('在新建对话里显示')}
        </Checkbox>

        <div className="grid gap-3 @min-[32rem]:grid-cols-2">
          <div>
            <FieldLabel>{t('可执行文件路径（留空自动解析）')}</FieldLabel>
            <DeferredInput
              ariaLabel={t('{agent} 可执行文件路径', { agent: info.label })}
              value={pathDraft}
              placeholder={t('留空 = PATH / 常见安装目录')}
              onCommit={(value) => {
                setPathDraft(value)
                onPatch({ path: value.trim() })
              }}
            />
          </div>
          {info.configEnv && (
            <div>
              <FieldLabel>{info.configEnv}</FieldLabel>
              <DeferredInput
                ariaLabel={`${info.label} ${info.configEnv}`}
                value={configDraft}
                placeholder={t('留空 = 使用官方默认位置')}
                onCommit={(value) => {
                  setConfigDraft(value)
                  onPatch({ configDir: value.trim() })
                }}
              />
            </div>
          )}
        </div>

        {info.id === 'pi' && (
          <p className="flex items-baseline gap-1.5 text-ui-sm text-qn-muted">
            <TriangleAlert size={13} className="shrink-0 self-center text-qn-warn" aria-hidden />
            {t('pi 不经审批直接执行工具。')}
          </p>
        )}
        {info.configEnv && (
          <p className="text-ui-sm leading-5 text-qn-muted">
            {t('只保存 {name} 路径字符串，不读取其中内容，也不提供自动切换 / 轮换。', { name: info.configEnv })}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="qn-button-subtle flex items-center gap-1.5 px-2.5 py-1 text-ui-sm"
            disabled={!connected || probe.busy || restart.busy}
            onClick={() => void detect()}
          >
            <RefreshIcon size={13} loading={probe.busy} />
            {t('检测')}
          </button>
          <button
            ref={restartButton}
            type="button"
            className="qn-button-subtle flex items-center gap-1.5 px-2.5 py-1 text-ui-sm"
            disabled={!canRestart || probe.busy || restart.busy}
            onClick={() => { setRestart({}); setConfirmRestart(true) }}
          >
            {t('强制重启')}
          </button>
          {restart.done && (
            <span role="status" className="inline-flex items-center gap-1.5 text-ui-sm text-qn-muted">
              <Check size={14} className="text-qn-ok" aria-hidden />{t('已重启')}
            </span>
          )}
          {probe.busy && <span role="status" className="text-ui-sm text-qn-muted">{t('正在运行 --version…')}</span>}
          {!restartAllowed && connected && (
            <span className="text-ui-sm text-qn-muted">{t('请通过本机或 SSH 连接重启 Agent')}</span>
          )}
        </div>
        <div role="status" className="empty:hidden">
          {!probe.busy && probe.result?.found && (
            <span className="flex items-start gap-1.5 break-all text-ui-sm text-qn-muted">
              <Check size={14} className="mt-0.5 shrink-0 text-qn-ok" aria-hidden />
              {t('已找到 · {version} · {path}', { version: probe.result.version || t('未返回版本号'), path: probe.result.path ?? '' })}
            </span>
          )}
          {!probe.busy && probe.result && !probe.result.found && (
            <span className="flex items-start gap-1.5 text-ui-sm text-qn-muted">
              <CircleAlert size={14} className="mt-0.5 shrink-0 text-qn-danger" aria-hidden />
              {t('未找到：{reason}', { reason: probe.result.error != null ? translateMessage(probe.result.error) : t('未安装或路径不正确') })}
            </span>
          )}
          {!connected && (
            <span className="text-ui-sm text-qn-muted">{t('连接目标后可检测或重启 Agent')}</span>
          )}
        </div>
        {probe.error && (
          <ErrorNote className="text-qn-text" message={probe.error} onClose={() => setProbe({ busy: false })} />
        )}
      </div>
      {confirmRestart && (
        <Modal
          title={t('强制重启 {agent}', { agent: info.label })}
          description={t('将结束「{target}」上 {agent} 的运行中对话和后台任务，并保留已保存的对话历史。', {
            target: targetName, agent: info.label,
          })}
          width="max-w-md"
          onClose={restart.busy ? undefined : () => setConfirmRestart(false)}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            restartButton.current?.focus()
          }}
          footer={<div className="flex justify-end gap-2">
            <button autoFocus type="button" className="qn-button-subtle" disabled={restart.busy}
              onClick={() => setConfirmRestart(false)}>{t('取消')}</button>
            <button
              type="button"
              className="qn-button bg-qn-danger-button text-qn-danger-button-text enabled:hover:bg-qn-danger-button-active enabled:active:bg-qn-danger-button-active"
              disabled={!canRestart || restart.busy}
              onClick={() => void restartAgent()}
            >
              {restart.busy ? t('正在重启…') : t('强制重启')}
            </button>
          </div>}
        >
          {restart.error && (
            <p role="alert" className="flex items-start gap-1.5 text-qn-text">
              <CircleAlert size={15} className="mt-0.5 shrink-0 text-qn-danger" aria-hidden />
              {restart.error}
            </p>
          )}
        </Modal>
      )}
    </details>
  )
}

export function AgentSection({ visible, searching }: { visible: (itemId: string) => boolean; searching: boolean }) {
  const settings = useSettings((state) => state.settings)
  const settingsLoaded = useSettings((state) => state.loaded)
  const update = useSettings((state) => state.update)
  const targets = useTargets((state) => state.targets)
  const states = useTargets((state) => state.states)
  const loaded = useTargets((state) => state.loaded)
  const load = useTargets((state) => state.load)
  const showAgents = visible('agents')
  const showDefault = visible('defaultAgent')
  const showPresets = visible('agentPresets')
  const defaultTitle = t('新对话默认 Agent')

  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  const patchAgent = (targetId: string, agent: SettingsAgentKind, prefs: Partial<AgentPrefs>): void => {
    const entry = { [agent]: prefs } as Partial<Record<SettingsAgentKind, Partial<AgentPrefs>>>
    void update({ agents: { [targetId]: entry } })
  }

  return (
    <div className="@container space-y-3">
      {showAgents && (
        <details className="qn-details group/help rounded-xl bg-qn-card">
          <summary className={disclosureClass}>
            <ChevronRight size={14} className="text-qn-muted transition-transform group-open/help:rotate-90" aria-hidden />
            <span className="text-qn-text">{t('登录说明（不检测凭据）')}</span>
          </summary>
          <div className="border-t border-qn-card-divider px-3 py-2.5 text-ui-sm leading-5 text-qn-muted">
            <ul className="space-y-1.5">
              {SETTINGS_AGENT_INFO.map((info) => (
                <li key={info.id}>
                  <span className="text-qn-text">{t('{label}：', { label: info.label })}</span>
                  {info.loginPrefix}{' '}
                  <code className="rounded-md bg-qn-fg/[0.06] px-1 py-0.5 font-mono text-ui-sm">
                    {info.loginCommand}
                  </code>{' '}
                  {info.loginSuffix}
                  {info.notes.map((note) => (
                    <span key={note} className="block pl-4">· {note}</span>
                  ))}
                </li>
              ))}
            </ul>
            <p className="mt-2">
              {t('检测只运行可执行文件的 --version，不会开启对话、不会消耗额度、不会读取登录凭据。')}
            </p>
          </div>
        </details>
      )}

      {(showAgents || showDefault || showPresets) && (
        <div className="space-y-3">
          {targets.map((target) => {
            const state = states[target.id]?.state ?? 'idle'
            const connected = state === 'ready'
            const name = targetDisplayName(target)
            const address = targetAddress(target)
            const TargetIcon = target.kind === 'local' ? Monitor : Server
            return (
              <details key={target.id} className="qn-details group/target rounded-xl bg-qn-card"
                open={searching || target.kind === 'local'}>
                <summary className={disclosureClass}>
                  <ChevronRight size={14} className="shrink-0 text-qn-muted transition-transform group-open/target:rotate-90" aria-hidden />
                  <TargetIcon size={15} className="shrink-0 text-qn-muted" aria-hidden />
                  <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                    <span className="min-w-0 truncate font-medium text-qn-text">{name}</span>
                    {address && <span className="min-w-0 truncate text-ui-sm text-qn-muted">{address}</span>}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-ui-xs text-qn-muted">
                    <StatusDot className={targetDotClass[state]} />{targetStateLabel[state]}
                  </span>
                </summary>
                <div className="space-y-2 border-t border-qn-card-divider px-3 pb-3">
                  {showDefault && (
                    <SettingRow title={defaultTitle}>
                      <Select
                        aria-label={t('{target}的新对话默认 Agent', { target: name })}
                        disabled={!settingsLoaded}
                        value={settings.defaultAgents[target.id] ?? 'auto'}
                        options={DEFAULT_AGENT_OPTIONS.map((option) => ({
                          ...option,
                          disabled: option.value !== 'auto' && !agentPrefs(settings, target.id, option.value).enabled,
                        }))}
                        onValueChange={(value) => {
                          if (value === 'auto' || isSettingsAgent(value)) {
                            void update({ defaultAgents: { [target.id]: value === 'auto' ? null : value } })
                          }
                        }}
                      />
                    </SettingRow>
                  )}
                  {showPresets && <AgentPresetsSection targetId={target.id} />}
                  {showAgents && (
                    <div className="space-y-2">
                      {SETTINGS_AGENT_INFO.map((info) => (
                        <AgentRow
                          key={`${target.id}:${info.id}`}
                          targetId={target.id}
                          targetName={name}
                          info={info}
                          prefs={agentPrefs(settings, target.id, info.id)}
                          connected={connected}
                          restartAllowed={target.kind !== 'direct'}
                          settingsLoaded={settingsLoaded}
                          expanded={searching}
                          onPatch={(prefs) => patchAgent(target.id, info.id, prefs)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </details>
            )
          })}
          {targets.length === 0 && (
            <p className="text-ui-sm text-qn-muted">{t('正在读取目标列表…')}</p>
          )}
        </div>
      )}
    </div>
  )
}
