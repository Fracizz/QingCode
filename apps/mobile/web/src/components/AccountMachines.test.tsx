// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAccount } from '../accountState'
import { createGateway, setGateway, type Gateway } from '../client'
import { useApp } from '../store'
import type { Connection } from '../types'
import { useWorkspace } from '../workspace'
import { AccountMachines, MachineSwitcher } from './AccountMachines'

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
  await act(() => root.unmount())
  host.remove()
  useApp.setState(app, true)
  useAccount.setState(account, true)
  useWorkspace.setState(workspace, true)
  setGateway(null)
  vi.unstubAllGlobals()
})

const card = (name: string) => host.querySelector(`section[aria-label="${name}"]`)!
const wire = (name: string) => card(name).querySelector('.qn-wire svg')?.getAttribute('data-state')

it('连线标出当前机器和实际线路，途经的机器只点亮主干', async () => {
  await act(() => root.render(<AccountMachines onMenu={() => undefined} />))
  expect([wire('工作电脑'), wire('开发机'), wire('家里的 Mac')]).toEqual(['online', 'hub', 'offline'])
  expect(card('开发机').textContent).toContain('经 Hub')
  expect(card('工作电脑').textContent).not.toContain('直连')
  expect(card('工作电脑').querySelector('.qn-wire-trunk[data-state="hub"]')).not.toBeNull()
  expect(card('家里的 Mac').querySelector('.qn-wire-trunk')).toBeNull()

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
    .toEqual([['工作电脑', 'false'], ['开发机', 'true'], ['家里的 Mac', 'false']])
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
  expect(chips().map((item) => item.textContent)).toEqual(['工作电脑', '开发机'])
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
  expect(Array.from(host.querySelectorAll('nav button')).map((item) => item.textContent)).toEqual(['工作电脑（配对）', '工作电脑', '开发机'])
})

it('项目行只显示所在目录并统一路径写法，延迟超过 1 秒时标黄', async () => {
  const project = (name: string, path: string) => ({ id: name, targetId: 'local', name, path, lastOpenedAt: 0 })
  const items = [project('django', '/D:/code/django'), project('面板', '/home/code/nem-panel')]
  useWorkspace.setState({ projects: { [work.id]: { items, loaded: true, loading: false, error: null } } } as never)
  useApp.setState({ connectionLatencyMs: { [work.id]: 2782, [server.id]: 279 } })
  await act(() => root.render(<AccountMachines onMenu={() => {}} />))
  expect([...card('工作电脑').querySelectorAll('.qn-machine-path')].map((item) => item.textContent)).toEqual(['D:\\code', '/home/code/nem-panel'])
  const latency = (name: string) => [...card(name).querySelectorAll('span')].find((item) => /^\d+ ms$/.test(item.textContent ?? ''))!
  expect(latency('工作电脑').className).toContain('text-qn-warn')
  expect(latency('开发机').className).not.toContain('text-qn-warn')
})
