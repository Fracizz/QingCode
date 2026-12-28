// @vitest-environment jsdom
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGateway, setGateway } from '../client'
import { CodexRpc } from '@qn/codex-client'
import { MobileCodexTransport } from '../transport'
import { useApp } from '../store'
import { clearToasts, useToasts } from '../toast'
import type { Connection } from '../types'
import { startWorkspaceObserver, useWorkspace, workspaceProjectKey, type WorkspaceThread } from '../workspace'
import { ChatPage } from './ChatPage'
import { ConnectionsPage } from './ConnectionPages'
import { PullToRefresh, usePullToRefresh } from './PullToRefresh'
import { SessionSwitcher } from './SessionSwitcher'
import { ThreadsPage } from './ThreadsPage'
import { WorkspaceHome } from './WorkspaceHome'

const start = { identifier: 1, clientX: 80, clientY: 60 }
const down = { ...start, clientY: 180 }

function touch(target: Element, type: string, changed: typeof start, touches = [changed]) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, { touches, changedTouches: [changed] })
  target.dispatchEvent(event)
  return event
}

function pull(node: Element, end = down) {
  touch(node, 'touchstart', start)
  touch(node, 'touchmove', end)
  touch(node, 'touchend', end, [])
}

let host: HTMLDivElement
let root: Root
const initialApp = useApp.getState()
const initialWorkspace = useWorkspace.getState()

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useApp.setState(initialApp)
  useWorkspace.setState(initialWorkspace)
  clearToasts()
  vi.unstubAllGlobals()
})

describe('下拉刷新手势', () => {
  it('拉过阈值后松手刷新，等待期间只发起一次请求', async () => {
    let finish!: () => void
    const refresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    await act(() => root.render(<PullToRefresh label="列表" className="qn-body" onRefresh={refresh}>内容</PullToRefresh>))
    const main = host.querySelector('main')!
    await act(() => {
      touch(main, 'touchstart', start)
      expect(touch(main, 'touchmove', down).defaultPrevented).toBe(true)
    })
    expect(host.querySelector('[role="status"]')?.textContent).toBe('松手刷新')
    expect(refresh).not.toHaveBeenCalled()
    await act(() => touch(main, 'touchend', down, []))
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在刷新…')
    await act(() => pull(main))
    expect(refresh).toHaveBeenCalledTimes(1)
    await act(() => finish())
    expect(main.getAttribute('aria-busy')).toBe('false')
    expect(host.querySelector('[role="status"]')).toBeNull()
  })

  it('拖动过程只更新提示，不重绘所在页面', async () => {
    let renders = 0
    function Page() {
      const scroll = useRef<HTMLElement>(null)
      const { indicator } = usePullToRefresh(scroll, {})
      renders++
      return <><main ref={scroll}>内容</main>{indicator}</>
    }
    await act(() => root.render(<Page />))
    const main = host.querySelector('main')!
    const before = renders
    await act(() => { touch(main, 'touchstart', start) })
    for (const clientY of [80, 110, 140, 180]) await act(() => { touch(main, 'touchmove', { ...start, clientY }) })
    expect(host.querySelector('[role="status"]')).not.toBeNull()
    expect(renders).toBe(before)
    await act(() => { touch(main, 'touchcancel', down, []) })
    expect(host.querySelector('[role="status"]')).toBeNull()
    expect(renders).toBe(before)
  })

  it('普通滚动、横滑、输入、浮层和取消的触摸不刷新', async () => {
    const refresh = vi.fn().mockResolvedValue(undefined)
    await act(() => root.render(
      <PullToRefresh label="列表" className="qn-body" onRefresh={refresh}>
        <input type="search" />
        <dialog open><p>弹层内容</p></dialog>
        <div role="menu"><button role="menuitem">菜单项</button></div>
      </PullToRefresh>,
    ))
    const main = host.querySelector('main')!
    await act(() => {
      main.scrollTop = 80
      pull(main)
      main.scrollTop = 0
      pull(main, { ...start, clientY: 80 })
      pull(host.querySelector('input')!)
      pull(host.querySelector('dialog p')!)
      pull(host.querySelector('[role="menuitem"]')!)
      touch(main, 'touchstart', start)
      expect(touch(main, 'touchmove', { ...start, clientX: 15 }).defaultPrevented).toBe(false)
      touch(main, 'touchmove', down)
      touch(main, 'touchend', down, [])
      touch(main, 'touchstart', start)
      touch(main, 'touchmove', down)
      touch(main, 'touchcancel', down, [])
      touch(main, 'touchend', down, [])
    })
    expect(refresh).not.toHaveBeenCalled()
    expect(host.querySelector('[role="status"]')).toBeNull()
  })
})

it.each([
  ['sessions', '对话'],
  ['projects', '项目'],
  ['connections', '连接'],
  ['threads', '项目对话'],
] as const)('%s 页面下拉后刷新对应数据', async (page, label) => {
  const connection: Connection = {
    id: 'desktop', host: '127.0.0.1', port: 38500, name: '电脑', desktopName: '电脑', token: '', fp: '', createdAt: 0,
  }
  const loadProjects = vi.fn().mockResolvedValue(undefined)
  const loadTargets = vi.fn().mockResolvedValue(undefined)
  const refreshStatuses = vi.fn().mockResolvedValue(undefined)
  const refreshThreads = vi.fn().mockResolvedValue(undefined)
  const tab = page === 'threads' ? 'sessions' : page
  useWorkspace.setState({ tab, loadProjects })
  useApp.setState({ activeId: connection.id, connections: [connection], eventsConnected: true, booting: false,
    loadTargets, refreshStatuses, refreshThreads })
  await act(() => root.render(page === 'threads' ? <ThreadsPage /> : page === 'connections' ? <ConnectionsPage /> : <WorkspaceHome />))
  loadTargets.mockClear()
  loadProjects.mockClear()
  refreshStatuses.mockClear()
  refreshThreads.mockClear()
  await act(() => pull(host.querySelector(`main[aria-label="${label}"]`)!))
  if (page === 'threads') {
    expect(refreshThreads).toHaveBeenCalledExactlyOnceWith({ untilFirstPage: true })
    expect(loadProjects).not.toHaveBeenCalled()
  } else if (page === 'connections') {
    expect(host.querySelector('.qn-connection-card > .qn-dot:last-child')).not.toBeNull()
    expect(host.querySelector('.qn-connection-icon .qn-dot')).toBeNull()
    expect(refreshStatuses).toHaveBeenCalledTimes(1)
    expect(loadProjects).not.toHaveBeenCalled()
  } else {
    expect(loadTargets).toHaveBeenCalledTimes(1)
    expect(loadProjects).toHaveBeenCalledExactlyOnceWith(connection.id, { reuse: false, refreshSettings: tab === 'sessions', targetsReady: expect.any(Promise) })
    expect(refreshStatuses).not.toHaveBeenCalled()
  }
  expect(useWorkspace.getState().tab).toBe(tab)
})

it('工作台下拉刷新不被慢目标拖住，晚到的列表照常显示', async () => {
  vi.useFakeTimers()
  const desktopId = 'slow'
  const slow = Promise.withResolvers<void>()
  const project = { id: 'p', targetId: 'local', name: '慢项目', path: '/p', lastOpenedAt: 0 }
  useApp.setState({ activeId: desktopId, eventsConnected: true, retryRecovery: async () => true,
    loadTargets: async () => slow.promise })
  useWorkspace.setState({ tab: 'projects', loadProjects: async (_, options) => {
    if (options?.reuse) return
    await options?.targetsReady
    useWorkspace.setState({ projects: { [desktopId]: { items: [project], loaded: true, loading: false, error: false } } })
  } })
  try {
    await act(() => root.render(<WorkspaceHome />))
    const main = host.querySelector('main')!
    await act(() => pull(main))
    expect(main.getAttribute('aria-busy')).toBe('true')
    await act(() => vi.advanceTimersByTimeAsync(1500))
    expect(main.getAttribute('aria-busy')).toBe('false')
    await act(() => slow.resolve())
    expect(main.textContent).toContain(project.name)
  } finally {
    vi.useRealTimers()
  }
})

it('断线时项目列表仍能下拉，连上后才刷新已保存的列表', async () => {
  const desktopId = 'pull-workspace'
  const project = { id: 'project', targetId: 'local', name: '已保存项目', path: '/project', lastOpenedAt: 0 }
  let complete!: (connected: boolean) => void
  const retryRecovery = vi.fn(() => new Promise<boolean>((resolve) => { complete = resolve }))
  const loadProjects = vi.fn().mockResolvedValue(undefined)
  const loadTargets = vi.fn().mockResolvedValue(undefined)
  useApp.setState({ activeId: desktopId, eventsConnected: false, loadTargets, retryRecovery })
  useWorkspace.setState({ tab: 'projects', loadProjects, projects: {
    [desktopId]: { items: [project], loading: true, loaded: true, error: false },
  } })
  await act(() => root.render(<WorkspaceHome />))
  const main = host.querySelector('main')!

  await act(() => pull(main))
  expect(main.textContent).toContain(project.name)
  expect(main.getAttribute('aria-busy')).toBe('true')
  await act(() => pull(main))
  expect(retryRecovery).toHaveBeenCalledExactlyOnceWith(false)
  expect(loadProjects).not.toHaveBeenCalled()
  expect(loadTargets).not.toHaveBeenCalled()
  await act(() => complete(false))
  expect(loadProjects).not.toHaveBeenCalled()
  expect(main.getAttribute('aria-busy')).toBe('false')

  await act(() => pull(main))
  await act(() => complete(true))
  expect(loadProjects).toHaveBeenCalledExactlyOnceWith(desktopId, { reuse: false, refreshSettings: false, targetsReady: expect.any(Promise) })
  expect(main.textContent).toContain(project.name)
})

it.each(['codex', 'claude', 'pi'] as const)('%s 消息不足一屏时下拉只读一页历史，读完后继续下拉也不刷新', async (agent) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const retryRecovery = vi.fn().mockResolvedValue(true)
  const transport = new MobileCodexTransport('local', async () => undefined)
  const rpc = new CodexRpc(transport)
  const key = `${agent}:local`
  const loadEarlierHistory = vi.fn(async (reveal: () => void) => {
    reveal()
    const session = useApp.getState().sessions[key]!
    const thread = session.state.threads.current!
    useApp.setState({ sessions: { [key]: { ...session, state: { threads: {
      current: { ...thread, historyCursor: null, items: [{ kind: 'user', id: 'old', text: '更早的提问' }, ...thread.items] },
    } } } } })
  })
  useApp.setState({ activeId: 'short', page: 'chat', selectedThreadId: 'current', selectedTargetId: 'local',
    selectedAgent: agent, eventsConnected: true, retryRecovery, loadEarlierHistory,
    sessions: { [key]: {
      key, agent, targetId: 'local', rpc, transport, opened: true, opening: false, openError: null, lastSeq: null,
      resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
      state: { threads: { current: { id: 'current', status: 'idle', activeTurnId: null, pendingApprovals: [],
        items: [{ kind: 'user', id: 'new', text: '最近的提问' }], historyCursor: { turns: 'older' } } } },
    } },
  })
  try {
    await act(() => root.render(<ChatPage />))
    const transcript = host.querySelector<HTMLElement>('.qn-chat-surface .qn-body')!
    await act(() => {
      pull(transcript, { ...start, clientX: 180, clientY: 80 })
      pull(transcript, { ...start, clientY: 20 })
    })
    expect(loadEarlierHistory).not.toHaveBeenCalled()
    await act(() => pull(transcript))
    expect(loadEarlierHistory).toHaveBeenCalledTimes(1)
    expect(transcript.textContent).toContain('更早的提问')
    expect(retryRecovery).not.toHaveBeenCalled()
    await act(() => {
      touch(transcript, 'touchstart', start)
      touch(transcript, 'touchmove', down)
    })
    expect(host.querySelector('.qn-pull-indicator')).toBeNull()
    await act(() => touch(transcript, 'touchend', down, []))
    expect(retryRecovery).not.toHaveBeenCalled()
    expect(loadEarlierHistory).toHaveBeenCalledTimes(1)
  } finally {
    rpc.dispose()
  }
})

it('对话内下拉接回原会话，普通滚动保留当前阅读位置和草稿', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const retryRecovery = vi.fn().mockResolvedValue(true)
  useApp.setState({ activeId: 'pull-chat', page: 'chat', selectedThreadId: 'current', selectedTargetId: 'local',
    eventsConnected: false, draftText: '保留草稿', retryRecovery })
  await act(() => root.render(<ChatPage />))
  const transcript = host.querySelector<HTMLElement>('.qn-chat-surface .qn-body')!
  await act(() => {
    transcript.scrollTop = 80
    pull(transcript)
  })
  expect(retryRecovery).not.toHaveBeenCalled()
  expect(transcript.scrollTop).toBe(80)
  await act(() => {
    transcript.scrollTop = 0
    pull(transcript)
  })
  expect(retryRecovery).toHaveBeenCalledExactlyOnceWith(true)
  expect(host.querySelector('.qn-chat-surface .qn-body')).toBe(transcript)
  expect(useApp.getState()).toMatchObject({ selectedThreadId: 'current', draftText: '保留草稿' })
})

it('连接页的绿点来自手机的配对事件流，HTTPS 可达时显示待连接', async () => {
  const desktop: Connection = {
    id: 'desktop', host: 'example.test', port: 38500, name: '电脑', desktopName: '电脑', fp: '', createdAt: 0,
  }
  const other = { ...desktop, id: 'other', name: '另一台电脑' }
  useApp.setState({
    activeId: desktop.id, connections: [desktop, other], booting: false, eventsConnected: true,
    connectionStatus: { desktop: 'online', other: 'online' }, connectionLatencyMs: { desktop: 32 },
    targetStates: { local: { id: 'local', state: 'ready' } },
    refreshStatuses: vi.fn().mockResolvedValue(undefined),
  })
  await act(() => root.render(<ConnectionsPage />))
  const dots = () => Array.from(host.querySelectorAll('.qn-connection-card .qn-dot'), (dot) => dot.getAttribute('aria-label'))
  expect(dots()).toEqual(['已连接', '待连接'])
  expect(host.querySelectorAll('.qn-connection-card .qn-dot[data-tone="ok"]')).toHaveLength(1)

  await act(() => useApp.setState({ eventsConnected: false }))
  expect(dots()).toEqual(['待连接', '待连接'])
  expect(host.querySelectorAll('.qn-connection-card .qn-dot[data-tone="muted"]')).toHaveLength(2)
  expect(host.textContent).toContain('32 ms')
})

it('空对话列表显示 0，单击全部对话按钮即可切换列表并提示结果', async () => {
  useWorkspace.setState({ tab: 'sessions' })
  await act(() => root.render(<WorkspaceHome />))

  const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="全部对话，0 个对话"]')!
  const list = document.getElementById(toggle.getAttribute('aria-controls')!)!
  const tap = () => toggle.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  expect(toggle.textContent).toBe('全部对话0')
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(list.textContent).toContain('还没有最近访问的对话。')

  await act(() => tap())
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(list.classList.contains('hidden')).toBe(true)
  expect(useToasts.getState().items.map(({ message }) => message)).toEqual(['已收起对话列表'])

  await act(() => tap())
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(list.classList.contains('hidden')).toBe(false)
  expect(useToasts.getState().items.map(({ message }) => message)).toEqual(['已展开对话列表'])
})

it('对话页的项目标题和计数均在原地展开或收起，从项目页仍可进入项目', async () => {
  const desktopId = 'project-collapse'
  const connection: Connection = {
    id: desktopId, host: '127.0.0.1', port: 38500, name: '电脑', desktopName: '电脑', token: '', fp: 'test', createdAt: 0,
  }
  const projects = ['甲', '乙'].map((name) => ({ id: name, targetId: name === '甲' ? 'local' : 'remote', name, path: `/project/${name}`, lastOpenedAt: 0 }))
  const threads: WorkspaceThread[] = projects.map((project) => ({
    id: project.id, projectId: project.id, targetId: project.targetId, cwd: project.path, agent: 'codex',
    title: `${project.name}的测试对话`, preview: '', updatedAt: 1_000,
  }))
  const selectProject = vi.fn().mockResolvedValue(undefined)
  useApp.setState({
    activeId: desktopId, connections: [connection], page: 'workspace',
    targets: [
      { id: 'local', name: '本机', kind: 'local' },
      { id: 'remote', kind: 'ssh', name: '远端', host: '192.0.2.123', port: 22, username: 'user', auth: { kind: 'agent' } },
    ],
    selectProject, projects, selectedProjectId: '甲', selectedTargetId: 'local', threads: threads.slice(0, 1),
    loadTargets: vi.fn().mockResolvedValue(undefined), refreshThreads: vi.fn().mockResolvedValue(undefined),
  })
  useWorkspace.setState({
    tab: 'sessions', loadProjects: vi.fn().mockResolvedValue(undefined),
    projects: { [desktopId]: { items: projects, loaded: true, loading: false, error: false } },
    threads: { [desktopId]: threads },
  })
  await act(() => root.render(<WorkspaceHome />))
  const remoteTitle = host.querySelector<HTMLButtonElement>('button.qn-group-title[aria-label="乙"]')!
  const details = document.getElementById(remoteTitle.getAttribute('aria-describedby')!)!
  expect(remoteTitle.querySelector('h2')?.textContent).toBe('乙')
  expect(details.querySelector('.qn-source-tag')?.textContent).toBe('192.0.2.123')
  const remoteToggle = host.querySelector<HTMLButtonElement>('button[aria-label="乙，1 条对话"]')!
  expect(remoteTitle.nextElementSibling).toBe(remoteToggle)
  expect(remoteToggle.textContent).toBe('1')
  const projectToggle = host.querySelector<HTMLButtonElement>('button[aria-label="甲，1 条对话"]')!
  const projectTitle = host.querySelector<HTMLButtonElement>('button.qn-group-title[aria-label="甲"]')!
  const groupList = document.getElementById(projectToggle.getAttribute('aria-controls')!)!
  expect(projectTitle.getAttribute('aria-controls')).toBe(groupList.id)
  expect(projectTitle.getAttribute('aria-expanded')).toBe('true')
  expect(groupList.textContent).toContain('甲的测试对话')
  await act(() => projectTitle.click())
  expect(projectTitle.getAttribute('aria-expanded')).toBe('false')
  expect(projectToggle.getAttribute('aria-expanded')).toBe('false')
  expect(groupList.hidden).toBe(true)
  expect(host.textContent).toContain('乙的测试对话')
  await act(() => projectToggle.click())
  expect(projectTitle.getAttribute('aria-expanded')).toBe('true')
  expect(groupList.textContent).toContain('甲的测试对话')
  await act(() => projectTitle.click())
  expect(useApp.getState().page).toBe('workspace')
  expect(selectProject).not.toHaveBeenCalled()

  await act(() => useWorkspace.getState().setTab('projects'))
  const projectRow = Array.from(host.querySelectorAll<HTMLButtonElement>('button.qn-row-trigger'))
    .find((button) => button.querySelector('.qn-list-primary')?.textContent === '甲')!
  await act(() => projectRow.click())
  expect(selectProject).toHaveBeenCalledExactlyOnceWith('甲', expect.objectContaining({ project: projects[0] }))

  await act(() => root.render(<ThreadsPage />))
  const pageToggle = host.querySelector<HTMLButtonElement>('button[aria-label="项目对话，1 个对话"]')!
  const projectList = document.getElementById(pageToggle.getAttribute('aria-controls')!)!
  expect(projectList.hidden).toBe(false)
  expect(projectList.textContent).toContain('甲的测试对话')
  await act(() => pageToggle.click())
  expect(pageToggle.getAttribute('aria-expanded')).toBe('false')
  expect(projectList.hidden).toBe(true)
  expect(host.querySelector('.qn-footer')?.textContent).toContain('新建对话')
  await act(() => pageToggle.click())
  expect(pageToggle.getAttribute('aria-expanded')).toBe('true')
  expect(projectList.hidden).toBe(false)

  await act(() => {
    useWorkspace.getState().setTab('sessions')
    root.render(<WorkspaceHome />)
  })
  const restoredToggle = host.querySelector<HTMLButtonElement>('button[aria-label="甲，1 条对话"]')!
  expect(restoredToggle.getAttribute('aria-expanded')).toBe('false')
  await act(() => restoredToggle.click())
  expect(restoredToggle.getAttribute('aria-expanded')).toBe('true')
  expect(host.textContent).toContain('甲的测试对话')
})

it('最近更新仅在顺序有变化时提示，点时钟或下拉后才重排', async () => {
  const desktopId = 'recent-update-desktop'
  const connection: Connection = {
    id: desktopId, host: '127.0.0.1', port: 38500, name: '电脑', desktopName: '电脑', token: '', fp: 'test', createdAt: 0,
  }
  const items = ['平时项目', '新结果项目', '运行项目', '置顶项目'].map((name, index) => ({
    id: String(index), targetId: 'local', name, path: `/project/${index}`, lastOpenedAt: 0,
  }))
  const rows: WorkspaceThread[] = items.map((project, index) => ({
    id: project.id, projectId: project.id, targetId: project.targetId, cwd: project.path,
    agent: (['claude', 'pi', 'codex'] as const)[index % 3]!,
    title: `对话 ${index}`, preview: '', updatedAt: [2_100, 2_000, 1_000, 500][index]!,
    activity: index === 2 ? 'running' : 'idle', unread: index === 1,
  }))
  const groupOrder = items.map(workspaceProjectKey)
  const preferences = { fp: connection.fp, groupOrder, pinnedProjects: [groupOrder[3]!], threads: {}, projectOrders: {} }
  const loadProjects = vi.fn().mockResolvedValue(undefined)
  useApp.setState({
    page: 'workspace', activeId: desktopId, connections: [connection], eventsConnected: true,
    targets: [{ id: 'local', name: '本机', kind: 'local' }], loadTargets: vi.fn().mockResolvedValue(undefined),
  })
  useWorkspace.setState({
    tab: 'sessions', loadProjects,
    projects: { [desktopId]: { items, loaded: true, loading: false, error: false } },
    preferences: { [desktopId]: preferences },
    threads: { [desktopId]: [...rows, { ...rows[2]!, id: 'newer', title: '最新记录', activity: 'idle', updatedAt: 3_000 }] },
  })
  const order = () => [...host.querySelectorAll('.qn-group-title h2')].map((heading) => heading.textContent)
  const clock = () => host.querySelector<HTMLButtonElement>('button.qn-workspace-sort')!
  const pending = () => clock().querySelector('.qn-workspace-sort-dot')

  await act(() => root.render(<WorkspaceHome />))
  expect(clock().previousElementSibling).toBe(host.querySelector('.qn-thread-list-toggle'))
  expect(clock().getAttribute('aria-pressed')).toBe('false')
  expect(clock().getAttribute('aria-label')).toBe('按最近更新排序')
  expect(clock().textContent).toBe('手动排序')
  expect(order()).toEqual(['置顶项目', '平时项目', '新结果项目', '运行项目'])
  await act(() => clock().click())
  expect(clock().getAttribute('aria-pressed')).toBe('true')
  expect(order()).toEqual(['置顶项目', '运行项目', '平时项目', '新结果项目'])
  expect(pending()).toBeNull()
  expect(clock().getAttribute('aria-label')).toBe('切回手动排序')
  expect(clock().textContent).toBe('最近更新')

  // 更新时间变动但项目相对位置不变，时钟不显示提示点。
  await act(() => useWorkspace.setState(({ threads }) => ({
    threads: { [desktopId]: threads[desktopId]!.map((thread) => thread.id === '0' ? { ...thread, updatedAt: 2_500 } : thread) },
  })))
  expect(order()).toEqual(['置顶项目', '运行项目', '平时项目', '新结果项目'])
  expect(pending()).toBeNull()

  // 搜索隐藏项目中更新较晚的对话时，项目仍使用该对话的更新时间。
  const search = host.querySelector<HTMLInputElement>('input')!
  const setQuery = (query: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, query)
    search.dispatchEvent(new Event('input', { bubbles: true }))
  }
  await act(() => setQuery('对话'))
  expect(host.textContent).not.toContain('最新记录')
  expect(order()).toEqual(['置顶项目', '运行项目', '平时项目', '新结果项目'])
  await act(() => setQuery(''))

  const refreshed = rows.map((thread) => ({ ...thread, updatedAt: thread.id === '2' ? 1_000 : 4_000 })).reverse()
  await act(() => useWorkspace.setState({ threads: { [desktopId]: refreshed } }))
  expect(order()).toEqual(['置顶项目', '运行项目', '平时项目', '新结果项目'])
  expect(clock().getAttribute('aria-label')).toBe('按最新活动重新排序')
  expect(pending()).not.toBeNull()
  await act(() => root.render(null))
  await act(() => root.render(<WorkspaceHome />))
  expect(order()).toEqual(['置顶项目', '运行项目', '平时项目', '新结果项目'])
  expect(pending()).not.toBeNull()

  // 时间相同沿用手动顺序，应用新顺序后继续保持最近更新模式。
  loadProjects.mockClear()
  await act(() => clock().click())
  expect(order()).toEqual(['置顶项目', '平时项目', '新结果项目', '运行项目'])
  expect(clock().getAttribute('aria-pressed')).toBe('true')
  expect(pending()).toBeNull()
  expect(loadProjects).not.toHaveBeenCalled()

  const updated = refreshed.map((thread) => ({ ...thread, updatedAt: thread.id === '1' ? 5_000 : thread.updatedAt }))
  loadProjects.mockImplementationOnce(async () => useWorkspace.setState({ threads: { [desktopId]: updated } }))
  await act(() => pull(host.querySelector('main')!))
  expect(order()).toEqual(['置顶项目', '新结果项目', '平时项目', '运行项目'])
  expect(pending()).toBeNull()

  await act(() => clock().click())
  expect(clock().getAttribute('aria-pressed')).toBe('false')
  expect(order()).toEqual(['置顶项目', '平时项目', '新结果项目', '运行项目'])
  expect(useWorkspace.getState().preferences[desktopId]).toBe(preferences)
})

it.each(['codex', 'claude', 'pi'] as const)('%s 在电脑完成轮次后，手机时钟显示待重排提示点', async (agent) => {
  const desktopId = `activity-desktop-${agent}`
  const connection: Connection = {
    id: desktopId, host: '127.0.0.1', port: 38500, name: '电脑', desktopName: '电脑', token: '', fp: 'test', createdAt: 0,
  }
  const items = ['本机会话', '远程会话'].map((name, i) => ({
    id: String(i), targetId: i === 0 ? 'local' : 'remote', name, path: `/project/${i}`, lastOpenedAt: 0,
  }))
  const rows: WorkspaceThread[] = items.map((project, i) => ({
    id: project.id, projectId: project.id, targetId: project.targetId, cwd: project.path,
    agent, title: project.name, preview: '', updatedAt: 2_000 - i * 1_000,
  }))
  let finishFirstList!: () => void
  const firstList = new Promise<WorkspaceThread[]>((resolve) => { finishFirstList = () => resolve(rows.slice(1)) })
  const discoverWorkspaceSessions = vi.fn()
    .mockReturnValueOnce(firstList)
    .mockResolvedValue([{ ...rows[1], updatedAt: 3_000 }])
  const loadProjects = vi.fn().mockResolvedValue(undefined)
  useApp.setState({
    page: 'workspace', activeId: desktopId, connections: [connection], eventsConnected: true, sessions: {},
    selectedTargetId: 'local', selectedProjectId: '0', selectedThreadId: null,
    targets: [
      { id: 'local', name: '本机', kind: 'local' },
      { id: 'remote', name: '远程', kind: 'ssh', host: '192.0.2.123', port: 22, username: 'user', auth: { kind: 'agent' } },
    ],
    loadTargets: vi.fn().mockResolvedValue(undefined), discoverWorkspaceSessions,
  })
  useWorkspace.setState({
    tab: 'sessions', loadProjects, sortByRecentUpdate: { [desktopId]: true },
    projects: { [desktopId]: { items, loaded: true, loading: false, error: false } },
    threads: { [desktopId]: rows },
  })
  setGateway(createGateway())
  const stop = startWorkspaceObserver()
  const projectOrder = () => [...host.querySelectorAll('.qn-group-title h2')].map((heading) => heading.textContent)
  const dot = () => host.querySelector('.qn-workspace-sort .qn-workspace-sort-dot')
  const complete = (seq: number, replay: boolean) => useApp.getState().handleGatewayEvent({
    name: 'codex.recv', payload: {
      targetId: 'remote', ...(agent === 'codex' ? {} : { agent }), seq, replay,
      msg: { method: 'turn/completed', params: { threadId: '1', turn: { id: `turn-${seq}`, status: 'completed' } } },
    },
  })
  try {
    await act(() => root.render(<WorkspaceHome />))
    await act(() => complete(1, true))
    expect(discoverWorkspaceSessions).not.toHaveBeenCalled()
    expect(dot()).toBeNull()

    await act(() => complete(2, false))
    await act(() => complete(3, false))
    expect(discoverWorkspaceSessions).toHaveBeenCalledExactlyOnceWith([items[1]], false, agent)
    expect(dot()).toBeNull()
    await act(() => finishFirstList())
    expect(discoverWorkspaceSessions).toHaveBeenCalledTimes(2)
    expect(dot()).not.toBeNull()
    expect(projectOrder()).toEqual(['本机会话', '远程会话'])
    await act(() => host.querySelector<HTMLButtonElement>('.qn-workspace-sort')!.click())
    expect(projectOrder()).toEqual(['远程会话', '本机会话'])
    expect(dot()).toBeNull()
  } finally {
    stop()
    setGateway(null)
  }
})

it('工作台缓存写入失败时仍立即记住时钟模式和顺序，冷启动与切换对话沿用同一顺序', async () => {
  const desktopId = 'workspace-sort-reopen'
  const connection: Connection = {
    id: desktopId, host: 'localhost', port: 38500, name: '电脑', desktopName: '电脑', fp: 'first', createdAt: 0,
  }
  const items = ['甲', '乙'].map((name, i) => ({ id: String(i), targetId: 'local', name, path: '/p/' + i, lastOpenedAt: 0 }))
  const rows = items.map((project, i): WorkspaceThread => ({
    id: project.id, projectId: project.id, targetId: 'local', cwd: project.path, agent: 'codex',
    title: project.name, preview: '', createdAt: 10 - i, updatedAt: 100 + i,
  }))
  const gateway = createGateway()
  const saved = JSON.stringify({ [desktopId]: { fingerprint: connection.fp, sortByRecentUpdate: false, projects: items, threads: rows } })
  vi.spyOn(gateway, 'storageGet').mockImplementation(async (key) => key === 'workspace.sessions' ? saved : null)
  vi.spyOn(gateway, 'storageSet').mockRejectedValue(new Error('cache unavailable'))
  setGateway(gateway)
  const clock = () => host.querySelector<HTMLButtonElement>('.qn-workspace-sort')!
  const order = () => [...host.querySelectorAll('.qn-group-title h2, .qn-switcher-list h3')].map((node) => node.textContent)
  useApp.setState({ page: 'workspace', activeId: desktopId, connections: [connection], eventsConnected: false,
    projects: items, targets: [{ id: 'local', name: '本机', kind: 'local' }] })
  let stop = startWorkspaceObserver()
  const restart = async (loadConnectionsFirst: boolean) => {
    await act(() => root.render(null))
    stop()
    useWorkspace.setState(initialWorkspace)
    if (!loadConnectionsFirst) useApp.setState({ activeId: null, connections: [] })
    stop = startWorkspaceObserver()
    await act(async () => { await Promise.resolve() })
    if (!loadConnectionsFirst) useApp.setState({ activeId: desktopId, connections: [connection] })
    await act(() => root.render(<WorkspaceHome />))
  }
  try {
    await act(() => root.render(<WorkspaceHome />))
    expect(order()).toEqual(['甲', '乙'])
    await act(() => clock().click())
    expect(order()).toEqual(['乙', '甲'])
    await restart(false)
    expect(clock().getAttribute('aria-pressed')).toBe('true')
    expect(order()).toEqual(['乙', '甲'])
    await act(() => root.render(<SessionSwitcher sidebar onClose={() => {}} />))
    expect(order()).toEqual(['乙', '甲'])
    await act(() => root.render(<WorkspaceHome />))
    await act(() => useWorkspace.setState({ threads: { [desktopId]: [{ ...rows[0]!, updatedAt: 500 }, rows[1]!] } }))
    await act(() => clock().click())
    await restart(true)
    expect(order()).toEqual(['甲', '乙'])
    expect(clock().getAttribute('aria-label')).toBe('按最新活动重新排序')
    await act(() => clock().click())
    await act(() => clock().click())
    await restart(false)
    expect(clock().getAttribute('aria-pressed')).toBe('false')
    expect(order()).toEqual(['甲', '乙'])
    await act(() => clock().click())
    await act(() => useApp.setState({ connections: [{ ...connection, fp: 'replacement' }] }))
    expect(clock().getAttribute('aria-pressed')).toBe('false')
  } finally {
    stop()
    setGateway(null)
    localStorage.clear()
  }
})
