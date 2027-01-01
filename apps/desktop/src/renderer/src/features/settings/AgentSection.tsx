import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronRight, CircleAlert, Copy, Download, Monitor, Server } from 'lucide-react'
import { AGENT_CAPABILITIES, type AgentInstallResult, type AgentInstallSource, type AgentUpdateInfo, type AgentUpdatesParams, type ServerParams, type ServerResult, type WorkspaceMethods } from '@qn/protocol'
import { agentAuthStatusLabel, agentCapabilityGuidance, isTargetDisabled, piModelProvider, preferredTerminalView, t, translateMessage, type AgentAuthStatus } from '@qn/codex-client'
import type {
  AgentPrefs,
  SettingsAgentKind,
  Target,
  TargetState,
} from '../../../../shared/backendApi'
import { configuredAgentOpen } from '../../../../shared/agentOpenConfig'
import { AgentIcon } from '../../components/AgentIcon'
import { CodexAccountChange } from '../../components/CodexAccountChange'
import { RefreshIcon } from '../../components/LoadingIcon'
import { Select } from '../../components/primitives'
import { StatusDot } from '../../components/StatusDot'
import { ErrorNote, Modal } from '../../components/ui'
import { useTargets } from '../../store/targets'
import { useModels } from '../../store/models'
import { sessionKey } from '../../lib/agents'
import { BackendCallError, call } from '../../lib/backend'
import { queryAgentAuth } from '../../lib/agentAuth'
import { copyText } from '../../lib/clipboard'
import { friendlyError } from '../../lib/errors'
import { isTargetBusy, targetDotClass, targetStateLabel } from '../../lib/targetStatus'
import { WebLink } from '../files/LinkMenu'
import { serverCall } from '../workspace/serverCall'
import {
  AGENT_INSTALL_SOURCE_OPTIONS,
  DEFAULT_AGENT_OPTIONS,
  SETTINGS_AGENT_INFO,
  agentPrefs,
  isSettingsAgent,
  settingText,
  type SettingsAgentInfo,
} from './settingsModel'
import { useSettings } from './settingsStore'
import { AgentPresetsSection } from './AgentPresetsSection'
import { targetDisplayName } from '../../components/targetName'
import { DeferredInput, FieldLabel, Segmented, SettingRow, SwitchField, TargetPicker, useSettingsTarget } from './fields'
import { DefaultPermissionsSetting } from './DefaultPermissionsSetting'
import { AgentInstallDialog } from './AgentInstallDialog'
import { agentUpdatesParams, installedPathToSave, needsNpmInstall, runKey, UPDATE_CHECK_ON_OPEN_MS, useAgentCliUpdates } from '../updates/agentCliUpdates'
import { AgentUpdateConfirmDialog, AgentUpdateFailedDialog } from '../updates/AgentUpdateDialog'
import { LoadingIcon } from '../../components/LoadingIcon'

type ProbeResult = WorkspaceMethods['agent.probe']['result']
type ProbeState = { busy: boolean; result?: ProbeResult; error?: string }

const disclosureClass = 'group/disclosure flex min-h-10 list-none cursor-default items-center gap-2 rounded-lg px-3 py-2 text-ui focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-qn-outline-hover [&::-webkit-details-marker]:hidden'
const disclosureChevronClass = 'shrink-0 text-qn-muted transition-transform group-hover/disclosure:text-qn-text'

function targetAddress(target: Target): string | undefined {
  if (target.kind === 'local') return undefined
  const host = target.host.includes(':') && !target.host.startsWith('[') ? `[${target.host}]` : target.host
  const address = `${host}:${target.port}`
  return target.kind === 'ssh' ? `${target.username}@${address}` : address
}

/** 只陈述目标服务确认过的结果。旧服务不返回 PID，沿用原提示。 */
function restartSummary({ stoppedPids, pid }: ServerResult<'agent.restart'>): string {
  if (!stoppedPids) return t('已重启')
  const old = stoppedPids.join(', ')
  if (pid === undefined) return old ? t('已结束旧进程（PID {old}），下次使用时启动', { old }) : t('原本未运行，下次使用时启动')
  return old ? t('已重启（PID {old} → {pid}）', { old, pid }) : t('原本未运行，已启动（PID {pid}）', { pid })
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
  autoProbe,
  installSource,
  onInstallSourceChange,
  onPatch,
  update,
  updateParams,
  onUpdated,
}: {
  targetId: string
  targetName: string
  info: SettingsAgentInfo
  /** 目标机上该 Agent CLI 的新版本信息 */
  update?: AgentUpdateInfo
  /** 升级时沿用的检测参数（程序路径与安装源） */
  updateParams?: AgentUpdatesParams
  /** 升级完成后重新读取版本信息 */
  onUpdated?: () => void
  prefs: AgentPrefs
  connected: boolean
  restartAllowed: boolean
  settingsLoaded: boolean
  expanded: boolean
  /** 目标已连接且不在搜索中时自动检测一次，折叠行才能显示版本和安装状态。 */
  autoProbe: boolean
  installSource: AgentInstallSource
  onInstallSourceChange: (source: AgentInstallSource) => void
  onPatch: (prefs: Partial<AgentPrefs>) => void
}) {
  const [pathDraft, setPathDraft] = useState(prefs.path ?? '')
  const [configDraft, setConfigDraft] = useState(prefs.configDir ?? '')
  const [piProvider, setPiProvider] = useState('')
  const defaultPiProvider = useModels((state) => info.id === 'pi'
    ? piModelProvider(state.lists[sessionKey(targetId, 'pi')]?.models.find((model) => model.isDefault)?.model) : undefined)
  const provider = piProvider.trim() || defaultPiProvider
  const [probe, setProbe] = useState<ProbeState>({ busy: false })
  const connection = useTargets((state) => state.states[targetId])
  const [auth, setAuth] = useState<{ key: string; connection: typeof connection; status: AgentAuthStatus }>()
  const [checkingAuth, setCheckingAuth] = useState(false)
  const [accountRevision, setAccountRevision] = useState(0)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [restart, setRestart] = useState<{ busy?: boolean; done?: string; error?: string }>({})
  const restartButton = useRef<HTMLButtonElement>(null)
  const installButton = useRef<HTMLButtonElement>(null)
  /** An object means updating a CLI with an unknown install method; it keeps the versions shown when opened. */
  const [installOpen, setInstallOpen] = useState<boolean | { installed?: string; latest?: string }>(false)
  const [installed, setInstalled] = useState(false)
  const [updateDialog, setUpdateDialog] = useState<'confirm' | 'failed' | null>(null)
  const updateRun = useAgentCliUpdates((state) => state.runs[runKey(targetId, info.id)])
  const [open, setOpen] = useState(expanded)
  const notInstalled = !probe.busy && probe.result?.found === false
  const canRestart = connected && restartAllowed && settingsLoaded
  const authKey = JSON.stringify([pathDraft.trim(), configDraft.trim(), provider])

  useEffect(() => setPathDraft(prefs.path ?? ''), [prefs.path])
  useEffect(() => setConfigDraft(prefs.configDir ?? ''), [prefs.configDir])
  useEffect(() => {
    if (autoProbe && connected && !probe.busy && !probe.result && !probe.error) void detect()
    // 只在可检测条件变化时触发；结果或错误留在本地，避免重复运行 --version。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoProbe, connected])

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

  const detectAuth = async () => {
    if (AGENT_CAPABILITIES[info.id].accountSync) setAccountRevision((value) => value + 1)
    setCheckingAuth(true)
    try {
      const status = await queryAgentAuth(targetId, info.id, { path: pathDraft, configDir: configDraft }, provider, true)
      setAuth({ key: authKey, connection, status })
    } finally {
      setCheckingAuth(false)
    }
  }

  const handleInstalled = (result: AgentInstallResult) => {
    setInstallOpen(false)
    // An update keeps the existing sign-in, so the sign-in reminder only follows a first install.
    setInstalled(installOpen === true)
    onUpdated?.()
    setProbe({ busy: false, result: { found: true, path: result.path, ...(result.version ? { version: result.version } : {}) } })
    // 自动解析不到，或原来填的路径无效时，保存刚装好的可执行文件路径。
    const path = installedPathToSave(result, pathDraft)
    if (path) {
      setPathDraft(path)
      onPatch({ path })
    }
  }

  const restartAgent = async () => {
    const params: ServerParams<'agent.restart'> = {
      ...configuredAgentOpen(info.id, { ...prefs, path: pathDraft, configDir: configDraft }),
      agent: info.id,
    }
    setRestart({ busy: true })
    try {
      const result = await call('server.req', { targetId, method: 'agent.restart', params }) as ServerResult<'agent.restart'>
      setRestart({ done: restartSummary(result) })
      if (AGENT_CAPABILITIES[info.id].accountSync) setAccountRevision((value) => value + 1)
      setProbe({ busy: false })
      setAuth(undefined)
      setConfirmRestart(false)
    } catch (error) {
      setRestart({ error: error instanceof BackendCallError && error.code === 'method'
        ? t('请升级目标服务后再重启 Agent')
        : friendlyError(error, t('重启 Agent 失败')) })
    }
  }

  return (
    <details
      className="qn-details group/agent rounded-lg bg-qn-inset"
      open={expanded}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return
        setOpen(event.currentTarget.open)
        // 只在用户手动展开时自动检测；搜索会展开全部行，避免并发运行大量 --version。
        if (event.currentTarget.open && !expanded && connected && !probe.busy && !probe.result && !probe.error) void detect()
      }}
    >
      <summary className={disclosureClass}>
        <ChevronRight size={14} className={`${disclosureChevronClass} group-open/agent:rotate-90`} aria-hidden />
        <AgentIcon agent={info.id} size={16} />
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="shrink-0 font-medium text-qn-text">{info.label}</span>
          {!probe.busy && probe.result?.found && probe.result.version && (
            <span className="min-w-0 truncate text-ui-sm text-qn-muted">{probe.result.version}</span>
          )}
          {update?.updateAvailable && update.latest && (
            <span className="shrink-0 rounded bg-qn-active px-1.5 text-ui-xs text-qn-text">{t('可升级到 {version}', { version: update.latest })}</span>
          )}
        </span>
        {notInstalled && restartAllowed && connected && !open && (
          <button
            ref={installButton}
            type="button"
            className="qn-button-subtle qn-button-xs flex shrink-0 items-center gap-1.5"
            disabled={restart.busy}
            onClick={(event) => {
              // 按钮在 summary 里，阻止默认行为以免同时展开行。
              event.preventDefault()
              event.stopPropagation()
              setInstallOpen(true)
            }}
          >
            <Download size={12} aria-hidden />
            {t('安装')}
          </button>
        )}
        {/* 未安装时启停状态没有意义，只显示一个状态，样式与目标状态一致。 */}
        <span className="flex shrink-0 items-center gap-1.5 text-ui-xs text-qn-muted">
          <StatusDot className={targetDotClass[!notInstalled && prefs.enabled ? 'ready' : 'idle']} />
          {notInstalled ? t('未安装') : prefs.enabled ? t('已启用') : t('已停用')}
        </span>
      </summary>
      <div className="space-y-3 border-t border-qn-card-divider p-3">
        <SwitchField label={t('在新建对话里显示')} checked={prefs.enabled} onChange={(value) => onPatch({ enabled: value })} />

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
          <div>
            <FieldLabel>{t('Pi 提供方 ID')}</FieldLabel>
            <DeferredInput ariaLabel={t('Pi 提供方 ID')} value={piProvider} placeholder={defaultPiProvider ?? 'openai'} onCommit={setPiProvider} />
          </div>
        )}
        {info.configEnv && (
          <p className="text-ui-sm leading-5 text-qn-muted">
            {t('只保存 {name} 路径字符串，不读取其中内容，也不提供自动切换 / 轮换。', { name: info.configEnv })}
          </p>
        )}
        {info.id === 'codex' && (
          <>
            <SwitchField label={t('启用 Codex 提示词建议（实验性）')} checked={prefs.promptSuggestions === true}
              disabled={!restartAllowed || !settingsLoaded} onChange={(value) => onPatch({ promptSuggestions: value })} />
            <SwitchField label={t('启用 Codex 后台任务（实验性，重启后生效）')} checked={prefs.backgroundTasks !== false}
              disabled={!restartAllowed || !settingsLoaded} onChange={(value) => onPatch({ backgroundTasks: value })} />
          </>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="qn-button-subtle qn-button-sm flex items-center gap-1.5"
            disabled={!connected || probe.busy || checkingAuth || restart.busy}
            onClick={() => void detect()}
          >
            <RefreshIcon size={14} loading={probe.busy} />
            {t('检测安装')}
          </button>
          <button
            type="button"
            className="qn-button-subtle qn-button-sm flex items-center gap-1.5"
            disabled={!connected || probe.busy || checkingAuth || restart.busy}
            onClick={() => void detectAuth()}
          >
            <RefreshIcon size={14} loading={checkingAuth} />
            {t('检测认证')}
          </button>
          {notInstalled && restartAllowed && connected && open && (
            <button
              ref={installButton}
              type="button"
              className="qn-button qn-button-sm flex items-center gap-1.5"
              disabled={restart.busy}
              onClick={() => setInstallOpen(true)}
            >
              <Download size={14} aria-hidden />
              {t('安装')}
            </button>
          )}
          {restart.done && (
            <span role="status" className="inline-flex items-center gap-1.5 text-ui-sm text-qn-muted">
              <Check size={14} className="text-qn-ok" aria-hidden />{restart.done}
            </span>
          )}
          {probe.busy && <span role="status" className="text-ui-sm text-qn-muted">{t('正在检测 Agent…')}</span>}
          {!restartAllowed && connected && (
            <span className="text-ui-sm text-qn-muted">
              {notInstalled ? t('请通过本机或 SSH 连接安装 Agent') : t('请通过本机或 SSH 连接重启 Agent')}
            </span>
          )}
          {/* 强制重启会结束运行中的对话，与检测类操作拉开距离并用危险色提示。 */}
          <button
            ref={restartButton}
            type="button"
            className="qn-button-subtle qn-button-sm ml-auto flex items-center gap-1.5 text-qn-danger"
            disabled={!canRestart || probe.busy || checkingAuth || restart.busy}
            onClick={() => { setRestart({}); setConfirmRestart(true) }}
          >
            {t('强制重启')}
          </button>
        </div>
        {open && !expanded && AGENT_CAPABILITIES[info.id].accountSync && connected && restartAllowed &&
          <CodexAccountChange targetId={targetId} revision={accountRevision} />}
        <div role="status" className="empty:hidden">
          {!probe.busy && probe.result?.found && (
            <span className="flex items-start gap-1.5 break-all text-ui-sm text-qn-muted">
              <Check size={14} className="mt-0.5 shrink-0 text-qn-ok" aria-hidden />
              {t('已找到 · {version} · {path}', { version: probe.result.version || t('未返回版本号'), path: probe.result.path ?? '' })}
            </span>
          )}
          {!probe.busy && connected && (updateRun?.state === 'running' || updateRun?.state === 'queued') && (
            <span className="mt-1 flex items-center gap-1.5 text-ui-sm text-qn-muted">
              {updateRun.state === 'queued' ? t('已排队，等待同一目标的其他升级完成') : t('正在升级…')}<LoadingIcon size={12} />
            </span>
          )}
          {!probe.busy && connected && updateRun?.state === 'failed' && (
            <span className="mt-1 flex flex-wrap items-center gap-2 text-ui-sm text-qn-muted">
              <CircleAlert size={14} className="shrink-0 text-qn-danger" aria-hidden />{updateRun.message}
              <button type="button" className="qn-button-subtle qn-button-xs" onClick={() => setUpdateDialog('failed')}>{t('查看详情')}</button>
            </span>
          )}
          {!probe.busy && connected && !updateRun && update?.updateAvailable && update.latest && (
            <span className="mt-1 flex flex-wrap items-center gap-2 text-ui-sm text-qn-muted">
              {t('有新版本 {latest}（当前 {installed}）', { latest: update.latest, installed: update.installed ?? '' })}
              {update.runnable && restartAllowed && updateParams ? (
                <button type="button" className="qn-button-subtle qn-button-xs" disabled={restart.busy}
                  onClick={() => setUpdateDialog('confirm')}>{t('升级')}</button>
              ) : (update.method === 'npm' || needsNpmInstall(update)) && restartAllowed ? (
                // 旧版目标服务没有 agent.update，npm 安装的仍可走一次性安装流程升级；
                // 无法识别安装方式的也走这一流程，另装一份官方 npm 版。
                <button type="button" className="qn-button-subtle qn-button-xs" disabled={restart.busy}
                  onClick={() => setInstallOpen(!needsNpmInstall(update) || { installed: update.installed, latest: update.latest })}>{t('升级')}</button>
              ) : update.command ? (
                <>
                  <code className="wrap-anywhere text-qn-text">{update.command}</code>
                  <button type="button" className="qn-button-subtle qn-button-xs flex items-center gap-1"
                    onClick={(event) => void copyText(update.command!, event.currentTarget)}>
                    <Copy size={12} aria-hidden />{t('复制命令')}
                  </button>
                </>
              ) : null}
            </span>
          )}
          {!checkingAuth && connected && auth && auth.connection === connection && auth.key === authKey && (
            <span className="mt-1 block text-ui-sm text-qn-muted">{provider ? `${provider} · ` : ''}{agentAuthStatusLabel(auth.status)}</span>
          )}
          {!probe.busy && installed && probe.result?.found && (
            <span className="mt-1 block text-ui-sm text-qn-muted">{t('安装完成，请按上方登录说明完成认证后再新建对话。')}</span>
          )}
          {!probe.busy && probe.result && !probe.result.found && (
            <span className="flex items-start gap-1.5 text-ui-sm text-qn-muted">
              <CircleAlert size={14} className="mt-0.5 shrink-0 text-qn-danger" aria-hidden />
              {t('未找到：{reason}', { reason: probe.result.error != null ? translateMessage(probe.result.error) : t('未安装或路径不正确') })}
            </span>
          )}
          {notInstalled && info.missingHint && !pathDraft.trim() && (
            <span className="mt-1 block text-ui-sm text-qn-muted">{info.missingHint}</span>
          )}
          {!connected && (
            <span className="text-ui-sm text-qn-muted">{t('连接目标后可检测或重启 Agent')}</span>
          )}
        </div>
        {probe.error && (
          <ErrorNote className="text-qn-text" message={probe.error} onClose={() => setProbe({ busy: false })} />
        )}
        <details className="qn-details group/capabilities rounded-lg bg-qn-card">
          <summary className={disclosureClass}>
            <ChevronRight size={14} className={`${disclosureChevronClass} group-open/capabilities:rotate-90`} aria-hidden />
            <span className="text-ui-sm text-qn-text">{t('对话功能说明')}</span>
          </summary>
          <dl aria-label={t('{agent} 能力', { agent: info.label })} className="space-y-3 border-t border-qn-card-divider px-3 py-2.5 text-ui-sm leading-5">
            {agentCapabilityGuidance(info.id).map(({ label, detail, command, link }) => (
              <div key={label}>
                <dt className="font-medium text-qn-text">{label}</dt>
                <dd className="space-y-1 text-qn-muted">
                  <p>{detail}</p>
                  {command && <code className="block wrap-anywhere text-qn-text">{command}</code>}
                  {link && <WebLink className="text-qn-text underline" href={link.href}>{link.label}</WebLink>}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      </div>
      {updateDialog === 'confirm' && update && updateParams && (
        <AgentUpdateConfirmDialog agent={info.id} targetName={targetName} info={update}
          onConfirm={() => void useAgentCliUpdates.getState().run(targetId, info.id, updateParams, update.command ?? '')}
          onClose={() => setUpdateDialog(null)} />
      )}
      {updateDialog === 'failed' && updateRun?.state === 'failed' && (
        <AgentUpdateFailedDialog agent={info.id} targetName={targetName}
          command={updateRun.command} message={updateRun.message} output={updateRun.output}
          onClose={() => {
            useAgentCliUpdates.getState().dismiss(targetId, info.id)
            setUpdateDialog(null)
          }} />
      )}
      {installOpen && (
        <AgentInstallDialog
          targetId={targetId}
          targetName={targetName}
          info={info}
          source={installSource}
          onSourceChange={onInstallSourceChange}
          onInstalled={handleInstalled}
          onClose={() => setInstallOpen(false)}
          returnFocus={installButton}
          replacing={typeof installOpen === 'object' ? installOpen : undefined}
        />
      )}
      {confirmRestart && (
        <Modal
          title={t('强制重启 {agent}', { agent: info.label })}
          description={t('将结束「{target}」上 {agent} 的运行中对话和后台任务，并保留已保存的对话历史。', {
            target: targetName, agent: info.label,
          }) + (info.id === 'claude' ? t('Claude 会话内的定时唤醒和循环将丢失。') : '')}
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
              className="qn-button qn-button-danger"
              disabled={!canRestart || restart.busy}
              onClick={() => void restartAgent()}
            >
              {restart.busy ? t('正在重启…') : t('强制重启')}
            </button>
          </div>}
        >
          {restart.error && (
            <p role="alert" className="flex items-start gap-1.5 text-qn-text">
              <CircleAlert size={14} className="mt-0.5 shrink-0 text-qn-danger" aria-hidden />
              {restart.error}
            </p>
          )}
        </Modal>
      )}
    </details>
  )
}

type SectionSettings = ReturnType<typeof useSettings.getState>['settings']

/**
 * 目标上各 Agent CLI 的新版本信息，与底栏 CLI 更新入口共用缓存。daemon 每天最多联网查询一次，
 * 已安装版本每次检测都重新读取，升级后提示随即消失。
 */
function useAgentUpdates(target: Target, enabled: boolean, settings: SectionSettings) {
  const params = useMemo(() => agentUpdatesParams(target, settings), [target, settings])
  const paramsKey = JSON.stringify(params)
  const entry = useAgentCliUpdates((state) => state.byTarget[target.id])
  useEffect(() => {
    // 旧版 Server 没有该方法或查询失败时不提示，不影响其他设置。
    if (enabled) void useAgentCliUpdates.getState().check(target.id, params, UPDATE_CHECK_ON_OPEN_MS)
    // paramsKey 已涵盖 params 的内容。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.id, enabled, paramsKey])
  const result = entry?.key === paramsKey ? entry.result : null
  const byAgent = useMemo(() => Object.fromEntries((result?.agents ?? []).map((item) => [item.agent, item])) as
    Partial<Record<SettingsAgentKind, AgentUpdateInfo>>, [result])
  return { byAgent, params, refresh: () => void useAgentCliUpdates.getState().check(target.id, params, 0) }
}

function TargetCard({
  target,
  state,
  searching,
  showAgents,
  showDefault,
  showClaudeMode,
  showPresets,
  settings,
  settingsLoaded,
  installSource,
  onInstallSourceChange,
  onUpdateDefault,
  onPatchAgent,
}: {
  target: Target
  state: TargetState
  searching: boolean
  showAgents: boolean
  showDefault: boolean
  showClaudeMode: boolean
  showPresets: boolean
  settings: SectionSettings
  settingsLoaded: boolean
  installSource: AgentInstallSource
  onInstallSourceChange: (source: AgentInstallSource) => void
  onUpdateDefault: (value: SettingsAgentKind | null) => void
  onPatchAgent: (agent: SettingsAgentKind, prefs: Partial<AgentPrefs>) => void
}) {
  const connect = useTargets((store) => store.connect)
  const connected = state === 'ready'
  const name = targetDisplayName(target)
  const address = targetAddress(target)
  const TargetIcon = target.kind === 'local' ? Monitor : Server
  const chosen = settings.defaultAgents[target.id]
  const chosenInfo = chosen ? SETTINGS_AGENT_INFO.find((info) => info.id === chosen) : undefined
  const chosenDisabled = !!chosen && !agentPrefs(settings, target.id, chosen).enabled
  const disabled = isTargetDisabled(target)
  const canConnect = !disabled && !connected && !isTargetBusy(state)
  const updates = useAgentUpdates(target, connected && showAgents, settings)

  return (
    <section aria-label={name} className="space-y-2">
      <header className="flex min-h-9 items-center gap-2 border-b border-qn-card-divider pb-2">
        <TargetIcon size={14} className="shrink-0 text-qn-muted" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          <span className="min-w-0 truncate font-medium text-qn-text">{name}</span>
          {address && <span className="min-w-0 truncate text-ui-sm text-qn-muted">{address}</span>}
        </span>
        {canConnect && (
          <button type="button" className="qn-button-subtle qn-button-xs shrink-0" onClick={() => void connect(target.id)}>
            {t('连接')}
          </button>
        )}
        <span className="flex shrink-0 items-center gap-1.5 text-ui-xs text-qn-muted">
          <StatusDot className={targetDotClass[state]} />{disabled ? t('已禁用') : targetStateLabel[state]}
        </span>
      </header>
      <div className="empty:hidden">
        {showDefault && (
          <SettingRow
            title={t('新对话默认 Agent')}
            description={chosenDisabled && chosenInfo
              ? t('{agent} 已停用，新对话会自动选择其他已启用的 Agent。', { agent: chosenInfo.label })
              : undefined}
          >
            <Select
              aria-label={t('{target}的新对话默认 Agent', { target: name })}
              disabled={!settingsLoaded}
              value={chosen ?? 'auto'}
              options={DEFAULT_AGENT_OPTIONS.map((option) => ({
                ...option,
                disabled: option.value !== 'auto' && !agentPrefs(settings, target.id, option.value).enabled,
              }))}
              onValueChange={(value) => {
                if (value === 'auto' || isSettingsAgent(value)) onUpdateDefault(value === 'auto' ? null : value)
              }}
            />
          </SettingRow>
        )}
        {showClaudeMode && (
          <SettingRow {...settingText('terminalView')} controlClassName="sm:w-auto">
            <Segmented
              ariaLabel={settingText('terminalView').title}
              value={preferredTerminalView('claude', agentPrefs(settings, target.id, 'claude').terminalView)}
              options={[
                { value: 'terminal', label: t('终端'), disabled: !settingsLoaded },
                { value: 'chat', label: t('终端聊天'), disabled: !settingsLoaded },
                { value: 'sdk', label: 'SDK', disabled: !settingsLoaded || !AGENT_CAPABILITIES.claude.sdkChat },
              ]}
              onChange={(value) => onPatchAgent('claude', { terminalView: value === 'sdk' || value === 'chat' ? value : 'terminal' })}
            />
          </SettingRow>
        )}
        {showPresets && <AgentPresetsSection targetId={target.id} />}
      </div>
      {showAgents && (
        // 目标级设置与逐个 Agent 设置分组，用分隔线和小标题区分层级。
        <section aria-label={t('{target} 的 Agent', { target: name })}
          className={showDefault || showClaudeMode || showPresets ? 'border-t border-qn-card-divider pt-3' : 'pt-1'}>
          <h4 className="mb-2 text-ui-sm font-medium text-qn-muted">{t('Agent')}</h4>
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
                autoProbe={!searching}
                installSource={installSource}
                onInstallSourceChange={onInstallSourceChange}
                onPatch={(prefs) => onPatchAgent(info.id, prefs)}
                update={updates.byAgent[info.id]}
                updateParams={updates.params}
                onUpdated={updates.refresh}
              />
            ))}
          </div>
        </section>
      )}
    </section>
  )
}

export function AgentSection({ visible, searching, onCheckAgents }: {
  visible: (itemId: string) => boolean
  searching: boolean
  /** 打开首次使用引导的「准备 AI 助手」一步 */
  onCheckAgents?: () => void
}) {
  const settings = useSettings((state) => state.settings)
  const settingsLoaded = useSettings((state) => state.loaded)
  const update = useSettings((state) => state.update)
  const { targets, target, select } = useSettingsTarget()
  const state = useTargets((store) => (target ? store.states[target.id]?.state : undefined) ?? 'idle')
  const loaded = useTargets((store) => store.loaded)
  const load = useTargets((store) => store.load)
  const showAgents = visible('agents')
  const showDefault = visible('defaultAgent')
  const showClaudeMode = visible('terminalView') && !!AGENT_CAPABILITIES.claude.terminalChat
  const showPresets = visible('agentPresets')
  const installSource: AgentInstallSource = settings.general.agentInstallSource ?? 'official'
  const setInstallSource = (source: AgentInstallSource): void => {
    void update({ general: { agentInstallSource: source } })
  }

  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  return (
    <div className="@container space-y-3">
      {(visible('globalAccessModes') || visible('agentInstallSource')) && (
        <div>
          {visible('globalAccessModes') && <DefaultPermissionsSetting />}
          {visible('agentInstallSource') && (
            // 安装弹窗里也能切换安装源，这里设置的是默认值。
            <SettingRow {...settingText('agentInstallSource')}>
              <Segmented
                className="w-full"
                ariaLabel={settingText('agentInstallSource').title}
                value={installSource}
                options={AGENT_INSTALL_SOURCE_OPTIONS.map((option) => ({ ...option, disabled: !settingsLoaded }))}
                onChange={setInstallSource}
              />
            </SettingRow>
          )}
        </div>
      )}

      {showAgents && (
        <details className="qn-details group/help rounded-lg bg-qn-inset" open={searching}>
          <summary className={disclosureClass}>
            <ChevronRight size={14} className={`${disclosureChevronClass} group-open/help:rotate-90`} aria-hidden />
            <span className="text-qn-text">{t('登录说明')}</span>
          </summary>
          <div className="border-t border-qn-card-divider px-3 pb-2.5 text-ui-sm leading-5 text-qn-muted">
            <ul className="space-y-1.5 pt-2.5">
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
              {t('「检测安装」只查询版本，「检测认证」通过官方程序查询登录状态。切换 Codex 账号后，可在这里或用量详情中检查并重启空闲的 Codex。检测不会开启对话或读取登录凭据。')}
            </p>
            {onCheckAgents && (
              <button type="button" className="qn-button-subtle qn-button-sm mt-2.5" onClick={onCheckAgents}>
                {t('按引导检查 Agent')}
              </button>
            )}
          </div>
        </details>
      )}

      {(showAgents || showDefault || showClaudeMode || showPresets) && (
        <div className="space-y-3 pt-2">
          <TargetPicker targets={targets} value={target?.id} onChange={select} />
          {target ? (
            <TargetCard
              key={target.id}
              target={target}
              state={state}
              searching={searching}
              showAgents={showAgents}
              showDefault={showDefault}
              showClaudeMode={showClaudeMode}
              showPresets={showPresets}
              settings={settings}
              settingsLoaded={settingsLoaded}
              installSource={installSource}
              onInstallSourceChange={setInstallSource}
              onUpdateDefault={(value) => void update({ defaultAgents: { [target.id]: value } })}
              onPatchAgent={(agent, prefs) => {
                const entry = { [agent]: prefs } as Partial<Record<SettingsAgentKind, Partial<AgentPrefs>>>
                void update({ agents: { [target.id]: entry } })
              }}
            />
          ) : (
            <p className="text-ui-sm text-qn-muted">{t('正在读取目标列表…')}</p>
          )}
        </div>
      )}
    </div>
  )
}
