import { isAgentKind, type AgentKind, type TermAgentLaunch } from '@qn/protocol'
import type { ClaudeRateLimitSnapshot } from '@qn/codex-client'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import type { CodexState } from '../../store/codexState'
import type { StoredTerminalDraft } from './terminalChatDraft'
import { normalizeSplits, type SplitGroup } from './terminalSplit'

export const TERMINAL_SHORTCUT = 'Ctrl+`'
export const DEFAULT_TERMINAL_HEIGHT = 264
export const MIN_TERMINAL_HEIGHT = 152
export const MAX_TERMINAL_HEIGHT = 640
const PREFS_KEY = 'qn-terminal-layout'
const OWNERS_KEY = 'qn-terminal-owners'

/** 欢迎页输入框的首条消息：终端聊天接收后调用 onAccepted，在此之前原草稿一直保留。 */
export type TerminalFirstMessage = { draft: StoredTerminalDraft; onAccepted: () => void }
/** agent 为空时新建普通 Shell；否则在终端里启动该 Agent 的官方交互式 CLI。 */
/** draft、draftFiles：从其他终端对话队列移来的消息正文与已上传的附件路径，填入新终端对话的输入框，CLI 就绪后自动发送。 */
type TerminalProject = { targetId: string; cwd: string; agent?: Omit<TermAgentLaunch, 'runtime'>; draft?: string; draftFiles?: string[]; firstMessage?: TerminalFirstMessage; initialView?: 'chat' }
/**
 * 聚焦已有终端标签（如侧栏点击在终端中运行的对话）。
 * onMissing：重新读取列表后终端仍不存在（CLI 已退出、被其他客户端结束等，侧栏关联尚未刷新）时，
 * 面板收起并改走这里，免得停在没有标签的空终端页。
 */
export type TerminalFocusRequest = { targetId: string; cwd: string; termId: string; expanded?: boolean; onMissing?: () => void }
/** order 为拖动排序后的标签 termId 顺序；splits 为分屏组。 */
type TerminalPreferences = { height?: number; expanded?: boolean; activeId?: string; order?: string[]; splits?: SplitGroup[] }
type TerminalOwners = Record<string, Record<string, string>>
/**
 * 正在启动的 Agent 终端。term.open 返回前 termId 为空。
 * 直接续接时用 resumeThreadId 在原行显示进度，新建和分支才需要占位行。
 */
export type TerminalLaunch = { id: string; targetId: string; cwd: string; scope: string; agent: AgentKind; resumeThreadId?: string; termId?: string; startedAt: number; newChat?: true }
type ActiveTerminalUsage = {
  scope: string
  targetId: string
  termId: string
  startedAt: number
  agent: AgentKind
  quota?: ClaudeRateLimitSnapshot
}
/** 兜底时长：启动后迟迟没有输出（或标签未挂载）时也不让动效一直挂着。 */
export const TERMINAL_LAUNCH_TIMEOUT = 30_000

export function terminalScope(targetId: string | null, cwd: string | null): string {
  return JSON.stringify([targetId, cwd])
}

export function threadTerminalScope(targetId: string, cwd: string, agent: AgentKind, threadId: string): string {
  return JSON.stringify([targetId, cwd, agent, threadId])
}

export function pendingScope(targetId: string, cwd: string, termId: string): string {
  return JSON.stringify([targetId, cwd, 'pty', termId])
}

function parseGroup(scope: string | undefined) {
  if (!scope?.startsWith('[')) return null
  try {
    const [targetId, cwd, kind, id] = JSON.parse(scope)
    return typeof targetId === 'string' && typeof cwd === 'string' && typeof id === 'string'
      && (isAgentKind(kind) || kind === 'pty') ? { targetId, cwd, kind, id } : null
  } catch {
    return null
  }
}

export function currentTerminalScope(state: CodexState): string {
  const { currentTargetId: targetId, currentCwd: cwd, currentAgent, currentThreadId, openingThread } = state
  const opening = openingThread?.targetId === targetId ? openingThread : null
  const threadId = opening?.threadId ?? currentThreadId
  return targetId && cwd && threadId
    ? threadTerminalScope(targetId, cwd, opening?.agent ?? currentAgent, threadId)
    : state.draftTerminalScope ?? terminalScope(targetId, cwd)
}

/**
 * 终端对话会盖住主区：从定时任务等主区页打开时先切回对话视图，
 * 免得侧栏仍把那一页标为当前，收起终端后也回到对话而不是旧页面。
 */
function showConversationView(): void {
  const dock = useDock.getState()
  if (dock.view !== 'chat' && dock.view !== 'preview') dock.setView('chat')
}

// 只切换终端上下文，不调用 thread/resume，避免 CLI 和结构化对话同时写入。
function selectGroup(targetId: string, cwd: string, scope: string): void {
  const state = useCodex.getState()
  if (state.currentTargetId !== targetId || state.currentCwd !== cwd || currentTerminalScope(state) === scope) return
  if (state.currentThreadId || state.openingThread) state.startDraft()
  useCodex.setState({ draftTerminalScope: scope === terminalScope(targetId, cwd) ? undefined : scope })
}

function saveOwners(owners: TerminalOwners): void {
  try { localStorage.setItem(OWNERS_KEY, JSON.stringify(owners)) } catch { /* 当前窗口仍保留归属。 */ }
}

function readOwners(): TerminalOwners {
  try {
    return JSON.parse(localStorage.getItem(OWNERS_KEY) ?? '{}') ?? {}
  } catch {
    return {}
  }
}

function readPreferences(): Record<string, TerminalPreferences> {
  try {
    const saved: Record<string, TerminalPreferences> = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}')
    return Object.fromEntries(Object.entries(saved).slice(-100).flatMap(([scope, value]) => {
      if (!value || typeof value !== 'object') return []
      const { height, expanded, activeId, order, splits } = value
      return [[scope, {
        height: typeof height === 'number' && Number.isFinite(height)
          ? Math.max(MIN_TERMINAL_HEIGHT, Math.min(MAX_TERMINAL_HEIGHT, height)) : undefined,
        expanded: expanded === true,
        activeId: typeof activeId === 'string' ? activeId : undefined,
        order: Array.isArray(order)
          ? order.filter((termId): termId is string => typeof termId === 'string').slice(0, 100) : undefined,
        splits: Array.isArray(splits) ? normalizeSplits(splits.slice(0, 50)) : undefined,
      }]]
    }))
  } catch {
    return {}
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined

export const useTerminalDock = create<{
  openScopes: ReadonlySet<string>
  preferences: Record<string, TerminalPreferences>
  owners: TerminalOwners
  newRequest: (TerminalProject & { scope: string; launchId?: string; termId?: string }) | null
  launches: readonly TerminalLaunch[]
  focusRequest: (TerminalFocusRequest & { scope: string }) | null
  /** 最大化面板实际显示的 Agent 标签，随面板和焦点变化，供标题栏读取。 */
  activeUsage: ActiveTerminalUsage | null
  /** 面板外（如侧栏）结束的终端，面板据此移除标签与分屏位置。 */
  dropped: { targetId: string; termId: string } | null
  openNew: (project: TerminalProject) => void
  startLaunch: (launch: Omit<TerminalLaunch, 'id' | 'startedAt' | 'termId'>) => string
  /** term.open 返回后登记启动中的终端，面板里的终端视图据此接续启动动效。 */
  bindLaunch: (id: string, termId: string) => void
  /** 启动结束（出现内容、失败、退出或请求被取消）。 */
  finishLaunch: (id: string | undefined) => void
  focus: (request: TerminalFocusRequest) => void
  drop: (targetId: string, termId: string) => void
  remember: (scope: string, patch: TerminalPreferences) => void
  rememberOwner: (targetId: string, termId: string, scope?: string) => void
  toggle: () => void
  /** 收起终端面板；不传 scope 时收起当前聊天的面板。 */
  close: (scope?: string) => void
}>((set, get) => ({
  openScopes: new Set(),
  preferences: readPreferences(),
  owners: readOwners(),
  newRequest: null,
  launches: [],
  focusRequest: null,
  activeUsage: null,
  dropped: null,
  openNew: (project) => {
    const state = useCodex.getState()
    const { targetId, cwd, agent } = project
    const resumeThreadId = agent?.fork ? undefined : agent?.from
    // 对话入口独立建组。面板内的加号和拆分由 TerminalPanel 直接放入当前组。
    const termId = agent && !resumeThreadId ? crypto.randomUUID() : undefined
    const scope = agent && resumeThreadId ? threadTerminalScope(targetId, cwd, agent.kind, resumeThreadId)
      : termId ? pendingScope(targetId, cwd, termId)
        : targetId === state.currentTargetId && cwd === state.currentCwd
          ? currentTerminalScope(state) : terminalScope(targetId, cwd)
    // 面板消费请求后到 term.open 返回前还没有终端关联，连点同一会话只续接一次。
    if (resumeThreadId && get().launches.some((launch) => !launch.termId && launch.targetId === project.targetId
      && launch.agent === project.agent?.kind && launch.resumeThreadId === resumeThreadId)) return
    // 被新请求顶掉、尚未执行的旧请求不会再启动，一并结束它的动效。
    get().finishLaunch(get().newRequest?.launchId)
    const launchId = project.agent
      ? get().startLaunch({ targetId: project.targetId, cwd: project.cwd, scope, agent: project.agent.kind, resumeThreadId, newChat: project.agent.newChat }) : undefined
    const update = () => {
      const latest = useCodex.getState()
      if (latest.composerDraftRevision !== state.composerDraftRevision || currentTerminalScope(latest) !== currentTerminalScope(state)) {
        get().finishLaunch(launchId)
        return
      }
      if (agent) {
        selectGroup(targetId, cwd, scope)
        showConversationView()
        get().remember(scope, { expanded: true })
      }
      set((dock) => ({ openScopes: new Set(dock.openScopes).add(scope), newRequest: { ...project, scope, termId, ...(launchId ? { launchId } : {}) } }))
    }
    // 跨组导航同步生效，避免截图转场的延迟回调覆盖随后点击的会话。
    if (scope !== currentTerminalScope(state) || get().openScopes.has(scope)) update()
    else transitionLayout('terminal', update)
  },
  focus: (request) => {
    const state = useCodex.getState()
    const currentScope = currentTerminalScope(state)
    const owner = get().owners[request.targetId]?.[request.termId]
    const project = terminalScope(request.targetId, request.cwd)
    const group = parseGroup(owner)
    const scope = owner && group?.targetId === request.targetId && group.cwd === request.cwd ? owner : project
    const sameProject = state.currentTargetId === request.targetId && state.currentCwd === request.cwd
    const update = () => {
      const latest = useCodex.getState()
      if (latest.composerDraftRevision !== state.composerDraftRevision || currentTerminalScope(latest) !== currentScope) return
      selectGroup(request.targetId, request.cwd, scope)
      showConversationView()
      get().remember(scope, { activeId: request.termId, ...(request.expanded ? { expanded: true } : {}) })
      set((dock) => ({ openScopes: new Set(dock.openScopes).add(scope), focusRequest: { ...request, scope } }))
    }
    if (!sameProject || scope !== currentScope || get().openScopes.has(scope)) update()
    else transitionLayout('terminal', update)
  },
  startLaunch: (fields) => {
    const launch: TerminalLaunch = { ...fields, id: crypto.randomUUID(), startedAt: Date.now() }
    set((dock) => ({ launches: [...dock.launches, launch] }))
    setTimeout(() => get().finishLaunch(launch.id), TERMINAL_LAUNCH_TIMEOUT)
    return launch.id
  },
  bindLaunch: (id, termId) => set((dock) => ({
    launches: dock.launches.map((launch) => launch.id === id ? { ...launch, termId } : launch),
  })),
  finishLaunch: (id) => {
    if (id && get().launches.some((launch) => launch.id === id)) set((dock) => ({ launches: dock.launches.filter((launch) => launch.id !== id) }))
  },
  drop: (targetId, termId) => {
    forgetTerminalOwner(targetId, termId)
    set({ dropped: { targetId, termId } })
  },
  remember: (scope, patch) => {
    const { [scope]: current, ...other } = get().preferences
    if (Object.entries(patch).every(([key, value]) => current?.[key as keyof TerminalPreferences] === value)) return
    const preferences = Object.fromEntries([...Object.entries(other).slice(-99), [scope, { ...current, ...patch }]])
    set({ preferences })
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(preferences)) } catch { /* 当前窗口仍保留面板状态。 */ }
    }, 100)
  },
  rememberOwner: (targetId, termId, scope) => {
    const owners = get().owners
    const { [termId]: previous, ...other } = owners[targetId] ?? {}
    if (previous === scope) return
    const next = { ...owners, [targetId]: scope === undefined ? other : { ...other, [termId]: scope } }
    set({ owners: next })
    saveOwners(next)
  },
  toggle: () => {
    const scope = currentTerminalScope(useCodex.getState())
    if (get().openScopes.has(scope)) get().close()
    else transitionLayout('terminal', () => set((dock) => ({ openScopes: new Set(dock.openScopes).add(scope) })))
  },
  close: (target) => {
    const scope = target ?? currentTerminalScope(useCodex.getState())
    const pending = get().newRequest
    if (pending?.scope === scope) get().finishLaunch(pending.launchId)
    transitionLayout('terminal', () => set((dock) => {
      const openScopes = new Set(dock.openScopes)
      openScopes.delete(scope)
      return {
        openScopes,
        newRequest: dock.newRequest?.scope === scope ? null : dock.newRequest,
        focusRequest: dock.focusRequest?.scope === scope ? null : dock.focusRequest,
      }
    }))
  },
}))

/**
 * 进入新对话草稿。草稿与项目终端共用作用域，终端对话最大化时会一直盖住草稿页，看起来点了没反应，
 * 因此先隐藏面板。最大化偏好保留，从侧栏回到该终端对话时原样恢复；底部的普通面板不受影响。
 * onOpen 在草稿状态生效后调用（收起面板时会等布局转场）。
 */
export function openDraft(agent?: AgentKind, onOpen?: () => void): void {
  const { currentTargetId, currentCwd } = useCodex.getState()
  const scope = terminalScope(currentTargetId, currentCwd)
  const { openScopes, preferences } = useTerminalDock.getState()
  const open = () => {
    useCodex.getState().startDraft(agent)
    onOpen?.()
  }
  if (!openScopes.has(scope) || preferences[scope]?.expanded !== true) return open()
  transitionLayout('terminal', () => {
    open()
    useTerminalDock.getState().close(scope)
  })
}

// 只有创建组的首个 Agent 能确定组的身份。后加的 Agent 和 Shell 始终跟随原组。
export function bindTerminalGroup(targetId: string, cwd: string, termId: string, agent: AgentKind, threadId: string): void {
  const dock = useTerminalDock.getState()
  const from = dock.owners[targetId]?.[termId]
  if (!from) return
  // Windows daemon 上报的路径大小写和斜杠可能与项目设置不同，保持桌面项目键。
  const group = parseGroup(from)
  if (group?.kind !== 'pty' || group.id !== termId || group.targetId !== targetId) return
  const to = threadTerminalScope(targetId, group.cwd || cwd, agent, threadId)
  const members = { ...dock.owners[targetId] }
  for (const [id, owner] of Object.entries(members)) {
    if (owner === from) members[id] = to
  }
  const owners = { ...dock.owners, [targetId]: members }
  const { [from]: layout, ...preferences } = dock.preferences
  const openScopes = new Set(dock.openScopes)
  if (openScopes.delete(from)) openScopes.add(to)
  const move = <T extends { scope: string }>(item: T): T => item.scope === from ? { ...item, scope: to } : item
  useTerminalDock.setState({
    owners, openScopes, preferences, launches: dock.launches.map(move),
    newRequest: dock.newRequest && move(dock.newRequest),
    focusRequest: dock.focusRequest && move(dock.focusRequest),
  })
  saveOwners(owners)
  if (layout) dock.remember(to, layout)
  if (useCodex.getState().draftTerminalScope === from) useCodex.setState({ draftTerminalScope: to })
}

// 会话被移除后，其他终端回到项目面板，不能随 Agent 一起结束或只剩不可达的标签。
function releaseGroup(targetId: string, scope: string): void {
  const dock = useTerminalDock.getState()
  const remaining = Object.fromEntries(Object.entries(dock.owners[targetId] ?? {}).filter(([, owner]) => owner !== scope))
  const owners = { ...dock.owners, [targetId]: remaining }
  const openScopes = new Set(dock.openScopes)
  openScopes.delete(scope)
  useTerminalDock.setState({ owners, openScopes })
  saveOwners(owners)
  if (useCodex.getState().draftTerminalScope === scope) useCodex.setState({ draftTerminalScope: undefined })
}

export function forgetTerminalOwner(targetId: string, termId: string): void {
  const dock = useTerminalDock.getState()
  const owner = dock.owners[targetId]?.[termId]
  const group = parseGroup(owner)
  if (owner && group?.kind === 'pty' && group.id === termId) releaseGroup(targetId, owner)
  else dock.rememberOwner(targetId, termId)
}

export function releaseThreadTerminals(targetId: string, agent: AgentKind, threadId: string): void {
  const dock = useTerminalDock.getState()
  const scopes = new Set([...Object.values(dock.owners[targetId] ?? {}), ...dock.openScopes])
  for (const scope of scopes) {
    const group = parseGroup(scope)
    if (group?.targetId === targetId && group.kind === agent && group.id === threadId) releaseGroup(targetId, scope)
  }
}

export function useTerminalGroupKey(targetId: string, cwd: string): string | null {
  const scope = useCodex((state) => state.currentTargetId === targetId && state.currentCwd === cwd ? currentTerminalScope(state) : null)
  const open = useTerminalDock((state) => !!scope && state.openScopes.has(scope))
  const group = open && scope ? parseGroup(scope) : null
  return group && isAgentKind(group.kind) ? group.kind + ':' + group.id : null
}

export function useTerminalDockOpen(): boolean {
  const scope = useCodex(currentTerminalScope)
  return useTerminalDock((state) => state.openScopes.has(scope))
}

export function collapseTerminal(): void {
  const scope = currentTerminalScope(useCodex.getState())
  const terminal = useTerminalDock.getState()
  if (terminal.openScopes.has(scope) && terminal.preferences[scope]?.expanded) terminal.remember(scope, { expanded: false })
}

/** 事件回调里读当前作用域的终端是否最大化（终端对话时主聊区被终端盖住）。 */
export function isTerminalDockExpanded(): boolean {
  const scope = currentTerminalScope(useCodex.getState())
  const terminal = useTerminalDock.getState()
  return terminal.openScopes.has(scope) && terminal.preferences[scope]?.expanded === true
}

/**
 * 终端最大化时取覆盖主区的标签。底层仍有一个普通对话时，侧栏也跟随可见会话。
 */
export function useExpandedTerminalId(targetId: string, cwd: string): string | null {
  const scope = useCodex((state) => state.currentTargetId === targetId && state.currentCwd === cwd ? currentTerminalScope(state) : null)
  return useTerminalDock((state) => {
    if (!scope || !state.openScopes.has(scope)) return null
    const preferences = state.preferences[scope]
    if (preferences?.expanded !== true) return null
    return state.activeUsage?.scope === scope ? state.activeUsage.termId : preferences.activeId ?? null
  })
}

/** 最大化面板当前显示的 Agent 标签；普通 shell 或未最大化时为 null。 */
export function useActiveAgentTerminalId(): string | null {
  const scope = useCodex(currentTerminalScope)
  return useTerminalDock((state) => state.activeUsage?.scope === scope ? state.activeUsage.termId : null)
}

export function useTerminalDockExpanded(enabled = true): boolean {
  // 侧栏只有当前项目需要跟随聊天切换，其他项目不订阅当前会话的面板。
  const scope = useCodex((state) => enabled ? currentTerminalScope(state) : null)
  return useTerminalDock((state) => scope !== null && state.openScopes.has(scope) && state.preferences[scope]?.expanded === true)
}

/** 某个终端仍在启动中时返回其启动记录，终端视图据此显示启动动效。 */
export function useTerminalLaunch(termId: string): TerminalLaunch | null {
  return useTerminalDock((state) => state.launches.find((launch) => launch.termId === termId) ?? null)
}

/** 新终端聊天在主区显示等待，终端建好后再显示侧栏占位行。 */
export function useProjectLaunches(targetId: string, cwd: string): readonly TerminalLaunch[] {
  return useTerminalDock(useShallow((state) => state.launches.filter((launch) =>
    launch.targetId === targetId && launch.cwd === cwd && !launch.termId && !launch.resumeThreadId && !launch.newChat)))
}
