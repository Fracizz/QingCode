// @vitest-environment jsdom
import { applyNotification, CodexRpc, emptyState } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { archivedThreadKey, sessionKey } from '../agents'
import { App } from '../App'
import { useMobilePreferences } from '../mobilePreferences'
import { LONG_PRESS_MS } from '../sortable'
import { useApp, type AgentSession } from '../store'
import { MobileCodexTransport } from '../transport'
import type { Connection, Target } from '../types'
import { useWorkspace, type WorkspaceThread } from '../workspace'
import { SessionSwitcher } from './SessionSwitcher'
import { ThreadsPage } from './ThreadsPage'
import { WorkspaceHome } from './WorkspaceHome'

function mockDialogMethods() {
  const dialog = HTMLDialogElement.prototype
  const methods = {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  }
  const originals = Object.entries(methods).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(dialog, name)
    Object.defineProperty(dialog, name, { value, configurable: true })
    return { name, descriptor }
  })
  return () => {
    for (const { name, descriptor } of originals) {
      if (descriptor) Object.defineProperty(dialog, name, descriptor)
      else Reflect.deleteProperty(dialog, name)
    }
  }
}

it('离线冷开时可从缓存项目打开新建对话入口', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const restoreDialog = mockDialogMethods()
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const desktopId = 'offline-project'
  const conn: Connection = { id: desktopId, host: '127.0.0.1', port: 38500, fp: 'test', token: '', name: '电脑', desktopName: '电脑', createdAt: 0 }
  const project = { id: 'demo', targetId: 'ssh-offline', name: '示例项目', path: '/demo', lastOpenedAt: 0 }
  const thread: WorkspaceThread = { id: 'history', title: '缓存对话', preview: '', cwd: project.path,
    updatedAt: 1, agent: 'codex', targetId: project.targetId, projectId: project.id }
  const newChat = () => host.querySelector<HTMLButtonElement>('[aria-label="在 示例项目 新建对话"]')

  try {
    await act(() => {
      useApp.setState({ connections: [conn], activeId: desktopId, eventsConnected: false, targets: [], cachedQuotaTargets: [], needsRepair: {} })
      useWorkspace.setState({ tab: 'sessions', threads: { [desktopId]: [thread] },
        projects: { [desktopId]: { items: [project], error: false, loading: false, loaded: false } } })
      root.render(<WorkspaceHome />)
    })
    expect(host.textContent).toContain('缓存对话')
    expect(newChat()?.disabled).toBe(false)
    await act(() => useWorkspace.setState({ tab: 'projects' }))
    expect(host.textContent).toContain('示例项目')
    expect(newChat()?.disabled).toBe(false)
    await act(() => newChat()?.click())
    expect(document.body.textContent).toContain('新对话将在本机保存')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(app)
    useWorkspace.setState(workspace)
    restoreDialog()
    vi.unstubAllGlobals()
  }
})

it('首条消息还在发送时返回，工作台和项目对话列表都显示该对话，送达后只留正式行', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const conn: Connection = { id: 'sending', host: '127.0.0.1', port: 38500, fp: 'test', token: '', name: '电脑', desktopName: '电脑', createdAt: 0 }
  const project = { id: 'demo', targetId: 'local', name: '示例项目', path: '/demo', lastOpenedAt: 0 }
  const thread = (id: string, title: string): WorkspaceThread => ({ id, title, preview: title, cwd: project.path,
    updatedAt: 1, agent: 'codex', targetId: project.targetId, projectId: project.id })
  const pending = { createId: 'create', sendId: 'send', sentAt: 2, text: '帮我看看日志', annotations: [], attachments: [],
    delegate: false, prefs: { model: null, effort: null, serviceTier: null } }
  const draft = { id: 'draft', desktopId: conn.id, fp: conn.fp, project, agent: 'codex' as const, pending }
  const rows = () => [...host.querySelectorAll<HTMLButtonElement>('.qn-thread-content')]
  const openSavedLocalDraft = vi.fn(() => true)
  try {
    await act(() => {
      useApp.setState({ connections: [conn], activeId: conn.id, eventsConnected: false, targets: [], cachedQuotaTargets: [], needsRepair: {},
        projects: [project], selectedTargetId: project.targetId, selectedProjectId: project.id, threads: [thread('old', '旧对话')],
        refreshThreads: vi.fn(async () => undefined), openSavedLocalDraft,
        localDrafts: { draft, unsent: { ...draft, id: 'unsent', pending: undefined }, other: { ...draft, id: 'other', desktopId: 'other' } } })
      useWorkspace.setState({ tab: 'sessions', threads: { [conn.id]: [thread('old', '旧对话')] },
        projects: { [conn.id]: { items: [project], error: false, loading: false, loaded: true } } })
      root.render(<><WorkspaceHome /><ThreadsPage /></>)
    })
    // 两个列表各有待发送行和旧对话，待发送的排在前面。
    expect(rows()).toHaveLength(4)
    for (const index of [0, 2]) {
      expect(rows()[index]!.textContent).toContain('待发送')
      expect(rows()[index]!.textContent).toContain('帮我看看日志')
    }
    await act(() => rows()[0]!.click())
    expect(openSavedLocalDraft).toHaveBeenCalledWith('draft', expect.objectContaining({ project }))

    await act(() => {
      const listed = [thread('created', '帮我看看日志'), thread('old', '旧对话')]
      useApp.setState({ threads: listed, localDrafts: { draft: { ...draft, pending: { ...pending, threadId: 'created' } } } })
      useWorkspace.setState({ threads: { [conn.id]: listed } })
    })
    expect(rows()).toHaveLength(4)
    expect(host.textContent).not.toContain('待发送')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(app)
    useWorkspace.setState(workspace)
    vi.unstubAllGlobals()
  }
})

it('工作台和切换对话在旧项目缓存清理前也会隐藏已移除目标', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const desktopId = 'removed-target-desktop'
  const present = { id: 'present', targetId: 'local', name: '可用项目', path: '/present', lastOpenedAt: 0 }
  const removed = { id: 'removed', targetId: 'deleted-ssh', name: '旧主机项目', path: '/removed', lastOpenedAt: 0 }
  const items = [present, removed]
  const threads: WorkspaceThread[] = items.map((project) => ({
    id: project.id, title: `${project.name}对话`, preview: '', cwd: project.path, agent: 'codex',
    updatedAt: 1, targetId: project.targetId, projectId: project.id,
  }))
  try {
    await act(() => {
      useApp.setState({ activeId: desktopId, eventsConnected: false, targets: [{ id: 'local', kind: 'local', name: '本机' }], projects: items })
      useWorkspace.setState({ tab: 'sessions', projects: { [desktopId]: { items, loading: false, error: false, loaded: true } },
        threads: { [desktopId]: threads } })
      root.render(<><WorkspaceHome /><SessionSwitcher sidebar onClose={() => {}} /></>)
    })
    expect(host.querySelector('.qn-workspace-home')?.textContent).toContain('可用项目对话')
    expect(host.querySelector('.qn-session-sidebar')?.textContent).toContain('可用项目对话')
    expect(host.textContent).not.toContain('旧主机项目')
    await act(() => useWorkspace.setState({ tab: 'projects' }))
    expect(host.querySelector('.qn-workspace-home')?.textContent).toContain('可用项目')
    expect(host.textContent).not.toContain('旧主机项目')
  } finally {
    await act(() => root.unmount())
    useApp.setState(app)
    useWorkspace.setState(workspace)
    vi.unstubAllGlobals()
  }
})

it('工作台和切换对话隐藏已禁用主机的项目，重新启用后恢复', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const desktopId = 'disabled-target-desktop'
  const items = [
    { id: 'present', targetId: 'local', name: '可用项目', path: '/present', lastOpenedAt: 0 },
    { id: 'hidden', targetId: 'ssh-off', name: '禁用主机项目', path: '/hidden', lastOpenedAt: 0 },
  ]
  const threads: WorkspaceThread[] = items.map((project) => ({
    id: project.id, title: `${project.name}对话`, preview: '', cwd: project.path, agent: 'codex',
    updatedAt: 1, targetId: project.targetId, projectId: project.id,
  }))
  const targets = (enabled: boolean): Target[] => [{ id: 'local', kind: 'local', name: '本机' },
    { id: 'ssh-off', kind: 'direct', name: '远端', host: 'example', port: 47390, enabled }]
  const home = () => host.querySelector('.qn-workspace-home')?.textContent
  const switcher = () => host.querySelector('.qn-session-sidebar')?.textContent
  try {
    await act(() => {
      useApp.setState({ activeId: desktopId, eventsConnected: false, targets: targets(false), projects: items })
      useWorkspace.setState({ tab: 'sessions', projects: { [desktopId]: { items, loading: false, error: false, loaded: true } },
        threads: { [desktopId]: threads } })
      root.render(<><WorkspaceHome /><SessionSwitcher sidebar onClose={() => {}} /></>)
    })
    expect(home()).toContain('可用项目对话')
    expect(switcher()).toContain('可用项目对话')
    expect(host.textContent).not.toContain('禁用主机项目')
    await act(() => useWorkspace.setState({ tab: 'projects' }))
    expect(home()).toContain('可用项目')
    expect(host.textContent).not.toContain('禁用主机项目')
    // 离线冷开时只有缓存的主机列表，也要隐藏。
    await act(() => useApp.setState({ targets: [], cachedQuotaTargets: targets(false) }))
    expect(home()).toContain('可用项目')
    expect(home()).not.toContain('禁用主机项目')
    await act(() => useApp.setState({ targets: targets(true), cachedQuotaTargets: [] }))
    expect(home()).toContain('禁用主机项目')
    expect(switcher()).toContain('禁用主机项目对话')
    await act(() => useApp.setState({ targets: targets(true).map((target) =>
      target.kind === 'local' ? { ...target, enabled: false } : target) }))
    expect(home()).not.toContain('可用项目')
    expect(switcher()).not.toContain('可用项目对话')
    expect(home()).toContain('禁用主机项目')
  } finally {
    await act(() => root.unmount())
    useApp.setState(app)
    useWorkspace.setState(workspace)
    vi.unstubAllGlobals()
  }
})

it('项目对话数控制整组折叠，显示更多只调整预览条数，搜索显示匹配会话', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const preferences = useMobilePreferences.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const desktopId = 'preview-desktop'
  const connection: Connection = {
    id: desktopId, host: '127.0.0.1', port: 38500, name: '电脑', desktopName: '电脑', token: '', fp: 'test', createdAt: 0,
  }
  const project = { id: 'demo', targetId: 'local', name: '示例项目', path: '/demo', lastOpenedAt: 0 }
  const threads = Array.from({ length: 23 }, (_, index): WorkspaceThread => ({
    id: `thread-${index}`, title: `对话 ${index + 1}`, preview: '', cwd: project.path,
    updatedAt: index, agent: 'codex', targetId: project.targetId, projectId: project.id,
  }))
  const rows = () => host.querySelectorAll('.qn-thread-row')
  const more = () => host.querySelector<HTMLButtonElement>('.qn-session-more')!
  const toggle = () => host.querySelector<HTMLButtonElement>('.qn-project-thread-toggle')

  try {
    await act(() => {
      useApp.setState({ activeId: desktopId, connections: [connection], eventsConnected: false })
      useWorkspace.setState({
        tab: 'sessions',
        projects: { [desktopId]: { loading: false, error: false, loaded: true, items: [project] } },
        threads: { [desktopId]: threads },
      })
      root.render(<WorkspaceHome />)
    })
    const groupToggle = toggle()!
    const title = host.querySelector<HTMLButtonElement>('button.qn-group-title')!
    const groupList = host.querySelector<HTMLElement>(`[id="${groupToggle.getAttribute('aria-controls')}"]`)!
    expect(title.nextElementSibling).toBe(groupToggle)
    expect(groupToggle.textContent).toBe('23')
    expect(groupToggle.getAttribute('aria-label')).toBe('示例项目，23 条对话')
    expect(groupToggle.getAttribute('aria-expanded')).toBe('true')
    expect(rows()).toHaveLength(6)
    expect(more().textContent).toBe('显示更多（17 条）')

    await act(() => useMobilePreferences.setState({ sessionPreviewCount: 10 }))
    expect(rows()).toHaveLength(10)
    expect(more().textContent).toBe('显示更多（13 条）')
    await act(() => more().click())
    expect(rows()).toHaveLength(20)
    expect(more().textContent).toBe('显示更多（3 条）')
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="收起 · 示例项目"]')!.click())
    expect(rows()).toHaveLength(10)
    await act(() => more().click())
    await act(() => more().click())
    expect(rows()).toHaveLength(23)
    expect(more().textContent).toBe('收起')
    expect(groupToggle.getAttribute('aria-expanded')).toBe('true')
    await act(() => more().click())
    expect(rows()).toHaveLength(10)

    await act(() => groupToggle.click())
    expect(groupToggle.getAttribute('aria-expanded')).toBe('false')
    expect(groupList.hidden).toBe(true)
    expect(rows()).toHaveLength(0)

    const search = host.querySelector<HTMLInputElement>('input[type="search"]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '对话 12')
    await act(() => { search.dispatchEvent(new Event('input', { bubbles: true })) })
    expect(title.disabled).toBe(true)
    expect(toggle()).toBeNull()
    expect(host.querySelector('.qn-project-thread-count .sr-only')?.textContent).toBe('1 条对话')
    expect(rows()).toHaveLength(1)

    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="清空搜索"]')!.click())
    expect(title.disabled).toBe(false)
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false')
    expect(groupList.hidden).toBe(true)
    await act(() => toggle()!.click())
    expect(toggle()?.getAttribute('aria-expanded')).toBe('true')
    expect(groupList.hidden).toBe(false)
    expect(rows()).toHaveLength(10)
  } finally {
    await act(() => root.unmount())
    useApp.setState(app)
    useWorkspace.setState(workspace)
    useMobilePreferences.setState(preferences)
    vi.unstubAllGlobals()
  }
})

it.each([['工作台', WorkspaceHome], ['项目对话页', ThreadsPage]] as const)('%s 的重命名弹层不会触发会话排序', async (_, Page) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const restoreDialog = mockDialogMethods()
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const connection: Connection = {
    id: 'sorting-desktop', host: 'localhost', port: 38500, name: '电脑', desktopName: '电脑', token: '', fp: 'test', createdAt: 0,
  }
  const project = { id: 'demo', targetId: 'local', name: '示例项目', path: '/demo', lastOpenedAt: 0 }
  const threads: WorkspaceThread[] = ['第一条', '第二条'].map((title, index) => ({
    id: `thread-${index}`, title, preview: '', cwd: project.path, updatedAt: 2 - index,
    agent: 'codex', targetId: project.targetId, projectId: project.id,
  }))

  function touch(target: Element, type: 'touchstart' | 'touchmove' | 'touchend', y: number) {
    const point = { identifier: 1, clientX: 80, clientY: y }
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(event, { touches: type === 'touchend' ? [] : [point], changedTouches: [point] })
    target.dispatchEvent(event)
  }

  try {
    await act(() => {
      useApp.setState({ activeId: connection.id, connections: [connection], eventsConnected: false, selectedProjectId: project.id,
        projects: [project], threads, refreshThreads: vi.fn().mockResolvedValue(undefined) })
      useWorkspace.setState({ tab: 'sessions', projects: { [connection.id]: { loading: false, error: false, loaded: true, items: [project] } },
        threads: { [connection.id]: threads } })
      root.render(<Page />)
    })
    const list = host.querySelector<HTMLElement>('.qn-sortable[aria-label="示例项目 的对话"]')!
    const more = list.querySelector<HTMLButtonElement>('button[aria-label="第一条 的对话操作"]')!
    await act(() => more.click())
    const rename = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((button) => button.textContent === '重命名')!
    await act(() => {
      touch(rename, 'touchstart', 100)
      vi.advanceTimersByTime(LONG_PRESS_MS)
    })
    expect(list.dataset.sorting).toBe('false')
    await act(() => {
      touch(rename, 'touchend', 100)
      rename.click()
    })
    expect(document.querySelector<HTMLInputElement>('input[aria-label="对话名称"]')?.value).toBe('第一条')
    await act(() => document.querySelector<HTMLButtonElement>('dialog button[aria-label="关闭"]')!.click())

    const rows = list.querySelectorAll<HTMLElement>(':scope > [data-sort-index]')
    rows.forEach((row, index) => { row.getBoundingClientRect = () => new DOMRect(0, 48 * index, 200, 48) })
    const content = rows[1]!.querySelector('.qn-thread-content')!
    await act(() => {
      touch(content, 'touchstart', 72)
      vi.advanceTimersByTime(LONG_PRESS_MS)
    })
    expect(list.dataset.sorting).toBe('true')
    await act(() => {
      touch(content, 'touchmove', 24)
      touch(content, 'touchend', 24)
    })
    expect(list.querySelector('.qn-thread-title')?.textContent).toBe('第二条')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(app)
    useWorkspace.setState(workspace)
    restoreDialog()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 运行状态实时更新已收起项目的运行点', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const desktopId = 'running-desktop'
  const connection = { id: desktopId, host: 'localhost', port: 38500, name: '电脑', desktopName: '电脑', fp: 'test', createdAt: 0 }
  const project = { id: 'demo', targetId: 'local', name: '示例项目', path: '/demo', lastOpenedAt: 0 }
  const thread: WorkspaceThread = {
    id: 'active-thread', agent, title: '会话', preview: '', cwd: project.path, updatedAt: 0,
    targetId: project.targetId, projectId: project.id, activity: 'idle',
  }
  const archived = { ...thread, id: 'archived-thread', activity: 'running' } as const
  const key = sessionKey(project.targetId, agent)
  const transport = new MobileCodexTransport(project.targetId, async () => undefined, agent)
  const session: AgentSession = {
    key, agent, targetId: project.targetId, rpc: new CodexRpc(transport), transport, state: emptyState(),
    opened: true, opening: false, openError: null, lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
  }
  const dot = () => host.querySelector('[role="img"][aria-label="有运行中的对话"]')
  const title = () => host.querySelector<HTMLButtonElement>('button.qn-group-title')
  const toggle = () => host.querySelector<HTMLButtonElement>('button.qn-project-thread-toggle')
  const updateStatus = (status: { type: 'idle' } | { type: 'active'; activeFlags: ('waitingOnApproval' | 'waitingOnUserInput')[] }) =>
    act(() => useApp.setState(({ sessions }) => {
      const current = sessions[key]!
      const state = applyNotification(current.state, { method: 'thread/status/changed', params: { threadId: thread.id, status } })
      return { sessions: { ...sessions, [key]: { ...current, state } } }
    }))

  try {
    await act(() => {
      useApp.setState({
        activeId: desktopId, connections: [connection], eventsConnected: true, loadTargets: vi.fn().mockResolvedValue(undefined),
        targetStates: { local: { id: 'local', state: 'ready' } }, sessions: { [key]: session },
        archivedThreads: { [archivedThreadKey(desktopId, project.targetId, archived)]: true },
      })
      useWorkspace.setState({
        tab: 'sessions', loadProjects: vi.fn().mockResolvedValue(undefined),
        projects: { [desktopId]: { loading: false, error: false, loaded: true, items: [project] } },
        threads: { [desktopId]: [thread, archived] },
      })
      root.render(<WorkspaceHome />)
    })
    await act(() => toggle()?.click())
    expect(toggle()?.getAttribute('aria-expanded')).toBe('false')
    expect(toggle()?.getAttribute('aria-label')).toBe('示例项目，1 条对话')
    expect(dot()).toBeNull()

    await updateStatus({ type: 'active', activeFlags: [] })
    const details = title()?.querySelector('.qn-group-title-details')
    expect(dot()).not.toBeNull()
    expect(details?.firstElementChild?.firstElementChild).toBe(dot())
    expect(title()?.getAttribute('aria-describedby')).toBe(details?.id)
    expect(toggle()?.contains(dot())).toBe(false)
    await updateStatus({ type: 'active', activeFlags: ['waitingOnApproval'] })
    expect(dot()).toBeNull()
    await updateStatus({ type: 'active', activeFlags: ['waitingOnUserInput'] })
    expect(dot()).toBeNull()
    await updateStatus({ type: 'active', activeFlags: [] })
    expect(dot()).not.toBeNull()
    await updateStatus({ type: 'idle' })
    expect(dot()).toBeNull()

    await updateStatus({ type: 'active', activeFlags: [] })
    await act(() => useApp.setState({ eventsConnected: false }))
    expect(dot()).toBeNull()
  } finally {
    await act(() => root.unmount())
    useApp.setState(app)
    useWorkspace.setState(workspace)
    vi.unstubAllGlobals()
  }
})

it('连接状态跨标签页更新，持续失联只显示一条提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const activeTab = () => host.querySelector('nav button[aria-current="page"]')?.textContent
  const selectTab = (name: string) => [...host.querySelectorAll('nav button')]
    .find((button) => button.textContent === name) as HTMLButtonElement
  const loadProjects = vi.fn().mockResolvedValue(undefined)
  const warning = '暂时无法连接电脑，正在自动重试。'

  try {
    await act(() => {
      useApp.setState({
        page: 'workspace',
        booting: false,
        activeId: 'desktop',
        connections: [{ id: 'desktop', name: '测试电脑', host: '127.0.0.1', port: 38500,
          desktopName: '测试电脑', token: '', fp: '', createdAt: 0 }],
        eventsConnected: true,
        connectionLatencyMs: { desktop: 368 },
        init: () => () => undefined,
        loadTargets: vi.fn().mockResolvedValue(undefined),
        refreshStatuses: vi.fn().mockResolvedValue(undefined),
      })
      useWorkspace.setState({ loadProjects })
      root.render(<App />)
    })

    // 会话页顶部不再放大标题、电脑延迟和设置按钮，这些统一放在「连接」页。
    expect(activeTab()).toBe('对话')
    expect(host.querySelector('h1')).toBeNull()
    expect(host.textContent).not.toContain('368 ms')
    expect(host.querySelector('[aria-label="应用设置"]')).toBeNull()
    const refreshes = loadProjects.mock.calls.length
    await act(() => useApp.setState({ eventsConnected: false }))
    expect(host.textContent).not.toContain('368 ms')
    expect(host.textContent).not.toContain(warning)
    expect(loadProjects).toHaveBeenCalledTimes(refreshes)

    // 连上过的电脑短暂失联不打扰：5 秒内恢复就不提示，持续 5 秒才显示。
    await act(() => useApp.setState({ eventsError: warning }))
    await act(() => vi.advanceTimersByTime(4000))
    expect(host.textContent).not.toContain(warning)
    await act(() => useApp.setState({ eventsError: null }))
    await act(() => vi.advanceTimersByTime(5000))
    expect(host.textContent).not.toContain(warning)
    await act(() => useApp.setState({ eventsError: warning }))
    await act(() => vi.advanceTimersByTime(4999))
    expect(host.textContent).not.toContain(warning)
    await act(() => vi.advanceTimersByTime(1))
    const notice = host.querySelector('[role="status"]')
    expect(notice?.textContent).toContain(warning)
    await act(() => selectTab('项目').click())
    expect(activeTab()).toBe('项目')
    expect(host.querySelector('h1')).toBeNull()
    expect(host.textContent).not.toContain('368 ms')
    expect(host.querySelector('[aria-label="应用设置"]')).toBeNull()
    await act(() => selectTab('连接').click())
    expect(activeTab()).toBe('连接')
    expect(host.querySelector('h1')?.textContent).toBe('QingCode')
    expect(host.querySelector('[aria-label="应用设置"]')).not.toBeNull()
    expect(host.textContent).toContain('测试电脑')
    expect(host.textContent).not.toContain('368 ms')
    expect(host.querySelector('[role="status"]')).toBe(notice)
    expect(host.textContent?.split(warning)).toHaveLength(2)
    // 恢复后提示至少停留 2 秒再消失。
    await act(() => vi.advanceTimersByTime(500))
    await act(() => useApp.setState({ eventsConnected: true, eventsError: null }))
    expect(host.textContent).toContain(warning)
    expect(host.textContent).toContain('368 ms')
    await act(() => vi.advanceTimersByTime(1500))
    expect(host.textContent).not.toContain(warning)

    const versionWarning = '手机与电脑版的版本不兼容。手机版 0.0.5-beta.49，电脑版 0.0.5-beta.48。请检查两端更新后重试。'
    await act(() => useApp.setState({ eventsConnected: false, connectionVersionErrors: { desktop: versionWarning } }))
    expect(host.querySelector('.qn-note-error')?.textContent).toContain(versionWarning)
    expect(host.querySelector('.qn-connection-status')?.textContent).toContain('版本不兼容')
    expect(host.textContent).not.toContain('重新配对')
    await act(() => useApp.setState({ eventsConnected: true, connectionVersionErrors: {} }))
    expect(host.textContent).not.toContain(versionWarning)
  } finally {
    await act(() => root.unmount())
    useApp.setState(app)
    useWorkspace.setState(workspace)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('按名称或地址查找主机，切换项目筛选并恢复全部项目', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const restoreDialog = mockDialogMethods()
  const app = useApp.getState()
  const workspace = useWorkspace.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"][aria-expanded]')
  const option = (text: string) => [...host.querySelectorAll<HTMLButtonElement>('dialog button[aria-pressed]')]
    .find((button) => button.textContent?.startsWith(text))
  const search = () => host.querySelector<HTMLInputElement>('dialog input[type="search"]')!
  const findHost = async (query: string) => {
    const input = search()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query)
    await act(() => { input.dispatchEvent(new Event('input', { bubbles: true })) })
  }

  try {
    await act(() => {
      useApp.setState({
        activeId: 'desktop',
        loadTargets: vi.fn().mockResolvedValue(undefined),
        targets: [
          { id: 'local', name: '本机', kind: 'local' },
          { id: 'direct', name: 'CI 主机', kind: 'direct', host: '192.0.2.10', port: 47390 },
          { id: 'ssh', name: '开发机', kind: 'ssh', host: 'dev.test', port: 22, username: 'dev', auth: { kind: 'agent' } },
          { id: 'ip-name', name: '192.0.2.20', kind: 'direct', host: '192.0.2.20', port: 47390 },
          ...Array.from({ length: 4 }, (_, index) => ({ id: `runner-${index}`, name: `Runner ${index}`,
            kind: 'direct' as const, host: `runner-${index}.test`, port: 47390 })),
        ],
      })
      useWorkspace.setState({
        tab: 'projects',
        loadProjects: vi.fn().mockResolvedValue(undefined),
        projects: { desktop: { loading: false, error: false, loaded: true, items: [
          { id: 'a', targetId: 'local', name: '本地项目', path: '/local/a', lastOpenedAt: 0 },
          { id: 'b', targetId: 'direct', name: '远端项目', path: '/srv/b', lastOpenedAt: 0 },
        ] } },
      })
      root.render(<WorkspaceHome />)
    })

    expect(trigger()?.textContent).toContain('全部主机')
    expect(host.textContent).toContain('本地项目')
    expect(host.textContent).toContain('远端项目')
    expect(host.textContent).toContain('直连 · CI 主机')
    expect(option('CI 主机')).toBeUndefined()
    await act(() => trigger()?.click())
    expect(option('全部主机')?.getAttribute('aria-pressed')).toBe('true')
    expect(option('本机')?.textContent).toBe('本机')
    expect(option('192.0.2.20')?.textContent).toBe('192.0.2.20')
    expect(option('CI 主机')?.textContent).toContain('192.0.2.10')
    expect(option('开发机')?.textContent).toContain('dev.test')
    await findHost(' 开发机 ')
    expect(option('开发机')).toBeDefined()
    expect(option('CI 主机')).toBeUndefined()
    await findHost('missing-host')
    expect(host.querySelector('dialog [role="status"]')?.textContent).toBe('没有匹配的主机。')
    expect(option('全部主机')?.getAttribute('aria-pressed')).toBe('true')
    await findHost('192.0.2.10')
    expect(option('CI 主机')).toBeDefined()
    expect(option('开发机')).toBeUndefined()
    await act(() => option('CI 主机')?.click())
    expect(trigger()?.textContent).toContain('CI 主机')
    expect(trigger()?.textContent).toContain('192.0.2.10')
    expect(host.querySelector('dialog')).toBeNull()
    expect(host.textContent).not.toContain('本地项目')
    expect(host.textContent).toContain('远端项目')
    await act(() => trigger()?.click())
    expect(search().value).toBe('')
    expect(option('CI 主机')?.getAttribute('aria-pressed')).toBe('true')
    await act(() => option('全部主机')?.click())
    expect(host.textContent).toContain('本地项目')
  } finally {
    await act(() => root.unmount())
    useApp.setState(app)
    useWorkspace.setState(workspace)
    restoreDialog()
    vi.unstubAllGlobals()
  }
})
