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
  await act(() => root.render(<AccountMachines />))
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

it('同一台电脑既在账户里又单独配对时，切换条标出配对的那条', async () => {
  const { accountNode: _node, ...paired } = { ...work, id: 'p' }
  useApp.setState({ connections: [paired, work, server] })
  await act(() => root.render(<MachineSwitcher />))
  expect(Array.from(host.querySelectorAll('nav button')).map((item) => item.textContent)).toEqual(['工作电脑（配对）', '工作电脑', '开发机'])
})
