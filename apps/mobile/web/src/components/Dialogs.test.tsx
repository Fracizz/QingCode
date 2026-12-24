// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getGateway } from '../client'
import { useApp } from '../store'
import { DirectoryDialog } from './Dialogs'

const original = useApp.getState()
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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('跨目录勾选多个项目一次添加，失败的保持勾选并可重试', async () => {
  let failWeb = true
  const saves: string[] = []
  vi.spyOn(getGateway(), 'rpc').mockImplementation(async (_conn, method, params) => {
    const input = params as { path: string; params?: { path: string } }
    if (method === 'server.req') return { path: input.params!.path, entries: [{ name: 'web', kind: 'dir' }] } as never
    if (method !== 'projects.save') throw new Error(`未预期的请求 ${method}`)
    saves.push(input.path)
    if (failWeb && input.path.endsWith('web')) throw new Error('写入失败')
    return { id: input.path, targetId: 'ssh', name: input.path, path: input.path, lastOpenedAt: 1 } as never
  })
  useApp.setState({
    connections: [{ id: 'pc', name: '电脑', url: 'http://pc', token: 'x' }] as never, activeId: 'pc',
    selectedTargetId: 'ssh', projects: [], page: 'projects',
    directory: {
      path: '/home', parent: '/', drives: [], selected: [], loading: false, error: null, saving: false,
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
  expect(saves).toEqual(['/home/api', '/home/more/web'])
  expect(useApp.getState().directory).toMatchObject({ selected: ['/home/more/web'], saving: false })
  expect(useApp.getState().projects.map(({ path }) => path)).toEqual(['/home/api'])

  failWeb = false
  useApp.setState((state) => ({ refreshThreads: vi.fn(async () => undefined), directory: state.directory }))
  await click('添加已选 1 项')
  expect(saves.at(-1)).toBe('/home/more/web')
  expect(useApp.getState().directory).toBeNull()
  expect(useApp.getState().projects).toHaveLength(2)
})
