// @vitest-environment jsdom
import { act, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { applyNotification, CodexRpc } from '@qn/codex-client'
import { LOCAL_TARGET, type Project, type SshTarget } from '../../../../shared/backendApi'
import { useSettings } from '../../features/settings/settingsStore'
import { sessionKey } from '../../lib/agents'
import { BackendCodexTransport } from '../../lib/codexTransport'
import type { ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useProjects } from '../../store/projects'
import { useTargets } from '../../store/targets'
import { TooltipProvider } from '../primitives'
import { ProjectTree } from './ProjectTree'
import { Sidebar } from './Sidebar'

it('从项目菜单收起和展开会话列表时保留当前会话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const target: SshTarget = {
    id: 'project-menu-test', kind: 'ssh', name: '远端', host: 'example', port: 22, username: 'user', auth: { kind: 'agent' },
  }
  const project: Project = { id: 'qingcode', targetId: target.id, name: 'QingCode', path: '/qingcode', lastOpenedAt: 0, trusted: true }
  const other: Project = { ...project, id: 'other', name: '其他项目', path: '/other' }
  const select = vi.fn(async () => undefined)
  useProjects.setState({
    byTarget: { [target.id]: { projects: [project, other], loading: false, error: null } },
    treeByTarget: new Map([[target.id, { projectId: project.id, collapsedIds: [] }]]),
    targetId: target.id, selectedId: project.id, load: vi.fn(async () => undefined), select,
  })
  useTargets.setState({ selectedId: target.id })
  useCodex.setState({ currentTargetId: target.id, currentCwd: project.path, currentThreadId: 'current' })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const list = (name: string) => host.querySelector(`[aria-label="${name}对话列表"]`)
  const onSelectTarget = vi.fn()
  const onConnect = vi.fn()
  const onCollapseTarget = vi.fn()
  const actions = { onAdd: vi.fn(), onEdit: vi.fn(), onSelect: vi.fn(), onConnect, onDisconnect: vi.fn(), onForgetSecret: vi.fn() }

  try {
    await act(() => root.render(<TooltipProvider><ProjectTree target={target} onSelectTarget={onSelectTarget} mixed={{ actions, onCollapseTarget }} /></TooltipProvider>))
    const header = host.querySelector<HTMLElement>('[title="QingCode"]')!.closest('button')!
    const trigger = header.parentElement!.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    const disclosure = header.parentElement!.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    const selectAction = async (label: string) => {
      await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
      const action = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((entry) => entry.textContent?.trim() === label)
      expect(action).toBeTruthy()
      await act(() => action!.click())
    }

    expect(list(project.name)).toBeTruthy()
    expect(disclosure.querySelector('svg text')?.textContent).toBe('Q')
    expect(disclosure.querySelector('.lucide-chevron-down')).toBeTruthy()
    await selectAction('收起')
    expect(disclosure.getAttribute('aria-expanded')).toBe('false')
    expect(disclosure.querySelector('svg text')?.textContent).toBe('Q')
    expect(disclosure.querySelector('.lucide-chevron-right')).toBeTruthy()
    expect(list(project.name)).toBeNull()
    expect(list(other.name)).toBeTruthy()
    expect(useCodex.getState().currentThreadId).toBe('current')

    await selectAction('展开')
    expect(disclosure.getAttribute('aria-expanded')).toBe('true')
    expect(list(project.name)).toBeTruthy()
    expect(select).not.toHaveBeenCalled()
    expect(onSelectTarget).not.toHaveBeenCalled()
    await act(() => disclosure.click())
    expect(list(project.name)).toBeNull()
    await act(() => header.click())
    expect(list(project.name)).toBeTruthy()

    // 散开时没有主机标题，主机级操作在项目菜单里。
    await selectAction('连接')
    expect(onConnect).toHaveBeenCalledWith(target.id)
    await selectAction('折叠此主机')
    expect(onCollapseTarget).toHaveBeenCalled()
    const otherHeader = host.querySelector<HTMLElement>('[title="其他项目"]')!.closest('button')!
    await act(() => otherHeader.click())
    expect(select).toHaveBeenCalledWith(other)
    expect(list(other.name)).toBeTruthy()
  } finally {
    await act(() => root.unmount())
    host.remove()
    localStorage.removeItem(`qn.projects.tree.${target.id}`)
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it('项目默认展开并预览 10 条，增减条数时保留当前对话，显示更多只临时生效', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const originalSettings = useSettings.getState().settings
  const targetId = LOCAL_TARGET.id
  const project: Project = { id: 'preview', targetId, name: '预览项目', path: '/preview', lastOpenedAt: 0, trusted: true }
  const cwd = project.path
  const threads: ThreadSummary[] = Array.from({ length: 21 }, (_, index) => ({
    id: String(index), title: `对话 ${index}`, preview: '', agent: 'codex', cwd, updatedAt: 21 - index,
  }))
  useProjects.setState({
    byTarget: { [targetId]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map(), targetId, selectedId: project.id, load: vi.fn(async () => undefined),
  })
  useTargets.setState({ selectedId: targetId, states: { [targetId]: { id: targetId, state: 'ready' } } })
  useCodex.setState({
    currentTargetId: targetId, currentCwd: cwd, currentAgent: 'codex', currentThreadId: '20',
    threadLists: { [JSON.stringify([targetId, cwd])]: { targetId, cwd, threads, loading: false, error: null } },
    refreshThreads: vi.fn(async () => undefined),
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const rows = () => host.querySelectorAll('[role="group"][aria-label="预览项目对话列表"] button[aria-busy]')
  const more = () => host.querySelector<HTMLButtonElement>('[role="group"][aria-label="预览项目对话列表"] button[aria-expanded]')!
  const disclosure = () => host.querySelector<HTMLButtonElement>('button[aria-controls][aria-expanded]')!
  const setCount = (sessionPreviewCount: number) => useSettings.setState({
    settings: { ...originalSettings, general: { ...originalSettings.general, sessionPreviewCount } },
  })

  try {
    await act(() => root.render(<TooltipProvider><ProjectTree target={LOCAL_TARGET} onSelectTarget={vi.fn()} /></TooltipProvider>))
    expect(disclosure().getAttribute('aria-expanded')).toBe('true')
    expect(rows()).toHaveLength(10)
    expect(rows()[9]?.textContent).toBe('对话 20')
    expect(more().textContent).toBe('显示更多（11 条）')

    await act(() => setCount(20))
    expect(rows()).toHaveLength(20)
    expect(more().textContent).toBe('显示更多（1 条）')
    await act(() => setCount(1))
    expect(rows()).toHaveLength(1)
    expect(rows()[0]?.getAttribute('aria-current')).toBe('true')
    await act(() => more().click())
    expect(rows()).toHaveLength(21)
    expect(more().textContent).toBe('收起')
    await act(() => more().click())
    expect(rows()).toHaveLength(1)
    await act(() => more().click())
    await act(() => disclosure().click())
    expect(rows()).toHaveLength(0)
    await act(() => disclosure().click())
    expect(rows()).toHaveLength(1)
  } finally {
    await act(() => root.unmount())
    host.remove()
    localStorage.removeItem(`qn.projects.tree.${targetId}`)
    useSettings.setState({ settings: originalSettings })
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it('从项目菜单进入批量管理后可多选，全选时跳过活动项并保留归档失败项供重试', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalProjects = useProjects.getState()
  const originalTargets = useTargets.getState()
  const originalCodex = useCodex.getState()
  const targetId = LOCAL_TARGET.id
  const project: Project = { id: 'manage-test', targetId, name: '批量操作测试', path: '/manage-test', lastOpenedAt: 0, trusted: true }
  const cwd = project.path
  const key = JSON.stringify([targetId, cwd])
  const first: ThreadSummary = { id: 'idle', title: '空闲对话', agent: 'codex', cwd, updatedAt: 0, preview: '' }
  const blocked: ThreadSummary = { ...first, id: 'blocked', title: '可以重试的对话', agent: 'claude' }
  const active: ThreadSummary = { ...first, id: 'running', title: '活动对话', activity: 'running' }
  const list = { targetId, cwd, threads: [first, blocked, active], loading: false, error: null }
  const archiveProjectThreads = vi.fn()
    .mockImplementationOnce(async () => {
      useCodex.setState({ threadLists: { [key]: { ...list, threads: [blocked, active] } } })
      return new Map([['claude:blocked', '对话暂时不可归档']])
    })
    .mockImplementationOnce(async () => {
      useCodex.setState({ threadLists: { [key]: { ...list, threads: [active] } } })
      return new Map()
    })
  useProjects.setState({
    byTarget: { [targetId]: { projects: [project], loading: false, error: null } },
    treeByTarget: new Map([[targetId, { projectId: null, collapsedIds: [project.id] }]]),
    load: vi.fn(async () => undefined),
  })
  useTargets.setState({ states: { [targetId]: { id: targetId, state: 'ready' } } })
  useCodex.setState({ threadLists: { [key]: list }, refreshThreads: vi.fn(async () => undefined), archiveProjectThreads })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)

  try {
    await act(() => root.render(<TooltipProvider><ProjectTree target={LOCAL_TARGET} onSelectTarget={vi.fn()} /></TooltipProvider>))
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="更多操作"]')!
    await act(() => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    const menuItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === '批量管理')!
    await act(() => menuItem.click())

    const dialog = document.querySelector('[role="dialog"]')!
    const checkbox = (label: string) => Array.from(dialog.querySelectorAll<HTMLButtonElement>('[role="checkbox"]'))
      .find((button) => button.closest('label')?.textContent?.includes(label))!
    const archive = Array.from(dialog.querySelectorAll('button')).find((button) => button.textContent?.trim() === '批量归档')!
    expect(dialog.querySelector('h2')?.textContent).toBe('批量管理')
    expect(checkbox('活动对话').disabled).toBe(true)
    expect(archive.disabled).toBe(true)
    await act(() => checkbox('全选可归档对话').click())
    expect(checkbox('空闲对话').getAttribute('aria-checked')).toBe('true')
    expect(checkbox('活动对话').getAttribute('aria-checked')).toBe('false')
    await act(() => archive.click())
    expect(archiveProjectThreads).toHaveBeenNthCalledWith(1, targetId, cwd, [first, blocked])
    expect(dialog.textContent).toContain('已归档 1 个对话')
    expect(dialog.textContent).toContain('对话暂时不可归档')
    expect(checkbox('可以重试的对话').getAttribute('aria-checked')).toBe('true')
    await act(() => archive.click())
    expect(archiveProjectThreads).toHaveBeenNthCalledWith(2, targetId, cwd, [blocked])
    expect(dialog.textContent).toContain('已归档 2 个对话')
    expect(dialog.querySelector('[role="alert"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useProjects.setState(originalProjects, true)
    useTargets.setState(originalTargets, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})

it('用铃铛临时提前活动会话、项目和目标，再点恢复工作区顺序', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const originalTargets = useTargets.getState()
  const originalProjects = useProjects.getState()
  const originalCodex = useCodex.getState()
  const remote: SshTarget = {
    id: 'remote', kind: 'ssh', name: '远端', host: 'example', port: 22, username: 'user', auth: { kind: 'agent' },
  }
  const quiet: Project = { id: 'quiet', targetId: remote.id, name: '空闲项目', path: '/quiet', lastOpenedAt: 0, trusted: true }
  const busy: Project = { id: 'busy', targetId: remote.id, name: '活动项目', path: '/busy', lastOpenedAt: 0, trusted: true }
  const projectList = { projects: [quiet, busy], loading: false, error: null }
  const activeThreadId = '10'
  const threads: ThreadSummary[] = Array.from({ length: 11 }, (_, index) => ({
    id: String(index), title: `对话 ${index}`, preview: '', agent: 'codex', cwd: busy.path, updatedAt: 11 - index,
    activity: String(index) === activeThreadId ? 'pending' : 'idle',
  }))
  const key = JSON.stringify([remote.id, busy.path])
  const list = { targetId: remote.id, cwd: busy.path, threads, loading: false, error: null }
  useTargets.setState({
    targets: [LOCAL_TARGET, remote], sidebarIds: [remote.id], selectedId: LOCAL_TARGET.id, loaded: true,
    states: { [remote.id]: { id: remote.id, state: 'ready' } },
  })
  useProjects.setState({
    byTarget: { [remote.id]: projectList },
    treeByTarget: new Map([[remote.id, { projectId: null, collapsedIds: [quiet.id] }]]),
    load: vi.fn(async () => undefined),
  })
  const agentKey = sessionKey(remote.id, 'codex')
  const transport = new BackendCodexTransport(remote.id)
  const rpc = new CodexRpc(transport)
  useCodex.setState({
    threadLists: { [key]: list }, refreshThreads: vi.fn(async () => undefined),
    sessions: { [agentKey]: {
      key: agentKey, targetId: remote.id, agent: 'codex', transport, rpc,
      state: { threads: { [activeThreadId]: {
        id: activeThreadId, activity: 'pending', status: 'running', activeTurnId: 'turn', pendingApprovals: [],
        items: [{ id: 'reply', kind: 'agent', text: '', streaming: true }],
      } } },
      threadsAwaitingResume: new Set(), opened: false, openedConfig: null,
      opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const noop = () => {}
  const render = vi.fn()
  const append = () => act(() => useCodex.setState((state) => {
    const session = state.sessions[agentKey]!
    const next = applyNotification(session.state, {
      method: 'item/agentMessage/delta', params: { threadId: activeThreadId, turnId: 'turn', itemId: 'reply', delta: '正文增量' },
    })
    return { sessions: { ...state.sessions, [agentKey]: { ...session, state: next } } }
  }))

  try {
    await act(() => root.render(
      <TooltipProvider>
        <Profiler id="sidebar" onRender={render}>
          <Sidebar onImport={noop} onMobile={noop} onSettings={noop}
            onAdd={noop} onEdit={noop} onSelect={noop} onConnect={noop} onDisconnect={noop} onForgetSecret={noop} />
        </Profiler>
      </TooltipProvider>,
    ))
    const bell = host.querySelector<HTMLButtonElement>('button[aria-label="查看活动对话"]')!
    const targets = () => Array.from(host.querySelectorAll('section[aria-label]'), (section) => section.getAttribute('aria-label'))
    const projects = () => Array.from(host.querySelectorAll('.qn-project-tree [title$="项目"]'), (project) => project.textContent)
    const firstThread = () => host.querySelector('[aria-label="活动项目对话列表"] button')?.textContent
    expect(bell.getAttribute('aria-pressed')).toBe('false')
    expect(targets()).toEqual(['本机', '远端'])
    // 散开的目标不渲染分组标题，项目直接混排。
    expect(host.querySelector('[title*="user@example"], [title*="这台电脑"]')).toBeNull()
    expect(projects()).toEqual(['空闲项目', '活动项目'])
    expect(firstThread()).toBe('对话 0')
    expect(host.textContent).not.toContain(`对话 ${activeThreadId}`)
    render.mockClear()
    await append()
    expect(render).not.toHaveBeenCalled()

    await act(() => bell.click())
    expect(bell.getAttribute('aria-pressed')).toBe('true')
    expect(targets()).toEqual(['远端', '本机'])
    expect(projects()).toEqual(['活动项目', '空闲项目'])
    expect(firstThread()).toBe(`对话 ${activeThreadId}`)
    expect(useProjects.getState().byTarget[remote.id]).toBe(projectList)
    render.mockClear()
    await append()
    expect(useCodex.getState().sessions[agentKey]?.state.threads[activeThreadId]?.items[0]).toMatchObject({ text: '正文增量正文增量' })
    expect(render).not.toHaveBeenCalled()

    await act(() => useCodex.setState((state) => {
      const session = state.sessions[agentKey]!
      const next = applyNotification(session.state, {
        method: 'thread/status/changed', params: { threadId: activeThreadId, status: { type: 'active', activeFlags: [] } },
      })
      return { sessions: { ...state.sessions, [agentKey]: { ...session, state: next } } }
    }))
    expect(host.querySelector('[aria-label="活动项目对话列表"] [role="img"][aria-label="运行中"]')).toBeTruthy()
    expect(firstThread()).toBe(`对话 ${activeThreadId}`)

    await act(() => bell.click())
    expect(bell.getAttribute('aria-pressed')).toBe('false')
    expect(targets()).toEqual(['本机', '远端'])
    expect(projects()).toEqual(['空闲项目', '活动项目'])
    expect(firstThread()).toBe('对话 0')

    await act(() => bell.click())
    await act(() => useCodex.setState({
      sessions: {},
      threadLists: { [key]: { ...list, threads: threads.map((thread) => ({ ...thread, activity: 'completed' })) } },
    }))
    expect(bell.getAttribute('aria-pressed')).toBe('true')
    expect(targets()).toEqual(['本机', '远端'])
    expect(firstThread()).toBe('对话 0')

    // 切回按主机分组：出现主机标题，项目行不再标注主机名；偏好写入本地存储。
    const projectRow = () => host.querySelector('.qn-project-tree [title="空闲项目"]')!.closest('.flex.min-h-8')!
    expect(projectRow().querySelector('[title^="远端 · "]')).toBeTruthy()
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="切换为按主机分组"]')!.click())
    expect(host.querySelector('[title*="user@example"]')).toBeTruthy()
    expect(projectRow().querySelector('[title^="远端 · "]')).toBeNull()
    expect(localStorage.getItem('qn-sidebar-workspace-layout')).toBe('grouped')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="切换为混排布局"]')!.click())
    expect(host.querySelector('[title*="user@example"]')).toBeNull()
  } finally {
    localStorage.removeItem('qn-sidebar-workspace-layout')
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
    transport.dispose()
    useTargets.setState(originalTargets, true)
    useProjects.setState(originalProjects, true)
    useCodex.setState(originalCodex, true)
    vi.unstubAllGlobals()
  }
})
