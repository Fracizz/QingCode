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
const { bindTerminalGroup, currentTerminalScope, isTerminalDockExpanded, openDraft, pendingScope, releaseThreadTerminals, terminalScope, threadTerminalScope, useTerminalDock } = await import('./dockState')
const { startConversation } = await import('./agentConversation')
const { openScheduleCenter } = await import('../schedule/scheduleStore')

beforeEach(() => {
  useCodex.setState({ currentTargetId: 'local', currentCwd: '/project', currentThreadId: null, openingThread: null, draftTerminalScope: undefined })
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

describe('每个对话独立保存终端组', () => {
  const project = { targetId: 'local', cwd: '/project' }

  it('新建对话不继承底下的聊天，等待 ID 时新增的 Shell、分屏和顺序一起迁移，切换后不抢焦点', () => {
    const dock = useTerminalDock.getState()
    useCodex.setState({ currentThreadId: 'other', currentAgent: 'codex' })
    const other = currentTerminalScope(useCodex.getState())
    dock.openNew({ ...project, agent: { kind: 'claude', newChat: true } })
    const request = useTerminalDock.getState().newRequest!
    const root = request.termId!
    const temporary = pendingScope('local', '/project', root)
    expect(currentTerminalScope(useCodex.getState())).toBe(temporary)
    expect(temporary).not.toBe(other)
    for (const id of [root, 'shell', 'extra']) dock.rememberOwner('local', id, temporary)
    const layout = { height: 320, activeId: 'shell', order: ['extra', 'shell', root],
      splits: [{ ids: [root, 'shell'], direction: 'row' as const }] }
    dock.remember(temporary, layout)
    bindTerminalGroup('local', '/project', 'extra', 'pi', 'secondary')
    expect(currentTerminalScope(useCodex.getState())).toBe(temporary)
    openDraft()
    bindTerminalGroup('local', '/project', root, 'claude', 'confirmed')
    const confirmed = threadTerminalScope('local', '/project', 'claude', 'confirmed')
    expect(currentTerminalScope(useCodex.getState())).toBe(terminalScope('local', '/project'))
    expect(useTerminalDock.getState().preferences[temporary]).toBeUndefined()
    expect(useTerminalDock.getState().preferences[confirmed]).toMatchObject(layout)
    expect(useTerminalDock.getState().owners.local).toEqual({ [root]: confirmed, shell: confirmed, extra: confirmed })
    dock.focus({ ...project, termId: root })
    expect(currentTerminalScope(useCodex.getState())).toBe(confirmed)
    expect(useTerminalDock.getState().preferences[confirmed]?.activeId).toBe(root)
    expect(useTerminalDock.getState().preferences[confirmed]?.splits).toEqual(layout.splits)
    dock.openNew({ ...project, agent: { kind: 'claude', from: 'confirmed' } })
    expect(useTerminalDock.getState().newRequest?.scope).toBe(confirmed)
  })

  it('未关联的主终端关闭、会话删除后，剩余 Shell 仍可在项目面板访问，不影响其他会话', () => {
    const dock = useTerminalDock.getState()
    const pending = pendingScope('local', '/project', 'root')
    const chat = threadTerminalScope('local', '/project', 'codex', 'one')
    const other = threadTerminalScope('local', '/project', 'pi', 'one')
    dock.rememberOwner('local', 'root', pending)
    dock.rememberOwner('local', 'shell', pending)
    dock.rememberOwner('local', 'chat', chat)
    dock.rememberOwner('local', 'other', other)
    dock.focus({ ...project, termId: 'root' })
    dock.drop('local', 'root')
    expect(useTerminalDock.getState().owners.local).toEqual({ chat, other })
    expect(currentTerminalScope(useCodex.getState())).toBe(terminalScope('local', '/project'))
    releaseThreadTerminals('local', 'codex', 'one')
    expect(useTerminalDock.getState().owners.local).toEqual({ other })
  })
})
