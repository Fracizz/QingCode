// @vitest-environment jsdom
import { searchJump, threadTools, type ContentHit } from '@qn/codex-client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as client from './client'
import { SessionSwitcher } from './components/SessionSwitcher'
import { WorkspaceHome } from './components/WorkspaceHome'
import { useMobilePreferences } from './mobilePreferences'
import { useApp } from './store'
import { useThreadFilterChoice } from './threadFilter'
import type { Connection } from './types'
import { useWorkspace, workspaceToolsKey, type WorkspaceThread } from './workspace'

const conn: Connection = { id: 'status-filter', name: '电脑', desktopName: '电脑', host: '127.0.0.1', port: 38500, fp: 'fp', token: '', createdAt: 0 }
const projects = ['甲', '乙'].map((name) => ({ id: name, targetId: 'local', name: `${name}项目`, path: `/${name}`, lastOpenedAt: 0 }))
const row = (id: string, projectId: string, activity: WorkspaceThread['activity'], unread = false): WorkspaceThread => ({
  id, targetId: 'local', projectId, agent: 'codex', cwd: `/${projectId}`, title: id, preview: '', updatedAt: 1, activity, unread,
})
const app = useApp.getState()
const workspace = useWorkspace.getState()
let host: HTMLDivElement
let root: Root

const titles = () => [...host.querySelectorAll('.qn-thread-title')].map((node) => node.textContent)
const searchOptions = () => [...host.querySelectorAll<HTMLButtonElement>('.qn-search-scope button')]
const trigger = () => host.querySelector<HTMLButtonElement>('.qn-session-toolbar .qn-thread-filter')!
const options = () => [...host.querySelectorAll<HTMLButtonElement>('dialog[aria-label="按状态筛选对话"] button[aria-pressed]')]
async function pick(label: string) {
  await act(() => trigger().click())
  await act(() => options().find(({ textContent }) => textContent?.startsWith(label))!.click())
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  for (const name of ['showModal', 'close'] as const) {
    Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, value: vi.fn() })
  }
  useApp.setState({
    page: 'workspace', connections: [conn], activeId: conn.id, eventsConnected: true, sessions: {},
    targets: [{ id: 'local', name: '本机', kind: 'local' }], loadTargets: vi.fn().mockResolvedValue(undefined),
    targetStates: { local: { state: 'ready' } } as unknown as typeof app.targetStates,
  })
  useWorkspace.setState({
    tab: 'sessions', loadProjects: vi.fn().mockResolvedValue(undefined),
    projects: { [conn.id]: { items: projects, loaded: true, loading: false, error: false } },
    threads: { [conn.id]: [
      row('审批', '甲', 'pending'), row('运行', '甲', 'running'), row('空闲', '甲', 'idle'),
      row('失败', '乙', 'failed'), row('新结果', '乙', 'idle', true),
    ] },
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(() => root.render(<WorkspaceHome />))
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  threadTools.update(workspaceToolsKey(conn, 'local'), undefined)
  useMobilePreferences.setState({ showLater: false })
  useApp.setState(app)
  useWorkspace.setState(workspace)
  useThreadFilterChoice.setState({ desktopId: null, filter: null })
  for (const name of ['showModal', 'close']) Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  searchJump.set()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('按状态筛选对话，选项写明数量，待处理包含审批和失败', async () => {
  expect(titles()).toHaveLength(5)
  await act(() => trigger().click())
  expect(options().map(({ textContent }) => textContent)).toEqual(['全部状态5', '待处理2', '运行中1', '有新结果1'])
  await act(() => options()[1]!.click())
  expect(options()).toHaveLength(0)
  expect(titles().sort()).toEqual(['失败', '审批'].sort())
  expect(trigger().textContent).toContain('待处理')
  await pick('运行中')
  expect(titles()).toEqual(['运行'])
  // 没有对应对话的项目不留空分组。
  expect(host.textContent).not.toContain('乙项目')
  await pick('全部状态')
  expect(titles()).toHaveLength(5)
})

it('稍后处理默认不显示，已移入的对话留在原位置，开启后才出现分组和菜单项', async () => {
  await act(() => threadTools.update(workspaceToolsKey(conn, 'local'), {
    instance: 'test', revision: 1, search: true, later: [{ agent: 'codex', threadId: '空闲', at: Date.now() + 60_000 }],
  }))
  const openMenu = () => act(() => host.querySelector<HTMLButtonElement>('button[aria-label="运行 的对话操作"]')!.click())
  const action = () => [...document.querySelectorAll('.qn-sheet-actions button')].some(({ textContent }) => textContent === '稍后处理')
  expect(titles()).toContain('空闲')
  expect(host.textContent).not.toContain('稍后 · 1')
  await openMenu()
  expect(document.querySelector('.qn-sheet-actions')).toBeTruthy()
  expect(action()).toBe(false)
  await act(() => useMobilePreferences.setState({ showLater: true }))
  expect(action()).toBe(true)
  expect(titles()).not.toContain('空闲')
  expect(host.textContent).toContain('稍后 · 1')
})

it('稍后分组与会话行按同一台电脑的指纹读取，切换后不混用同名目标', async () => {
  useMobilePreferences.setState({ showLater: true })
  await act(() => threadTools.update(workspaceToolsKey(conn, 'local'), {
    instance: 'test', revision: 1, search: true, later: [{ agent: 'codex', threadId: '空闲', at: Date.now() + 60_000 }],
  }))
  expect(titles()).not.toContain('空闲')
  expect(host.textContent).toContain('稍后 · 1')
  await act(() => useApp.setState({ connections: [{ ...conn, fp: 'new' }] }))
  expect(titles()).toContain('空闲')
  expect(host.textContent).not.toContain('稍后 · 1')
})

it('筛选时收起的项目也列出结果，状态变化后自动移出，并可回到全部对话', async () => {
  await act(() => host.querySelector<HTMLButtonElement>('.qn-group-title[aria-label="甲项目"]')!.click())
  expect(titles()).not.toContain('运行')
  await pick('运行中')
  expect(titles()).toEqual(['运行'])
  await act(() => useWorkspace.setState(({ threads }) => ({
    threads: { [conn.id]: threads[conn.id]!.map((thread) => thread.id === '运行' ? { ...thread, activity: 'idle' as const } : thread) },
  })))
  expect(titles()).toEqual([])
  expect(host.textContent).toContain('没有运行中的对话')
  await act(() => [...host.querySelectorAll('button')].find(({ textContent }) => textContent === '显示全部对话')!.click())
  // 退出筛选后恢复原来的折叠状态。
  expect(titles().sort()).toEqual(['失败', '新结果'].sort())
})

it('离开列表再回来保留筛选，换一台电脑后回到全部', async () => {
  await pick('有新结果')
  await act(() => root.unmount())
  root = createRoot(host)
  await act(() => root.render(<WorkspaceHome />))
  expect(titles()).toEqual(['新结果'])
  // 只筛出新结果时，一键已读清掉的就是列出的对话，仍可使用。
  expect(host.querySelector('.qn-workspace-read')).not.toBeNull()
  await pick('待处理')
  expect(host.querySelector('.qn-workspace-read')).toBeNull()
  const { projects: loaded, threads } = useWorkspace.getState()
  await act(() => {
    useWorkspace.setState({ projects: { ...loaded, other: loaded[conn.id]! }, threads: { ...threads, other: threads[conn.id]! } })
    useApp.setState({ activeId: 'other', connections: [conn, { ...conn, id: 'other' }] })
  })
  expect(titles()).toHaveLength(5)
})

it('按目标能力显示搜索范围，切换时保留输入，正文结果不混用标题计数和列表操作', async () => {
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!
  const scope = searchOptions
  const contentScope = () => host.querySelector('[aria-label="正文搜索范围"]')
  expect(scope()).toHaveLength(0)
  expect(input.getAttribute('aria-label')).toBe('搜索对话标题')
  await act(() => threadTools.update(workspaceToolsKey(conn, 'local'), { instance: 'test', revision: 1, search: true, later: [] }))
  expect(scope().map((button) => button.textContent)).toEqual(['标题', '正文'])
  await pick('运行中')
  const tap = (index: number) => act(() => {
    scope()[index]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  await tap(1)
  expect(document.activeElement).toBe(input)
  expect(contentScope()).toBeNull()
  expect(titles()).toEqual(['运行'])
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '失败')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(contentScope()).not.toBeNull()
  expect(host.querySelector('.qn-session-toolbar')).toBeNull()
  expect(input.getAttribute('aria-label')).toBe('搜索对话正文')
  await tap(0)
  expect(input.value).toBe('失败')
  expect(scope()[0]!.getAttribute('aria-pressed')).toBe('true')
  expect(contentScope()).toBeNull()
  expect(trigger().textContent).toContain('运行中')
  expect(titles()).toEqual([])
  await tap(1)
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="清空搜索"]')!.click())
  expect(contentScope()).toBeNull()
  expect(titles()).toEqual(['运行'])
  expect(document.activeElement).toBe(input)
  expect(scope()[1]!.getAttribute('aria-pressed')).toBe('true')
})

it.each(['工作台', '平板左栏', '手机抽屉'])('%s 在主机列表回包前显示已确认的标题和正文选项', async (view) => {
  vi.useFakeTimers()
  const renderView = () => view === '工作台' ? <WorkspaceHome /> : <SessionSwitcher sidebar={view === '平板左栏'} onClose={() => {}} />
  const rpc = vi.spyOn(client, 'serverRpc').mockImplementation(async (_connection, request) =>
    request.method === 'thread.search' ? { hits: [], done: true, scanned: 0, total: 0 } : null)
  const searchRequest = expect.objectContaining({ method: 'thread.search' })
  const targets = useApp.getState().targets
  const items = projects.map((project) => ({ ...project, trusted: true }))
  await act(() => {
    threadTools.update(workspaceToolsKey(conn, 'local'), { instance: 'probe', revision: 1, search: true, later: [] })
    useApp.setState({ targets: [], cachedQuotaTargets: targets, projects: items, eventsConnected: true })
    useWorkspace.setState({ projects: { [conn.id]: { items: [], loaded: false, loading: true, error: false } } })
    root.render(renderView())
  })
  const buttons = searchOptions()
  expect(buttons.map(({ textContent }) => textContent)).toEqual(['标题', '正文'])
  expect(buttons[0]!.getAttribute('aria-pressed')).toBe('true')
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!
  await act(() => {
    buttons[1]!.click()
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '关键词')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(() => vi.advanceTimersByTimeAsync(301))
  expect(rpc).not.toHaveBeenCalledWith(conn, searchRequest)
  await act(() => {
    useApp.setState({ targets, cachedQuotaTargets: [] })
    useWorkspace.setState({ projects: { [conn.id]: { items, loaded: true, loading: false, error: false } } })
  })
  expect(searchOptions()[1]).toBe(buttons[1])
  await act(() => vi.advanceTimersByTimeAsync(301))
  expect(rpc).toHaveBeenCalledWith(conn, searchRequest)
  await act(() => threadTools.update(workspaceToolsKey(conn, 'local'), undefined))
  expect(searchOptions()).toHaveLength(0)
})

it.each([true, false])('左栏和抽屉共用工作台筛选，切换本项目后重算计数，清除时恢复范围内的对话（左栏 %s）', async (sidebar) => {
  await pick('待处理')
  await act(() => {
    useApp.setState({ projects, selectedProjectId: '甲', selectedTargetId: 'local' })
    root.render(<SessionSwitcher sidebar={sidebar} onClose={() => {}} />)
  })
  expect(titles().sort()).toEqual(['审批', '失败'].sort())
  expect(host.querySelector('.qn-switcher-filter')?.textContent).toContain('待处理 · 2')
  await act(() => host.querySelector<HTMLButtonElement>('.qn-switcher-scope button:last-child')!.click())
  expect(titles()).toEqual(['审批'])
  await act(() => host.querySelector<HTMLButtonElement>('.qn-thread-filter')!.click())
  expect(options().map(({ textContent }) => textContent)).toEqual(['全部状态3', '待处理1', '运行中1', '有新结果0'])
  await act(() => options()[2]!.click())
  expect(titles()).toEqual(['运行'])
  await act(() => host.querySelector<HTMLButtonElement>('.qn-switcher-filter')!.click())
  expect(titles()).toHaveLength(3)
  expect(useThreadFilterChoice.getState().filter).toBeNull()
})

it.each(['codex', 'claude', 'pi'] as const)('平板 %s 正文搜索只查询已信任项目，当前对话直接定位，外接键盘清空后恢复筛选', async (agent) => {
  await pick('运行中')
  vi.useFakeTimers()
  const openThread = vi.fn(async () => true)
  const hit: ContentHit = { threadId: '审批', agent, title: '结果', snippet: '正文关键词', role: 'assistant',
    cwd: '/甲', occurrence: 0, updatedAt: 1, archived: false }
  const rpc = vi.spyOn(client, 'serverRpc').mockResolvedValue({ hits: [hit], done: true, scanned: 1, total: 1 })
  await act(() => {
    useApp.setState({ projects: projects.map((item) => ({ ...item, trusted: item.id === '甲' })),
      selectedProjectId: '甲', selectedTargetId: 'local', selectedAgent: agent, selectedThreadId: hit.threadId, openThread })
    root.render(<SessionSwitcher sidebar onClose={() => {}} />)
  })
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!
  expect(host.querySelector('.qn-search-scope')).toBeNull()
  await act(() => threadTools.update(workspaceToolsKey(conn, 'local'), { instance: 'probe', revision: 1, search: true, later: [] }))
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '关键词')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const scope = host.querySelector<HTMLButtonElement>('.qn-search-scope button:last-child')!
  scope.focus()
  await act(() => scope.click())
  expect(document.activeElement).toBe(scope)
  expect(input.value).toBe('关键词')
  expect(host.querySelector('.qn-thread-filter')).toBeNull()
  await act(() => host.querySelector<HTMLButtonElement>('[aria-label="正文搜索范围"] button:last-child')!.click())
  await act(() => vi.advanceTimersByTimeAsync(301))
  expect(rpc).toHaveBeenCalledWith(conn, expect.objectContaining({ method: 'thread.search',
    params: expect.objectContaining({ query: '关键词', cwds: ['/甲'] }) }))
  await act(() => host.querySelector<HTMLButtonElement>('[data-search-result]')!.click())
  expect(searchJump.get()?.hit).toEqual(hit)
  expect(openThread).not.toHaveBeenCalled()
  input.focus()
  const escape = (isComposing: boolean) => act(() => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing }))
  })
  await escape(true)
  expect(input.value).toBe('关键词')
  await escape(false)
  expect(input.value).toBe('')
  expect(titles()).toEqual(['运行'])
  expect(document.activeElement).toBe(input)
})

it('竖屏抽屉里的归档命中需再次确认，成功打开后关闭抽屉', async () => {
  vi.useFakeTimers()
  const onClose = vi.fn()
  const openThread = vi.fn(async () => true)
  const restoreConversation = vi.fn(async () => {})
  const hit: ContentHit = { threadId: 'old', agent: 'codex', title: '归档', snippet: '旧消息', role: 'user',
    cwd: '/乙', occurrence: 0, updatedAt: 1, archived: true }
  vi.spyOn(client, 'serverRpc').mockResolvedValue({ hits: [hit], done: true, scanned: 1, total: 1 })
  await act(() => {
    useApp.setState({ projects: projects.map((item) => ({ ...item, trusted: true })), selectedProjectId: '乙',
      selectedTargetId: 'local', selectedThreadId: '失败', openThread, restoreConversation })
    threadTools.update(workspaceToolsKey(conn, 'local'), { instance: 'probe', revision: 1, search: true, later: [] })
    root.render(<SessionSwitcher sidebar={false} onClose={onClose} />)
  })
  await act(() => host.querySelector<HTMLButtonElement>('.qn-search-scope button:last-child')!.click())
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '旧消息')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(() => vi.advanceTimersByTimeAsync(301))
  const result = host.querySelector<HTMLButtonElement>('[data-search-result]')!
  await act(() => result.click())
  expect(restoreConversation).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
  await act(() => result.click())
  expect(restoreConversation).toHaveBeenCalledWith('local', expect.objectContaining({ id: 'old' }))
  expect(openThread).toHaveBeenCalledWith('old', 'codex', expect.objectContaining({ project: expect.objectContaining({ id: '乙' }) }))
  expect(onClose).toHaveBeenCalledOnce()
})
