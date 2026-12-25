// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noteDeviceSend } from '@qn/codex-client'
import { useAccount } from '../accountState'
import { createGateway, setGateway, type Gateway } from '../client'
import { useApp } from '../store'
import type { Connection } from '../types'
import { useWorkspace } from '../workspace'
import { AccountMachines, MachineSwitcher } from './AccountMachines'
import { ConnectionsPage } from './ConnectionPages'

const conn = (id: string, name: string, host: string): Connection => ({
  id, name, host, port: 38500, fp: id.repeat(64).slice(0, 64), token: '', desktopName: name, createdAt: 0, accountNode: `node-${id}`,
})
const work = conn('a', '工作电脑', '192.168.1.2')
const server = conn('b', '开发机', 'b.qnhub.invalid')
const mac = conn('c', '家里的 Mac', 'c.qnhub.invalid')

const app = useApp.getState()
const account = useAccount.getState()
const workspace = useWorkspace.getState()
let host: HTMLElement
let root: Root
let gateway: Gateway

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  gateway = createGateway()
  setGateway(gateway)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  useAccount.setState({ accountId: 'account', memberId: 'phone', removed: false, invite: null })
  // 真实读取会从空的模拟存储载入账户，把上面的状态清掉。
  useWorkspace.setState({ loadProjects: async () => {} })
  useApp.setState({
    connections: [work, server, mac], activeId: server.id, eventsConnected: true, eventsError: null, needsRepair: {},
    connectionStatus: { [work.id]: 'online', [server.id]: 'online', [mac.id]: 'offline' },
  })
})

afterEach(async () => {
  vi.useRealTimers()
  await act(() => root.unmount())
  localStorage.removeItem('qn.mobile.accountMachinesCollapsed')
  host.remove()
  useApp.setState(app, true)
  useAccount.setState(account, true)
  useWorkspace.setState(workspace, true)
  setGateway(null)
  vi.unstubAllGlobals()
})

const card = (name: string) => host.querySelector(`section[aria-label="${name}"]`)!
const wire = (name: string) => card(name).querySelector('.qn-wire svg')?.getAttribute('data-state')
const flow = (name: string) => card(name).querySelector('.qn-wire svg')?.getAttribute('data-flow')
const arrow = (name: string) => card(name).querySelector('.qn-connection-status .qn-flow-label svg')?.classList.contains('lucide-arrow-up-right')

it('连接页把在线数放到设备标题，收起时仍更新，重新进入记住选择', async () => {
  gateway.rpc = vi.fn(async () => ({ chatActive: false })) as Gateway['rpc']
  const { accountNode, ...paired } = work
  const other = { ...paired, id: 'other', name: '单独电脑' }
  useApp.setState({
    booting: false, mock: false, refreshStatuses: vi.fn(),
    connections: [{ ...paired, id: 'p', linkedNode: accountNode! }, work, server, mac, other],
    connectionStatus: { p: 'online', a: 'online', c: 'offline', other: 'online' },
  })
  await act(() => root.render(<ConnectionsPage />))
  const toggle = () => host.querySelector<HTMLButtonElement>('h2 button')!
  const panel = () => document.getElementById(toggle().getAttribute('aria-controls')!)!
  const header = host.querySelector('header')!
  expect(header.textContent).toBe('QingCode')
  expect(header.querySelector('h1')!.parentElement!.querySelector('[aria-label="刷新连接"]')).toBeTruthy()
  expect(toggle().textContent).toContain('2/3 在线')
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
  expect(panel().querySelectorAll('.qn-machine')).toHaveLength(3)
  await act(() => toggle().click())
  expect(toggle().getAttribute('aria-expanded')).toBe('false')
  expect(panel().hasAttribute('inert')).toBe(true)
  expect(panel().textContent).not.toContain('单独电脑')
  expect(host.textContent).toContain('单独电脑')
  await act(() => useApp.setState({ activeId: null, eventsConnected: false, connectionStatus: {} }))
  expect(toggle().textContent).toContain('0/3 在线')
  await act(() => root.render(null))
  await act(() => root.render(<ConnectionsPage />))
  expect(toggle().getAttribute('aria-expanded')).toBe('false')
  await act(() => toggle().click())
  expect(panel().hasAttribute('inert')).toBe(false)
  expect(toggle().getAttribute('aria-expanded')).toBe('true')
})

it('收起后暂停查询卡片的对话活动，展开后重新查询', async () => {
  vi.useFakeTimers()
  const read = vi.fn(async () => ({ chatActive: false }))
  gateway.rpc = read as Gateway['rpc']
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  expect(read).toHaveBeenCalledTimes(2)
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  await act(() => toggle.click())
  read.mockClear()
  await act(() => vi.advanceTimersByTimeAsync(8000))
  expect(read).not.toHaveBeenCalled()
  await act(() => toggle.click())
  expect(read).toHaveBeenCalledTimes(2)
})

it('没有设备时不显示折叠箭头，账户移除提示始终可见', async () => {
  localStorage.setItem('qn.mobile.accountMachinesCollapsed', '1')
  useApp.setState({ connections: [] })
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  expect(host.querySelector('[aria-expanded]')).toBeNull()
  expect(host.textContent).toContain('账户里还没有设备')
  await act(() => useAccount.setState({ removed: true }))
  expect(host.textContent).toContain('这台手机已被移出账户')
})

it('两台同时回复，发送只改变对应分支，完成后当前连接呼吸、其他在线机器静止', async () => {
  vi.useFakeTimers()
  const busy = new Set([server.id, work.id])
  const read = vi.fn(async (conn: Connection) => ({ chatActive: busy.has(conn.id) }))
  gateway.rpc = read as Gateway['rpc']
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  expect(read.mock.calls.map(([conn]) => conn.id)).toEqual([work.id, server.id])
  expect([flow('工作电脑'), flow('开发机'), flow('家里的 Mac')]).toEqual(['reply', 'reply', null])
  expect([arrow('工作电脑'), arrow('开发机'), arrow('家里的 Mac')]).toEqual([false, false, undefined])
  expect(card('工作电脑').textContent).toContain('回复中')
  expect(host.querySelectorAll('.qn-wire .qn-device-head')).toHaveLength(2)
  await act(() => noteDeviceSend('mobile.turn.start', {}, server.id))
  expect([flow('工作电脑'), flow('开发机')]).toEqual(['reply', 'send'])
  expect([arrow('工作电脑'), arrow('开发机')]).toEqual([false, true])
  expect(card('开发机').textContent).toContain('发送中')
  await act(() => vi.advanceTimersByTimeAsync(2500))
  expect(flow('开发机')).toBe('reply')
  expect(arrow('开发机')).toBe(false)
  busy.clear()
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect([flow('工作电脑'), flow('开发机')]).toEqual([null, 'idle'])
  expect(host.querySelector('.qn-flow-label, .qn-device-head')).toBeNull()
  await act(() => useApp.setState({ eventsConnected: false }))
  expect(flow('开发机')).toBe('idle')
  expect(wire('开发机')).toBe('connecting')
})

it('合并线路切换后丢弃旧查询，离线不再显示回复', async () => {
  const { accountNode, ...rest } = work
  const paired = { ...rest, id: 'p', linkedNode: accountNode! }
  const slow = Promise.withResolvers<{ chatActive: boolean }>()
  gateway.rpc = vi.fn(async (conn: Connection) => conn.id === 'p' ? slow.promise : { chatActive: false }) as Gateway['rpc']
  useApp.setState({ connections: [paired, work], activeId: null, eventsConnected: false, connectionStatus: { a: 'online', p: 'online' } })
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  await act(() => useApp.setState({ connectionStatus: { p: 'offline', a: 'online' } }))
  await act(() => slow.resolve({ chatActive: true }))
  expect(flow('工作电脑')).toBeNull()
  await act(() => useApp.setState({ connectionStatus: { p: 'offline', a: 'offline' } }))
  expect(wire('工作电脑')).toBe('offline')
  expect(flow('工作电脑')).toBeNull()
})

it('各台独立连线，点按线路突出目标，配对卡片仍能切换设备', async () => {
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  expect([wire('工作电脑'), wire('开发机'), wire('家里的 Mac')]).toEqual(['online', 'hub', 'offline'])
  expect(card('开发机').textContent).toContain('经 Hub')
  expect(card('工作电脑').textContent).not.toContain('直连')
  expect(card('开发机').querySelector('.qn-device-pulse')).not.toBeNull()
  expect(card('家里的 Mac').querySelector('.qn-device-pulse')).toBeNull()
  const branch = card('开发机').querySelector<HTMLButtonElement>('.qn-wire')!
  await act(() => branch.click())
  expect(branch.getAttribute('aria-pressed')).toBe('true')
  expect(card('工作电脑').hasAttribute('data-dim')).toBe(true)
  expect(card('开发机').hasAttribute('data-dim')).toBe(false)
  await act(() => branch.click())
  expect(host.querySelector('[data-dim]')).toBeNull()

  // 同一条 Hub 连接已切到局域网时按直连显示。
  gateway.viaLan = (item) => item.id === server.id
  await act(() => useApp.setState({ eventsConnected: false }))
  expect(wire('开发机')).toBe('connecting')
  expect(card('开发机').textContent).toContain('连接中…')
  await act(() => useApp.setState({ eventsConnected: true }))
  expect(wire('开发机')).toBe('direct')
  expect(card('开发机').textContent).toContain('直连')
})

it('切换条点一下就换机器并留在列表页，点当前机器不重连', async () => {
  const activate = vi.fn(async () => {})
  await act(() => { useApp.setState({ activate }); root.render(<MachineSwitcher />) })
  const chips = [...host.querySelectorAll('button')]
  expect(chips.map((chip) => [chip.textContent, chip.getAttribute('aria-pressed')]))
    .toEqual([['工作电脑', 'false'], ['开发机经 Hub', 'true'], ['家里的 Mac', 'false']])
  await act(() => chips[1]!.click())
  expect(activate).not.toHaveBeenCalled()
  await act(() => chips[0]!.click())
  expect(activate).toHaveBeenCalledWith(work.id, 'workspace', { restore: false })
  expect(host.textContent).not.toContain('未连接')
  await act(() => useApp.setState({ activeId: mac.id, eventsConnected: false }))
  expect(host.querySelector('[role="status"]')?.textContent).toContain('家里的 Mac 未连接')
})

it('只有一台机器时不显示切换条', async () => {
  useApp.setState({ connections: [server] })
  await act(() => root.render(<MachineSwitcher />))
  expect(host.textContent).toBe('')
})

it('同一台电脑的配对和账户连接合成一台，优先走配对，连不上时改走账户', async () => {
  const activate = vi.fn(async () => {})
  const { accountNode, ...rest } = work
  const paired = { ...rest, id: 'p', linkedNode: accountNode! }
  useApp.setState({ activate, connections: [paired, work, server], connectionStatus: { p: 'online', [work.id]: 'online', [server.id]: 'online' } })
  await act(() => root.render(<MachineSwitcher />))
  const chips = () => [...host.querySelectorAll('nav button')] as HTMLButtonElement[]
  expect(chips().map((item) => item.textContent)).toEqual(['工作电脑', '开发机经 Hub'])
  await act(() => chips()[0]!.click())
  expect(activate).toHaveBeenLastCalledWith('p', 'workspace', { restore: false })
  await act(() => useApp.setState({ connectionStatus: { p: 'offline', [work.id]: 'online' } }))
  await act(() => chips()[0]!.click())
  expect(activate).toHaveBeenLastCalledWith(work.id, 'workspace', { restore: false })
  // 正用着账户连接时仍是当前设备，配对恢复后点一下换回去。
  await act(() => useApp.setState({ activeId: work.id }))
  expect(chips()[0]!.getAttribute('aria-pressed')).toBe('true')
  activate.mockClear()
  await act(() => chips()[0]!.click())
  expect(activate).not.toHaveBeenCalled()
  await act(() => useApp.setState({ connectionStatus: { p: 'online', [work.id]: 'online' } }))
  await act(() => chips()[0]!.click())
  expect(activate).toHaveBeenLastCalledWith('p', 'workspace', { restore: false })
})

it('合并后的设备卡片可以打开配对连接的操作', async () => {
  const { accountNode, ...rest } = work
  const onMenu = vi.fn()
  useApp.setState({ connections: [{ ...rest, id: 'p', linkedNode: accountNode! }, work, server], activeId: 'p' })
  await act(() => root.render(<AccountMachines onMenu={onMenu} />))
  expect(host.querySelectorAll('section')).toHaveLength(2)
  expect(card('工作电脑').textContent).toContain('已连接')
  await act(() => card('工作电脑').querySelector<HTMLButtonElement>('[aria-label="工作电脑 的设备操作"]')!.click())
  expect(onMenu).toHaveBeenCalledWith('p')
  expect(card('开发机').querySelector('[aria-haspopup="dialog"]')).toBeNull()
})

it('电脑没有告知对应节点时，切换条标出配对的那条', async () => {
  const { accountNode: _node, ...paired } = { ...work, id: 'p' }
  useApp.setState({ connections: [paired, work, server] })
  await act(() => root.render(<MachineSwitcher />))
  expect(Array.from(host.querySelectorAll('nav button')).map((item) => item.textContent)).toEqual(['工作电脑（配对）', '工作电脑', '开发机经 Hub'])
})

it('切换栏写明当前设备的状态，其他设备的状态留给读屏', async () => {
  await act(() => root.render(<MachineSwitcher />))
  const tab = (name: string) => [...host.querySelectorAll('nav button')].find((item) => item.textContent?.startsWith(name))!
  expect(tab('家里的 Mac').querySelector('.qn-dot')?.getAttribute('aria-label')).toBe('离线')
  await act(() => useApp.setState({ eventsConnected: false }))
  expect(tab('开发机').textContent).toBe('开发机连接中…')
  await act(() => useApp.setState({ connectionStatus: { [server.id]: 'offline' } }))
  expect(tab('开发机').textContent).toBe('开发机未连接')
})

it('放不下时才出现「全部设备」，点选后切换并关闭弹层', async () => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false }
  const activate = vi.fn(async () => {})
  useApp.setState({ activate })
  await act(() => root.render(<MachineSwitcher />))
  expect(host.querySelector('.qn-machine-all')).toBeNull()

  const width = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(500)
  try {
    await act(() => host.querySelector('.qn-machine-tabs')!.dispatchEvent(new Event('scroll')))
    await act(() => host.querySelector<HTMLButtonElement>('.qn-machine-all')!.click())
    const options = [...document.querySelectorAll<HTMLButtonElement>('dialog .qn-project-filter-option')]
    expect(options.map((item) => item.textContent)).toEqual(['工作电脑在线', '开发机经 Hub', '家里的 Mac离线'])
    await act(() => options[0]!.click())
    expect(activate).toHaveBeenCalledWith(work.id, 'workspace', { restore: false })
    expect(document.querySelector('dialog')).toBeNull()
  } finally {
    width.mockRestore()
  }
})

it('卡片不列出项目，延迟超过 300 ms 时标黄', async () => {
  const items = [{ id: 'django', targetId: 'local', name: 'django', path: '/D:/code/django', lastOpenedAt: 0 }]
  useWorkspace.setState({ projects: { [work.id]: { items, loaded: true, loading: false, error: null } } } as never)
  useApp.setState({ connectionLatencyMs: { [work.id]: 2782, [server.id]: 279 } })
  await act(() => root.render(<AccountMachines onMenu={() => {}} />))
  expect(card('工作电脑').textContent).not.toContain('django')
  const latency = (name: string) => [...card(name).querySelectorAll('span')].find((item) => /^\d+ ms$/.test(item.textContent ?? ''))!
  expect(latency('工作电脑').className).toContain('text-qn-warn')
  expect(latency('开发机').className).not.toContain('text-qn-warn')
})
