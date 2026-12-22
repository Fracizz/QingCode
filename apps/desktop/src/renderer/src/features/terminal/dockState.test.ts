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
const { currentTerminalScope, isTerminalDockExpanded, openDraft, terminalScope, useTerminalDock } = await import('./dockState')
const { startConversation } = await import('./agentConversation')
const { openScheduleCenter } = await import('../schedule/scheduleStore')

beforeEach(() => {
  useCodex.setState({ currentTargetId: 'local', currentCwd: '/project', currentThreadId: null, openingThread: null })
  useTerminalDock.setState({ openScopes: new Set(), preferences: {}, owners: {}, newRequest: null, focusRequest: null, launches: [] })
  useDock.getState().setView('chat')
})

describe('终端对话与主区页面', () => {
  it('在定时任务页打开终端里的会话时切回对话视图', () => {
    useDock.getState().setView('schedules')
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

  it('打开定时任务时隐藏最大化的终端对话，不留在管理页下方，回到对话时恢复最大化', () => {
    const scope = currentTerminalScope(useCodex.getState())
    useTerminalDock.setState({ openScopes: new Set([scope]) })
    useTerminalDock.getState().remember(scope, { expanded: true })
    expect(isTerminalDockExpanded()).toBe(true)

    openScheduleCenter()
    expect(isTerminalDockExpanded()).toBe(false)
    expect(useDock.getState().view).toBe('schedules')
    expect(useTerminalDock.getState().openScopes.has(scope)).toBe(false)
    expect(useTerminalDock.getState().preferences[scope]?.expanded).toBe(true)

    useTerminalDock.getState().focus({ targetId: 'local', cwd: '/project', termId: 't1', expanded: true })
    expect(useDock.getState().view).toBe('chat')
    expect(isTerminalDockExpanded()).toBe(true)
  })

  it('打开定时任务时保留底部普通终端面板', () => {
    const scope = currentTerminalScope(useCodex.getState())
    useTerminalDock.setState({ openScopes: new Set([scope]) })

    openScheduleCenter()
    expect(useDock.getState().view).toBe('schedules')
    expect(useTerminalDock.getState().openScopes.has(scope)).toBe(true)
  })

  it('最大化的终端对话盖住草稿时，新建对话会露出草稿页，之后仍能恢复最大化', () => {
    useTerminalDock.getState().focus({ targetId: 'local', cwd: '/project', termId: 't1', expanded: true })
    expect(isTerminalDockExpanded()).toBe(true)

    expect(startConversation({ targetId: 'local', cwd: '/project', agent: 'codex' })).toBe('draft')
    expect(isTerminalDockExpanded()).toBe(false)
    expect(useCodex.getState()).toMatchObject({ currentThreadId: null, currentAgent: 'codex' })

    useTerminalDock.getState().focus({ targetId: 'local', cwd: '/project', termId: 't1' })
    expect(isTerminalDockExpanded()).toBe(true)
  })

  it('从普通对话新建时，不会落到项目里最大化的终端对话', () => {
    const scope = terminalScope('local', '/project')
    useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { expanded: true } } })
    useCodex.setState({ currentThreadId: 'thread', currentAgent: 'codex' })
    openDraft()
    expect(useCodex.getState().currentThreadId).toBeNull()
    expect(isTerminalDockExpanded()).toBe(false)
  })

  it('新建对话时保留底部未最大化的终端面板', () => {
    const scope = terminalScope('local', '/project')
    useTerminalDock.setState({ openScopes: new Set([scope]) })
    openDraft()
    expect(useTerminalDock.getState().openScopes.has(scope)).toBe(true)
  })
})
