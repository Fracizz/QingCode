// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as client from '../client'
import { useApp } from '../store'
import type { Connection } from '../types'
import { ConnectionsPage } from './ConnectionPages'

const env = vi.hoisted(() => ({ browser: false }))
vi.mock('../browserGateway', async (importOriginal) => ({
  ...await importOriginal<typeof import('../browserGateway')>(),
  get browserBuild() { return env.browser },
}))

const endpoint = '203.0.113.10:17600'
const desktop = {
  id: 'a'.repeat(32), name: 'Work PC', host: `${'a'.repeat(32)}.203.0.113.10.qnhub.invalid`,
  port: 17600, fingerprint: 'b'.repeat(64), online: true, lastSeenAt: 1760000000000, bytes: 1024, user: 'team',
}
const laptop = {
  ...desktop, id: 'c'.repeat(32), name: 'Laptop', host: `${'c'.repeat(32)}.203.0.113.10.qnhub.invalid`,
  fingerprint: 'd'.repeat(64), online: false, lastSeenAt: 0, bytes: 0,
}

const initialApp = useApp.getState()
const dialogPrototype = HTMLDialogElement.prototype
const dialogMethods = {
  showModal(this: HTMLDialogElement) { this.open = true },
  close(this: HTMLDialogElement) { this.open = false },
}
const originalDialog = Object.getOwnPropertyDescriptors(dialogPrototype)
let host: HTMLDivElement
let root: Root

function button(label: string, within: ParentNode = host) {
  const control = [...within.querySelectorAll('button')].find((item) =>
    item.getAttribute('aria-label') === label || item.textContent === label)
  expect(control, label).toBeDefined()
  return control!
}

function mockHub(initiallySignedIn: boolean) {
  let signedIn = initiallySignedIn
  let devices = [desktop, laptop]
  return vi.spyOn(client, 'callDevice').mockImplementation(async (method, params) => {
    switch (method) {
      case 'hub.status': return signedIn ? { endpoint } : {}
      case 'hub.login':
        signedIn = true
        return { endpoint }
      case 'hub.devices': return { devices }
      case 'hub.revoke':
        devices = devices.filter(({ id }) => id !== (params as { id: string }).id)
        return { ok: true }
      case 'hub.logout':
        signedIn = false
        return {}
      default: throw new Error(`Unexpected native method ${method}`)
    }
  })
}

beforeEach(() => {
  env.browser = false
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('QnNative', { request: vi.fn() })
  for (const [name, value] of Object.entries(dialogMethods)) {
    Object.defineProperty(dialogPrototype, name, { configurable: true, value })
  }
  useApp.setState({ booting: false, connections: [], refreshStatuses: vi.fn().mockResolvedValue(undefined) })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  useApp.setState(initialApp)
  for (const name of Object.keys(dialogMethods)) {
    const original = originalDialog[name as keyof typeof dialogMethods]
    if (original) Object.defineProperty(dialogPrototype, name, original)
    else Reflect.deleteProperty(dialogPrototype, name)
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('shows the signed-in short account before sharing the first device', async () => {
  vi.spyOn(client, 'callDevice').mockImplementation(async method =>
    method === 'hub.status' ? { endpoint: '127.0.0.1:16003' } : { devices: [], member: 'alice' })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  expect(host.querySelector('dialog[open]')?.textContent).toContain('alice@2fwAAAT6DB')
})

it.each([false, true])('signs in with the same password (preset %s)', async (preset) => {
  const native = mockHub(false)
  const profile = Buffer.concat([Buffer.from([62, 131]), Buffer.alloc(32, 171), Buffer.from('127.0.0.1')]).toString('base64url')
  if (preset) vi.stubGlobal('__QN_HUB_SERVER__', profile)
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  const dialog = host.querySelector('dialog[open]')!
  const inputs = dialog.querySelectorAll('input')
  expect([...inputs].map((input) => input.type)).toEqual(['text', 'password'])
  const values = [preset ? 'alice' : 'alice@2fwAAAT6DB', 'b'.repeat(22)]
  if (!preset) values.push('ab'.repeat(32))
  for (const [index, value] of values.entries()) {
    const input = dialog.querySelectorAll('input')[index]!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await act(() => button('登录', dialog).click())
  expect(native).toHaveBeenCalledWith('hub.login', { code: 'alice@' + profile + ':' + 'b'.repeat(22) })
})

it('保存 Hub 登录、查看和刷新设备，确认撤销后移除记录，退出后恢复登录入口', async () => {
  const native = mockHub(false)
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  const dialog = host.querySelector('dialog[open]')!
  const input = dialog.querySelector('input')!
  expect(input.type).toBe('text')
  expect(native.mock.calls).toEqual([['hub.status', {}]])

  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, ' qnhub://login?test ')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(() => button('登录', dialog).click())
  expect(native).toHaveBeenCalledWith('hub.login', { code: 'qnhub://login?test' })
  expect(dialog.textContent).toContain('Work PC')
  expect(dialog.textContent).toContain('Laptop')
  expect(dialog.textContent).toContain('在线')
  expect(dialog.textContent).toContain('离线')
  expect(dialog.textContent).toContain('1 KiB')
  expect(dialog.textContent).toContain('team@2ywBxCkTAP')
  expect(dialog.textContent).not.toContain(endpoint)
  expect(dialog.textContent).not.toContain('qnhub.invalid')

  await act(() => button('刷新 Hub 设备', dialog).click())
  expect(native.mock.calls.filter(([method]) => method === 'hub.devices')).toHaveLength(2)
  await act(() => button('撤销 Laptop 的 Hub 共享', dialog).click())
  expect(native).not.toHaveBeenCalledWith('hub.revoke', expect.anything())
  await act(() => button('确认撤销', dialog).click())
  expect(native).toHaveBeenCalledWith('hub.revoke', { id: laptop.id })
  expect(dialog.textContent).not.toContain('Laptop')

  await act(() => button('退出登录', dialog).click())
  expect(native).toHaveBeenCalledWith('hub.logout', {})
  expect(dialog.textContent).not.toContain('Work PC')
  expect(dialog.querySelector('input')?.value).toBe('')
})

it('仅按电脑证书指纹重用已有配对，优先打开 Hub 地址', async () => {
  const native = mockHub(true)
  const routeViaHub = vi.fn().mockResolvedValue(undefined)
  const openAddForm = vi.fn()
  const lanConnection: Connection = {
    id: 'lan', name: desktop.name, desktopName: desktop.name, fp: desktop.fingerprint, host: '192.168.1.2', port: 38500, createdAt: 1,
  }
  const hubConnection = { ...lanConnection, id: 'hub', name: '工作电脑', host: desktop.host, port: desktop.port }
  const unrelated = { ...lanConnection, id: 'unrelated', name: laptop.name, host: laptop.host, port: laptop.port }
  useApp.setState({ connections: [lanConnection, unrelated, hubConnection], routeViaHub, openAddForm })
  await act(() => root.render(<ConnectionsPage />))
  expect(host.textContent).not.toContain('qnhub.invalid')
  await act(() => button('管理 Hub 设备').click())
  await act(() => button('连接 工作电脑').click())
  expect(routeViaHub).toHaveBeenCalledExactlyOnceWith('hub', desktop.host, desktop.port)
  expect(host.querySelector('dialog[open]')).toBeNull()

  await act(() => button('管理 Hub 设备').click())
  expect(host.textContent).toContain('点「添加手机」')
  await act(() => button('配对 Laptop', host.querySelector('dialog[open]')!).click())
  expect(routeViaHub).toHaveBeenCalledTimes(1)
  expect(openAddForm).toHaveBeenCalledOnce()
  expect(native.mock.calls.every(([method]) => method === 'hub.status' || method === 'hub.devices')).toBe(true)
})

it('只有局域网配对时也通过 Hub 连接，保存失败则留在弹窗里提示', async () => {
  mockHub(true)
  const routeViaHub = vi.fn().mockRejectedValueOnce(new Error('本地存储暂不可用')).mockResolvedValue(undefined)
  const lanConnection: Connection = {
    id: 'lan', name: desktop.name, desktopName: desktop.name, fp: desktop.fingerprint, host: '192.168.1.2', port: 38500, createdAt: 1,
  }
  useApp.setState({ connections: [lanConnection], routeViaHub })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  await act(() => button('连接 Work PC').click())
  expect(routeViaHub).toHaveBeenCalledWith('lan', desktop.host, desktop.port)
  const dialog = host.querySelector('dialog[open]')!
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('本地存储暂不可用')

  await act(() => button('连接 Work PC', dialog).click())
  expect(routeViaHub).toHaveBeenCalledTimes(2)
  expect(host.querySelector('dialog[open]')).toBeNull()
})

it('当前电脑已经过 Hub 连接时显示已连接，不再提示连接，也不重复 Hub 地址和在线时间', async () => {
  mockHub(true)
  const routeViaHub = vi.fn().mockResolvedValue(undefined)
  const connection: Connection = {
    id: 'hub', name: desktop.name, desktopName: desktop.name, fp: desktop.fingerprint, host: desktop.host, port: desktop.port, createdAt: 1,
  }
  useApp.setState({ connections: [connection], activeId: 'hub', eventsConnected: true, needsRepair: {}, routeViaHub })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  const dialog = host.querySelector('dialog[open]')!
  const card = dialog.querySelector('li')!
  expect(card.querySelector('.qn-badge')?.textContent).toBe('已连接')
  expect(card.querySelector('[aria-label="连接 Work PC"]')).toBeNull()
  expect(card.textContent).not.toContain(endpoint)
  expect(card.textContent).not.toContain('最近在线')
  await act(() => button('查看主机', card).click())
  expect(routeViaHub).toHaveBeenCalledExactlyOnceWith('hub', desktop.host, desktop.port)
  expect(host.querySelector('dialog[open]')).toBeNull()

  // 事件流断开后恢复为可连接。
  await act(() => useApp.setState({ eventsConnected: false }))
  await act(() => button('管理 Hub 设备').click())
  expect(host.querySelector('dialog[open] li .qn-badge')?.textContent).toBe('在线')
  button('连接 Work PC')
})

it('当前经局域网连接时说明线路并可改用 Hub，已配对但离线的电脑不提供连接按钮', async () => {
  mockHub(true)
  const routeViaHub = vi.fn().mockResolvedValue(undefined)
  const lanConnection: Connection = {
    id: 'lan', name: desktop.name, desktopName: desktop.name, fp: desktop.fingerprint, host: '192.168.1.2', port: 38500, createdAt: 1,
  }
  const offline = { ...lanConnection, id: 'offline', name: laptop.name, fp: laptop.fingerprint, host: laptop.host, port: laptop.port }
  useApp.setState({ connections: [lanConnection, offline], activeId: 'lan', eventsConnected: true, needsRepair: {}, routeViaHub })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  const [current, other] = host.querySelectorAll('dialog[open] li')
  expect(current!.querySelector('.qn-badge')?.textContent).toBe('已连接')
  expect(current!.textContent).toContain('当前使用 192.168.1.2:38500，未经过 Hub。')
  expect(other!.querySelector('.qn-badge')?.textContent).toBe('离线')
  expect(host.querySelector('dialog[open]')!.textContent).toContain('离线的电脑重新连上 Hub 后')
  expect([...other!.querySelectorAll('button')].map((item) => item.getAttribute('aria-label'))).toEqual(['撤销 Laptop 的 Hub 共享'])
  await act(() => button('改用 Hub', current!).click())
  expect(routeViaHub).toHaveBeenCalledExactlyOnceWith('lan', desktop.host, desktop.port)
})

it('浏览器构建不显示 Hub 入口，即使环境存在同名原生桥', async () => {
  env.browser = true
  const native = mockHub(false)
  await act(() => root.render(<ConnectionsPage />))
  expect(host.textContent).toContain('配对密码')
  expect(host.textContent).not.toContain('管理 Hub 设备')
  expect(native).not.toHaveBeenCalled()
})

it('配对信息贴到 Hub 登录框时转入配对，不当作登录码提交', async () => {
  const native = mockHub(false)
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  const dialog = host.querySelector('dialog[open]')!
  const input = dialog.querySelector('input')!
  await act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input,
      `qingcode-next://pair?v=1&host=${desktop.host}&port=16003&fp=${desktop.fingerprint}&code=secret123&name=PC`)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const pairAndSave = vi.fn().mockResolvedValue(undefined)
  useApp.setState({ pairAndSave })
  await act(() => button('登录', dialog).click())
  expect(native).not.toHaveBeenCalledWith('hub.login', expect.anything())
  expect(pairAndSave).toHaveBeenCalledOnce()
  expect(useApp.getState().form?.draft).toMatchObject({ host: desktop.host, code: 'secret123' })
})

it('正在用的和在线的排在前面，Hub 用户只显示一次，同名的配对电脑单独标出', async () => {
  const node = { ...desktop, id: 'e'.repeat(32), host: `${'e'.repeat(32)}.203.0.113.10.qnhub.invalid`, fingerprint: 'f'.repeat(64) }
  vi.spyOn(client, 'callDevice').mockImplementation(async (method) =>
    method === 'hub.status' ? { endpoint } : { devices: [laptop, node, desktop] })
  const paired: Connection = {
    id: 'hub', name: desktop.name, desktopName: desktop.name, fp: desktop.fingerprint, host: desktop.host, port: desktop.port, createdAt: 1,
  }
  const account = { ...paired, id: 'node', fp: node.fingerprint, host: node.host, accountNode: 'node' }
  useApp.setState({ connections: [paired, account], activeId: 'hub', eventsConnected: true, needsRepair: {} })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  const dialog = host.querySelector('dialog[open]')!
  expect([...dialog.querySelectorAll('li h3')].map((item) => item.textContent)).toEqual(['Work PC（配对）', 'Work PC', 'Laptop'])
  expect(dialog.textContent!.match(/team@2ywBxCkTAP/g)).toHaveLength(1)
  expect(dialog.textContent).toContain('共 3 台设备 · 2 台在线')
})

it('同一电脑的账户和配对登记只计一次，保留当前线路，可单独撤销另一条共享', async () => {
  const node = { ...laptop, name: 'Dev-PC', online: true, bytes: 2048 }
  const paired: Connection = {
    id: 'paired', name: '公司电脑', desktopName: node.name, linkedNode: 'work',
    fp: desktop.fingerprint, host: desktop.host, port: desktop.port, createdAt: 1,
  }
  const account: Connection = {
    id: 'node', name: node.name, desktopName: node.name, accountNode: 'work',
    fp: node.fingerprint, host: node.host, port: node.port, createdAt: 1,
  }
  const native = vi.spyOn(client, 'callDevice').mockImplementation(async (method) =>
    method === 'hub.status' ? { endpoint } : { devices: [desktop, node] })
  const routeViaHub = vi.fn().mockResolvedValue(undefined)
  useApp.setState({ connections: [paired, account], activeId: account.id, eventsConnected: true, needsRepair: {}, routeViaHub })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  const dialog = host.querySelector('dialog[open]')!
  expect(dialog.textContent).toContain('共 1 台设备 · 1 台在线')
  expect(dialog.querySelectorAll('li')).toHaveLength(1)
  expect(dialog.querySelector('h3')?.textContent).toBe('公司电脑')
  expect(dialog.textContent).toContain('已传输 3 KiB')
  await act(() => button('查看主机', dialog).click())
  expect(routeViaHub).toHaveBeenCalledExactlyOnceWith(account.id, node.host, node.port)

  await act(() => button('管理 Hub 设备').click())
  const reopened = host.querySelector('dialog[open]')!
  await act(() => button('2 条共享', reopened).click())
  expect(reopened.textContent).toContain('账户连接')
  expect(reopened.textContent).toContain('配对连接')
  await act(() => button('撤销 配对连接 · aaaaaaaa 的 Hub 共享', reopened).click())
  expect(native).not.toHaveBeenCalledWith('hub.revoke', expect.anything())
  await act(() => button('确认撤销', reopened).click())
  expect(native).toHaveBeenCalledWith('hub.revoke', { id: desktop.id })
  expect(reopened.textContent).toContain('共 1 台设备 · 1 台在线')
  expect(reopened.textContent).toContain('已传输 2 KiB')
  expect(reopened.textContent).not.toContain('2 条共享')
})

it('同一用户重复登记同一证书时合计流量、取最近在线时间，刷新后连接在线的地址', async () => {
  const old = { ...desktop, name: 'MINI-PC', online: false, lastSeenAt: new Date(2026, 11, 27, 14, 19).getTime() }
  const latest = { ...laptop, name: old.name, fingerprint: old.fingerprint.toUpperCase(), bytes: 1024,
    lastSeenAt: new Date(2026, 11, 28, 21, 20).getTime() }
  vi.spyOn(client, 'callDevice').mockImplementation(async (method) =>
    method === 'hub.status' ? { endpoint } : { devices: [{ ...old }, latest] })
  const routeViaHub = vi.fn().mockResolvedValue(undefined)
  const saved: Connection = {
    id: 'pc', name: old.name, desktopName: old.name, fp: old.fingerprint, host: old.host, port: old.port, createdAt: 1,
  }
  useApp.setState({ connections: [saved], routeViaHub })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  const dialog = host.querySelector('dialog[open]')!
  expect(dialog.querySelectorAll('li')).toHaveLength(1)
  expect(dialog.textContent).toContain('已传输 2 KiB')
  expect(dialog.textContent).toContain('21:20')
  expect(dialog.textContent).not.toContain('14:19')
  old.online = true
  await act(() => button('刷新 Hub 设备', dialog).click())
  expect(dialog.textContent).toContain('共 1 台设备 · 1 台在线')
  await act(() => button('连接 MINI-PC', dialog).click())
  expect(routeViaHub).toHaveBeenCalledExactlyOnceWith(saved.id, old.host, old.port)
})

it('不同 Hub 用户的相同证书、同名但指纹不同的设备和无效指纹各自保留', async () => {
  const devices = [desktop, { ...desktop, id: 'other', user: 'another' }, { ...laptop, name: desktop.name },
    { ...desktop, id: 'invalid1', fingerprint: '' }, { ...desktop, id: 'invalid2', fingerprint: '' }]
  vi.spyOn(client, 'callDevice').mockImplementation(async (method) =>
    method === 'hub.status' ? { endpoint } : { devices })
  await act(() => root.render(<ConnectionsPage />))
  await act(() => button('管理 Hub 设备').click())
  const dialog = host.querySelector('dialog[open]')!
  expect(dialog.querySelectorAll('li')).toHaveLength(5)
  expect(dialog.textContent).toContain('@another')
  const names = [...dialog.querySelectorAll('h3')].map((item) => item.textContent)
  expect(names).toContain('Work PC · aaaaaaaa')
  expect(names).toContain('Work PC · cccccccc')
  expect(names).toContain('Work PC')
})
