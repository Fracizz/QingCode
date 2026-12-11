import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/backend', () => ({
  call: vi.fn(async () => undefined),
  on: () => () => {},
  onBackendRestart: () => () => {},
  BackendCallError: class extends Error {},
}))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: () => () => {}, serverCall: vi.fn() }))

const { useCodex } = await import('../../store/codex')
const { useDock } = await import('../../store/dock')
const { currentTerminalScope, isTerminalDockExpanded, useTerminalDock } = await import('./dockState')
const { openScheduleCenter } = await import('../schedule/scheduleStore')
const { openDelegationBoard } = await import('../delegation/delegationStore')

beforeEach(() => {
  useCodex.setState({ currentTargetId: 'local', currentCwd: '/project', currentThreadId: null, openingThread: null })
  useTerminalDock.setState({ openScopes: new Set(), preferences: {}, owners: {}, newRequest: null, focusRequest: null, launches: [] })
  useDock.getState().setView('chat')
})

describe('终端对话与主区页面', () => {
  it('在派发看板上打开终端里的会话时切回对话视图', () => {
    useDock.getState().setView('delegations')
    useTerminalDock.getState().focus({ targetId: 'local', cwd: '/project', termId: 't1' })
    expect(useDock.getState().view).toBe('chat')
  })

  it('新建 Agent 终端会切回对话视图，普通 Shell 不改主区', () => {
    useDock.getState().setView('schedules')
    useTerminalDock.getState().openNew({ targetId: 'local', cwd: '/project' })
    expect(useDock.getState().view).toBe('schedules')
    useTerminalDock.getState().openNew({ targetId: 'local', cwd: '/project', agent: { kind: 'claude' } })
    expect(useDock.getState().view).toBe('chat')
  })

  it('浏览器预览保持不变', () => {
    useDock.getState().setView('preview')
    useTerminalDock.getState().focus({ targetId: 'local', cwd: '/project', termId: 't1' })
    expect(useDock.getState().view).toBe('preview')
  })

  it('派发看板暂时隐藏最大化终端，定时任务继续还原终端', () => {
    const scope = currentTerminalScope(useCodex.getState())
    useTerminalDock.setState({ openScopes: new Set([scope]) })
    useTerminalDock.getState().remember(scope, { expanded: true })
    expect(isTerminalDockExpanded()).toBe(true)

    openDelegationBoard()
    expect(isTerminalDockExpanded()).toBe(false)
    expect(useDock.getState().view).toBe('delegations')
    expect(useTerminalDock.getState().preferences[scope]?.expanded).toBe(true)
    expect(useTerminalDock.getState().openScopes.has(scope)).toBe(true)

    openScheduleCenter()
    expect(isTerminalDockExpanded()).toBe(false)
    expect(useDock.getState().view).toBe('schedules')
    expect(useTerminalDock.getState().preferences[scope]?.expanded).toBe(false)
  })
})
