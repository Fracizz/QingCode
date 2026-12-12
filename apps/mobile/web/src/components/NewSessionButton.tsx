import { agentAuthStatusLabel, newTerminalConversation, piModelProvider, sessionAccessOptions, t, translateMessage, type AgentPreset } from '@qn/codex-client'
import { ChevronRight, Plus, type LucideIcon } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { mobileChatEnabled, AGENTS, agentLabel, sessionKey } from '../agents'
import { defaultAgentFor, targetAgents, useApp } from '../store'
import type { AgentKind, Project } from '../types'
import { launchTerminal, newConversationRoute } from '../terminalLaunch'
import { workspaceProject } from '../workspace'
import { SearchField } from './SearchField'
import { Button, Dialog, Loading, Note } from './ui'

export function NewSessionButton({ project, projects, iconOnly, icon: Icon = Plus, primary, className, onCreated }: {
  project?: Project
  projects?: readonly Project[]
  iconOnly?: boolean
  /** 图标按钮可换成更贴合场景的图形，如对话页顶栏用气泡加号。 */
  icon?: LucideIcon
  primary?: boolean
  className?: string
  onCreated?: () => void
}) {
  const [openFor, setOpenFor] = useState<string | null>(null)
  const [chosen, setChosen] = useState<Project>()
  const activeId = useApp((s) => s.activeId)
  const connected = useApp((s) => s.eventsConnected)
  const selected = project ?? chosen
  const label = project ? t('在 {name} 新建对话', { name: project.name }) : t('新建对话')

  return (
    <>
      <Button variant={primary ? 'primary' : 'ghost'} className={className} disabled={!activeId || (!project && !projects?.length)}
        aria-label={label} title={label} aria-haspopup="dialog" onClick={() => {
          setChosen(projects?.length === 1 ? projects[0] : undefined)
          setOpenFor(activeId)
          if (connected) void useApp.getState().loadAgentSettings('reuse')
        }}>
        <Icon size={iconOnly ? 19 : 17} strokeWidth={1.75} aria-hidden />{!iconOnly && t('新建对话')}
      </Button>
      {openFor && openFor === activeId && (selected ? (
        <AgentPicker key={selected.id} project={selected} onClose={() => setOpenFor(null)}
          onBack={!project && (projects?.length ?? 0) > 1 ? () => setChosen(undefined) : undefined}
          onCreated={() => { setOpenFor(null); onCreated?.() }} />
      ) : (
        <Dialog title={t('选择对话项目')} onClose={() => setOpenFor(null)}>
          <ProjectChoices projects={projects ?? []} onPick={setChosen} />
        </Dialog>
      ))}
    </>
  )
}

function ProjectChoices({ projects, onPick }: { projects: readonly Project[]; onPick: (project: Project) => void }) {
  const targets = useApp((s) => s.targets)
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const shown = projects.filter((project) => [project.name, project.path, targets.find((target) => target.id === project.targetId)?.name]
    .some((text) => text?.toLowerCase().includes(needle)))
  return (
    <>
      <SearchField className="mb-2" label={t('搜索项目')} query={query} onChange={setQuery} />
      <div className="qn-list-group">
        {shown.map((project) => (
          <button key={project.id} type="button" className="qn-row qn-list-row w-full text-left" onClick={() => onPick(project)}>
            <span className="qn-row-copy">
              <span className="qn-list-primary qn-clamp-2">{project.name}</span>
              <span className="qn-subtitle block">{[targets.find((target) => target.id === project.targetId)?.name, project.path].filter(Boolean).join(' · ')}</span>
            </span>
            <ChevronRight size={16} className="shrink-0 text-qn-dim" aria-hidden />
          </button>
        ))}
      </div>
      {shown.length === 0 && <p className="py-3 text-sm text-qn-muted">{t('没有匹配的项目。')}</p>}
    </>
  )
}

function AgentPicker({ project, onClose, onBack, onCreated }: {
  project: Project
  onClose: () => void
  onBack?: () => void
  onCreated: () => void
}) {
  const targetId = project.targetId
  const settings = useApp((s) => s.agentSettings)
  const sessions = useApp((s) => s.sessions)
  const connected = useApp((s) => s.eventsConnected)
  const connectionWarning = useApp((s) => s.eventsError)
  const target = useApp((s) => s.targets.find((item) => item.id === targetId))
  const targetState = useApp((s) => s.targetStates[targetId]?.state)
  const targetError = useApp((s) => s.targetErrors[targetId])
  const requestConnect = useApp((s) => s.requestConnect)
  const auth = useApp((s) => s.agentAuth[targetId])
  const detectAgentAuth = useApp((s) => s.detectAgentAuth)
  const piProvider = useApp((s) => piModelProvider(s.models[sessionKey(targetId, 'pi')]?.models.find((model) => model.isDefault)?.model))
  const [creating, setCreating] = useState(false)
  const [pendingPreset, setPendingPreset] = useState<AgentPreset>()
  const [error, setError] = useState<string>()
  const creation = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => creation.current?.abort(), [])
  const agents = !connected && !settings ? AGENTS : targetAgents({ agentSettings: settings }, targetId)
  const preferred = defaultAgentFor({ agentSettings: settings, sessions }, targetId)
  const connecting = targetState === 'connecting' || targetState === 'deploying'
  const needsTarget = targetState === 'idle' || targetState === 'error'
  const canReadAuth = connected && targetState === 'ready'
  const authNeedsCheck = !!auth?.failed.length || agents.some((agent) => {
    const status = auth?.readings[agent]?.status
    return status === 'required' || status === 'providerRequired'
  })
  const authConfig = JSON.stringify(agents.map(agent => [agent, settings?.agents[targetId]?.[agent]?.runtimeId]))
  const hasAuth = !!auth
  useEffect(() => {
    if (canReadAuth) void useApp.getState().loadLastAgentAuth(targetId)
  }, [targetId, canReadAuth, piProvider, authConfig, hasAuth])
  const presets = settings?.agentPresets?.[targetId] ?? []
  const warning = pendingPreset && sessionAccessOptions(pendingPreset.agent).find((option) => option.mode === pendingPreset.accessMode)?.warning

  // 离线时只能建本机对话草稿；只在终端运行的 Agent（如 Claude）此时不可新建。
  const route = (agent: AgentKind) => connected ? newConversationRoute(settings, targetId, agent)
    : mobileChatEnabled(settings, targetId, agent) ? 'chat' as const : 'unavailable' as const

  async function create(agent: AgentKind, preset?: AgentPreset) {
    const app = useApp.getState()
    if (creation.current || !app.activeId) return
    // 电脑把该目标该 Agent 设为终端时改在项目终端里启动官方 CLI；预设只作用于对话。
    if (!preset && !mobileChatEnabled(settings, targetId, agent) && route(agent) !== 'terminal') return
    if (!preset && connected && newConversationRoute(settings, targetId, agent) === 'terminal') {
      launchTerminal(app.activeId, project, newTerminalConversation(agent, settings?.agents[targetId]?.[agent]?.terminalView))
      onCreated()
      return
    }
    const controller = new AbortController()
    creation.current = controller
    setCreating(true)
    setError(undefined)
    try {
      const workspace = workspaceProject(project, app.activeId)
      const created = await app.openLocalDraft(agent, workspace, preset, controller.signal)
      if (controller.signal.aborted) return
      if (created) onCreated()
      else setError(useApp.getState().error ?? t('无法新建对话，请重试。'))
    } finally {
      creation.current = null
      if (!controller.signal.aborted) setCreating(false)
    }
  }

  if (pendingPreset && warning) return (
    <Dialog title={t('应用预设 {name}？', { name: pendingPreset.name })} onClose={() => setPendingPreset(undefined)}>
      <p className="text-sm text-qn-text">{warning}</p>
      <p className="mt-1 text-sm text-qn-muted">{t('仅应用于当前对话。')}</p>
      <div className="mt-3 flex justify-end gap-2">
        <Button onClick={() => setPendingPreset(undefined)}>{t('取消')}</Button>
        <Button variant="primary" onClick={() => {
          setPendingPreset(undefined)
          void create(pendingPreset.agent, pendingPreset)
        }}>{t('启用')}</Button>
      </div>
    </Dialog>
  )

  return (
    <Dialog title={t('新建对话')} onClose={() => { creation.current?.abort(); onClose() }}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <p className="min-w-0 break-words text-sm text-qn-muted">{[target?.name, project.name].filter(Boolean).join(' · ')}</p>
        {onBack && <Button variant="ghost" className="shrink-0" onClick={() => { creation.current?.abort(); onBack() }}>{t('更换项目')}</Button>}
      </div>
      {!connected && <Note message={connectionWarning ?? t('新对话将在本机保存')} tone="warn" />}
      {connected && connecting && <Loading text={t('正在连接项目目标…')} />}
      {targetError && needsTarget && <Note message={targetError} tone="error" />}
      {error && <Note message={error} tone="error" />}
      {connected && target && !connecting && (needsTarget || (error && targetState !== 'ready')) && (
        <Button className="my-2 w-full" onClick={() => { setError(undefined); requestConnect(targetId) }}>{t('连接目标')}</Button>
      )}
      {creating && <Loading text={t('正在新建对话…')} />}
      {agents.length === 0 && <Note message={t('请在电脑端为这个目标启用至少一个 Agent。')} />}
      <div className="qn-list-group">
        {agents.map((agent) => {
          const reason = sessions[sessionKey(targetId, agent)]?.openError
          const provider = agent === 'pi' ? piProvider ?? auth?.readings.pi?.provider : undefined
          const reading = auth?.readings[agent]
          return (
            <button key={agent} type="button" className="qn-row qn-list-row w-full text-left"
              disabled={creating || route(agent) === 'unavailable'} onClick={() => void create(agent)}>
              <span className="qn-row-copy">
                <span className="qn-list-primary">{agentLabel(agent)} {agent === preferred && <span className="text-xs text-qn-muted">{t('默认')}</span>}</span>
                {reason && <span className="qn-subtitle block">{translateMessage(reason)}</span>}
                {reading && reading.provider === provider && (
                  <span className="qn-subtitle block">{provider ? `${provider} · ` : ''}{(!canReadAuth || auth?.failed.includes(agent)) && reading.status !== 'unknown'
                    ? t('上次检测：{status}', { status: agentAuthStatusLabel(reading.status) }) : agentAuthStatusLabel(reading.status)}</span>
                )}
                {agent === 'pi' && !reason && <span className="qn-subtitle block">{t('工具直接执行')}</span>}
                {connected && newConversationRoute(settings, targetId, agent) === 'terminal' && <span className="qn-subtitle block">{t('在终端中打开')}</span>}
                {connected && newConversationRoute(settings, targetId, agent) === 'fallback' && (
                  <span className="qn-subtitle block">{t('电脑未开启手机终端，将以对话打开')}</span>
                )}
                {route(agent) === 'unavailable' && (
                  <span className="qn-subtitle block">{t('只在终端中运行，需连接电脑并开启手机终端')}</span>
                )}
              </span>
              <ChevronRight size={16} className="shrink-0 text-qn-dim" aria-hidden />
            </button>
          )
        })}
      </div>
      {canReadAuth && authNeedsCheck ? (
        // 提示紧贴上方列表会粘成一块，需要和列表留出间距
        <div className="mt-3"><Note message={t('可点「重新检测」确认当前认证状态。')} tone="warn" /></div>
      ) : null}
      {agents.length > 0 && <div className="mt-2 flex justify-end">
        <Button variant="ghost" disabled={!canReadAuth || creating || auth?.checking}
          onClick={() => void detectAgentAuth(targetId, piProvider ?? auth?.readings.pi?.provider)}>
          {auth?.checking ? t('正在检测认证状态…') : t('重新检测')}
        </Button>
      </div>}
      {presets.length > 0 && <div className="mt-3">
        <h3 className="mb-1 text-sm text-qn-muted">{t('对话预设')}</h3>
        <div className="qn-list-group">
          {presets.map((preset) => {
            const locked = preset.accessMode !== 'default' && project.trusted !== true
            const unavailable = !agents.includes(preset.agent) || !mobileChatEnabled(settings, targetId, preset.agent)
            return <button key={preset.id} type="button" className="qn-row qn-list-row w-full text-left"
              disabled={locked || unavailable || creating} onClick={() => {
                if (sessionAccessOptions(preset.agent).find((option) => option.mode === preset.accessMode)?.warning) setPendingPreset(preset)
                else void create(preset.agent, preset)
              }}>
              <span className="qn-row-copy">
                <span className="qn-list-primary">{preset.name}</span>
                <span className="qn-subtitle block">{locked ? t('请先信任项目再应用此预设') : [agentLabel(preset.agent), preset.model, preset.effort,
                  sessionAccessOptions(preset.agent).find((option) => option.mode === preset.accessMode)?.label].filter(Boolean).join(' · ')}</span>
              </span>
              <ChevronRight size={16} className="shrink-0 text-qn-dim" aria-hidden />
            </button>
          })}
        </div>
      </div>}
    </Dialog>
  )
}
