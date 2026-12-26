// @vitest-environment jsdom
import { threadTools, toolsKey } from '@qn/codex-client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkspaceHome } from './components/WorkspaceHome'
import { useApp } from './store'
import { useThreadFilterChoice } from './threadFilter'
import type { Connection } from './types'
import { useWorkspace, type WorkspaceThread } from './workspace'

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
  threadTools.update(toolsKey(conn.id, 'local'), undefined)
  useApp.setState(app)
  useWorkspace.setState(workspace)
  useThreadFilterChoice.setState({ desktopId: null, filter: null })
  for (const name of ['showModal', 'close']) Reflect.deleteProperty(HTMLDialogElement.prototype, name)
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
  const scope = () => [...host.querySelectorAll<HTMLButtonElement>('.qn-search-scope button')]
  const contentScope = () => host.querySelector('[aria-label="正文搜索范围"]')
  expect(scope()).toHaveLength(0)
  expect(input.getAttribute('aria-label')).toBe('搜索对话标题')
  await act(() => threadTools.update(toolsKey(conn.id, 'local'), { instance: 'test', revision: 1, search: true, later: [] }))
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
