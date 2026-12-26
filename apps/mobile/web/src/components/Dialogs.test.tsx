// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getGateway } from '../client'
import * as clipboard from '../clipboard'
import { parseMobileAgents } from '../agents'
import { useApp } from '../store'
import { useWorkspace } from '../workspace'
import { WorkspaceHome } from './WorkspaceHome'
import { DirectoryDialog } from './Dialogs'
import { ProjectTools } from './ProjectTools'

const original = useApp.getState()
const workspace = useWorkspace.getState()
let host: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false }
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useApp.setState(original, true)
  useWorkspace.setState(workspace, true)
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('跨目录勾选多个项目一次添加，失败的保持勾选并可重试', async () => {
  let failWeb = true
  const saves: Array<{ path: string; trusted: boolean }> = []
  vi.spyOn(getGateway(), 'rpc').mockImplementation(async (_conn, method, params) => {
    const input = params as { path: string; trusted: boolean; params?: { path: string } }
    if (method === 'server.req') return { path: input.params!.path, entries: [{ name: 'web', kind: 'dir' }] } as never
    if (method !== 'mobile.projects.add') throw new Error(`未预期的请求 ${method}`)
    saves.push({ path: input.path, trusted: input.trusted })
    if (failWeb && input.path.endsWith('web')) throw new Error('写入失败')
    return { id: input.path, targetId: 'ssh', name: input.path, path: input.path, trusted: input.trusted, lastOpenedAt: 1 } as never
  })
  useApp.setState({
    connections: [{ id: 'pc', name: '电脑', url: 'http://pc', token: 'x' }] as never, activeId: 'pc',
    selectedTargetId: 'ssh', projects: [], page: 'projects', agentSettings: parseMobileAgents({ projectTrustOnAdd: true }),
    directory: {
      targetId: 'ssh', path: '/home', parent: '/', drives: [], selected: [], loading: false, error: null, saving: false,
      entries: [{ name: 'api', kind: 'dir' }, { name: 'more', kind: 'dir' }],
    },
  })
  await act(() => root.render(<DirectoryDialog />))
  const check = (name: string) => act(() => document.querySelector<HTMLButtonElement>(`[aria-label="勾选 ${name}"]`)!.click())
  const click = (label: string) => act(async () => [...document.querySelectorAll('button')]
    .find((item) => item.textContent?.trim() === label)!.click())
  await check('api')
  await click('more')
  await check('web')
  await click('添加已选 2 项')
  expect(saves).toEqual([])
  expect(host.textContent).toContain('信任这 2 个项目？')
  await click('返回')
  expect(useApp.getState().directory?.selected).toEqual(['/home/api', '/home/more/web'])
  await click('添加已选 2 项')
  await click('信任')
  expect(saves).toEqual([{ path: '/home/api', trusted: true }, { path: '/home/more/web', trusted: true }])
  expect(useApp.getState().directory).toMatchObject({ selected: ['/home/more/web'], saving: false })
  expect(useApp.getState().projects).toMatchObject([{ path: '/home/api', trusted: true }])

  failWeb = false
  useApp.setState((state) => ({ refreshThreads: vi.fn(async () => undefined), directory: state.directory }))
  await click('暂不信任')
  expect(saves.at(-1)).toEqual({ path: '/home/more/web', trusted: false })
  expect(useApp.getState().directory).toBeNull()
  expect(useApp.getState().projects).toHaveLength(2)
})

const conn = { id: 'pc', name: '电脑', desktopName: '电脑', host: 'example.test', port: 38500, fp: 'test', token: '', createdAt: 0 }
const demo = { id: 'demo', targetId: 'ssh', path: '/work/demo', name: 'Demo', lastOpenedAt: 1 }
const click = (text: string) => act(async () => [...document.querySelectorAll('button')]
  .find((button) => button.textContent?.trim() === text)!.click())
const byLabel = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)

it('在目录列表上下滑动不收起弹层，只有下拉顶部拖动条才关闭', async () => {
  vi.useFakeTimers()
  useApp.setState({ directory: {
    targetId: 'ssh', path: 'D:\\', parent: null, drives: ['C:\\', 'D:\\'], selected: ['D:\\Code'],
    loading: false, error: null, saving: false, entries: [{ name: 'Code', kind: 'dir' }],
  } })
  await act(() => root.render(<DirectoryDialog />))
  const panel = host.querySelector<HTMLDivElement>('.qn-dialog-panel')!
  const row = byLabel('勾选 Code')!
  const handle = panel.querySelector('.qn-dialog-drag-handle')!
  const touch = (node: Element, type: 'touchstart' | 'touchmove' | 'touchend', clientY: number) => {
    node.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: type === 'touchend' ? [] : [{ clientX: 40, clientY }] }))
  }
  for (const [start, end] of [[350, 220], [220, 350]] as const) {
    await act(() => {
      touch(row, 'touchstart', start)
      touch(row, 'touchmove', end)
      expect(panel.style.transform).toBe('')
      touch(row, 'touchend', end)
      vi.advanceTimersByTime(200)
    })
    expect(useApp.getState().directory?.selected).toEqual(['D:\\Code'])
  }
  await act(() => {
    touch(handle, 'touchstart', 150)
    touch(handle, 'touchmove', 280)
    expect(panel.style.transform).toBe('translateY(130px)')
    touch(handle, 'touchend', 280)
    vi.advanceTimersByTime(200)
  })
  expect(useApp.getState().directory).toBeNull()
})

it.each([['/D:/code/X-Net', 'D:\\code\\X-Net'], ['/home/dev/X-Net', '/home/dev/X-Net']])('项目菜单将 %s 复制为目标机绝对路径', async (path, absolute) => {
  const copy = vi.spyOn(clipboard, 'copyWithFeedback').mockResolvedValue(true)
  await act(() => root.render(<ProjectTools project={{ ...demo, path }} compact />))
  await act(() => byLabel('Demo 的项目工具')!.click())
  const action = [...host.querySelectorAll('dialog button')].find((button) => button.textContent === '复制项目路径')
  await click('复制项目路径')
  expect(copy).toHaveBeenCalledExactlyOnceWith(absolute, expect.objectContaining({ from: action }))
  expect(host.querySelector('dialog')).toBeNull()
})

async function renderProjects(project = demo as typeof demo & { trusted?: boolean }) {
  useApp.setState({
    connections: [conn], activeId: conn.id, eventsConnected: true, page: 'workspace',
    selectedTargetId: 'local', projects: [project], loadTargets: vi.fn(),
    targets: [{ id: 'local', kind: 'local', name: '本机' },
      { id: 'ssh', name: '开发机', kind: 'ssh', host: 'dev.test', port: 22, username: 'dev', auth: { kind: 'agent' } }],
    targetStates: { ssh: { id: 'ssh', state: 'ready' } },
  })
  useWorkspace.setState({ tab: 'projects', loadProjects: vi.fn(),
    projects: { pc: { items: [project], loaded: true, error: false, loading: false } } })
  await act(() => root.render(<><WorkspaceHome /><DirectoryDialog /></>))
}

it('工作台直接在分组主机选目录，取消不改变页面，空主机也能添加', async () => {
  const rpc = vi.spyOn(getGateway(), 'rpc').mockImplementation(async (_conn, method, params) => {
    const input = params as { targetId: string; method: string; path: string }
    if (method === 'mobile.agents') return {} as never
    if (method === 'server.req') return (input.method === 'fs.home' ? { path: '/work' } : { path: '/work', entries: [] }) as never
    if (method === 'projects.save') return { id: 'new', name: 'work', targetId: input.targetId, path: input.path } as never
    throw new Error(method)
  })
  await renderProjects()
  await act(async () => byLabel('在 开发机 添加项目')!.click())
  expect(rpc.mock.calls.filter(([, method]) => method === 'server.req').map(([, , params]) => params)).toEqual([
    { method: 'fs.home', targetId: 'ssh', params: {} },
    { method: 'fs.list', targetId: 'ssh', params: { path: '/work', dirsOnly: true } },
  ])
  await click('取消')
  expect(useApp.getState()).toMatchObject({ page: 'workspace', selectedTargetId: 'local', directory: null })
  await act(() => host.querySelector<HTMLButtonElement>('.qn-project-filter')!.click())
  await click('电脑')
  await act(async () => byLabel('在 电脑 添加项目')!.click())
  await click('选择此目录')
  expect(host.textContent).toContain('信任此项目？')
  expect(rpc.mock.calls.some(([, method]) => method === 'projects.save')).toBe(false)
  expect([...host.querySelectorAll('button')].find((button) => button.textContent === '信任')?.disabled).toBe(true)
  await click('暂不信任')
  expect(rpc.mock.lastCall).toEqual([conn, 'projects.save', { targetId: 'local', path: '/work', hidden: false }])
  expect(host.textContent).toContain('/work')
  expect(useApp.getState()).toMatchObject({ page: 'workspace', directory: null, projects: [demo] })
  expect(useWorkspace.getState().projects.pc?.items.map(({ id }) => id)).toEqual(['new', 'demo'])
})

it.each([['隐藏', 'hide'], ['移除', 'remove']])('工作台%s项目前说明影响，取消和失败保留项目，成功后两处列表都更新', async (label, action) => {
  const rpc = vi.spyOn(getGateway(), 'rpc').mockRejectedValueOnce({ code: 'forbidden' }).mockResolvedValue(null)
  await renderProjects()
  const open = async () => {
    await act(() => byLabel('Demo 的项目工具')!.click())
    await click(`${label}项目`)
  }
  await open()
  expect(document.querySelector('dialog')?.textContent).toContain(action === 'hide' ? '保留项目信任' : '磁盘文件和对话记录会保留')
  await click('取消')
  expect(rpc).not.toHaveBeenCalled()
  await open()
  await click(`确认${label}`)
  expect(document.body.textContent).toContain('请更新电脑端')
  expect(useWorkspace.getState().projects.pc?.items).toEqual([demo])
  await click(`确认${label}`)
  expect(rpc.mock.lastCall).toEqual([conn, 'mobile.projects.manage', { targetId: 'ssh', id: 'demo', path: '/work/demo', action }])
  expect(useWorkspace.getState().projects.pc?.items).toEqual([])
  expect(useApp.getState().projects).toEqual([])
  expect(document.querySelector('dialog')).toBeNull()
})

it('手机信任旧项目需要二次确认，仍使用原项目记录', async () => {
  const rpc = vi.spyOn(getGateway(), 'rpc').mockResolvedValue(null)
  useApp.setState({ agentSettings: parseMobileAgents({ projectTrustOnEdit: true }) })
  await renderProjects({ ...demo, trusted: false })
  const open = async () => {
    await act(() => byLabel('Demo 的项目工具')!.click())
    await click('信任项目')
  }
  await open()
  expect(document.querySelector('dialog')?.textContent).toContain('开发机 · /work/demo')
  expect(rpc).not.toHaveBeenCalled()
  await click('取消')
  expect(useWorkspace.getState().projects.pc?.items).toEqual([{ ...demo, trusted: false }])
  await open()
  await click('信任')
  expect(rpc).toHaveBeenCalledExactlyOnceWith(conn, 'mobile.projects.manage', { targetId: 'ssh', id: 'demo', path: '/work/demo', action: 'trust' })
  expect(useWorkspace.getState().projects.pc?.items).toEqual([{ ...demo, trusted: true }])
  expect(useApp.getState().projects).toEqual([{ ...demo, trusted: true }])
})
