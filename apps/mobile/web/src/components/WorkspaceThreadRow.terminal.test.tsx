// @vitest-environment jsdom
import type { TermInfo } from '@qn/protocol'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { publishProjectTerminals, useAgentTerminals } from '../agentTerminals'
import { archivedThreadKey, parseMobileAgents } from '../agents'
import { setGateway, type Gateway } from '../client'
import { useApp } from '../store'
import { closeTerminalLaunch, useTerminalLaunch } from '../terminalLaunch'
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
  useAgentTerminals.setState({ projects: {} })
  closeTerminalLaunch()
  clearToasts()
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
    closeTerminalLaunch()
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
    expect(useTerminalLaunch.getState().request).toMatchObject({ desktopId: 'desktop', project, launch: { kind: 'claude', from: 'session' } })
    expect(openThread).not.toHaveBeenCalled()

    closeTerminalLaunch()
    await act(() => useApp.setState({ agentSettings: null }))
    await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-content')!.click())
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

it('首条消息前各列表直接接回原终端，历史到达后只保留正式行', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const workspace = useWorkspace.getState()
  const desktopId = 'desktop'
  const settings = { defaultAgent: 'claude', agents: {}, agentTerminals: true, terminalEnabled: true } as const
  const terminal: TermInfo = {
    termId: 'new', cwd: project.path, shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true,
    alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 20, terminalChat: true,
    agent: { kind: 'claude', sessionId: thread.id },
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
    expect(host.querySelector('.qn-thread-archive')).toBeNull()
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

it('工作台冷启动按目标发现空项目的第一条终端聊天，先前的轮询回包不能覆盖手机新建的终端', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = useApp.getState()
  const workspace = useWorkspace.getState()
  const conn = { id: 'desktop', host: 'localhost', port: 38500, token: '', fp: 'test', name: '电脑', desktopName: '电脑', createdAt: 0 }
  const terminal: TermInfo = {
    termId: 'desktop-pty', cwd: project.path, shell: 'claude', args: [], pid: 1, backend: 'python', supportsResize: true,
    alive: true, lastSeq: 0, cols: 80, rows: 24, startedAt: 20, terminalChat: true,
    agent: { kind: 'claude', sessionId: thread.id },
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
        agentSettings: parseMobileAgents({ agentTerminals: true, terminalEnabled: true, terminalChatDiscovery: true }),
      })
      useWorkspace.setState({ tab: 'sessions', threads: {}, loadProjects: vi.fn(),
        projects: { [conn.id]: { items, loading: false, error: false, loaded: true } } })
      root.render(<WorkspaceHome />)
    })
    expect(rpc.mock.calls).toEqual([
      [conn, 'mobile.term.list', { targetId: 'remote', projectIds: ['project', 'second'] }],
      [conn, 'mobile.term.list', { targetId: 'remote', projectId: 'project' }],
    ])
    expect(host.querySelectorAll('.qn-thread-content')).toHaveLength(1)
    await act(() => {
      publishProjectTerminals(conn.id, project, [terminal, {
        ...terminal, termId: 'phone-pty', startedAt: 30, agent: { kind: 'claude', sessionId: 'second' },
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
