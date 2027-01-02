// @vitest-environment jsdom
import type { TermInfo } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { publishProjectTerminals, useAgentTerminals, useMarkTerminalSeen } from '../agentTerminals'
import { archivedThreadKey, parseMobileAgents } from '../agents'
import { setGateway, type Gateway } from '../client'
import { useApp } from '../store'
import { deliverTerminalEvent } from '../terminalEvents'
import { readTerminalSeen } from '../terminalPreferences'
import { closeTerminalLaunch, useTerminalLaunch } from '../terminalLaunch'
import { ARCHIVE_ACTION_WIDTH } from '../threadSwipe'
import { clearToasts, useToasts } from '../toast'
import type { Project } from '../types'
import { openWorkspaceThread, useWorkspace, type WorkspaceThread } from '../workspace'
import { SessionSwitcher } from './SessionSwitcher'
import { ThreadsPage } from './ThreadsPage'
import { WorkspaceHome } from './WorkspaceHome'
import { WorkspaceThreadRow } from './WorkspaceThreadRow'

const project: Project = { id: 'project', targetId: 'remote', name: 'demo', path: '/project', lastOpenedAt: 0 }
const thread: WorkspaceThread = {
  id: 'session', targetId: 'remote', projectId: 'project', agent: 'claude', title: '终端对话', preview: '', cwd: '/project', updatedAt: 0,
}

afterEach(() => {
  useAgentTerminals.setState({ projects: {}, seen: {} })
  closeTerminalLaunch()
  clearToasts()
})

it('终端本轮结束后仍有后台任务时，对话行显示静止的等待中图标', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  useApp.setState({
    activeId: 'desktop',
    agentSettings: { defaultAgent: 'codex', defaultAgents: {}, agents: {}, agentTerminals: true, terminalEnabled: true },
  })
  publishProjectTerminals('desktop', project, [{
    termId: 'term-1', cwd: '/project', shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true, alive: true,
    lastSeq: 0, cols: 80, rows: 24, startedAt: 0, agent: { kind: 'claude', sessionId: 'session' },
    status: { state: 'done', backgroundTasks: 1, source: 'hook' },
  }])
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => root.render(<WorkspaceThreadRow thread={thread} project={project} onOpen={() => {}} />))
    expect(host.querySelector('.qn-thread-status [aria-label="等待中"]')).toBeTruthy()
    expect(host.querySelector('.qn-thread-status [aria-label="运行中"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    useApp.setState(previous, true)
    vi.unstubAllGlobals()
  }
})

it('Claude 行显示终端状态，打开时交给终端页核对当前会话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const openThread = vi.fn()
  useApp.setState({
    activeId: 'desktop', openThread,
    agentSettings: { defaultAgent: 'codex', defaultAgents: {}, agents: {}, agentTerminals: true, terminalEnabled: true },
  })
  publishProjectTerminals('desktop', project, [{
    termId: 'term-1', cwd: '/project', shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true, alive: true,
    lastSeq: 0, cols: 80, rows: 24, startedAt: 0, agent: { kind: 'claude', sessionId: 'session' },
    status: { state: 'blocked', kind: 'permission', source: 'hook' },
  }])
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<WorkspaceThreadRow thread={thread} project={project} onOpen={() => void openWorkspaceThread(thread, project)} />))
    expect(host.querySelector('[aria-label="在终端中运行，点按转到终端"]')).not.toBeNull()
    expect(host.textContent).toContain('待审批')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
    expect(openThread).not.toHaveBeenCalled()
    expect(useTerminalLaunch.getState().request).toMatchObject({ desktopId: 'desktop', project, launch: { kind: 'claude', from: 'session' } })

    await act(() => publishProjectTerminals('desktop', project, []))
    expect(host.querySelector('[aria-label="在终端中运行，点按转到终端"]')).toBeNull()
    // CLI 未运行时仍以灰色图标标明点开后进入终端。
    expect(host.querySelector('[aria-label="终端对话，点按在终端中续接"]')?.classList).toContain('text-qn-muted')
    closeTerminalLaunch()
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
    expect(useTerminalLaunch.getState().request).toMatchObject({ desktopId: 'desktop', project, launch: { kind: 'claude', from: 'session' } })
    expect(openThread).not.toHaveBeenCalled()

    closeTerminalLaunch()
    // 改用 SDK 后点开的是对话，只有终端休眠的会话保留灰色图标。
    const settings = useApp.getState().agentSettings!
    await act(() => useApp.setState({ agentSettings: { ...settings, agents: { remote: { claude: { enabled: true, terminalView: 'sdk' } } } } }))
    expect(host.querySelector('.qn-thread-meta .text-qn-muted[role="img"]')).toBeNull()
    await act(() => publishProjectTerminals('desktop', project, [{
      termId: 'term-1', cwd: '/project', startedAt: 0, alive: false, agent: { kind: 'claude', sessionId: 'session' }, exit: { code: 0, signal: null, reason: 'hibernated' },
    }]))
    expect(host.querySelector('[aria-label="终端已休眠，点按查看记录"]')).not.toBeNull()
    // 旧电脑没有 Agent 设置接口，核对后仍不支持终端。
    await act(() => useApp.setState({ agentSettings: null, legacyAgentSettings: true, loadAgentSettings: vi.fn(async () => undefined) }))
    await act(async () => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
    expect(useTerminalLaunch.getState().request).toBeNull()
    expect(useToasts.getState().items.at(-1)?.message).toContain('请在电脑上开启手机终端')
    expect(openThread).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
    host.remove()
    useApp.setState(previous, true)
    vi.unstubAllGlobals()
  }
})

const terminalSettings = { defaultAgent: 'codex', agents: {}, agentTerminals: true, terminalEnabled: true } as const

it('终端实时待审批优先于旧的运行快照，项目圆点与会话行一致', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const workspace = useWorkspace.getState()
  const conn = { id: 'desktop', host: 'localhost', port: 38500, token: '', fp: 'test', name: '电脑', desktopName: '电脑', createdAt: 0 }
  const terminal = { termId: 'term', cwd: project.path, startedAt: 1, alive: true,
    agent: { kind: 'claude', sessionId: thread.id }, status: { state: 'working', source: 'hook' } } as TermInfo
  const pending = Promise.withResolvers<{ terminals: TermInfo[] }>()
  const rpc = vi.fn(async () => pending.promise)
  setGateway({ rpc } as unknown as Gateway)
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    useApp.setState({ activeId: conn.id, connections: [conn], eventsConnected: true, page: 'workspace', agentSettings: terminalSettings,
      targetStates: { remote: { id: 'remote', state: 'ready' } }, loadTargets: async () => {}, discoverWorkspaceSessions: async () => [] })
    useWorkspace.setState({ tab: 'sessions', loadProjects: async () => {},
      threads: { [conn.id]: [{ ...thread, activity: 'running' }] },
      projects: { [conn.id]: { items: [project], loading: false, error: false, loaded: true } } })
    publishProjectTerminals(conn.id, project, [terminal])
    await act(() => root.render(<WorkspaceHome />))
    expect(host.querySelector('[aria-label="有运行中的对话"]')).toBeTruthy()
    expect(rpc).toHaveBeenCalled()
    await act(() => deliverTerminalEvent(conn.id, { targetId: project.targetId, projectId: project.id, name: 'term.activity',
      payload: { termId: terminal.termId, busy: false, status: { state: 'blocked', kind: 'permission', source: 'hook' } } }))
    await act(async () => { pending.resolve({ terminals: [terminal] }) })
    expect(host.querySelector('.qn-thread-status')?.textContent).toContain('待审批')
    expect(host.querySelector('[aria-label="有运行中的对话"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    useApp.setState(previous, true)
    useWorkspace.setState(workspace, true)
    setGateway(null)
    vi.unstubAllGlobals()
  }
})

it('电脑设置还没读到时先等待，读到后直接打开终端', async () => {
  const previous = useApp.getState()
  let release!: () => void
  const loadAgentSettings = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
  useApp.setState({ activeId: 'desktop', eventsConnected: true, eventsError: null, agentSettings: null, legacyAgentSettings: false, loadAgentSettings })
  try {
    const opened = openWorkspaceThread(thread, project)
    expect(useApp.getState().openingThread).toMatchObject({ desktopId: 'desktop', agent: 'claude', threadId: thread.id })
    expect(useToasts.getState().items).toEqual([])
    useApp.setState({ agentSettings: terminalSettings })
    release()
    await expect(opened).resolves.toBe(true)
    expect(useTerminalLaunch.getState().request).toMatchObject({ launch: { kind: 'claude', from: 'session' } })
    expect(useApp.getState().openingThread).toBeNull()
    expect(useToasts.getState().items).toEqual([])
  } finally {
    useApp.setState(previous, true)
  }
})

it('重连期间继续等待，连上后重新读取设置再打开', async () => {
  const previous = useApp.getState()
  const loadAgentSettings = vi.fn(async () => {
    if (useApp.getState().eventsConnected) useApp.setState({ agentSettings: terminalSettings })
  })
  useApp.setState({ activeId: 'desktop', eventsConnected: false, eventsError: null, agentSettings: null, legacyAgentSettings: false, loadAgentSettings })
  try {
    const opened = openWorkspaceThread(thread, project)
    await Promise.resolve()
    await Promise.resolve()
    expect(useApp.getState().openingThread).not.toBeNull()
    useApp.setState({ eventsConnected: true })
    await expect(opened).resolves.toBe(true)
    expect(loadAgentSettings).toHaveBeenCalledTimes(2)
    expect(useTerminalLaunch.getState().request).not.toBeNull()
  } finally {
    useApp.setState(previous, true)
  }
})

it('读不到设置时如实提示，等待中改去别处则不再打开', async () => {
  const previous = useApp.getState()
  useApp.setState({ activeId: 'desktop', eventsConnected: true, eventsError: null, agentSettings: null, legacyAgentSettings: false,
    loadAgentSettings: vi.fn(async () => undefined) })
  try {
    await expect(openWorkspaceThread(thread, project)).resolves.toBe(false)
    expect(useToasts.getState().items.map((item) => item.message)).toEqual(['暂时读不到电脑上的 Agent 设置，请稍后重试。'])
    expect(useApp.getState().openingThread).toBeNull()

    clearToasts()
    useApp.setState({ loadAgentSettings: vi.fn(() => new Promise<void>(() => {})) })
    const opened = openWorkspaceThread(thread, project)
    useApp.getState().cancelPendingNavigation()
    await expect(opened).resolves.toBe(false)
    useApp.setState({ agentSettings: terminalSettings })
    expect(useTerminalLaunch.getState().request).toBeNull()
    expect(useToasts.getState().items).toEqual([])
  } finally {
    useApp.setState(previous, true)
  }
})

it('电脑刚开启手机终端时，打开前重新读取旧设置', async () => {
  const previous = useApp.getState()
  useApp.setState({ activeId: 'desktop', eventsConnected: true, agentSettings: { ...terminalSettings, terminalEnabled: false },
    loadAgentSettings: vi.fn(async () => { useApp.setState({ agentSettings: terminalSettings }) }) })
  try {
    await expect(openWorkspaceThread(thread, project)).resolves.toBe(true)
    expect(useTerminalLaunch.getState().request).toMatchObject({ launch: { kind: 'claude', from: 'session' } })
    expect(useToasts.getState().items).toEqual([])
  } finally {
    useApp.setState(previous, true)
  }
})

it('普通终端允许新对话，切换到终端聊天后只保留原会话和显式新建入口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const workspace = useWorkspace.getState()
  const settings = { defaultAgent: 'claude', agents: {}, agentTerminals: true, terminalEnabled: true } as const
  const original = { ...thread, title: '最近的代码修改' }
  const terminal = {
    termId: 'original', cwd: project.path, startedAt: 10, alive: true, terminalChat: true, busy: true,
    agent: { kind: 'claude', sessionId: original.id },
  } as const
  const extra = { ...terminal, termId: 'pty', startedAt: 20, agent: { kind: 'claude', sessionId: 'pending' } } as const
  const host = document.createElement('div')
  const root = createRoot(host)
  const rows = () => [...host.querySelectorAll<HTMLButtonElement>('.qn-thread-content')]
  try {
    await act(() => {
      useApp.setState({
        activeId: 'desktop', eventsConnected: true,
        agentSettings: { ...settings, agents: { remote: { claude: { enabled: true, terminalView: 'terminal' } } } },
        targetStates: { remote: { id: 'remote', state: 'ready' } },
        projects: [project], selectedTargetId: project.targetId, selectedProjectId: project.id, threads: [original],
        loadTargets: vi.fn(), refreshThreads: vi.fn(), cancelPendingNavigation: vi.fn(),
      })
      useWorkspace.setState({ tab: 'sessions', threads: { desktop: [original] }, loadProjects: vi.fn(),
        projects: { desktop: { items: [project], loading: false, error: false, loaded: true } } })
      publishProjectTerminals('desktop', project, [terminal, extra])
      root.render(<><WorkspaceHome /><SessionSwitcher sidebar onClose={() => {}} /><ThreadsPage /></>)
    })
    const pending = () => rows().filter((row) => row.textContent?.includes('新对话'))
    expect(rows()).toHaveLength(6)
    expect(pending()).toHaveLength(3)
    await act(() => pending()[0]!.click())
    expect(useTerminalLaunch.getState().request?.focus).toBe(extra.termId)
    closeTerminalLaunch()
    await act(() => deliverTerminalEvent('desktop', {
      targetId: project.targetId, projectId: project.id, name: 'term.activity',
      payload: { termId: extra.termId, busy: true, status: { state: 'working', source: 'hook' } },
    }))
    expect(pending()).toHaveLength(3)
    await act(() => {
      useApp.setState({ agentSettings: settings })
    })
    expect(rows()).toHaveLength(3)
    expect(rows().every((row) => row.textContent?.includes(original.title))).toBe(true)
    expect(host.querySelectorAll('[aria-label="在终端中运行，点按转到终端"]')).toHaveLength(3)
    expect(host.querySelectorAll('.qn-thread-content [aria-label="运行中"]')).toHaveLength(3)
    await act(() => rows()[0]!.click())
    expect(useTerminalLaunch.getState().request?.launch).toEqual({ kind: 'claude', from: original.id })
    // 已进入首轮的聊天即使仍带启动标记，也不能额外展示同项目的运行中终端。
    const chat = { ...extra, agent: { ...extra.agent, newChat: true } } as const
    await act(() => publishProjectTerminals('desktop', project, [terminal, chat]))
    expect(rows()).toHaveLength(3)
    expect(rows().every((row) => row.textContent?.includes(original.title))).toBe(true)
    await act(() => publishProjectTerminals('desktop', project, [terminal, { ...chat, busy: false }]))
    expect(rows()).toHaveLength(6)
    await act(() => deliverTerminalEvent('desktop', {
      targetId: project.targetId, projectId: project.id, name: 'term.activity',
      payload: { termId: chat.termId, busy: true, status: { state: 'working', source: 'hook' } },
    }))
    expect(rows()).toHaveLength(3)
    await act(() => publishProjectTerminals('desktop', project, [terminal, {
      ...chat, busy: false, status: { state: 'done', source: 'hook' },
    }]))
    expect(rows()).toHaveLength(3)
    await act(() => publishProjectTerminals('desktop', project, [terminal, {
      ...extra, agent: { ...extra.agent, from: extra.agent.sessionId },
    }]))
    expect(rows()).toHaveLength(3)
    await act(() => publishProjectTerminals('desktop', project, [terminal, {
      ...extra, agent: { ...extra.agent, from: original.id, fork: true, forkName: '独立分支' },
    }]))
    expect(rows()).toHaveLength(6)
    expect(rows().filter((row) => row.textContent?.includes('独立分支'))).toHaveLength(3)
  } finally {
    await act(() => root.unmount())
    useApp.setState(previous, true)
    useWorkspace.setState(workspace, true)
    vi.unstubAllGlobals()
  }
})

it.each(['terminal', 'chat'] as const)('%s 模式首条消息前各列表直接接回原终端，历史到达后只保留正式行', async (terminalView) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const workspace = useWorkspace.getState()
  const desktopId = 'desktop'
  const settings = {
    defaultAgent: 'claude', agents: { remote: { claude: { enabled: true, terminalView } } },
    agentTerminals: true, terminalEnabled: true,
  } as const
  const terminal: TermInfo = {
    termId: 'new', cwd: project.path, shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true,
    alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 20, terminalChat: true,
    agent: { kind: 'claude', sessionId: thread.id, ...(terminalView === 'chat' ? { newChat: true } : {}) },
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const rows = () => [...host.querySelectorAll<HTMLButtonElement>('.qn-thread-content')]
  try {
    await act(() => {
      useApp.setState({
        activeId: desktopId, eventsConnected: true, agentSettings: settings,
        targetStates: { remote: { id: 'remote', state: 'ready' } },
        projects: [project], selectedTargetId: project.targetId, selectedProjectId: project.id, threads: [],
        loadTargets: vi.fn(), refreshThreads: vi.fn(), cancelPendingNavigation: vi.fn(),
      })
      useWorkspace.setState({ tab: 'sessions', threads: {}, loadProjects: vi.fn(),
        projects: { [desktopId]: { items: [project], loading: false, error: false, loaded: true } } })
      root.render(<><WorkspaceHome /><SessionSwitcher sidebar onClose={() => {}} /><ThreadsPage /></>)
    })
    await act(() => {
      publishProjectTerminals('other', project, [terminal])
      publishProjectTerminals(desktopId, { ...project, id: 'other' }, [terminal])
      publishProjectTerminals(desktopId, project, [
        { ...terminal, termId: 'shell', agent: undefined },
        { ...terminal, termId: 'legacy', terminalChat: false, agent: { kind: 'claude', sessionId: 'legacy' } },
        { ...terminal, termId: 'codex', agent: { kind: 'codex', sessionId: 'codex' } },
        { ...terminal, termId: 'pi', agent: { kind: 'pi', sessionId: 'pi' } },
        { ...terminal, termId: 'unbound', agent: { kind: 'claude' } },
      ])
    })
    expect(rows()).toHaveLength(0)
    await act(() => publishProjectTerminals(desktopId, project, [terminal, { ...terminal, termId: 'old', startedAt: 10 }]))
    expect(rows()).toHaveLength(3)
    expect(rows().every((row) => row.textContent?.includes('新对话'))).toBe(true)
    expect(host.querySelectorAll('.qn-thread-archive')).toHaveLength(3)
    expect(host.querySelector('.qn-thread-row .qn-list-action')).toBeNull()
    expect(useWorkspace.getState().threads).toEqual({})
    for (const row of rows()) {
      await act(() => row.click())
      expect(useTerminalLaunch.getState().request).toMatchObject({ desktopId, project, focus: 'new' })
      expect(useTerminalLaunch.getState().request?.launch).toBeUndefined()
      closeTerminalLaunch()
    }
    await act(() => useApp.setState({ archivedThreads: { [archivedThreadKey(desktopId, project.targetId, thread)]: true } }))
    expect(rows()).toHaveLength(0)
    await act(() => useApp.setState({ archivedThreads: {}, agentSettings: { ...settings, terminalEnabled: false } }))
    expect(rows()).toHaveLength(0)
    await act(() => useApp.setState({ agentSettings: settings }))
    expect(rows()).toHaveLength(3)
    await act(() => publishProjectTerminals(desktopId, project, [{ ...terminal, alive: false }]))
    expect(rows()).toHaveLength(0)
    await act(() => {
      publishProjectTerminals(desktopId, project, [terminal])
      useApp.setState({ threads: [thread] })
      useWorkspace.setState({ threads: { [desktopId]: [thread] } })
    })
    expect(rows()).toHaveLength(3)
    expect(rows().every((row) => row.textContent?.includes(thread.title))).toBe(true)
    expect(host.querySelectorAll('.qn-thread-archive')).toHaveLength(3)
    await act(() => publishProjectTerminals(desktopId, project, []))
    expect(rows()).toHaveLength(3)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(previous, true)
    useWorkspace.setState(workspace, true)
    vi.unstubAllGlobals()
  }
})

it.each(['terminal', 'chat'] as const)('%s 模式工作台冷启动发现空项目的首个终端，旧轮询不能覆盖新建终端', async (terminalView) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const workspace = useWorkspace.getState()
  const conn = { id: 'desktop', host: 'localhost', port: 38500, token: '', fp: 'test', name: '电脑', desktopName: '电脑', createdAt: 0 }
  const terminal: TermInfo = {
    termId: 'desktop-pty', cwd: project.path, shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true,
    alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 20, terminalChat: true,
    agent: { kind: 'claude', sessionId: thread.id, ...(terminalView === 'chat' ? { newChat: true } : {}) },
  }
  let resolveList!: (value: { terminals: TermInfo[] }) => void
  const list = new Promise((resolve) => { resolveList = resolve })
  const rpc = vi.fn(async (_conn, _method, params) => params.projectIds
    ? { chats: [{ projectId: project.id, terminals: [terminal] }] } : list)
  setGateway({ rpc } as unknown as Gateway)
  const host = document.createElement('div')
  const root = createRoot(host)
  const items = [project, { ...project, id: 'second', path: '/second' }]
  try {
    await act(() => {
      useApp.setState({
        activeId: conn.id, connections: [conn], eventsConnected: true, loadTargets: vi.fn(),
        targetStates: { remote: { id: 'remote', state: 'ready' } },
        agentSettings: parseMobileAgents({
          agentTerminals: true, terminalEnabled: true, terminalChatDiscovery: true,
          agents: { remote: { claude: { enabled: true, terminalView: 'sdk' } } },
        }),
      })
      useWorkspace.setState({ tab: 'sessions', threads: {}, loadProjects: vi.fn(),
        projects: { [conn.id]: { items, loading: false, error: false, loaded: true } } })
      root.render(<WorkspaceHome />)
    })
    expect(rpc).not.toHaveBeenCalled()
    await act(() => useApp.setState({ agentSettings: parseMobileAgents({
      agentTerminals: true, terminalEnabled: true, terminalChatDiscovery: true,
      agents: { remote: { claude: { enabled: true, terminalView } } },
    }) }))
    expect(rpc.mock.calls).toEqual([
      [conn, 'mobile.term.list', { targetId: 'remote', projectIds: ['project', 'second'] }],
      [conn, 'mobile.term.list', { targetId: 'remote', projectId: 'project' }],
    ])
    expect(host.querySelectorAll('.qn-thread-content')).toHaveLength(1)
    await act(() => {
      publishProjectTerminals(conn.id, project, [terminal, {
        ...terminal, termId: 'phone-pty', startedAt: 30, agent: { ...terminal.agent!, sessionId: 'second' },
      }])
      resolveList({ terminals: [terminal] })
    })
    const rows = host.querySelectorAll<HTMLButtonElement>('.qn-thread-content')
    expect(rows).toHaveLength(2)
    await act(() => rows[0]!.click())
    expect(useTerminalLaunch.getState().request?.focus).toBe('phone-pty')
  } finally {
    await act(() => root.unmount())
    setGateway(null)
    useApp.setState(previous, true)
    useWorkspace.setState(workspace, true)
    vi.unstubAllGlobals()
  }
})

it.each(['idle', 'working', 'blocked', 'rebound', 'retry'] as const)('左滑归档新对话只关闭原终端（%s）', async (scenario) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const conn = { id: 'desktop', host: 'localhost', port: 38500, token: '', fp: 'test', name: '电脑', desktopName: '电脑', createdAt: 0 }
  const terminal = {
    termId: 'new', cwd: project.path, startedAt: 20, alive: true, terminalChat: true,
    agent: { kind: 'claude', sessionId: thread.id },
  } as const
  const archiveConversation = vi.fn()
  let closeFailed = false
  let sessionId: string = thread.id
  const rpc = vi.fn(async (_conn, method, params) => {
    if (method === 'mobile.term.list') return { terminals: [{
      ...terminal, agent: { ...terminal.agent, sessionId },
      status: scenario === 'blocked' ? { state: 'blocked', kind: 'permission' } : undefined,
    }] }
    if (method === 'mobile.term.close' && scenario === 'retry' && !closeFailed) {
      closeFailed = true
      throw new Error('关闭失败')
    }
    return {}
  })
  const closed = () => rpc.mock.calls.filter(([, method]) => method === 'mobile.term.close').map(([, , params]) => params)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialog = HTMLDialogElement.prototype
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  const methods = ['showModal', 'close'] as const
  const descriptors = methods.map((method) => Object.getOwnPropertyDescriptor(dialog, method))
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  setGateway({ rpc } as unknown as Gateway)
  try {
    useApp.setState({
      activeId: conn.id, connections: [conn], eventsConnected: true, archiveConversation,
      agentSettings: { defaultAgent: 'claude', agentTerminals: true, terminalEnabled: true,
        agents: { remote: { claude: { enabled: true, terminalView: 'terminal' } } } },
      targetStates: { remote: { id: 'remote', state: 'ready' } }, projects: [project],
      selectedTargetId: project.targetId, selectedProjectId: project.id, threads: [], refreshThreads: vi.fn(),
    })
    await act(() => root.render(<ThreadsPage />))
    const row = host.querySelector<HTMLButtonElement>('.qn-thread-content')!
    const archive = host.querySelector<HTMLButtonElement>('.qn-thread-archive')!
    const swipe = (x: number, y: number) => act(() => {
      for (const [type, clientX, clientY] of [['pointerdown', 170, 30], ['pointermove', x, y], ['pointerup', x, y]] as const) {
        row.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'touch', isPrimary: true, clientX, clientY }))
      }
    })
    await swipe(150, 100)
    expect(row.style.transform).toBe('')
    await swipe(60, 32)
    expect(row.style.transform).toBe(`translateX(-${ARCHIVE_ACTION_WIDTH}px)`)
    expect(closed()).toEqual([])
    if (scenario === 'rebound') sessionId = 'other'
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => archive })
    await act(() => {
      for (const type of ['pointerdown', 'pointerup']) {
        archive.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: 'touch', isPrimary: true }))
      }
      // 在列表请求发出后收到工作状态，旧的空闲快照不能跳过确认。
      if (scenario === 'working') deliverTerminalEvent(conn.id, {
        targetId: project.targetId, projectId: project.id, name: 'term.activity',
        payload: { termId: terminal.termId, busy: true },
      })
    })
    expect(archiveConversation).not.toHaveBeenCalled()
    expect(useTerminalLaunch.getState().request).toBeNull()
    if (scenario === 'rebound') {
      expect(closed()).toEqual([])
      expect(host.querySelector('.qn-thread-content')).not.toBe(row)
      return
    }
    if (scenario === 'working' || scenario === 'blocked') {
      // 网关回包很快时，Chromium 会把原本的归档点击补发给刚弹出的确认框。
      const dialog = document.querySelector('dialog')!
      await act(() => { dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
      expect(document.querySelector('dialog')).toBe(dialog)
      const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((item) => item.textContent === label)!
      await act(() => button('取消').click())
      expect(closed()).toEqual([])
      await act(() => archive.click())
      expect(closed()).toEqual([])
      await act(() => button('归档').click())
    }
    if (scenario === 'retry') {
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('关闭失败')
      expect(host.querySelector('.qn-thread-content')).toBe(row)
      await act(() => archive.click())
    }
    expect(closed()).toEqual(Array(scenario === 'retry' ? 2 : 1).fill({ targetId: project.targetId, projectId: project.id, termId: terminal.termId }))
    expect(host.querySelector('.qn-thread-content')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    setGateway(null)
    useApp.setState(previous, true)
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
    methods.forEach((method, index) => {
      const descriptor = descriptors[index]
      if (descriptor) Object.defineProperty(dialog, method, descriptor)
      else Reflect.deleteProperty(dialog, method)
    })
    vi.unstubAllGlobals()
  }
})

it.each([true, false])('离开终端页后，列表自动把「新对话」换成会话标题并跟随 CLI 生成的标题（工作台 %s）', async (home) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const previous = useApp.getState()
  const workspace = useWorkspace.getState()
  const conn = { id: 'desktop', host: 'localhost', port: 38500, token: '', fp: 'test', name: '电脑', desktopName: '电脑', createdAt: 0 }
  let status: TermInfo['status']
  const terminals = () => [{
    termId: 'new', cwd: project.path, startedAt: 20, alive: true, terminalChat: true,
    agent: { kind: 'claude', sessionId: thread.id, newChat: true }, status, busy: status?.state === 'working',
  }] as unknown as TermInfo[]
  const rpc = vi.fn(async (_conn, _method, params) => params.projectIds
    ? { chats: [{ projectId: project.id, terminals: terminals() }] } : { terminals: terminals() })
  setGateway({ rpc, storageGet: async () => null, storageSet: async () => undefined } as unknown as Gateway)
  let listed: WorkspaceThread[] = []
  const discover = vi.fn(async () => listed)
  const refreshThreads = vi.fn(async () => useApp.setState({ threads: listed }))
  const reads = home ? discover : refreshThreads
  const host = document.createElement('div')
  const root = createRoot(host)
  const title = () => host.querySelector('.qn-thread-content')?.textContent
  try {
    await act(async () => {
      useApp.setState({
        activeId: conn.id, connections: [conn], eventsConnected: true, page: home ? 'workspace' : 'threads', loadTargets: vi.fn(),
        projects: [project], threads: [], selectedTargetId: home ? null : project.targetId, selectedProjectId: home ? null : project.id,
        targetStates: { remote: { id: 'remote', state: 'ready' } }, discoverWorkspaceSessions: discover, refreshThreads,
        agentSettings: parseMobileAgents({ agentTerminals: true, terminalEnabled: true, terminalChatDiscovery: true,
          agents: { remote: { claude: { enabled: true, terminalView: 'chat' } } } }),
      } as never)
      useWorkspace.setState({ tab: 'sessions', loadProjects: vi.fn(),
        threads: {}, projects: { [conn.id]: { items: [project], loading: false, error: false, loaded: true } } })
      publishProjectTerminals(conn.id, project, terminals())
      root.render(home ? <WorkspaceHome /> : <ThreadsPage />)
    })
    expect(title()).toContain('新对话')
    // 空白新对话没有可读的标题，不反复请求列表。
    reads.mockClear()
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(reads).not.toHaveBeenCalled()

    status = { state: 'working', source: 'hook' }
    await act(() => vi.advanceTimersByTimeAsync(15_000))
    expect(reads).toHaveBeenCalled()
    listed = [{ ...thread, title: '帮我看看日志' }]
    // 项目里唯一的占位行撤下后分组卸载，由空项目的轮询补读，其余情况几秒内重试。
    await act(() => vi.advanceTimersByTimeAsync(home ? 15_000 : 3_000))
    expect(title()).toContain('帮我看看日志')

    status = { state: 'done', source: 'hook' }
    listed = [{ ...thread, title: '排查服务日志' }]
    await act(() => vi.advanceTimersByTimeAsync(15_000))
    expect(title()).toContain('排查服务日志')
    reads.mockClear()
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(reads).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    vi.useRealTimers()
    setGateway(null)
    useApp.setState(previous, true)
    useWorkspace.setState(workspace, true)
    vi.unstubAllGlobals()
  }
})

it('终端对话完成后显示有新结果，看过后消除，下一轮完成重新提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  useApp.setState({ activeId: 'desktop' })
  const terminal = (state: 'working' | 'done') => ({
    termId: 'term-1', cwd: '/project', startedAt: 0, alive: true,
    agent: { kind: 'claude', sessionId: 'session' }, status: { state, source: 'hook' },
  } as const)
  const publish = (state: 'working' | 'done') => act(() => publishProjectTerminals('desktop', project, [terminal(state)]))
  function Viewer() {
    useMarkTerminalSeen('desktop', project.targetId, project.id, 'term-1', true)
    return null
  }
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = (viewing: boolean) => act(() => root.render(<>
    <WorkspaceThreadRow thread={thread} project={project} onOpen={() => {}} />{viewing && <Viewer />}</>))
  const mark = () => host.querySelector('svg.lucide-circle-check[aria-label="有新结果"]')
  try {
    await publish('working')
    await render(false)
    expect(mark()).toBeNull()
    await publish('done')
    expect(mark()).not.toBeNull()

    // 应用在后台时不算看过，回到前台再消除。
    visibility.mockReturnValue('hidden')
    await render(true)
    expect(mark()).not.toBeNull()
    visibility.mockReturnValue('visible')
    await act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(mark()).toBeNull()
    await render(false)
    await publish('done')
    expect(mark()).toBeNull()
    expect(Object.values(readTerminalSeen())).toEqual([{ 'term-1': true }])

    await publish('working')
    await publish('done')
    expect(mark()).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    visibility.mockRestore()
    useApp.setState(previous, true)
    vi.unstubAllGlobals()
  }
})

it.each(['idle', 'blocked', 'command', 'rebound'] as const)('正式会话的操作菜单可仅关闭终端并保留对话（%s）', async (scenario) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const conn = { id: 'desktop', host: 'localhost', port: 38500, token: '', fp: 'test', name: '电脑', desktopName: '电脑', createdAt: 0 }
  const terminal = (sessionId: string): TermInfo => ({
    termId: 'term-1', cwd: '/project', shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true, alive: true,
    lastSeq: 0, cols: 80, rows: 24, startedAt: 0, agent: { kind: 'claude', sessionId },
    status: scenario === 'blocked' ? { state: 'blocked', kind: 'permission', source: 'hook' }
      : scenario === 'command' ? { state: 'done', backgroundTasks: 1, backgroundCommands: 1, source: 'hook' } : undefined,
  })
  const archiveConversation = vi.fn()
  const rpc = vi.fn(async (_conn: unknown, method: string, _params?: unknown) => method === 'mobile.term.list'
    ? { terminals: [terminal(scenario === 'rebound' ? 'other' : thread.id)] } : {})
  const closed = () => rpc.mock.calls.filter(([, method]) => method === 'mobile.term.close').map(([, , params]) => params)
  const dialog = HTMLDialogElement.prototype
  const methods = ['showModal', 'close'] as const
  const descriptors = methods.map((method) => Object.getOwnPropertyDescriptor(dialog, method))
  for (const method of methods) Object.defineProperty(dialog, method, { configurable: true, value: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((item) => item.textContent === label)!
  setGateway({ rpc } as unknown as Gateway)
  try {
    useApp.setState({
      activeId: conn.id, connections: [conn], eventsConnected: true, archiveConversation,
      agentSettings: { defaultAgent: 'claude', agentTerminals: true, terminalEnabled: true, agents: {} },
      targetStates: { remote: { id: 'remote', state: 'ready' } },
    })
    publishProjectTerminals(conn.id, project, [terminal(thread.id)])
    await act(() => root.render(<WorkspaceThreadRow thread={thread} project={project} onOpen={vi.fn()} />))
    // 只剩后台命令时照常提示结果，关闭前仍先确认。
    if (scenario === 'command') expect(host.querySelector('.qn-thread-status [aria-label="有新结果"]')).toBeTruthy()
    await act(() => host.querySelector<HTMLButtonElement>('.qn-list-action')!.click())
    await act(() => button('仅关闭终端').click())
    if (scenario === 'rebound') {
      expect(closed()).toEqual([])
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('终端关联已变化')
      return
    }
    if (scenario === 'blocked' || scenario === 'command') {
      expect(closed()).toEqual([])
      await act(() => button('关闭').click())
    }
    expect(closed()).toEqual([{ targetId: 'remote', projectId: 'project', termId: 'term-1' }])
    expect(archiveConversation).not.toHaveBeenCalled()
    expect(host.querySelector('.qn-thread-content')).not.toBeNull()
    expect(host.querySelector('[aria-label="在终端中运行，点按转到终端"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    methods.forEach((method, index) => {
      if (descriptors[index]) Object.defineProperty(dialog, method, descriptors[index]!)
      else Reflect.deleteProperty(dialog, method)
    })
    setGateway(null)
    useApp.setState(previous, true)
    vi.unstubAllGlobals()
  }
})
