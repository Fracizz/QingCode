import type { AgentKind } from '@qn/protocol'
import { create } from 'zustand'
import { transitionLayout } from '../../lib/viewTransition'
import { useCodex } from '../../store/codex'

export const TERMINAL_SHORTCUT = 'Ctrl+`'
export const DEFAULT_TERMINAL_HEIGHT = 264
export const MIN_TERMINAL_HEIGHT = 152
export const MAX_TERMINAL_HEIGHT = 640
const PREFS_KEY = 'qn-terminal-layout'

/** agent 为空时新建普通 Shell；否则在终端里启动该 Agent 的官方交互式 CLI。 */
type TerminalProject = { targetId: string; cwd: string; agent?: { kind: AgentKind; from?: string; fork?: boolean } }
/** 聚焦已有终端标签（如侧栏点击在终端中运行的对话）。 */
export type TerminalFocusRequest = { targetId: string; cwd: string; termId: string }
type TerminalPreferences = { height?: number; expanded?: boolean; activeId?: string }

export function terminalScope(targetId: string | null, cwd: string | null): string {
  return JSON.stringify([targetId, cwd])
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
  open: boolean
  preferences: Record<string, TerminalPreferences>
  newRequest: TerminalProject | null
  focusRequest: TerminalFocusRequest | null
  openNew: (project: TerminalProject) => void
  focus: (request: TerminalFocusRequest) => void
  remember: (scope: string, patch: TerminalPreferences) => void
  toggle: () => void
  close: () => void
}>((set, get) => ({
  open: false,
  preferences: readPreferences(),
  newRequest: null,
  focusRequest: null,
  openNew: (project) => {
    const update = () => set({ open: true, newRequest: project })
    if (get().open) update()
    else transitionLayout('terminal', update)
  },
  focus: (request) => {
    // 面板按项目恢复上次的标签：先记下目标标签，项目切换后新挂载的面板直接选中它。
    get().remember(terminalScope(request.targetId, request.cwd), { activeId: request.termId })
    const update = () => set({ open: true, focusRequest: request })
    if (get().open) update()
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
  toggle: () => transitionLayout('terminal', () => set((state) => ({ open: !state.open, newRequest: null, focusRequest: null }))),
  close: () => transitionLayout('terminal', () => set({ open: false, newRequest: null, focusRequest: null })),
}))

export function useTerminalDockExpanded(): boolean {
  const scope = useCodex((state) => terminalScope(state.currentTargetId, state.currentCwd))
  return useTerminalDock((state) => state.open && state.preferences[scope]?.expanded === true)
}
