import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { isTargetDisabled, t } from '@qn/codex-client'
import type { FsRepoScan } from '@qn/protocol'
import { LOCAL_TARGET, type AgentKind, type DirectTarget, type Project, type SshTarget } from '../../shared/backendApi'
import { ChatPanel } from './components/ChatPanel'
import { CredentialDialog } from './components/CredentialDialog'
import { DirectoryPicker } from './components/DirectoryPicker'
import { ForceUpdateDialog } from './components/ForceUpdateDialog'
import { JoinRequestDialog } from './components/AccountJoin'
import { SshNodeInstallDialog } from './components/SshNodeInstallDialog'
import { HostKeyDialog } from './components/HostKeyDialog'
import { ImportProjectSourcesDialog } from './components/ImportProjectSourcesDialog'
import { LegacyDialog } from './components/LegacyImport'
import { Notice } from './components/Notice'
import { TooltipProvider, tooltipDelay } from './components/primitives'
import { EditMenu } from './components/EditMenu'
import { SharedTooltip } from './components/SharedTooltip'
import { CreateProjectDialog, type CreateProjectMode } from './components/shell/CreateProjectDialog'
import { FirstRunAgentsPane } from './components/shell/FirstRunAgentsPane'
import { FirstRunPane } from './components/shell/FirstRunPane'
import { Sidebar } from './components/shell/Sidebar'
import { TitleBar } from './components/shell/TitleBar'
import { TargetForm } from './components/TargetForm'
import { targetDisplayName } from './components/targetName'
import { TrustProjectDialog } from './components/TrustProjectDialog'
import { ImportProjectGroupDialog, type ProjectImportChoice } from './components/ImportProjectGroupDialog'
import { scanProjectRepos } from './lib/projectGroups'
import { ErrorNote, Modal, Spinner } from './components/ui'
import { ProjectFilesView, useWorkspaceScope, WorkspaceDock } from './components/shell/WorkspaceDock'
import { startThreadAttention } from './store/threadAttention'
import { trackVisibleResults } from './features/agentctl/visibleResults'
import { installAgentUiEvents } from './features/agentctl/agentUiEvents'
import { QuickOpen } from './features/explorer'
import { isSamePath } from './features/explorer/treeModel'
import { CommandPalette, defaultCommands, registerCommands, storeCommandDeps, toggleCommandPalette } from './features/palette'
import { closeSettings, openSettings, useSettings, useSettingsDialog } from './features/settings'
import { useScheduleSync } from './features/schedule/scheduleStore'
import { useTerminalPrewarm } from './features/terminal/terminalPrewarm'
import { useTerminalHibernate } from './features/terminal/terminalHibernate'
import { useKeepAwake } from './lib/keepAwake'
import { TerminalDock } from './features/terminal/TerminalDock'
import { currentTerminalScope, openDraft, useTerminalDock, useTerminalDockExpanded } from './features/terminal/dockState'
import { AppUpdateDialog } from './features/updates/AppUpdateDialog'
import { TerminalShortcutManagerHost } from './features/settings/TerminalShortcutManager'
import { useWorkspaceWatch } from './hooks/useWorkspaceWatch'
import { call, on } from './lib/backend'
import { friendlyError } from './lib/errors'
import { isTargetBusy } from './lib/targetStatus'
import { useDock } from './store/dock'
import { closeBrowserPreview, useBrowserPreview } from './store/browserPreview'
import { useBootSplash } from './hooks/useBootSplash'
import { currentSideChat, useCodex } from './store/codex'
import { readLastConversation, restoreLastConversation, trackLastConversation } from './store/lastConversation'
import { useLegacy } from './store/legacy'
import { isWebWorkbench } from './lib/webWorkbench'
import { useProjectSources } from './store/projectSources'
import { projectListOf, useProjects } from './store/projects'
import { useRateLimits } from './store/rateLimits'
import { needsSshPassword, useTargets, type ConnectCredentials } from './store/targets'
import { useUi } from './store/ui'

// Agent 经 qn 命令发来的提醒与打开文件请求（全局只装一次）。
installAgentUiEvents()
import { prefersTerminal, startConversation } from './features/terminal/agentConversation'
import { HandoffHost } from './features/handoff/HandoffDialog'

const ScheduleCenter = lazy(() => import('./features/schedule/ScheduleCenter').then(({ ScheduleCenter }) => ({ default: ScheduleCenter })))
const SettingsPage = lazy(() => import('./features/settings/SettingsPage').then(({ SettingsPage }) => ({ default: SettingsPage })))
const SideChat = lazy(() => import('./components/SideChat').then(({ SideChat }) => ({ default: SideChat })))
const FIRST_RUN_KEY = 'qn-first-run-complete'

function readFirstRunComplete(): boolean {
  try {
    return localStorage.getItem(FIRST_RUN_KEY) === '1'
  } catch {
    return false
  }
}

function WorkspaceSideChat({ visible, onConnect }: { visible: boolean; onConnect: (id: string) => void }) {
  const open = useCodex((state) => currentSideChat(state)?.open === true)
  const [visited, setVisited] = useState(false)
  useEffect(() => { if (open) setVisited(true) }, [open])
  // 首次打开时才加载，之后保留侧聊自己的面板宽度。
  if (!open && !visited) return null
  return <Suspense fallback={null}><SideChat visible={visible} onConnect={onConnect} /></Suspense>
}

/**
 * 外壳布局（docs/design/ui-shell.md，优先参考 Codex 桌面版）：
 * ┌ TitleBar：侧栏开关 + 对话 / 文件 + 终端 │ Agent 额度 │ 右侧面板 │ 系统窗口按钮 ┐
 * ├ Sidebar：目标切换 / 新会话 / 项目→会话树 / 底部入口与品牌 │ Main：会话顶栏 + 消息流 + 输入框 ┤
 */
export default function App() {
  useEffect(startThreadAttention, [])
  useEffect(trackVisibleResults, [])
  const entered = useBootSplash()
  // 错峰入场只在启动时播一次；之后侧栏等分区重新挂载（收起再展开）不再重播。
  const [entranceDone, setEntranceDone] = useState(false)
  useEffect(() => {
    if (!entered) return
    const timer = setTimeout(() => setEntranceDone(true), 2000)
    return () => clearTimeout(timer)
  }, [entered])

  const targets = useTargets((s) => s.targets)
  const targetsLoaded = useTargets((s) => s.loaded)
  const states = useTargets((s) => s.states)
  const selectedId = useTargets((s) => s.selectedId)
  const prompts = useTargets((s) => s.prompts)
  const load = useTargets((s) => s.load)
  const select = useTargets((s) => s.select)
  const connect = useTargets((s) => s.connect)
  const disconnect = useTargets((s) => s.disconnect)
  const forgetSecret = useTargets((s) => s.forgetSecret)
  const respondHostKey = useTargets((s) => s.respondHostKey)

  useEffect(() => {
    // Claude 终端聊天的排队消息与主聊一样在后台发出：聊天面板卸载或消息由手机排入时由电脑接手。
    // 按需加载，避免把 xterm 打进首屏。
    let stop: (() => void) | undefined
    let active = true
    const readyTargets = () => Object.entries(useTargets.getState().states)
      .filter(([, state]) => state.state === 'ready').map(([id]) => id)
    void import('./features/terminal/terminalQueueRunner').then(({ startTerminalQueueRunner }) => {
      if (!active) return
      stop = startTerminalQueueRunner(readyTargets, (listener) => useTargets.subscribe((next, previous) => {
        if (next.states !== previous.states) listener()
      }))
    })
    return () => {
      active = false
      stop?.()
    }
  }, [])

  const sidebarCollapsed = useUi((s) => s.sidebarCollapsed)
  const pickerOpen = useUi((s) => s.directoryPickerOpen)
  const pickerTargetId = useUi((s) => s.directoryPickerTarget) ?? selectedId
  const projectTrigger = useRef<HTMLButtonElement | null>(null)
  const projectFolderTrigger = useRef<HTMLButtonElement | null>(null)
  const createdProject = useRef<Project | null>(null)
  const [projectDraft, setProjectDraft] = useState<{ targetId: string; path: string; name?: string; mode?: CreateProjectMode; members?: string[] } | null>(null)
  const [savingProject, setSavingProject] = useState(false)
  const [projectSaveError, setProjectSaveError] = useState<string | null>(null)
  const projectTarget = targets.find((target) => target.id === projectDraft?.targetId && !isTargetDisabled(target))
  const [projectHostId, setProjectHostId] = useState<string | null>(null)
  const projectHost = targets.find(({ id }) => id === projectHostId)
  const projectConnection = projectHost ? states[projectHost.id] : undefined
  const localProjects = useProjects((s) => s.byTarget[LOCAL_TARGET.id])
  const [firstRunComplete, setFirstRunComplete] = useState(readFirstRunComplete)
  const localDisabled = isTargetDisabled(targets.find((target) => target.id === LOCAL_TARGET.id))
  const showFirstRun = !localDisabled && !firstRunComplete && targetsLoaded && selectedId === LOCAL_TARGET.id
    && targets.every(({ kind }) => kind === 'local') && localProjects && !localProjects.loading
    && !localProjects.error && localProjects.projects.length === 0
  // 引导进行中的步骤：选好位置后进入「准备 AI 助手」。远程路线保存连接后仍停在第一步，直到选好目录。
  const [wizard, setWizard] = useState<{ step: 'project' | 'agents'; targetId: string } | null>(null)
  const wizardRef = useRef(wizard)
  wizardRef.current = wizard
  const showFirstRunRef = useRef(showFirstRun)
  showFirstRunRef.current = showFirstRun
  // 选好目录后先询问是否信任，再保存项目。
  const [pendingProject, setPendingProject] = useState<{
    targetId: string
    path: string
    name?: string
    fromCreateDialog: boolean
  } | null>(null)
  // 一次选了多个目录：已保存的沿用原信任状态，其余统一询问一次。
  const [pendingBatch, setPendingBatch] = useState<{
    targetId: string
    paths: string[]
    newPaths: string[]
    fromCreateDialog: boolean
  } | null>(null)
  // 所选目录下有多个仓库时，改为询问导入方式。
  const [pendingGroup, setPendingGroup] = useState<{
    project: NonNullable<typeof pendingProject>
    scan: FsRepoScan
    projects: readonly Project[]
    regroup: boolean
  } | null>(null)
  // 用已有项目创建项目组时，组目录是新目录，先询问信任再保存；已保存的目录沿用原状态。
  const [pendingWorkspace, setPendingWorkspace] = useState<{
    project: NonNullable<typeof pendingProject>
    memberPaths: string[]
  } | null>(null)
  const projectGroupRequest = useUi((s) => s.projectGroupRequest)
  const targetOpenRequest = useUi((s) => s.targetOpenRequest)
  const importingSources = useProjectSources((s) => s.dialogOpen)

  const [targetForm, setTargetForm] = useState<{
    open: boolean
    editing: SshTarget | DirectTarget | null
    forProject?: boolean
    browseAfterSave?: boolean
    /** 从首次使用引导进入：保存连接后继续引导，不直接结束 */
    fromWizard?: boolean
    trigger?: HTMLButtonElement
  }>({
    open: false,
    editing: null,
  })
  const [credentialTarget, setCredentialTarget] = useState<SshTarget | null>(null)
  const [rememberPrefs, setRememberPrefs] = useState<Record<string, boolean>>({})
  const pendingDirect = useRef(new Set<string>())
  const [quickOpen, setQuickOpen] = useState(false)
  const view = useDock((s) => s.view)
  const terminalExpanded = useTerminalDockExpanded()
  const previewRequest = useBrowserPreview((s) => s.request)
  const preview = view === 'preview' ? previewRequest : null
  const chatVisible = (view === 'chat' || view === 'preview') && !terminalExpanded
  // 终端对话占满主区时，浏览器停在终端右侧。两种布局共用同一棵组件树，切换时网页不会重新加载。
  const previewBesideTerminal = terminalExpanded && !!preview
  const workspace = useWorkspaceScope()
  const settingsOpen = useSettingsDialog((s) => s.open)
  const selectedTargetDuringStartup = useRef(false)
  // 命令只登记一次，快速打开是否可用通过 ref 读最新的工作区状态。
  const workspaceReadyRef = useRef(false)
  workspaceReadyRef.current = !('reason' in workspace)

  useWorkspaceWatch()
  useScheduleSync()
  useTerminalPrewarm()
  useTerminalHibernate()
  useKeepAwake()

  useLayoutEffect(() => {
    if (view === 'preview' && !preview && useDock.getState().view === 'preview') closeBrowserPreview()
  }, [view, preview])

  // 命令面板和设置页共用：回到工作区新对话，显示引导的「准备 AI 助手」一步。
  const openAgentCheck = () => {
    closeSettings()
    openDraft()
    setWizard({ step: 'agents', targetId: useTargets.getState().selectedId })
  }

  useEffect(
    () =>
      registerCommands(
        defaultCommands({
          ...storeCommandDeps(),
          quickOpen: () => setQuickOpen(true),
          canQuickOpen: () => workspaceReadyRef.current,
          addTarget: () => setTargetForm({ open: true, editing: null }),
          ...(isWebWorkbench() ? {} : { openMobile: () => openSettings('mobile') }),
          checkAgents: () => openAgentCheck(),
        }),
      ),
    [],
  )

  useEffect(() => useRateLimits.getState().init(), [])
  useEffect(() => on('projects.changed', ({ targetId }) => {
    void useProjects.getState().load(targetId)
  }), [])

  useEffect(() => {
    // 自动连接后会立即读取模型和额度，先取目标配置里的 Agent 路径与配置目录。
    let active = true
    let stopTracking = () => {}
    void Promise.all([load(), useSettings.getState().load()]).then(() => {
      if (!active || window.qn?.isSmoke) return
      const { loaded, settings } = useSettings.getState()
      const navigated = selectedTargetDuringStartup.current
      const restoreLast = loaded && settings.general.restoreLastTargetOnStartup && !navigated
      const conversation = navigated ? null : readLastConversation()
      const canRestore = useTargets.getState().connectOnStartup(restoreLast, conversation?.targetId)
      if (conversation && canRestore) void restoreLastConversation(conversation)
      stopTracking = trackLastConversation()
    })
    void useLegacy.getState().detectNow()
    const stop = useCodex.getState().init()
    return () => {
      active = false
      stopTracking()
      stop()
    }
  }, [load])

  useEffect(() => {
    // 在侧栏点了别的目标下的项目时，项目选择已把会话上下文切过去，这里不能再清空。
    if (useCodex.getState().currentTargetId !== selectedId) useCodex.getState().setContext(selectedId, null)
    useProjects.getState().setActiveTarget(selectedId)
    useRateLimits.getState().setActiveTarget(selectedId)
  }, [selectedId])

  // 全局快捷键：Ctrl+B 侧栏、Ctrl+N 新会话（草稿态，发第一条消息时才创建）、Ctrl+P 快速打开文件；
  // Ctrl+Shift+E/F/G 切换右侧资源管理器 / 搜索 / 源代码管理；Ctrl+Shift+P / F1 命令面板。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-terminal-input]')) return
      if (event.key === 'F1' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        event.preventDefault()
        toggleCommandPalette()
        return
      }
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (event.shiftKey) {
        if (key === 'p') {
          event.preventDefault()
          toggleCommandPalette()
          return
        }
        const tool = key === 'e' ? 'explorer' : key === 'f' ? 'search' : key === 'g' ? 'git' : key === 'r' ? 'run' : key === 'y' ? 'schedule' : null
        if (tool) {
          event.preventDefault()
          useDock.getState().toggleTool(tool)
        }
        return
      }
      if (key === 'a') {
        // 焦点离开编辑区后，Chromium 会把全选扩大到整个窗口。
        const target = event.target
        if (event.defaultPrevented || (target instanceof HTMLElement && target.isContentEditable) ||
          target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement &&
            ['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(target.type))) return
        event.preventDefault()
      } else if (key === ',') {
        event.preventDefault()
        openSettings()
      } else if (key === 'p') {
        event.preventDefault()
        setQuickOpen(true)
      } else if (key === 'b') {
        event.preventDefault()
        useUi.getState().toggleSidebar()
      } else if (key === 'n') {
        event.preventDefault()
        startConversation()
      }
    }
    const onTerminalShortcut = (event: KeyboardEvent) => {
      if (event.code !== 'Backquote' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      const dock = useTerminalDock.getState()
      if (dock.openScopes.has(currentTerminalScope(useCodex.getState())) &&
        event.target instanceof Element && event.target.closest('#qn-terminal-panel')) {
        document.getElementById('qn-terminal-toggle')?.focus()
      }
      dock.toggle()
    }
    window.addEventListener('keydown', onTerminalShortcut, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onTerminalShortcut, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  const requestConnect = (id: string) => {
    const latest = useTargets.getState()
    const target = latest.targets.find((item) => item.id === id)
    if (!target) return
    if (isTargetDisabled(target)) {
      useTargets.setState({ notice: t('目标已禁用，请在电脑的连接设置中启用。') })
      return
    }
    const state = latest.states[id]?.state ?? 'idle'
    if (state === 'ready' || state === 'connecting' || state === 'deploying') return
    if (target.kind === 'ssh' && target.auth.kind !== 'agent') {
      // 先用已配置的连接方式；只有 SSH 密码缺失或认证失败才询问凭据。
      if (needsSshPassword(target)) {
        setCredentialTarget(target)
        return
      }
      void connectAndRefresh(id).then(() => {
        const info = useTargets.getState().states[id]
        // i18n-ignore: 匹配 backend 发来的原始错误文本，两种语言下都是中文
        if (info?.state === 'error' && /auth|认证|密码|password|口令|passphrase/i.test(info.detail ?? '')) {
          setCredentialTarget(target)
        }
      })
      return
    }
    void connectAndRefresh(id)
  }

  const connectAndRefresh = async (id: string, credentials?: ConnectCredentials) => {
    await (credentials ? connect(id, credentials) : connect(id))
    if (credentials?.remember) void load()
    const { states, targets, enableDirect } = useTargets.getState()
    if (states[id]?.state !== 'ready' || !pendingDirect.current.delete(id)) return
    const target = targets.find((item) => item.id === id)
    if (target?.kind !== 'ssh' || target.direct) return
    // 当前 SSH 链路已经可用，后台配置直连供后续重连使用。
    const { password, passphrase } = credentials ?? {}
    void enableDirect({ id, reuseListener: true, password, passphrase }).catch((err: unknown) => {
      const reason = friendlyError(err, t('开启直连加速失败'))
      useTargets.setState({ notice: t('直连加速配置失败，仍可通过 SSH 使用。{reason}', { reason }) })
    })
  }

  const finishFirstRun = () => {
    setFirstRunComplete(true)
    try {
      localStorage.setItem(FIRST_RUN_KEY, '1')
    } catch {
      // 存储不可用时，本次运行仍可跳过引导。
    }
  }

  const selectTarget = (id: string) => {
    selectedTargetDuringStartup.current = true
    select(id)
  }

  const onSelect = (id: string) => {
    selectTarget(id)
    requestConnect(id)
  }

  const onSaved = (target: SshTarget | DirectTarget, credentials: ConnectCredentials, autoDirect?: boolean) => {
    if (isTargetDisabled(target)) return
    setRememberPrefs((prefs) => ({ ...prefs, [target.id]: credentials.remember === true }))
    if (targetForm.fromWizard && !targetForm.editing) setWizard({ step: 'project', targetId: target.id })
    else if (!targetForm.editing) finishFirstRun()
    if (autoDirect) pendingDirect.current.add(target.id)
    if (!targetForm.forProject) selectTarget(target.id)
    else if (!targetForm.editing) setProjectDraft((draft) => draft && { targetId: target.id, path: '' })
    if (targetForm.browseAfterSave) setProjectHostId(target.id)
    // 走到这里说明试连已通过（密码来自输入或已保存），直接连接即可。
    void (async () => {
      // 改过配置的活动连接要先断开，否则 backend 认为已就绪而沿用旧配置。
      const state = useTargets.getState().states[target.id]?.state
      if (state && state !== 'idle') await disconnect(target.id)
      await connectAndRefresh(target.id, credentials)
    })()
  }

  const openAddTarget = (trigger?: HTMLButtonElement) => setTargetForm({ open: true, editing: null, trigger })
  const openWelcomeTarget = () => setTargetForm({ open: true, editing: null, browseAfterSave: true })
  const endWizard = () => {
    setWizard(null)
    finishFirstRun()
  }
  const finishAgentCheck = async (targetId: string, agent?: AgentKind) => {
    endWizard()
    if (agent) {
      await useSettings.getState().update({ defaultAgents: { [targetId]: agent } })
      const { currentTargetId, currentCwd } = useCodex.getState()
      // 默认在终端运行的 Agent（如 Claude）没有草稿，留在草稿页会落到未安装的其他 Agent，这里直接打开它的对话。
      if (currentTargetId === targetId && currentCwd && prefersTerminal(useSettings.getState().settings, targetId, agent)) {
        startConversation({ agent, targetId, cwd: currentCwd })
      }
    }
    // 引导里可能刚安装或登录过，强制重新探测，让新对话直接用上默认 Agent。
    void useCodex.getState().probeAgents(targetId, true)
  }
  const targetActions = {
    onAdd: openAddTarget,
    onEdit: (target: SshTarget | DirectTarget) => setTargetForm({ open: true, editing: target }),
    onSelect,
    onConnect: requestConnect,
    onDisconnect: (id: string) => void disconnect(id),
    onForgetSecret: (id: string) => void forgetSecret(id),
  }
  const hostKeyPrompt = prompts[0]
  const browsingProject = projectHost && !credentialTarget && !hostKeyPrompt
  const choosingProjectFolder = browsingProject && projectConnection?.state === 'ready'

  const closeProjectBrowser = () => {
    setProjectHostId(null)
  }
  const restoreProjectFolderFocus = (event: Event) => {
    event.preventDefault()
    projectFolderTrigger.current?.focus()
  }
  const revealProject = ({ targetId, id }: Project) => {
    useUi.getState().revealThreadList({ targetId, projectId: id, threadKey: null, focusProject: true })
  }
  const onProjectSaved = (saved: Project, fromCreateDialog: boolean) => {
    const { targetId } = saved
    if (wizardRef.current || showFirstRunRef.current) setWizard({ step: 'agents', targetId })
    finishFirstRun()
    if (targetId !== useTargets.getState().selectedId) selectTarget(targetId)
    if (fromCreateDialog) {
      createdProject.current = saved
      setProjectDraft(null)
    } else {
      revealProject(saved)
    }
  }
  const saveProject = async (
    project: NonNullable<typeof pendingProject>,
    trusted?: boolean,
    save: () => Promise<Project | null> = () => useProjects.getState().add(project.targetId, project.path, trusted, project.name),
  ) => {
    const { targetId, fromCreateDialog } = project
    if (fromCreateDialog) setSavingProject(true)
    const saved = await save()
    if (fromCreateDialog) setSavingProject(false)
    if (saved) {
      onProjectSaved(saved, fromCreateDialog)
    } else {
      const error = projectListOf(useProjects.getState(), targetId).error ?? t('添加项目失败')
      if (fromCreateDialog) setProjectSaveError(error)
      else useCodex.setState({ notice: error })
    }
  }
  const confirmProject = async (targetId: string, path: string, fromCreateDialog: boolean, name?: string) => {
    if (!fromCreateDialog && targetId !== selectedId) selectTarget(targetId)
    const project = { targetId, path, name, fromCreateDialog }
    if (fromCreateDialog) setSavingProject(true)
    try {
      // 主机可能尚未加入侧栏，读取保存的项目以判断是否需要信任确认。
      const projects = fromCreateDialog || !projectListOf(useProjects.getState(), targetId).projects.length
        ? await call('projects.list', { targetId })
        : projectListOf(useProjects.getState(), targetId).projects
      const trimmed = path.trim()
      const savedPath = trimmed.replace(/[\\/]+$/, '') || trimmed
      const existing = projects.find((item) => item.path === savedPath)
      // 已保存的普通项目直接打开，由后端保留当时的信任状态。
      if (existing && !existing.group) {
        await saveProject(project)
        return
      }
      // 新目录或已有项目组先扫描子仓库；旧 daemon 不支持扫描时按普通项目处理。
      const scan = await scanProjectRepos(targetId, savedPath)
      if (scan && !scan.isRepo && scan.repos.length >= (existing ? 1 : 2)) {
        setPendingGroup({ project, scan, projects, regroup: Boolean(existing) })
      } else if (existing) {
        await saveProject(project)
      } else {
        setPendingProject(project)
      }
    } catch (err) {
      const error = friendlyError(err, t('加载项目失败'))
      if (fromCreateDialog) setProjectSaveError(error)
      else useCodex.setState({ notice: error })
    } finally {
      if (fromCreateDialog) setSavingProject(false)
    }
  }

  const saveBatch = async ({ targetId, paths, newPaths, fromCreateDialog }: NonNullable<typeof pendingBatch>, trusted?: boolean) => {
    const failed: string[] = []
    await saveProject({ targetId, path: paths[0]!, fromCreateDialog }, trusted, async () => {
      let last: Project | null = null
      for (const path of paths) {
        const saved = await useProjects.getState().add(targetId, path, newPaths.includes(path) ? trusted : undefined)
        if (saved) last = saved
        else failed.push(path)
      }
      return last
    })
    // 全部失败时 saveProject 已提示原因，这里只补充部分失败的目录。
    if (failed.length && failed.length < paths.length) {
      useCodex.setState({ notice: t('以下项目添加失败：{paths}', { paths: failed.join('\n') }) })
    }
  }

  const confirmProjects = async (targetId: string, paths: string[], fromCreateDialog: boolean) => {
    if (!fromCreateDialog && targetId !== selectedId) selectTarget(targetId)
    if (fromCreateDialog) setSavingProject(true)
    try {
      const projects = await call('projects.list', { targetId })
      const newPaths = paths.filter((path) => !projects.some((item) => isSamePath(item.path, path)))
      const batch = { targetId, paths, newPaths, fromCreateDialog }
      if (newPaths.length) setPendingBatch(batch)
      else await saveBatch(batch)
    } catch (err) {
      const error = friendlyError(err, t('加载项目失败'))
      if (fromCreateDialog) setProjectSaveError(error)
      else useCodex.setState({ notice: error })
    } finally {
      if (fromCreateDialog) setSavingProject(false)
    }
  }

  const importProjects = async (project: NonNullable<typeof pendingProject>, choice: ProjectImportChoice) => {
    const { targetId, name } = project
    const store = useProjects.getState()
    const trimmed = project.path.trim()
    const groupPath = trimmed.replace(/[\\/]+$/, '') || trimmed
    if (choice.mode === 'folder') return saveProject(project, choice.trusted)
    if (choice.mode === 'group') {
      return saveProject(project, choice.trusted, () => store.importGroup({
        targetId, path: groupPath, trusted: choice.trusted, memberPaths: choice.memberPaths, ...(name ? { name } : {}),
      }))
    }
    // 分别添加：已保存的项目不传信任选择，沿用原状态；每次添加都会打开该项目，最后停在最后一个。
    return saveProject(project, choice.trusted, async () => {
      const known = new Set(projectListOf(useProjects.getState(), targetId).projects.map(({ path }) => path))
      let last: Project | null = null
      for (const path of choice.memberPaths) {
        last = await useProjects.getState().add(targetId, path, known.has(path) ? undefined : choice.trusted) ?? last
      }
      return last
    })
  }

  const createProjectGroup = (targetId: string, path: string, memberPaths: string[], name?: string) => {
    const project = { targetId, path, name, fromCreateDialog: true }
    const existing = projectListOf(useProjects.getState(), targetId).projects.find((item) => isSamePath(item.path, path))
    if (existing) void importProjects(project, { mode: 'group', trusted: existing.trusted, memberPaths })
    else setPendingWorkspace({ project, memberPaths })
  }

  // 项目菜单「创建项目组」：打开创建项目对话框的项目组模式，并预选该项目。
  useEffect(() => {
    if (!projectGroupRequest) return
    useUi.setState({ projectGroupRequest: null })
    projectTrigger.current = null
    setProjectSaveError(null)
    setProjectDraft({ targetId: projectGroupRequest.targetId, path: '', mode: 'group', members: [projectGroupRequest.path] })
  }, [projectGroupRequest])

  // 「我的设备」里打开另一台设备：切到它并连接，它的项目随后出现在侧栏。
  useEffect(() => {
    if (!targetOpenRequest) return
    useUi.setState({ targetOpenRequest: null })
    const { targetId, addProject, project } = targetOpenRequest
    closeSettings()
    onSelect(targetId)
    if (addProject) setProjectHostId(targetId)
    if (!project) return
    void useProjects.getState().select(project)
    useUi.getState().revealThreadList({ targetId, projectId: project.id, threadKey: null, focusProject: true })
  }, [targetOpenRequest])

  return (
    <TooltipProvider delayDuration={tooltipDelay} skipDelayDuration={200}>
    <SharedTooltip />
    <EditMenu />
    {/* 外壳用 overflow-clip 而非 hidden：hidden 仍是滚动容器，聚焦或 scrollIntoView 会把整个界面横向卷走且无法滚回。 */}
    <div
      className="qn-shell flex h-screen w-screen flex-col overflow-clip bg-qn-bg text-qn-text"
      data-entered={entranceDone ? 'done' : entered}
    >
      <TitleBar showWorkspace={!settingsOpen} />
      {/* 隐藏工作区时保留编辑器、终端和对话的组件状态。 */}
      <div className={`qn-vt-workspace min-h-0 flex-1 ${settingsOpen ? 'hidden' : 'flex'}`}>
        {!sidebarCollapsed && (
          <Sidebar
            {...targetActions}
            onAddProject={(trigger) => {
              projectTrigger.current = trigger
              setProjectSaveError(null)
              setProjectDraft({ targetId: localDisabled ? selectedId : LOCAL_TARGET.id, path: '' })
            }}
            onMobile={() => openSettings('mobile')}
            onRemoteConnections={() => openSettings('connections')}
            onSettings={() => openSettings()}
          />
        )}
        <div className={`qn-vt-main flex min-h-0 min-w-0 flex-1 ${previewBesideTerminal ? '' : 'flex-col justify-end'}`}>
          <div className={chatVisible ? 'qn-vt-content relative flex min-h-0 min-w-0 flex-1'
            : previewBesideTerminal ? 'qn-vt-content order-last flex min-h-0 shrink-0' : 'hidden'}>
            <ChatPanel
              visible={chatVisible && !settingsOpen}
              preview={preview}
              previewBesideTerminal={previewBesideTerminal}
              previewVisible={!settingsOpen}
              onConnect={requestConnect}
              onAddTarget={openWelcomeTarget}
              firstRun={wizard?.step === 'agents' ? (
                <FirstRunAgentsPane
                  key={wizard.targetId}
                  targetId={wizard.targetId}
                  onDone={(agent) => void finishAgentCheck(wizard.targetId, agent)}
                />
              ) : showFirstRun || wizard?.step === 'project' ? (
                <FirstRunPane
                  onLocal={() => {
                    setWizard({ step: 'project', targetId: LOCAL_TARGET.id })
                    setProjectHostId(LOCAL_TARGET.id)
                    requestConnect(LOCAL_TARGET.id)
                  }}
                  onRemote={() => setTargetForm({ open: true, editing: null, browseAfterSave: true, fromWizard: true })}
                  onImport={() => {
                    setWizard({ step: 'project', targetId: LOCAL_TARGET.id })
                    useProjectSources.getState().open()
                  }}
                  onDismiss={endWizard}
                />
              ) : undefined}
            />
            <WorkspaceSideChat visible={chatVisible && !settingsOpen && !preview} onConnect={requestConnect} />
          </div>
          {view === 'schedules' && (
            <div className={terminalExpanded ? 'hidden' : 'qn-vt-content flex min-h-0 min-w-0 flex-1'}>
              <Suspense fallback={<div className="m-auto"><Spinner label={t('正在加载…')} /></div>}>
                <ScheduleCenter />
              </Suspense>
            </div>
          )}
          {view === 'files' && (
            <div className={terminalExpanded ? 'hidden' : 'qn-vt-content flex min-h-0 min-w-0 flex-1'}>
              <ProjectFilesView onQuickOpen={() => setQuickOpen(true)} />
            </div>
          )}
          <TerminalDock welcome={{ onConnect: requestConnect, onAddTarget: openWelcomeTarget }} />
        </div>
        {view === 'chat' && <WorkspaceDock />}
      </div>
      {settingsOpen && (
        <Suspense fallback={<div className="m-auto"><Spinner label={t('正在加载…')} /></div>}>
          <SettingsPage
            onAddTarget={openAddTarget}
            onConnectTarget={requestConnect}
            onEditTarget={(target, trigger) => setTargetForm({ open: true, editing: target, trigger })}
            onRemoveTarget={(id) => void useTargets.getState().remove(id)}
            onCheckAgents={openAgentCheck}
          />
        </Suspense>
      )}

      <ForceUpdateDialog />
      <JoinRequestDialog />
      <SshNodeInstallDialog onConnect={(id, credentials) => void connectAndRefresh(id, credentials)} />
      {projectDraft && (
        <CreateProjectDialog
          target={projectTarget}
          path={projectDraft.path}
          initialMode={projectDraft.mode}
          initialMembers={projectDraft.members}
          saving={savingProject}
          error={projectSaveError}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const project = createdProject.current
            createdProject.current = null
            if (project) revealProject(project)
            else projectTrigger.current?.focus()
          }}
          actions={{
            ...targetActions,
            onAdd: () => setTargetForm({ open: true, editing: null, forProject: true }),
            onEdit: (editing) => setTargetForm({ open: true, editing, forProject: true }),
          }}
          folderButtonRef={projectFolderTrigger}
          onClose={() => {
            closeProjectBrowser()
            setProjectDraft(null)
          }}
          onChangeHost={(targetId) => {
            setProjectSaveError(null)
            setProjectDraft((draft) => draft?.targetId === targetId ? draft : { targetId, path: '' })
          }}
          onBrowse={(id, name) => {
            setProjectSaveError(null)
            setProjectDraft((draft) => draft && { ...draft, targetId: id, path: draft.targetId === id ? draft.path : '', name })
            setProjectHostId(id)
            requestConnect(id)
          }}
          onCreate={(targetId, path, name) => {
            setProjectSaveError(null)
            void confirmProject(targetId, path, true, name)
          }}
          onCreateGroup={(targetId, path, memberPaths, name) => {
            setProjectSaveError(null)
            createProjectGroup(targetId, path, memberPaths, name)
          }}
        />
      )}
      {targetForm.open && (
        <TargetForm
          initial={targetForm.editing ?? undefined}
          returnFocusTo={targetForm.trigger}
          onClose={() => setTargetForm({ open: false, editing: null })}
          onSaved={onSaved}
        />
      )}
      {credentialTarget && (
        <CredentialDialog
          key={credentialTarget.id}
          target={credentialTarget}
          initialRemember={rememberPrefs[credentialTarget.id] ?? true}
          onClose={() => {
            if (projectHostId === credentialTarget.id) closeProjectBrowser()
            setCredentialTarget(null)
          }}
          onSubmit={(credentials) => {
            const target = credentialTarget
            setCredentialTarget(null)
            setRememberPrefs((prefs) => ({ ...prefs, [target.id]: credentials.remember === true }))
            void connectAndRefresh(target.id, credentials)
          }}
        />
      )}
      {hostKeyPrompt && (
        <HostKeyDialog
          key={hostKeyPrompt.promptId}
          prompt={hostKeyPrompt}
          onRespond={(accept) => void respondHostKey(hostKeyPrompt.promptId, accept)}
        />
      )}
      {browsingProject && !choosingProjectFolder && (
        <Modal
          title={t('选择项目目录')}
          description={t('连接到 {name}', { name: targetDisplayName(projectHost) })}
          onClose={closeProjectBrowser}
          onCloseAutoFocus={projectDraft ? (event) => {
            if (useTargets.getState().states[projectHost.id]?.state !== 'ready') restoreProjectFolderFocus(event)
          } : undefined}
        >
          {projectConnection && isTargetBusy(projectConnection.state) ? (
            <Spinner label={t('正在连接…')} />
          ) : (
            <ErrorNote
              message={projectConnection?.detail ?? (projectConnection?.state === 'error' ? t('连接失败') : t('未连接'))}
              onRetry={() => requestConnect(projectHost.id)}
            />
          )}
        </Modal>
      )}
      {choosingProjectFolder && (
        <DirectoryPicker
          key={projectHost.id}
          targetId={projectHost.id}
          onClose={closeProjectBrowser}
          onCloseAutoFocus={projectDraft ? restoreProjectFolderFocus : undefined}
          onConfirm={(path) => {
            closeProjectBrowser()
            // 选好目录直接确认信任，不必再点「创建项目」；取消时回到创建对话框并保留所选目录。
            if (projectDraft) setProjectDraft((draft) => draft && { ...draft, path })
            void confirmProject(projectHost.id, path, Boolean(projectDraft), projectDraft?.name)
          }}
          onConfirmMany={(paths) => {
            closeProjectBrowser()
            void confirmProjects(projectHost.id, paths, Boolean(projectDraft))
          }}
        />
      )}
      {pickerOpen && (
        <DirectoryPicker
          key={pickerTargetId}
          targetId={pickerTargetId}
          onClose={() => useUi.getState().closeDirectoryPicker()}
          onConfirm={(path) => {
            useUi.getState().closeDirectoryPicker()
            void confirmProject(pickerTargetId, path, false)
          }}
          onConfirmMany={(paths) => {
            useUi.getState().closeDirectoryPicker()
            void confirmProjects(pickerTargetId, paths, false)
          }}
        />
      )}
      <HandoffHost />
      {pendingGroup && (
        <ImportProjectGroupDialog
          scan={pendingGroup.scan}
          projects={pendingGroup.projects}
          regroup={pendingGroup.regroup}
          onClose={() => setPendingGroup(null)}
          onChoose={(choice) => {
            setPendingGroup(null)
            void importProjects(pendingGroup.project, choice)
          }}
        />
      )}
      {pendingProject && (
        <TrustProjectDialog
          paths={[pendingProject.path]}
          onClose={() => setPendingProject(null)}
          onChoose={(trusted) => {
            setPendingProject(null)
            void saveProject(pendingProject, trusted)
          }}
        />
      )}
      {pendingBatch && (
        <TrustProjectDialog
          paths={pendingBatch.newPaths}
          onClose={() => setPendingBatch(null)}
          onChoose={(trusted) => {
            setPendingBatch(null)
            void saveBatch(pendingBatch, trusted)
          }}
        />
      )}
      {pendingWorkspace && (
        <TrustProjectDialog
          paths={[pendingWorkspace.project.path]}
          onClose={() => setPendingWorkspace(null)}
          onChoose={(trusted) => {
            setPendingWorkspace(null)
            void importProjects(pendingWorkspace.project, { mode: 'group', trusted, memberPaths: pendingWorkspace.memberPaths })
          }}
        />
      )}
      {importingSources && (
        <ImportProjectSourcesDialog
          onImported={(project) => {
            onProjectSaved(project, projectDraft !== null)
            requestConnect(project.targetId)
          }}
        />
      )}
      <LegacyDialog />
      {quickOpen && !('reason' in workspace) && (
        <QuickOpen
          targetId={workspace.targetId}
          root={workspace.cwd}
          open={quickOpen}
          onClose={() => setQuickOpen(false)}
        />
      )}
      <CommandPalette onError={(message) => useCodex.setState({ notice: message })} />
      <Notice />
      <AppUpdateDialog ready={entered} />
      <TerminalShortcutManagerHost />
    </div>
    </TooltipProvider>
  )
}
