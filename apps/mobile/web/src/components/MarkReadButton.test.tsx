// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createGateway, setGateway } from '../client'
import { useApp } from '../store'
import { clearToasts } from '../toast'
import type { Connection } from '../types'
import { useWorkspace, type WorkspaceThread } from '../workspace'
import { WorkspaceHome } from './WorkspaceHome'

const conn: Connection = { id: 'mark-read', name: '电脑', desktopName: '电脑', host: '127.0.0.1', port: 38500, fp: 'fp', token: '', createdAt: 0 }
const project = { id: 'p', targetId: 'local', name: '项目', path: '/p', lastOpenedAt: 0 }
const row = (id: string, unread: boolean): WorkspaceThread => ({
  id, targetId: 'local', projectId: 'p', agent: 'codex', cwd: '/p', title: id, preview: '', updatedAt: 1, activity: 'idle', unread,
})
const app = useApp.getState()
const workspace = useWorkspace.getState()
let host: HTMLDivElement
let root: Root
const button = () => host.querySelector<HTMLButtonElement>('.qn-workspace-read')
const unread = () => useWorkspace.getState().threads[conn.id]!.map((thread) => !!thread.unread)

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  for (const name of ['showModal', 'close'] as const) {
    Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, value: vi.fn() })
  }
  const gateway = createGateway()
  vi.spyOn(gateway, 'rpc').mockResolvedValue({} as never)
  setGateway(gateway)
  useApp.setState({
    page: 'workspace', connections: [conn], activeId: conn.id, eventsConnected: true, sessions: {},
    targets: [{ id: 'local', name: '本机', kind: 'local' }], loadTargets: vi.fn().mockResolvedValue(undefined),
    targetStates: { local: { state: 'ready' } } as unknown as typeof app.targetStates,
  })
  useWorkspace.setState({
    tab: 'sessions', loadProjects: vi.fn().mockResolvedValue(undefined),
    projects: { [conn.id]: { items: [project], loaded: true, loading: false, error: false } },
    threads: { [conn.id]: [row('甲', true), row('乙', true), row('丙', false)] },
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(() => root.render(<WorkspaceHome />))
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useApp.setState(app)
  useWorkspace.setState(workspace)
  clearToasts()
  setGateway(null)
  for (const name of ['showModal', 'close']) Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  vi.unstubAllGlobals()
})

it('有新结果时显示数量，点按后全部已读并隐藏', async () => {
  expect(button()?.textContent).toBe('全部已读2')
  await act(async () => button()!.click())
  expect(unread()).toEqual([false, false, false])
  expect(button()).toBeNull()
})

it('断线时不显示', async () => {
  await act(() => useApp.setState({ eventsConnected: false }))
  expect(button()).toBeNull()
})

it('对话菜单可标记已读与未读', async () => {
  const toggle = async (label: string) => {
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="甲 的对话操作"]')!.click())
    const item = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find(({ textContent }) => textContent === label)!
    await act(async () => item.click())
  }
  await toggle('标记为已读')
  expect(unread()).toEqual([false, true, false])
  await toggle('标记为未读')
  expect(unread()).toEqual([true, true, false])
})
