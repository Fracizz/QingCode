// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as portal from '@qn/codex-client/browser/hubPortal'
import { takeHubTab, useHubComputers } from '../hubComputers'
import { useApp } from '../store'
import type { Connection } from '../types'
import { useWorkspace } from '../workspace'
import { ConnectionsPage } from './ConnectionPages'
import { HubPortalMenu } from './HubPortalMenu'
import { ProjectSourceTag } from './WorkspaceHome'

vi.mock('../browserGateway', async (importOriginal) => ({
  ...await importOriginal<typeof import('../browserGateway')>(),
  browserBuild: true,
}))
vi.mock('@qn/codex-client/browser/hubPortal', async (importOriginal) => ({
  ...await importOriginal<typeof portal>(),
  loadHubMenu: vi.fn(), openHubDevice: vi.fn(), signOutHub: vi.fn().mockResolvedValue(undefined),
}))

const conn: Connection = { id: 'web', host: 'hub.example', port: 16003, name: 'Office', desktopName: 'Office', fp: 'fp', createdAt: 0, hubDeviceId: 'office' }
const menu = { account: 'demo', suffix: '@hub', devices: [
  { id: 'home', name: 'Home', online: true }, { id: 'office', name: 'Office', online: true }, { id: 'away', name: 'Away', online: false },
] }
const initial = useApp.getState()
let host: HTMLDivElement
let root: Root
const button = (text: string, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent?.includes(text))!

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  HTMLDialogElement.prototype.showModal = vi.fn()
  HTMLDialogElement.prototype.close = vi.fn()
  vi.mocked(portal.loadHubMenu).mockResolvedValue(menu)
  localStorage.clear()
  sessionStorage.clear()
  useHubComputers.setState({ several: undefined, checked: false })
  useApp.setState({ connections: [conn], activeId: conn.id, booting: false, refreshStatuses: vi.fn().mockResolvedValue(undefined) })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useApp.setState(initial, true)
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('the connection page lists every computer on the account and switches between them', async () => {
  await act(() => root.render(<ConnectionsPage />))
  expect(host.textContent).toContain('demo@hub')
  expect(host.textContent).toContain('2/3 在线')
  expect(host.textContent).not.toContain('已配对')
  expect(host.textContent).not.toContain('添加其他电脑')
  const cards = [...host.querySelectorAll<HTMLButtonElement>('.qn-connection-card button')]
  expect(cards.map((card) => card.disabled)).toEqual([false, false, true])
  await act(() => cards[0]!.click())
  expect(portal.openHubDevice).toHaveBeenCalledExactlyOnceWith('home')
  await act(() => button('手机版', host).click())
  expect(portal.openHubDevice).toHaveBeenLastCalledWith('office', 'mobile')
})

it('signing out names the whole Hub account and waits for confirmation', async () => {
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('退出登录', host).click())
  const dialog = document.querySelector('dialog')!
  expect(dialog.textContent).toContain('整个 Hub 账号')
  expect(portal.signOutHub).not.toHaveBeenCalled()
  await act(() => button('退出登录', dialog).click())
  expect(portal.signOutHub).toHaveBeenCalledOnce()
})

it('keeps the open computer reachable and offers a retry when the Hub list fails', async () => {
  vi.mocked(portal.loadHubMenu).mockRejectedValueOnce(new Error('offline'))
  await act(() => root.render(<ConnectionsPage />))
  expect(host.querySelectorAll('.qn-connection-card')).toHaveLength(1)
  await act(() => button('重试', host).click())
  expect(host.querySelectorAll('.qn-connection-card')).toHaveLength(3)
  expect(host.textContent).not.toContain('连接 Hub 失败')
})

it('the switcher sheet holds computers only', async () => {
  await act(() => root.render(<><HubPortalMenu /><ProjectSourceTag target={{ id: 'local', kind: 'local', name: 'Office' }} /></>))
  expect(host.querySelector('.qn-source-tag')?.textContent).toBe('Office')
  await act(() => host.querySelector<HTMLButtonElement>('.qn-machine-current')!.click())
  const dialog = document.querySelector('dialog')!
  expect(dialog.textContent).not.toMatch(/退出登录|界面模式|修改密码/)
  expect(button('Away', dialog).disabled).toBe(true)
  await act(() => button('Home', dialog).click())
  expect(portal.openHubDevice).toHaveBeenCalledExactlyOnceWith('home')
})

it('hides the switcher for a single computer and remembers that for the next visit', async () => {
  vi.mocked(portal.loadHubMenu).mockResolvedValue({ ...menu, devices: [menu.devices[1]!] })
  const source = <ProjectSourceTag target={{ id: 'local', kind: 'local', name: 'Office' }} />
  await act(() => root.render(<><HubPortalMenu />{source}</>))
  expect(host.querySelector('.qn-machine-current')).toBeNull()
  expect(host.querySelector('.qn-source-tag')?.textContent).toBe('本机')
  expect(localStorage.getItem('qn-hub-several')).toBe('0')
  // The list is read once per page load, and again when the connections page shows it.
  await act(() => root.render(<HubPortalMenu key="again" />))
  expect(portal.loadHubMenu).toHaveBeenCalledOnce()
  vi.mocked(portal.loadHubMenu).mockResolvedValue(menu)
  await act(() => root.render(<><HubPortalMenu /><ConnectionsPage /></>))
  expect(host.querySelector('.qn-machine-current')?.textContent).toContain('Office')
})

it('keeps the switcher when the Hub cannot list computers on the first visit', async () => {
  vi.mocked(portal.loadHubMenu).mockRejectedValue(new Error('offline'))
  await act(() => root.render(<HubPortalMenu />))
  await act(() => host.querySelector<HTMLButtonElement>('.qn-machine-current')!.click())
  expect(button('返回 Hub 选择电脑')).toBeDefined()
})

it('carries the open list across the reload only when switching from a list', async () => {
  const switchFrom = async (page: 'workspace' | 'chat') => {
    useApp.setState({ page })
    useWorkspace.setState({ tab: 'usage' })
    await act(() => root.render(<HubPortalMenu key={page} />))
    await act(() => host.querySelector<HTMLButtonElement>('.qn-machine-current')!.click())
    await act(() => button('Home', document.querySelector('dialog')!).click())
    return takeHubTab()
  }
  expect(await switchFrom('workspace')).toBe('usage')
  expect(takeHubTab()).toBeNull()
  expect(await switchFrom('chat')).toBeNull()
})
