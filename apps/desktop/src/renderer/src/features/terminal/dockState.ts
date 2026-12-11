import type { AgentKind } from '@qn/protocol'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import { useDock } from '../../store/dock'
import type { CodexState } from '../../store/codexState'
import { normalizeSplits, type SplitGroup } from './terminalSplit'

export const TERMINAL_SHORTCUT = 'Ctrl+`'
export const DEFAULT_TERMINAL_HEIGHT = 264
export const MIN_TERMINAL_HEIGHT = 152
export const MAX_TERMINAL_HEIGHT = 640
const PREFS_KEY = 'qn-terminal-layout'
const OWNERS_KEY = 'qn-terminal-owners'

/** agent 为空时新建普通 Shell；否则在终端里启动该 Agent 的官方交互式 CLI。 */
type TerminalProject = { targetId: string; cwd: string; agent?: { kind: AgentKind; from?: string; fork?: boolean } }
/**
 * 聚焦已有终端标签。按会话打开时，termId 只是优先查看的标签，目标列表可找到已续接的新标签。
 * onMissing 在刷新列表后仍找不到时执行。
 */
export type TerminalFocusRequest = { targetId: string; cwd: string; onMissing?: () => void } & (
  | { termId: string; session?: never }
  | { termId?: string; session: { agent: AgentKind; id: string } }
)
/** order 为拖动排序后的标签 termId 顺序；splits 为分屏组。 */
type TerminalPreferences = { height?: number; expanded?: boolean; activeId?: string; order?: string[]; splits?: SplitGroup[] }
type TerminalOwners = Record<string, Record<string, string>>
/**
 * 正在启动的 Agent 终端：从点击新建到终端里出现第一屏内容。term.open 返回前 termId 为空。
 * 侧栏占位行与终端面板据此显示启动动效，CLI 冷启动较慢时用户能看到进展。
 */
export type TerminalLaunch = { id: string; targetId: string; cwd: string; scope: string; agent: AgentKind; termId?: string; startedAt: number }
/** 兜底时长：启动后迟迟没有输出（或标签未挂载）时也不让动效一直挂着。 */
export const TERMINAL_LAUNCH_TIMEOUT = 30_000

export function terminalScope(targetId: string | null, cwd: string | null): string {
  return JSON.stringify([targetId, cwd])
}

export function currentTerminalScope(state: CodexState): string {
  const { currentTargetId: targetId, currentCwd: cwd, currentAgent, currentThreadId, openingThread } = state
  const opening = openingThread?.targetId === targetId ? openingThread : null
  const threadId = opening?.threadId ?? currentThreadId
  return targetId && cwd && threadId
    ? JSON.stringify([targetId, cwd, opening?.agent ?? currentAgent, threadId])
    : terminalScope(targetId, cwd)
}

/**
 * 终端对话会盖住主区：从定时任务、派发看板等主区页打开时先切回对话视图，
 * 免得侧栏仍把那一页标为当前，收起终端后也回到对话而不是旧页面。
 */
function showConversationView(): void {
  const dock = useDock.getState()
  if (dock.view !== 'chat' && dock.view !== 'preview') dock.setView('chat')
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
  newRequest: (TerminalProject & { scope: string; launchId?: string }) | null
  launches: readonly TerminalLaunch[]
  focusRequest: (TerminalFocusRequest & { scope: string }) | null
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
  dropped: null,
  openNew: (project) => {
    const state = useCodex.getState()
    const scope = project.targetId === state.currentTargetId && project.cwd === state.currentCwd
      ? currentTerminalScope(state) : terminalScope(project.targetId, project.cwd)
    // 点击即登记启动，侧栏立刻出现占位行；面板动画、读取列表期间也有反馈。
    // 被新请求顶掉、尚未执行的旧请求不会再启动，一并结束它的动效。
    get().finishLaunch(get().newRequest?.launchId)
    const launchId = project.agent
      ? get().startLaunch({ targetId: project.targetId, cwd: project.cwd, scope, agent: project.agent.kind }) : undefined
    const update = () => {
      if (project.agent || useDock.getState().view === 'delegations') showConversationView()
      if (project.agent) get().remember(scope, { expanded: true })
      set((dock) => ({ openScopes: new Set(dock.openScopes).add(scope), newRequest: { ...project, scope, ...(launchId ? { launchId } : {}) } }))
    }
    if (get().openScopes.has(scope)) update()
    else transitionLayout('terminal', update)
  },
  focus: (request) => {
    const state = useCodex.getState()
    const currentScope = currentTerminalScope(state)
    const owner = request.termId && get().owners[request.targetId]?.[request.termId]
    const scope = !request.session && owner === currentScope ? currentScope : terminalScope(request.targetId, request.cwd)
    const sameProject = state.currentTargetId === request.targetId && state.currentCwd === request.cwd
    const update = () => {
      // 显式打开别处的终端时，在项目草稿页显示这一个标签，避免带进正在看的聊天。
      const latest = useCodex.getState()
      if (sameProject && scope !== currentScope && currentTerminalScope(latest) === currentScope) latest.startDraft()
      showConversationView()
      if (!request.session) get().remember(scope, { activeId: request.termId })
      set((dock) => ({ openScopes: new Set(dock.openScopes).add(scope), focusRequest: { ...request, scope } }))
    }
    if (sameProject && scope === currentScope && get().openScopes.has(scope)) update()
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
  drop: (targetId, termId) => set({ dropped: { targetId, termId } }),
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
    try { localStorage.setItem(OWNERS_KEY, JSON.stringify(next)) } catch { /* 当前窗口仍保留归属。 */ }
  },
  toggle: () => {
    const scope = currentTerminalScope(useCodex.getState())
    if (useDock.getState().view !== 'delegations' && get().openScopes.has(scope)) get().close()
    else transitionLayout('terminal', () => {
      if (useDock.getState().view === 'delegations') showConversationView()
      set((dock) => ({ openScopes: new Set(dock.openScopes).add(scope) }))
    })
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

export function useTerminalDockOpen(): boolean {
  const scope = useCodex(currentTerminalScope)
  const boardOpen = useDock((state) => state.view === 'delegations')
  return useTerminalDock((state) => !boardOpen && state.openScopes.has(scope))
}

export function collapseTerminal(): void {
  const scope = currentTerminalScope(useCodex.getState())
  const terminal = useTerminalDock.getState()
  if (terminal.openScopes.has(scope) && terminal.preferences[scope]?.expanded) terminal.remember(scope, { expanded: false })
}

/** 事件回调里读当前作用域的终端是否最大化（终端对话时主聊区被终端盖住）。 */
export function isTerminalDockExpanded(): boolean {
  if (useDock.getState().view === 'delegations') return false
  const scope = currentTerminalScope(useCodex.getState())
  const terminal = useTerminalDock.getState()
  return terminal.openScopes.has(scope) && terminal.preferences[scope]?.expanded === true
}

/**
 * 项目草稿页上终端最大化（终端对话）时正在显示的标签；有当前聊天时返回 null。
 * 侧栏据此把对应会话行标为当前，而不是高亮项目行。
 */
export function useExpandedDraftTerminalId(targetId: string, cwd: string): string | null {
  const scope = useCodex((state) => state.currentTargetId === targetId && state.currentCwd === cwd
    && !state.currentThreadId && !state.openingThread ? currentTerminalScope(state) : null)
  const boardOpen = useDock((state) => state.view === 'delegations')
  return useTerminalDock((state) => {
    if (boardOpen || !scope || !state.openScopes.has(scope)) return null
    const preferences = state.preferences[scope]
    return preferences?.expanded === true ? preferences.activeId ?? null : null
  })
}

export function useTerminalDockExpanded(): boolean {
  const scope = useCodex(currentTerminalScope)
  const boardOpen = useDock((state) => state.view === 'delegations')
  return useTerminalDock((state) => !boardOpen && state.openScopes.has(scope) && state.preferences[scope]?.expanded === true)
}

/** 某个终端仍在启动中时返回其启动记录，终端视图据此显示启动动效。 */
export function useTerminalLaunch(termId: string): TerminalLaunch | null {
  return useTerminalDock((state) => state.launches.find((launch) => launch.termId === termId) ?? null)
}

/** 项目里还没拿到 termId 的启动（侧栏占位行）；拿到后由终端占位行接续。 */
export function useProjectLaunches(targetId: string, cwd: string): readonly TerminalLaunch[] {
  return useTerminalDock(useShallow((state) => state.launches.filter((launch) => launch.targetId === targetId && launch.cwd === cwd && !launch.termId)))
}
