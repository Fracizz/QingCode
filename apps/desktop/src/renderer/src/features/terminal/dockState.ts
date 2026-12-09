import type { AgentKind } from '@qn/protocol'
import { create } from 'zustand'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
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
 * 聚焦已有终端标签（如侧栏点击在终端中运行的对话）。
 * onMissing：重新读取列表后终端仍不存在（CLI 已退出、被其他客户端结束等，侧栏关联尚未刷新）时，
 * 面板收起并改走这里，免得停在没有标签的空终端页。
 */
export type TerminalFocusRequest = { targetId: string; cwd: string; termId: string; onMissing?: () => void }
/** order 为拖动排序后的标签 termId 顺序；splits 为分屏组。 */
type TerminalPreferences = { height?: number; expanded?: boolean; activeId?: string; order?: string[]; splits?: SplitGroup[] }
type TerminalOwners = Record<string, Record<string, string>>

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
  newRequest: (TerminalProject & { scope: string }) | null
  focusRequest: (TerminalFocusRequest & { scope: string }) | null
  /** 面板外（如侧栏）结束的终端，面板据此移除标签与分屏位置。 */
  dropped: { targetId: string; termId: string } | null
  openNew: (project: TerminalProject) => void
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
  focusRequest: null,
  dropped: null,
  openNew: (project) => {
    const state = useCodex.getState()
    const scope = project.targetId === state.currentTargetId && project.cwd === state.currentCwd
      ? currentTerminalScope(state) : terminalScope(project.targetId, project.cwd)
    const update = () => {
      if (project.agent) get().remember(scope, { expanded: true })
      set((dock) => ({ openScopes: new Set(dock.openScopes).add(scope), newRequest: { ...project, scope } }))
    }
    if (get().openScopes.has(scope)) update()
    else transitionLayout('terminal', update)
  },
  focus: (request) => {
    const state = useCodex.getState()
    const currentScope = currentTerminalScope(state)
    const owner = get().owners[request.targetId]?.[request.termId]
    const scope = owner === currentScope ? currentScope : terminalScope(request.targetId, request.cwd)
    const sameProject = state.currentTargetId === request.targetId && state.currentCwd === request.cwd
    const update = () => {
      // 显式打开别处的终端时，在项目草稿页显示这一个标签，避免带进正在看的聊天。
      const latest = useCodex.getState()
      if (sameProject && scope !== currentScope && currentTerminalScope(latest) === currentScope) latest.startDraft()
      get().remember(scope, { activeId: request.termId })
      set((dock) => ({ openScopes: new Set(dock.openScopes).add(scope), focusRequest: { ...request, scope } }))
    }
    if (sameProject && scope === currentScope && get().openScopes.has(scope)) update()
    else transitionLayout('terminal', update)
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
    if (get().openScopes.has(scope)) get().close()
    else transitionLayout('terminal', () => set((dock) => ({ openScopes: new Set(dock.openScopes).add(scope) })))
  },
  close: (target) => {
    const scope = target ?? currentTerminalScope(useCodex.getState())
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
 * 项目草稿页上终端最大化（终端对话）时正在显示的标签；有当前聊天时返回 null。
 * 侧栏据此把对应会话行标为当前，而不是高亮项目行。
 */
export function useExpandedDraftTerminalId(targetId: string, cwd: string): string | null {
  const scope = useCodex((state) => state.currentTargetId === targetId && state.currentCwd === cwd
    && !state.currentThreadId && !state.openingThread ? currentTerminalScope(state) : null)
  return useTerminalDock((state) => {
    if (!scope || !state.openScopes.has(scope)) return null
    const preferences = state.preferences[scope]
    return preferences?.expanded === true ? preferences.activeId ?? null : null
  })
}

export function useTerminalDockExpanded(): boolean {
  const scope = useCodex(currentTerminalScope)
  return useTerminalDock((state) => state.openScopes.has(scope) && state.preferences[scope]?.expanded === true)
}
