// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AccountStatus } from '../../../shared/backendApi'
import { call } from '../lib/backend'
import { useTargets } from '../store/targets'
import { AccountSettings } from './AccountSettings'
import { ForceUpdateDialog } from './ForceUpdateDialog'
import { TooltipProvider } from './primitives'

let changed: ((status: AccountStatus) => void) | undefined
vi.mock('../lib/backend', () => ({
  call: vi.fn(),
  on: (_name: string, cb: (status: AccountStatus) => void) => {
    changed = cb
    return () => undefined
  },
}))
vi.mock('../lib/clipboard', () => ({ copyText: vi.fn(async () => true) }))

const none: AccountStatus = { state: 'none', machines: [], clients: [], candidates: [], pendingSync: 0 }
const manager: AccountStatus = {
  state: 'manager', accountId: 'a', hubEndpoint: 'hub:1', pendingSync: 1,
  machines: [
    { memberId: 'self', name: 'PC', local: true, targetId: 'local', online: true, autostart: true, autostartSupported: true, addedAt: 1, links: [{ memberId: 'me', via: 'local' }] },
    { memberId: 'nas', name: 'NAS', local: false, targetId: 't1', online: false, addedAt: 2, links: [] },
  ],
  clients: [{ memberId: 'me', kind: 'desktop', name: 'PC', self: true, addedAt: 1 }],
  candidates: [{ targetId: 't2', name: '验收机', connected: true }, { targetId: 't3', name: '未连接机', connected: false }],
}
let host: HTMLElement
let root: Root
const openHub = vi.fn()
const button = (label: string, scope: ParentNode = host) =>
  Array.from(scope.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)
const click = (label: string, scope?: ParentNode) => act(async () => button(label, scope)!.click())
const respond = (status: AccountStatus, others: Record<string, unknown> = {}) =>
  vi.mocked(call).mockImplementation((async (method: string) => method === 'account.status' ? status : others[method] ?? status) as typeof call)
const render = () => act(async () => root.render(<TooltipProvider><AccountSettings onOpenHub={openHub} /></TooltipProvider>))

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('未登录 Hub 时引导去登录，登录后可以创建账户', async () => {
  respond(none)
  await render()
  await click('去登录')
  expect(openHub).toHaveBeenCalledOnce()
  expect(button('创建账户')).toBeUndefined()
  await act(async () => changed!({ ...none, hubEndpoint: 'hub:1' }))
  await click('创建账户')
  expect(call).toHaveBeenCalledWith('account.create', { autostart: true })
})

it('管理电脑可以添加已连接的机器，移除前需要确认', async () => {
  respond(manager)
  await render()
  expect(host.textContent).toContain('1 台设备尚未收到最新名单')
  const machines = host.querySelector('section[aria-label="我的设备"]')!
  const rows = Array.from(machines.querySelectorAll('li'))
  expect(button('移除', rows[0])).toBeUndefined()
  expect(button('添加到账户', rows[3])!.disabled).toBe(true)
  await click('添加到账户', rows[2])
  expect(call).toHaveBeenCalledWith('account.addMachine', { targetId: 't2', autostart: true })
  await click('关闭自启')
  expect(call).toHaveBeenCalledWith('account.setAutostart', { targetId: 'local', enabled: false })
  await click('移除')
  expect(call).not.toHaveBeenCalledWith('account.removeMember', expect.anything())
  await click('确认移除')
  expect(call).toHaveBeenCalledWith('account.removeMember', { memberId: 'nas' })
})

it('一键加入全部已连接的设备，个别失败时列出原因', async () => {
  const candidates = [...manager.candidates, { targetId: 't4', name: '构建机', connected: true }]
  respond({ ...manager, candidates })
  await render()
  vi.mocked(call).mockImplementation((async (method: string, params: { targetId?: string }) => {
    if (method === 'account.addMachine' && params.targetId === 't2') throw new Error('启用失败')
    return { ...manager, candidates }
  }) as typeof call)
  await click('全部加入（2）')
  const added = vi.mocked(call).mock.calls.filter(([method]) => method === 'account.addMachine').map(([, params]) => params)
  expect(added).toEqual([{ targetId: 't2', autostart: true }, { targetId: 't4', autostart: true }])
  expect(host.textContent).toContain('验收机：启用失败')
  expect(button('全部加入（2）')!.disabled).toBe(false)
})

it('Server 版本较旧的设备可以就地更新', async () => {
  const before = useTargets.getState()
  const forceUpdate = vi.fn(async () => undefined)
  useTargets.setState({
    targets: [{ id: 't2', kind: 'ssh', name: '验收机' }] as never,
    states: { t2: { id: 't2', state: 'ready', serverUpToDate: false } },
    forceUpdate,
  })
  try {
    respond(manager)
    await act(async () => root.render(<TooltipProvider><AccountSettings onOpenHub={openHub} /><ForceUpdateDialog /></TooltipProvider>))
    const row = Array.from(host.querySelectorAll('li')).find((item) => item.textContent?.includes('验收机'))!
    expect(button('添加到账户', row)!.disabled).toBe(false)
    await click('强制更新 Server', row)
    expect(forceUpdate).not.toHaveBeenCalled()
    await click('强制更新', document)
    expect(forceUpdate).toHaveBeenCalledWith('t2')
    await act(async () => useTargets.setState({ states: { t2: { id: 't2', state: 'ready', serverUpToDate: true } } }))
    expect(button('强制更新 Server')).toBeUndefined()
  } finally {
    await act(async () => useTargets.setState(before, true))
  }
})

it('关系图只画真实存在的连接，并写明线路', async () => {
  const [pc, nas] = manager.machines as [AccountStatus['machines'][number], AccountStatus['machines'][number]]
  respond({
    ...manager,
    machines: [pc, { ...nas, online: true, links: [{ memberId: 'me', via: 'ssh' }, { memberId: 'p', via: 'hub' }, { memberId: 'gone' }] }],
    clients: [...manager.clients, { memberId: 'p', kind: 'phone', name: 'Pixel', self: false, addedAt: 3 }],
  })
  await render()
  const graph = host.querySelector('[aria-label="连接关系"]')!
  expect(graph.querySelectorAll('.qn-graph-link')).toHaveLength(3)
  expect(graph.querySelector('.qn-graph-hub')).toBeTruthy()
  expect(graph.textContent).toContain('Pixel 连着 NAS：经 Hub')
  await act(async () => changed!(manager))
  expect(graph.querySelectorAll('.qn-graph-link')).toHaveLength(1)
  expect(graph.querySelector('.qn-graph-hub')).toBeNull()
})

it('经账户直连的机器不显示自启开关', async () => {
  const machine = { memberId: 'b', name: 'B', local: false, targetId: 'node-b', online: true, autostart: false, autostartSupported: true, addedAt: 2, links: [] }
  respond({ ...manager, machines: [machine] })
  await render()
  expect(button('开启自启')).toBeTruthy()
  await act(async () => useTargets.setState({
    targets: [{ id: 'node-b', kind: 'direct', name: 'B', host: 'h', port: 1, fingerprint: 'f' }] as never,
  }))
  expect(button('开启自启')).toBeUndefined()
  expect(host.textContent).toContain('开机自启已关闭')
})

it('加入码在新设备加入后收起，普通成员看不到管理操作', async () => {
  respond(manager, { 'account.invite': { link: 'qingcode-next://account?x', rows: ['1'], expiresAt: Date.now() + 60_000 } })
  await render()
  await click('添加手机或电脑')
  expect(host.querySelector('[aria-label="账户加入二维码"]')).toBeTruthy()
  await act(async () => changed!({ ...manager, clients: [...manager.clients, { memberId: 'p', kind: 'phone', name: 'Pixel', self: false, addedAt: 3 }] }))
  expect(host.querySelector('[aria-label="账户加入二维码"]')).toBeNull()
  expect(host.textContent).toContain('新设备已加入账户')
  await act(async () => changed!({ ...manager, state: 'member', candidates: [] }))
  for (const label of ['移除', '添加手机或电脑', '显示恢复码', '添加到账户']) expect(button(label)).toBeUndefined()
  expect(button('退出账户')).toBeTruthy()
})
