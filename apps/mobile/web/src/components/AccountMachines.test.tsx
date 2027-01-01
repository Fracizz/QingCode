// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noteDeviceSend } from '@qn/codex-client'
import { useAccount } from '../accountState'
import { App } from '../App'
import { createGateway, setGateway, type Gateway } from '../client'
import { saveDeviceOrder } from '../devices'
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
const pairedComputers = [work, server].map(({ accountNode: _node, ...paired }) => paired)

const app = useApp.getState()
const account = useAccount.getState()
const workspace = useWorkspace.getState()
let host: HTMLElement
let root: Root
let gateway: Gateway

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  gateway = createGateway()
  // 默认空闲，避免活动查询触发真实的账户加载，覆盖测试设置的设备列表。
  gateway.rpc = vi.fn(async () => ({ chatActive: false })) as Gateway['rpc']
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
const flowLabel = (name: string) => card(name).querySelector('.qn-flow-label')?.textContent

it('连接页把在线数放到设备标题，收起时仍更新，重新进入记住选择', async () => {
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

it('两台同时回复，发送只改变对应分支，完成后当前连线呼吸、其他在线机器静止', async () => {
  vi.useFakeTimers()
  const busy = new Set([server.id, work.id])
  const read = vi.fn(async (conn: Connection) => ({ chatActive: busy.has(conn.id) }))
  gateway.rpc = read as Gateway['rpc']
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  expect(read.mock.calls.map(([conn]) => conn.id)).toEqual([work.id, server.id])
  expect([flow('工作电脑'), flow('开发机'), flow('家里的 Mac')]).toEqual(['reply', 'reply', null])
  expect([flowLabel('工作电脑'), flowLabel('开发机'), flowLabel('家里的 Mac')]).toEqual(['回复中', '回复中', undefined])
  expect(host.querySelector('.qn-connection-status svg')).toBeNull()
  expect(host.querySelectorAll('.qn-wire .qn-device-head')).toHaveLength(2)
  await act(() => noteDeviceSend('mobile.turn.start', {}, server.id))
  expect([flow('工作电脑'), flow('开发机')]).toEqual(['reply', 'send'])
  expect([flowLabel('工作电脑'), flowLabel('开发机')]).toEqual(['回复中', '发送中'])
  expect(host.querySelector('[data-flow="idle"] > .qn-device-route')).toBeNull()
  expect(host.querySelector('.qn-connection-status svg')).toBeNull()
  expect(host.querySelectorAll('.qn-wire .qn-device-head')).toHaveLength(2)
  await act(() => vi.advanceTimersByTimeAsync(2500))
  expect(flow('开发机')).toBe('reply')
  expect(flowLabel('开发机')).toBe('回复中')
  busy.clear()
  await act(() => vi.advanceTimersByTimeAsync(2000))
  expect([flow('工作电脑'), flow('开发机')]).toEqual([null, 'idle'])
  expect(host.querySelector('.qn-flow-label, .qn-device-head')).toBeNull()
  expect(host.querySelectorAll('[data-flow="idle"] > .qn-device-route')).toHaveLength(1)
  await act(() => useApp.setState({ eventsConnected: false }))
  expect(flow('开发机')).toBe('idle')
  expect(wire('开发机')).toBe('connecting')
})

it('两台同时经 Hub 回复时都标明线路和延迟，只有当前设备高亮', async () => {
  gateway.rpc = vi.fn(async () => ({ chatActive: true })) as Gateway['rpc']
  useApp.setState({
    connections: [server, mac], connectionStatus: { b: 'online', c: 'online' },
    connectionLatencyMs: { b: 61, c: 49 },
  })
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  const status = (name: string) => card(name).querySelector('.qn-connection-status')!.textContent
  expect(status('开发机')).toBe('回复中Hub61 ms')
  expect(status('家里的 Mac')).toBe('回复中Hub49 ms')
  expect([wire('开发机'), wire('家里的 Mac')]).toEqual(['hub', 'online'])
  expect(host.querySelectorAll('.qn-device-card[data-current]')).toHaveLength(1)
  expect(card('开发机').querySelector('[data-current]')).not.toBeNull()
})

it('后台账户设备的局域网连接释放后，空闲时也能更新为域名 Hub', async () => {
  vi.useFakeTimers()
  gateway.viaLan = (item) => item.id === work.id
  useApp.setState({ connections: [{ ...work, host: 'node.example.com', lan: '192.168.1.2:38500' }, server] })
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  expect(card('工作电脑').textContent).toContain('在线直连')
  gateway.viaLan = () => false
  await act(() => vi.advanceTimersByTimeAsync(4000))
  expect(card('工作电脑').textContent).toContain('在线Hub')
  expect(card('工作电脑').querySelector('.qn-device-port')).toBeNull()
})

it('合并线路切换后丢弃旧查询，离线不再显示回复', async () => {
  const { accountNode, ...rest } = work
  const paired = { ...rest, id: 'p', linkedNode: accountNode! }
  const slow = Promise.withResolvers<{ chatActive: boolean }>()
  gateway.rpc = vi.fn(async (conn: Connection) => conn.id === 'p' ? slow.promise : { chatActive: false }) as Gateway['rpc']
  useApp.setState({ connections: [paired, { ...work, host: 'a.qnhub.invalid' }], activeId: null, eventsConnected: false, connectionStatus: { a: 'online', p: 'online' } })
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  expect(card('工作电脑').textContent).toContain('直连')
  await act(() => useApp.setState({ connectionStatus: { p: 'offline', a: 'online' } }))
  await act(() => slow.resolve({ chatActive: true }))
  expect(card('工作电脑').textContent).toContain('Hub')
  expect(flow('工作电脑')).toBeNull()
  await act(() => useApp.setState({ connectionStatus: { p: 'offline', a: 'offline' } }))
  expect(wire('工作电脑')).toBe('offline')
  expect(flow('工作电脑')).toBeNull()
})

it('各台独立连线，点按线路突出目标，配对卡片仍能切换设备', async () => {
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  expect([wire('工作电脑'), wire('开发机'), wire('家里的 Mac')]).toEqual(['online', 'hub', 'offline'])
  expect(card('开发机').textContent).toContain('Hub')
  expect(card('工作电脑').textContent).toContain('直连')
  expect(card('家里的 Mac').textContent).not.toContain('Hub')
  expect(card('开发机').querySelector('.qn-device-port')).not.toBeNull()
  expect(card('家里的 Mac').querySelector('.qn-device-port')).toBeNull()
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
  expect(card('开发机').querySelector('[data-flow="idle"] > .qn-device-route')).not.toBeNull()
  expect(card('开发机').textContent).toContain('连接中…')
  expect(card('开发机').textContent).not.toMatch(/Hub|直连/)
  await act(() => useApp.setState({ eventsConnected: true }))
  expect(wire('开发机')).toBe('direct')
  expect(card('开发机').textContent).toContain('直连')
})

it('切换条点一下就换机器并留在列表页，点当前机器不重连', async () => {
  const activate = vi.fn(async () => {})
  await act(() => { useApp.setState({ activate }); root.render(<MachineSwitcher />) })
  const chips = [...host.querySelectorAll('button')]
  expect(chips.map((chip) => [chip.textContent, chip.getAttribute('aria-pressed')]))
    .toEqual([['工作电脑', 'false'], ['开发机Hub', 'true'], ['家里的 Mac', 'false']])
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

it('快速切换立即显示各自缓存，只刷新最后一台，重复点当前设备不重连', async () => {
  vi.useFakeTimers()
  const loadTargets = vi.fn(async () => {})
  const loadProjects = vi.fn(async () => {})
  const activate = vi.fn(async (activeId: string) => {
    useApp.setState({ activeId, eventsConnected: true })
  })
  useApp.setState({ page: 'workspace', booting: false, init: () => () => {}, activate, loadTargets, connections: pairedComputers,
    targets: [{ id: 'local', name: '本机', kind: 'local' }] })
  useWorkspace.setState({ loadProjects, projects: Object.fromEntries([work, server].map(({ id }) => [id, {
    items: [{ id, name: '项目-' + id, targetId: 'local', path: '/' + id, lastOpenedAt: 0 }],
    loaded: true, loading: false, error: false,
  }])) })
  await act(() => root.render(<App />))
  await act(() => useWorkspace.getState().setTab('projects'))
  const select = (index: number) => act(() => host.querySelectorAll<HTMLButtonElement>('.qn-machine-tab')[index]!.click())
  const main = host.querySelector('main')!
  main.scrollTop = 180
  main.dispatchEvent(new Event('scroll'))
  loadTargets.mockClear()
  loadProjects.mockClear()
  await select(0)
  expect(host.textContent).toContain('项目-a')
  expect(main.scrollTop).toBe(0)
  await act(() => vi.advanceTimersByTime(80))
  await select(1)
  expect(host.textContent).toContain('项目-b')
  expect(main.scrollTop).toBe(180)
  expect(useWorkspace.getState().tab).toBe('projects')
  expect(loadProjects).not.toHaveBeenCalled()
  await act(() => vi.advanceTimersByTime(200))
  expect(loadProjects).toHaveBeenCalledExactlyOnceWith(server.id, expect.objectContaining({ reuse: false, refreshSettings: false }))
  expect(loadTargets).toHaveBeenCalledExactlyOnceWith('reuse')
  await act(() => useWorkspace.getState().setTab('sessions'))
  loadProjects.mockClear()
  loadTargets.mockClear()
  activate.mockClear()
  await select(1)
  await select(1)
  await act(() => vi.advanceTimersByTime(200))
  expect(activate).not.toHaveBeenCalled()
  expect(loadTargets).toHaveBeenCalledExactlyOnceWith('refresh')
  expect(loadProjects).toHaveBeenCalledExactlyOnceWith(server.id, expect.objectContaining({ reuse: false, refreshSettings: true }))
  expect(host.querySelector('.qn-pull-indicator')).toBeNull()
})

it('在用量页切换设备时留在用量页，快速切换只读取最后一台，单台时不显示切换条', async () => {
  vi.useFakeTimers()
  const loadTargets = vi.fn(async () => {})
  const loadAgentSettings = vi.fn(async () => {})
  const activate = vi.fn(async (activeId: string) => { useApp.setState({ activeId, eventsConnected: true }) })
  useApp.setState({ page: 'workspace', booting: false, init: () => () => {}, activate, loadTargets, loadAgentSettings, connections: pairedComputers,
    targets: [{ id: 'local', name: '本机', kind: 'local' }] })
  await act(() => root.render(<App />))
  await act(async () => { useWorkspace.getState().setTab('usage'); await import('./UsagePage') })
  await act(() => vi.advanceTimersByTimeAsync(0))
  const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('.qn-machine-tab')]
  expect(tabs().length).toBe(pairedComputers.length)
  expect(host.querySelector('.qn-usage-host')).not.toBeNull()
  expect(host.textContent).not.toContain('1 台主机')
  // Past the debounce of the read on entering the page.
  await act(() => vi.advanceTimersByTime(6_000))
  loadTargets.mockClear()
  await act(() => tabs()[0]!.click())
  await act(() => vi.advanceTimersByTime(80))
  await act(() => tabs()[1]!.click())
  await act(() => vi.advanceTimersByTime(80))
  expect(loadTargets).not.toHaveBeenCalled()
  await act(() => vi.advanceTimersByTime(200))
  expect(loadTargets).toHaveBeenCalledExactlyOnceWith('reuse')
  expect(useApp.getState().activeId).toBe(server.id)
  expect(useWorkspace.getState().tab).toBe('usage')
  await act(() => useApp.setState({ connections: pairedComputers.filter(({ id }) => id === server.id) }))
  expect(tabs()).toEqual([])
})

it('切换后等连接就绪再刷新会话，复用激活时发起的目标与设置查询', async () => {
  vi.useFakeTimers()
  const loadProjects = vi.fn(async () => {})
  const loadTargets = vi.fn(async () => {})
  useWorkspace.setState({ loadProjects, tab: 'sessions' })
  useApp.setState({ page: 'workspace', booting: false, init: () => () => {}, loadTargets, connections: pairedComputers,
    activate: async (activeId) => useApp.setState({ activeId, eventsConnected: false }) })
  await act(() => root.render(<App />))
  loadProjects.mockClear()
  loadTargets.mockClear()
  await act(() => host.querySelector<HTMLButtonElement>('.qn-machine-tab')!.click())
  await act(() => vi.advanceTimersByTime(500))
  expect(loadProjects).not.toHaveBeenCalled()
  await act(() => useApp.setState({ eventsConnected: true }))
  await act(() => vi.advanceTimersByTime(1))
  expect(loadTargets).toHaveBeenCalledExactlyOnceWith('reuse')
  expect(loadProjects).toHaveBeenCalledExactlyOnceWith(work.id, expect.objectContaining({ reuse: false, refreshSettings: 'reuse' }))
})

it.each(['codex', 'claude', 'pi'] as const)('切回设备后静默刷新 %s 运行标记，单个条目结束不代表整轮完成', async (agent) => {
  vi.useFakeTimers()
  const project = { id: 'p', name: '项目', targetId: 'local', path: '/work', lastOpenedAt: 0 }
  const thread = { id: 't', projectId: project.id, targetId: project.targetId, agent,
    title: '执行测试', preview: '', cwd: project.path, updatedAt: 1 }
  useWorkspace.setState({ loadProjects: workspace.loadProjects, tab: 'sessions',
    projects: { [work.id]: { items: [project], loaded: true, loading: false, error: false } },
    threads: { [work.id]: [thread] } })
  useApp.setState({ page: 'workspace', booting: false, init: () => () => {}, connections: pairedComputers })
  const list = vi.fn()
  const delayed = Promise.withResolvers<void>()
  gateway.rpc = (async (conn, method, params) => {
    if (conn.id !== work.id) return []
    if (method === 'targets.list') {
      const connected = useApp.getState().eventsConnected
      if (!connected && list.mock.calls.length) await delayed.promise
      return [{ id: 'local', kind: 'local', name: '本机', connectionState: connected ? 'ready' : 'connecting' }]
    }
    if (method === 'mobile.agents') return { agents: { local: {
      codex: { enabled: agent === 'codex' }, claude: { enabled: agent === 'claude' }, pi: { enabled: agent === 'pi' },
    } } }
    if (method === 'projects.list') return [project]
    if (method === 'codex.send') {
      const { agent, msg } = params as { agent: string; msg: { id: string; method: string } }
      list(agent, msg.method)
      return { reply: { id: msg.id, result: { data: [{ ...thread, status: { type: 'active' } }] } } }
    }
    return {}
  }) as Gateway['rpc']
  await act(() => root.render(<App />))
  const select = (index: number) => act(async () => { host.querySelectorAll<HTMLButtonElement>('.qn-machine-tab')[index]!.click() })
  await select(0)
  // 目标在事件流接通前就绪，手机没有收到 connecting → ready 的通知。
  await act(() => vi.advanceTimersByTimeAsync(300))
  expect(useApp.getState().targetStates.local?.state).toBe('connecting')
  await act(() => useApp.setState({ eventsConnected: true }))
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(list.mock.calls).toEqual([[agent, 'thread/list']])
  expect(host.querySelector('[aria-label="运行中"]')).toBeTruthy()
  expect(host.querySelector('[aria-label="有运行中的对话"]')).toBeTruthy()
  // 再次切回时，让接通前的查询晚于新列表返回。
  await select(1)
  await select(0)
  await act(() => useApp.setState({ eventsConnected: true }))
  await act(() => vi.advanceTimersByTimeAsync(200))
  expect(list).toHaveBeenCalledTimes(2)
  await act(async () => { delayed.resolve() })
  expect(useApp.getState().targetStates.local?.state).toBe('ready')
  const receive = (method: string, seq: number, params: object) => act(() => useApp.getState().handleGatewayEvent({
    name: 'codex.recv', payload: { targetId: project.targetId, agent, seq, msg: { method, params: { threadId: thread.id, ...params } } },
  }))
  await receive('item/completed', 1, { turnId: 'turn', item: { id: 'step', type: 'agentMessage', text: '下一步' } })
  expect(host.querySelector('[aria-label="运行中"]')).toBeTruthy()
  expect(host.querySelector('[aria-label="有运行中的对话"]')).toBeTruthy()
  await receive('turn/completed', 2, { turn: { id: 'turn', status: 'completed', items: [] } })
  expect(host.querySelector('[aria-label="运行中"]')).toBeNull()
  expect(host.querySelector('[aria-label="有运行中的对话"]')).toBeNull()
})

it('同一台电脑的配对和账户连接合成一台，优先走配对，连不上时改走账户', async () => {
  const activate = vi.fn(async () => {})
  const { accountNode, ...rest } = work
  const paired = { ...rest, id: 'p', linkedNode: accountNode! }
  useApp.setState({ activate, connections: [paired, work, server], connectionStatus: { p: 'online', [work.id]: 'online', [server.id]: 'online' } })
  await act(() => root.render(<MachineSwitcher />))
  const chips = () => [...host.querySelectorAll('nav button')] as HTMLButtonElement[]
  expect(chips().map((item) => item.textContent)).toEqual(['工作电脑', '开发机Hub'])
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
  expect(Array.from(host.querySelectorAll('nav button')).map((item) => item.textContent)).toEqual(['工作电脑（配对）', '工作电脑', '开发机Hub'])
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
    expect(options.map((item) => item.textContent)).toEqual(['工作电脑在线', '开发机Hub', '家里的 Mac离线'])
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

it('设备混排同步到切换栏，离线恢复不换位，新配对的电脑排在末尾', async () => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true }
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false }
  const tabs = () => [...host.querySelectorAll('.qn-machine-tab-name')].map((tab) => tab.textContent)
  try {
    await act(() => root.render(<><AccountMachines onMenu={() => {}} /><MachineSwitcher /></>))
    await act(() => host.querySelector<HTMLButtonElement>('.qn-machines-group button[aria-haspopup="dialog"]')!.click())
    const grip = document.querySelectorAll('[data-device-grip]')[2]!
    await act(() => grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })))
    expect(tabs()).toEqual(['工作电脑', '家里的 Mac', '开发机'])
    expect(useApp.getState().activeId).toBe(server.id)
    const extra = { ...pairedComputers[0]!, id: 'extra', name: '单独配对' }
    await act(() => useApp.setState({ connections: [extra, server, mac, work], connectionStatus: { c: 'online' } }))
    expect(tabs()).toEqual(['工作电脑', '家里的 Mac', '开发机', '单独配对'])
    expect(JSON.parse(localStorage.getItem('qn.mobile.deviceOrder')!)).toEqual(['node-a', 'node-c', 'node-b', 'extra'])
  } finally {
    await act(() => saveDeviceOrder([]))
    localStorage.removeItem('qn.mobile.deviceOrder')
  }
})
