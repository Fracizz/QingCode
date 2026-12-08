import type { AgentKind } from '@qn/protocol'
import { create } from 'zustand'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'
import type { CodexState } from '../../store/codexState'

export const TERMINAL_SHORTCUT = 'Ctrl+`'
export const DEFAULT_TERMINAL_HEIGHT = 264
export const MIN_TERMINAL_HEIGHT = 152
export const MAX_TERMINAL_HEIGHT = 640
const PREFS_KEY = 'qn-terminal-layout'
const OWNERS_KEY = 'qn-terminal-owners'

/** agent 为空时新建普通 Shell；否则在终端里启动该 Agent 的官方交互式 CLI。 */
type TerminalProject = { targetId: string; cwd: string; agent?: { kind: AgentKind; from?: string; fork?: boolean } }
type TerminalPreferences = { height?: number; expanded?: boolean; activeId?: string }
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
      const { height, expanded, activeId } = value
      return [[scope, {
        height: typeof height === 'number' && Number.isFinite(height)
          ? Math.max(MIN_TERMINAL_HEIGHT, Math.min(MAX_TERMINAL_HEIGHT, height)) : undefined,
        expanded: expanded === true,
        activeId: typeof activeId === 'string' ? activeId : undefined,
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
  openNew: (project: TerminalProject) => void
  remember: (scope: string, patch: TerminalPreferences) => void
  rememberOwner: (targetId: string, termId: string, scope?: string) => void
  toggle: () => void
  close: () => void
}>((set, get) => ({
  openScopes: new Set(),
  preferences: readPreferences(),
  owners: readOwners(),
  newRequest: null,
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
  close: () => {
    const scope = currentTerminalScope(useCodex.getState())
    transitionLayout('terminal', () => set((dock) => {
      const openScopes = new Set(dock.openScopes)
      openScopes.delete(scope)
      return { openScopes, newRequest: dock.newRequest?.scope === scope ? null : dock.newRequest }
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

export function useTerminalDockExpanded(): boolean {
  const scope = useCodex(currentTerminalScope)
  return useTerminalDock((state) => state.openScopes.has(scope) && state.preferences[scope]?.expanded === true)
}
