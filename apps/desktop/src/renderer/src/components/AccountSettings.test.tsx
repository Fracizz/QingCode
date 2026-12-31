// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { noteDeviceSend } from '@qn/codex-client'
import type { AccountStatus, HubDevice, HubStatus, MobileDevice, Project } from '../../../shared/backendApi'
import { call } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { useMobile } from '../store/mobile'
import { useProjects } from '../store/projects'
import { useTargets } from '../store/targets'
import { useUi } from '../store/ui'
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
  onBackendRestart: () => () => undefined,
}))
vi.mock('../lib/clipboard', () => ({ copyText: vi.fn(async () => true) }))

const none: AccountStatus = { state: 'none', machines: [], clients: [], candidates: [], pendingSync: 0 }
const ready: AccountStatus = {
  state: 'ready', accountId: 'a', hubEndpoint: 'hub:1', pendingSync: 1,
  machines: [
    { memberId: 'self', name: 'PC', local: true, targetId: 'local', desktopId: 'me', fingerprint: 'f-pc', online: true, autostart: true, autostartSupported: true, addedAt: 1, links: [{ memberId: 'me', via: 'local' }] },
    { memberId: 'nas', name: 'NAS', local: false, targetId: 't1', fingerprint: 'f-nas', online: false, addedAt: 2, links: [] },
  ],
  clients: [{ memberId: 'me', kind: 'desktop', name: 'PC', self: true, addedAt: 1 }],
  candidates: [{ targetId: 't2', name: '验收机', connected: true }, { targetId: 't3', name: '未连接机', connected: false }],
}
const phoneClient = { memberId: 'p', kind: 'phone' as const, name: 'Pixel', self: false, addedAt: 3 }
const signedOut: HubStatus = { enabled: false, connection: 'disabled' }
const signedIn: HubStatus = { endpoint: 'hub:1', enabled: false, connection: 'disabled' }
const sharing: HubStatus = { endpoint: 'hub:1', address: '203.0.113.9:16003', deviceId: 'share', enabled: true, connection: 'online' }
const device = (id: string, part: Partial<MobileDevice> = {}): MobileDevice =>
  ({ id, name: id, pairedAt: 1, lastSeenAt: 1, lastIp: 'hub', online: false, ...part })

let host: HTMLElement
let root: Root
let hub: HubStatus
let account: AccountStatus
let phones: MobileDevice[]
let hubDevices: Partial<HubDevice>[]
let others: Record<string, unknown>
let projects: Partial<Project>[]
const openDirect = vi.fn()
const onTerminal = vi.fn()
const initialMobile = useMobile.getState()
const initialProjects = useProjects.getState()

const button = (label: string, scope: ParentNode = host) =>
  Array.from(scope.querySelectorAll('button')).find((item) => item.textContent?.trim() === label)
const click = (label: string, scope?: ParentNode) => act(async () => button(label, scope)!.click())
const rows = (section = '我的设备') => Array.from(host.querySelectorAll<HTMLElement>(`section[aria-label="${section}"] li`))
const row = (name: string) => Array.from(host.querySelectorAll<HTMLElement>('li:not(.qn-graph-node)')).find((item) => item.querySelector('.text-ui')?.textContent === name)!
const menuItems = async (name: string) => {
  const trigger = row(name).querySelector<HTMLElement>(`[aria-label="${name} 的更多操作"]`)
  if (!trigger) return []
  await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
  return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
}
const choose = async (name: string, label: string) => {
  const item = (await menuItems(name)).find((entry) => entry.textContent === label)!
  await act(async () => item.click())
}
const menuLabels = async (name: string) => {
  const labels = (await menuItems(name)).map((item) => item.textContent)
  await act(async () => { document.querySelector('[role="menu"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  return labels
}
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})
const render = () => act(async () => root.render(<TooltipProvider>
  <AccountSettings onOpenDirect={openDirect} terminalEnabled={false} onTerminalChange={onTerminal} /><ForceUpdateDialog />
</TooltipProvider>))
const calls = (method: string) => vi.mocked(call).mock.calls.filter(([name]) => name === method).map(([, params]) => params)
const guide = () => host.querySelector('section[aria-label="第一次连接手机"]')
const step = () => guide()?.querySelector('[aria-current="step"]')?.textContent

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView ??= () => undefined
  hub = signedIn
  account = ready
  phones = []
  hubDevices = []
  others = {}
  projects = []
  vi.mocked(call).mockImplementation((async (method: string, params: unknown) => {
    const other = others[method]
    if (other !== undefined) return typeof other === 'function' ? other(params) : other
    switch (method) {
      case 'mobile.hubStatus': return hub
      case 'mobile.devices': return phones
      case 'mobile.hubDevices': return hubDevices
      case 'projects.list': return projects
      case 'targets.list': return []
      default: return account
    }
  }) as typeof call)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  useMobile.setState(initialMobile, true)
  useProjects.setState(initialProjects, true)
  useUi.setState({ targetOpenRequest: null })
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('首次使用时一个输入框既能登录 Hub 也能加入账户，三步引导随登录、显示二维码和配对完成推进', async () => {
  hub = signedOut
  account = none
  others['mobile.hubLogin'] = () => { hub = signedIn; return hub }
  others['account.autoCreate'] = () => { account = ready; return { result: 'created' } }
  others['mobile.hubSetEnabled'] = () => { hub = sharing; return hub }
  others['mobile.hubPairingInfo'] = { link: 'x', text: 'x', rows: ['1'] }
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  await render()
  expect(step()).toContain('粘贴登录码')
  await act(async () => Array.from(host.querySelectorAll('button')).find((item) => item.textContent?.includes('AI 提示词'))!.click())
  expect(open).toHaveBeenCalledExactlyOnceWith('https://github.com/Fracizz/QingCode/blob/test/apps/hub/README.md', '_blank', 'noopener,noreferrer')
  open.mockRestore()

  await type(host.querySelector('input')!, ' qnhub://login?x ')
  await click('继续')
  expect(calls('mobile.hubLogin')).toEqual([{ code: 'qnhub://login?x' }])
  expect(calls('account.autoCreate')).toEqual([{ autostart: true }])
  expect(row('PC（本机）')).toBeTruthy()
  expect(step()).toContain('添加手机')

  // 没有打开共享时顺带打开，不用用户先去找开关。
  await click('添加手机')
  expect(calls('mobile.hubSetEnabled')).toEqual([{ enabled: true }])
  expect(host.querySelector('[aria-label="Hub 手机配对二维码"]')).toBeTruthy()
  expect(step()).toContain('扫码连接')
  phones = [device('new', { name: 'Pixel', online: true })]
  await act(async () => useMobile.setState({ devices: phones }))
  expect(host.querySelector('[aria-label="Hub 手机配对二维码"]')).toBeNull()
  expect(guide()?.textContent).toContain('手机连上了')
  expect(host.textContent!.split('手机连上了')).toHaveLength(2)
})

it('家里的电脑粘贴公司电脑的链接，提示手动同步并可打开已添加的项目', async () => {
  const before = useTargets.getState()
  const fp = 'a'.repeat(64)
  const link = `qingcode-next://account?v=1&host=d.qnhub.invalid&port=1&fp=${fp}&name=x&code=c`
  const [pc, nas] = ready.machines as [AccountStatus['machines'][number], AccountStatus['machines'][number]]
  const office = { ...nas, memberId: 'office', name: '公司电脑', targetId: 'node-office', desktopId: 'boss', fingerprint: fp, online: true }
  hub = signedOut
  account = none
  others['account.join'] = () => { account = { ...ready, machines: [pc, nas, office], candidates: [] }; return account }
  const connect = vi.fn(async () => undefined)
  useTargets.setState({ connect })
  try {
    await render()
    await type(host.querySelector('input')!, link)
    await click('继续')
    expect(calls('account.join')).toEqual([{ code: link, autostart: true }])
    expect(calls('mobile.hubLogin')).toEqual([])
    // 只连发出链接的那台，其他设备要用时再打开。
    expect(connect.mock.calls).toEqual([['node-office']])
    expect(useTargets.getState().sidebarIds).toEqual(['node-office'])
    expect(host.textContent).toContain('「公司电脑」已显示在侧栏，点击「同步全部项目」')
    expect(calls('account.chooseProjects')).toEqual([])
    await click('同步全部项目', row('公司电脑'))
    expect(calls('account.chooseProjects')).toEqual([{ memberId: 'office', syncAll: true }])
    expect(row('公司电脑').textContent).toContain('项目已同步')
    // 已经能用了，登录 Hub 收起来，不催用户。
    expect(host.querySelector('details:not([open]) input[type="password"]')).toBeTruthy()

    projects = [
      ...Array.from({ length: 7 }, (_, index) => ({ id: `p${index}`, targetId: 'node-office', name: `项目${index}`, path: `/p${index}`, lastOpenedAt: index })),
      { id: 'hidden', targetId: 'node-office', name: '隐藏的', path: '/h', lastOpenedAt: 9, hidden: true },
    ]
    await act(async () => useProjects.getState().load('node-office'))
    expect(host.textContent).toContain('「公司电脑」上的 7 个项目已显示在侧栏')
    const list = () => Array.from(host.querySelectorAll('[aria-label="公司电脑 上的项目"] button')).map((item) => item.textContent)
    expect(list()).toEqual(['项目6', '项目5', '项目4', '项目3', '项目2', '项目1', '还有 1 个'])
    await click('还有 1 个')
    expect(list()).toHaveLength(7)
    await click('项目3')
    expect(useUi.getState().targetOpenRequest).toMatchObject({ targetId: 'node-office', project: { id: 'p3' } })

    await act(async () => useTargets.setState({ states: { 'node-office': { id: 'node-office', state: 'error' } } }))
    expect(host.textContent).toContain('暂时连不上「公司电脑」')
  } finally {
    await act(async () => useTargets.setState(before, true))
  }
})

it('每台远程设备都能手动同步，也可单独添加项目或清除服务器上的项目', async () => {
  const [pc, nas] = ready.machines as [AccountStatus['machines'][number], AccountStatus['machines'][number]]
  const available = [{ path: '/w/a', name: '商城' }, { path: '/w/g', name: '后端', count: 2 }, { path: '/w/h', name: '旧项目', hidden: true }]
  const office = { ...nas, memberId: 'office', name: '公司电脑', targetId: 'node-office', desktopId: 'boss', projects: { available } }
  account = { ...ready, machines: [pc, nas, office] }
  const apply = (machines: AccountStatus['machines']) => { account = { ...ready, machines }; return account }
  others['account.chooseProjects'] = () => apply([pc, nas, { ...office, projects: { available: available.slice(1) } }])
  const before = useTargets.getState()
  const connect = vi.fn(async () => undefined)
  useTargets.setState({ connect })
  try {
    await render()
    expect(button('同步全部项目', row('PC（本机）'))).toBeUndefined()
    expect(button('同步全部项目', row('NAS'))).toBeTruthy()
    expect(button('同步全部项目', row('公司电脑'))).toBeTruthy()
    expect(await menuLabels('公司电脑')).not.toContain('自动添加新项目')
    await click('未添加的项目（3）')
    expect(row('公司电脑').textContent).toContain('后端（2 个项目）')
    await act(async () => row('公司电脑').querySelector<HTMLElement>('[aria-label="添加 商城"]')!.click())
    expect(connect.mock.calls).toEqual([['node-office']])
    expect(calls('account.chooseProjects')).toEqual([{ memberId: 'office', add: ['/w/a'] }])
    expect(row('公司电脑').textContent).toContain('未添加的项目（2）')
    // 有电脑在用的机器由它自己决定列表，不提供清除。
    expect(row('公司电脑').querySelector('[aria-label^="从设备的项目列表清除"]')).toBeNull()
    await act(async () => row('公司电脑').querySelector<HTMLElement>('[aria-label="添加 旧项目"]')!.click())
    expect(calls('account.chooseProjects').at(-1)).toEqual({ memberId: 'office', add: ['/w/h'] })
    await click('同步全部项目', row('公司电脑'))
    expect(calls('account.chooseProjects').at(-1)).toEqual({ memberId: 'office', syncAll: true })
    expect(row('公司电脑').textContent).toContain('项目已同步')
    expect(button('同步全部项目', row('NAS'))).toBeTruthy()

    await act(async () => changed!(apply([pc, { ...nas, projects: { available: [available[0]!] } }])))
    await click('未添加的项目（1）')
    await act(async () => row('NAS').querySelector<HTMLElement>('[aria-label^="从设备的项目列表清除"]')!.click())
    expect(calls('account.chooseProjects').at(-1)).toEqual({ memberId: 'nas', forget: ['/w/a'] })
  } finally {
    await act(async () => useTargets.setState(before, true))
  }
})

it('同步时连接失败不会报成功，可以重试', async () => {
  const before = useTargets.getState()
  const connect = vi.fn(async () => useTargets.setState({ connectErrors: { t1: '设备无法连接' } }))
  useTargets.setState({ connect })
  try {
    await render()
    await click('同步全部项目', row('NAS'))
    expect(connect.mock.calls).toEqual([['t1']])
    expect(calls('account.chooseProjects')).toEqual([])
    expect(host.textContent).toContain('设备无法连接')
    expect(button('同步全部项目', row('NAS'))?.disabled).toBe(false)
    await act(async () => useTargets.setState({ states: { t1: { id: 't1', state: 'ready' } }, connectErrors: {} }))
    await click('同步全部项目', row('NAS'))
    expect(connect).toHaveBeenCalledTimes(1)
    expect(calls('account.chooseProjects')).toEqual([{ memberId: 'nas', syncAll: true }])
    expect(useTargets.getState().sidebarIds).toContain('t1')
    expect(row('NAS').textContent).toContain('项目已同步')
  } finally {
    await act(async () => useTargets.setState(before, true))
  }
})

it('Hub 上已有账户时自动申请加入，其他方式收起；直接打开页面时由用户选择', async () => {
  hub = signedOut
  account = none
  others['mobile.hubLogin'] = () => { hub = signedIn; return hub }
  others['account.autoCreate'] = { result: 'exists' }
  others['account.requestJoin'] = { peers: [{ name: '公司电脑', code: '123456' }], expiresAt: Date.now() + 60_000 }
  others['account.confirmJoin'] = () => { account = ready; return ready }
  await render()
  await type(host.querySelector('input')!, 'qnhub://login?x')
  await click('继续')
  expect(host.textContent).toContain('这个 Hub 上已有账户')
  expect(host.textContent).toContain('123 456')
  expect(button('创建新账户')!.closest('details')!.open).toBe(false)
  await act(async () => root.render(null))
  // 离开页面时撤回，免得原来的电脑上留着没人处理的提示。
  expect(calls('account.cancelJoin')).toHaveLength(1)
  await render()
  expect(calls('account.requestJoin')).toHaveLength(1)
  expect(host.textContent).toContain('另一台电脑上已有账户时请加入它')
  await click('创建新账户')
  expect(calls('account.create')).toEqual([{ autostart: true }])
  await click('申请加入已有账户')
  await click('数字一致，加入')
  expect(row('PC（本机）')).toBeTruthy()
  expect(host.textContent).not.toContain('123 456')
})

it('复制的配对信息与二维码相同，过期后提示', async () => {
  hub = sharing
  phones = [device('old')]
  others['mobile.hubPairingInfo'] = { link: 'link', text: 'qingcode-next://pair?v=1&code=test', rows: ['1'] }
  await render()
  vi.useFakeTimers()
  await click('添加手机')
  expect(calls('mobile.hubSetEnabled')).toEqual([])
  await click('复制配对信息')
  expect(copyText).toHaveBeenCalledWith('qingcode-next://pair?v=1&code=test', expect.any(HTMLButtonElement))
  expect(calls('mobile.hubPairingInfo')).toHaveLength(1)
  await act(async () => { vi.advanceTimersByTime(5 * 60 * 1000) })
  expect(host.querySelector('[aria-label="Hub 手机配对二维码"]')).toBeNull()
  expect(host.textContent).toContain('配对信息已过期')
})

it('同一台手机的配对和账户身份合成一行，移除只有一个入口', async () => {
  hub = sharing
  account = { ...ready, clients: [...ready.clients, { ...phoneClient, pairings: ['old', 'new'] }] }
  phones = [device('old', { name: 'Pixel 旧' }), device('new', { name: 'Pixel 配对', online: true, lastSeenAt: 2 }), device('web', { name: 'Safari', lastIp: '10.0.0.2' })]
  await render()
  expect(rows().map((item) => item.querySelector('.text-ui')?.textContent)).toEqual(['PC（本机）', 'NAS', 'Pixel', 'Safari'])
  expect(row('Pixel').textContent).not.toContain('只能连接这台电脑')
  expect(row('Safari').textContent).toContain('10.0.0.2 · 只能连接这台电脑')

  await choose('Pixel', '移除')
  expect(calls('account.removeMember')).toEqual([])
  await click('确认移除')
  expect(calls('account.removeMember')).toEqual([{ memberId: 'p' }])
  expect(calls('mobile.revokeDevice')).toEqual([])
  await choose('Safari', '移除')
  await click('确认移除')
  expect(calls('mobile.revokeDevice')).toEqual([{ id: 'web' }])
})

it('完整工作台在说明后果并确认后才开启，收回不用确认', async () => {
  phones = [device('web', { name: 'Safari' })]
  await render()
  await choose('Safari', '允许使用完整工作台')
  expect(row('Safari').textContent).toContain('等同于坐在这台电脑前')
  expect(calls('mobile.setDeviceWorkbench')).toEqual([])
  phones = [device('web', { name: 'Safari', workbench: true })]
  await click('确认允许')
  expect(calls('mobile.setDeviceWorkbench')).toEqual([{ id: 'web', enabled: true }])
  expect(row('Safari').textContent).toContain('完整工作台')
  await choose('Safari', '收回完整工作台')
  expect(calls('mobile.setDeviceWorkbench')).toHaveLength(2)
})

it('没有 Hub 时照常列出直连配对的手机，添加手机指向直连', async () => {
  hub = signedOut
  account = none
  phones = [device('lan', { name: 'Pixel', lastIp: '192.168.1.8' })]
  await render()
  expect(rows()).toHaveLength(1)
  expect(row('Pixel').textContent).not.toContain('只能连接这台电脑')
  expect(guide()).toBeNull()
  await click('添加手机')
  expect(calls('mobile.hubPairingInfo')).toEqual([])
  await click('改用直连')
  expect(openDirect).toHaveBeenCalledOnce()
  await act(async () => host.querySelector<HTMLElement>('[role="switch"]')!.click())
  expect(onTerminal).toHaveBeenCalledWith(true)
})

it('可以添加已连接的服务器，移除前需要确认', async () => {
  await render()
  expect(host.textContent).toContain('1 台设备尚未收到最新名单')
  const candidates = rows('可加入的服务器')
  expect(button('添加到账户', candidates[1])!.disabled).toBe(true)
  await click('添加到账户', candidates[0])
  expect(calls('account.addMachine')).toEqual([{ targetId: 't2', autostart: true }])
  expect(await menuLabels('PC（本机）')).toEqual(['重命名', '关闭自启'])
  await choose('PC（本机）', '关闭自启')
  expect(calls('account.setAutostart')).toEqual([{ targetId: 'local', enabled: false }])
  await choose('NAS', '移除')
  expect(calls('account.removeMember')).toEqual([])
  await click('确认移除')
  expect(calls('account.removeMember')).toEqual([{ memberId: 'nas' }])
})

it('其他设备可以直接打开，或选目录添加项目，还没取得账户密钥也可以', async () => {
  account = { ...ready, state: 'pending', candidates: [] }
  await render()
  expect(button('打开', row('PC（本机）'))).toBeUndefined()
  await click('打开', row('NAS'))
  expect(useUi.getState().targetOpenRequest).toEqual({ targetId: 't1', addProject: false })
  expect(await menuLabels('NAS')).toEqual(['添加项目'])
  await choose('NAS', '添加项目')
  expect(useUi.getState().targetOpenRequest).toEqual({ targetId: 't1', addProject: true })
})

it('用旧版加入的电脑说明怎样开通，恢复码可以立即开通', async () => {
  account = { ...ready, state: 'pending' }
  await render()
  expect(host.textContent).toContain('之后会自动开通')
  expect(button('添加到账户')).toBeUndefined()
  await type(host.querySelector('input[type="password"]')!, 'qnacct1-x')
  others['account.join'] = () => { account = ready; return ready }
  await click('开通')
  expect(calls('account.join')).toEqual([{ code: 'qnacct1-x' }])
  expect(button('添加到账户')).toBeTruthy()
  expect(button('添加电脑')).toBeTruthy()
  expect(host.textContent).not.toContain('之后会自动开通')
})

it('可以就地改名，Esc 取消，还没取得账户密钥时没有入口', async () => {
  await render()
  const editor = () => rows()[1]!
  await choose('NAS', '重命名')
  expect(editor().querySelector('input')!.value).toBe('NAS')
  await type(editor().querySelector('input')!, '  ')
  expect(button('保存', editor())!.disabled).toBe(true)
  await act(async () => { editor().querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(editor().querySelector('input')).toBeNull()
  await choose('NAS', '重命名')
  await type(editor().querySelector('input')!, ' 家里的 NAS ')
  await click('保存', editor())
  expect(calls('account.rename')).toEqual([{ memberId: 'nas', name: '家里的 NAS' }])
  expect(editor().querySelector('input')).toBeNull()
  await act(async () => changed!({ ...ready, state: 'pending' }))
  expect(await menuLabels('NAS')).not.toContain('重命名')
})

it('一键加入全部已连接的设备，个别失败时列出原因', async () => {
  account = { ...ready, candidates: [...ready.candidates, { targetId: 't4', name: '构建机', connected: true }] }
  await render()
  others['account.addMachine'] = ({ targetId }: { targetId: string }) => {
    if (targetId === 't2') throw new Error('启用失败')
    return account
  }
  await click('全部加入（2）')
  expect(calls('account.addMachine')).toEqual([{ targetId: 't2', autostart: true }, { targetId: 't4', autostart: true }])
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
    await render()
    expect(button('添加到账户', row('验收机'))!.disabled).toBe(false)
    await click('强制更新 Server', row('验收机'))
    expect(forceUpdate).not.toHaveBeenCalled()
    await click('强制更新', document)
    expect(forceUpdate).toHaveBeenCalledWith('t2')
    await act(async () => useTargets.setState({ states: { t2: { id: 't2', state: 'ready', serverUpToDate: true } } }))
    expect(button('强制更新 Server')).toBeUndefined()
  } finally {
    await act(async () => useTargets.setState(before, true))
  }
})

it('账户之外的 Hub 登记单独列出，本机和账户设备不重复，流量并入设备行', async () => {
  hub = sharing
  hubDevices = [
    { id: 'share', name: 'PC', fingerprint: 'f-share', online: true, bytes: 1024 },
    { id: 'd1', name: 'PC', fingerprint: 'f-pc', online: true, bytes: 1024 },
    { id: 'd2', name: 'NAS', fingerprint: 'f-nas', online: true, bytes: 0 },
    { id: 'd3', name: '旧笔记本', fingerprint: 'f-old', online: false, bytes: 0 },
  ]
  others['mobile.hubRevoke'] = () => hub
  await render()
  expect(row('PC（本机）').textContent).toContain('经 Hub 传输 2.0 KiB')
  expect(host.textContent).toContain('Hub 上的其他登记（1）')
  await click('撤销', row('旧笔记本'))
  expect(calls('mobile.hubRevoke')).toEqual([])
  await click('确认撤销')
  expect(calls('mobile.hubRevoke')).toEqual([{ id: 'd3' }])
})

it('关系图只画真实存在的连接，并写明线路', async () => {
  const [pc, nas] = ready.machines as [AccountStatus['machines'][number], AccountStatus['machines'][number]]
  account = {
    ...ready,
    machines: [pc, { ...nas, online: true, links: [{ memberId: 'me', via: 'ssh' }, { memberId: 'p', via: 'hub' }, { memberId: 'gone' }] }],
    clients: [...ready.clients, phoneClient],
  }
  await render()
  const graph = host.querySelector('[aria-label="连接关系"]')!
  expect(graph.querySelectorAll('.qn-graph-link')).toHaveLength(2)
  expect(graph.querySelector('.qn-flow-label, .qn-device-head')).toBeNull()
  expect(graph.querySelectorAll('.qn-graph-link[data-flow="idle"] > .qn-device-route')).toHaveLength(2)
  // 电脑既是客户端又是节点，只显示一次，列表里也不重复。
  expect([...graph.querySelectorAll('.qn-graph-node .text-ui')].map((item) => item.textContent)).toEqual(['Pixel', 'PC（本机）', 'NAS'])
  expect(rows().map((item) => item.querySelector('.text-ui')?.textContent)).toEqual(['PC（本机）', 'NAS', 'Pixel'])
  // 没有与本机配对的手机，连着任一设备就算在线。
  expect(row('Pixel').textContent).toContain('在线')
  expect(graph.querySelector('.qn-graph-hub')).toBeTruthy()
  expect(graph.textContent).toContain('Pixel 连着 NAS：Hub')
  await act(async () => changed!(ready))
  expect(graph.querySelectorAll('.qn-graph-link')).toHaveLength(0)
  expect(graph.querySelector('.qn-graph-hub')).toBeNull()
})

it('多台设备分别显示收发，当前电脑只查询已连接目标，第三方连线沿用节点报告', async () => {
  const [pc, nas] = ready.machines as [AccountStatus['machines'][number], AccountStatus['machines'][number]]
  account = {
    ...ready, clients: [...ready.clients, phoneClient],
    machines: [pc, { ...nas, online: true, links: [{ memberId: 'me', via: 'ssh' }] },
      { ...nas, memberId: 'other', name: '远端', targetId: 't2', online: true, links: [{ memberId: 'p', via: 'hub', chatActive: true }] }],
  }
  others['server.req'] = { chatActive: true }
  await render()
  const flow = () => [...host.querySelectorAll('.qn-graph-link')].map((line) => line.getAttribute('data-flow'))
  const labels = () => [...host.querySelectorAll('.qn-graph-node .qn-flow-label')].map((label) =>
    [label.querySelector('svg')?.classList.contains('lucide-qn-send'), label.textContent])
  expect(flow()).toEqual(['reply', 'reply'])
  expect(host.querySelectorAll('.qn-graph-link .qn-device-head')).toHaveLength(2)
  expect(host.querySelector('.qn-graph-link[data-flow="idle"]')).toBeNull()
  const device = host.querySelector<HTMLButtonElement>('.qn-graph > ul:last-child button')!
  await act(() => device.click())
  expect(host.querySelectorAll('.qn-graph-link[data-dim]')).toHaveLength(1)
  await act(() => device.click())
  expect(host.querySelector('.qn-graph-link[data-dim]')).toBeNull()
  expect(labels()).toEqual([[false, '回复中'], [false, '回复中']])
  expect(calls('server.req')).toEqual([{ targetId: 't1', method: 'codex.status', params: { agent: 'codex', chatActivity: 'all' } }])
  vi.useFakeTimers()
  try {
    await act(() => noteDeviceSend('codex.send', { targetId: 't1', msg: { method: 'turn/start' } }))
    expect(flow()).toEqual(['send', 'reply'])
    expect(labels()).toEqual([[true, '发送中'], [false, '回复中']])
    await act(() => vi.advanceTimersByTimeAsync(2500))
    expect(flow()).toEqual(['reply', 'reply'])
    expect(labels()).toEqual([[false, '回复中'], [false, '回复中']])
  } finally {
    vi.useRealTimers()
  }
})

it('同一目标只查一次，本机发送时只点亮本机线路，断开后恢复其他客户端的状态', async () => {
  const [pc, nas] = ready.machines as [AccountStatus['machines'][number], AccountStatus['machines'][number]]
  const remote = { ...nas, online: true, links: [{ memberId: 'p', via: 'hub' as const }] }
  account = {
    ...ready, clients: [...ready.clients, phoneClient],
    machines: [pc, { ...remote, links: [...remote.links, { memberId: 'me', via: 'ssh' }] }],
  }
  others['server.req'] = { chatActive: true }
  await render()
  expect(calls('server.req')).toHaveLength(1)
  vi.useFakeTimers()
  try {
    await act(() => noteDeviceSend('codex.send', { targetId: 't1', msg: { method: 'turn/start' } }))
    const graph = host.querySelector('.qn-graph')!
    expect(graph.querySelector('[data-kind="hub"]')?.getAttribute('data-flow')).toBe('idle')
    expect(graph.querySelector('[data-kind="local"]')?.getAttribute('data-flow')).toBe('send')
    expect(graph.querySelectorAll('.qn-flow-label')).toHaveLength(1)
    await act(async () => changed!({ ...account, machines: [pc, remote] }))
    expect(graph.querySelector('.qn-flow-label')).toBeNull()
    expect(graph.textContent).toContain('已连接 · Hub')
    await act(() => vi.advanceTimersByTimeAsync(2500))
  } finally {
    vi.useRealTimers()
  }
})

it('只有一台电脑时放在右侧供手机连接，没有手机时不显示关系图', async () => {
  const [pc] = ready.machines as [AccountStatus['machines'][number]]
  account = { ...ready, machines: [{ ...pc, links: [...pc.links, { memberId: 'p', via: 'lan' }] }], clients: [...ready.clients, phoneClient] }
  await render()
  const graph = host.querySelector('[aria-label="连接关系"]')!
  expect(graph.querySelectorAll('.qn-graph-link')).toHaveLength(1)
  expect(graph.textContent).toContain('Pixel 连着 PC：直连')
  await act(async () => changed!({ ...ready, machines: [pc] }))
  expect(host.querySelector('[aria-label="连接关系"]')).toBeNull()
})

it('经账户直连的机器不显示自启开关', async () => {
  const before = useTargets.getState()
  account = { ...ready, machines: [{ memberId: 'b', name: 'B', local: false, targetId: 'node-b', online: true, autostart: false, autostartSupported: true, addedAt: 2, links: [] }] }
  try {
    await render()
    expect(await menuLabels('B')).toContain('开启自启')
    await act(async () => useTargets.setState({
      targets: [{ id: 'node-b', kind: 'direct', name: 'B', host: 'h', port: 1, fingerprint: 'f' }] as never,
    }))
    expect(await menuLabels('B')).not.toContain('开启自启')
    expect(row('B').textContent).toContain('开机自启已关闭')
  } finally {
    await act(async () => useTargets.setState(before, true))
  }
})

it('加入链接在新电脑加入后收起，还没取得账户密钥时看不到管理操作', async () => {
  others['account.invite'] = { link: 'qingcode-next://account?x', rows: ['1'], expiresAt: Date.now() + 60_000 }
  await render()
  await click('添加电脑')
  expect(calls('account.invite')).toEqual([{ renew: false }])
  await click('复制加入链接')
  expect(copyText).toHaveBeenCalledWith('qingcode-next://account?x', expect.any(HTMLButtonElement))
  await act(async () => changed!({ ...ready, clients: [...ready.clients, { memberId: 'b', kind: 'desktop', name: '书房', self: false, addedAt: 3 }] }))
  expect(button('复制加入链接')).toBeUndefined()
  expect(host.textContent).toContain('新设备已加入账户')
  await act(async () => changed!({ ...ready, state: 'pending', candidates: [] }))
  for (const label of ['添加电脑', '添加服务器', '显示恢复码', '添加到账户']) expect(button(label)).toBeUndefined()
  await click('退出账户')
  expect(calls('account.leave')).toEqual([])
  await click('确认退出')
  expect(calls('account.leave')).toHaveLength(1)
})

const webHost = 'w-' + 'a'.repeat(32) + '.relay.example.test'
const origin = 'http://' + webHost + ':16003'
const web = { origin, httpOrigin: origin, proxyOrigin: 'https://' + webHost }
const webDevice: HubDevice = {
  id: 'share', name: 'PC', host: webHost.slice(2), port: 16003, fingerprint: 'f', online: true, lastSeenAt: 1, bytes: 0,
}

it.each([
  [signedOut, '登录 Hub 后'],
  [signedIn, '请开启'],
  [sharing, '配置网页访问'],
  [{ ...sharing, web: { origin: 'http://203.0.113.10:16003', httpOrigin: 'http://203.0.113.10:16003', ip: true } }, '--web-device share'],
  [{ ...sharing, web }, '请升级 Hub'],
] as const)('keeps both browser entries visible when unavailable (%s)', async (state, reason) => {
  hub = state
  hubDevices = [webDevice]
  await render()
  const section = host.querySelector('section[aria-label="网页版访问"]')!
  expect(section.textContent).toContain(reason)
  expect(section.textContent).toContain('电脑网页版')
  expect(section.textContent).toContain('手机网页版')
  expect(section.querySelectorAll('button:disabled')).toHaveLength(5)
  expect(calls('mobile.hubPairingInfo')).toHaveLength(0)
})

it('configures a separate web password even before the Hub publishes a web address', async () => {
  hub = sharing
  others['mobile.saveSettings'] = { hasHubWebPassword: true }
  await render()
  await click('设置密码')
  const field = () => host.querySelector<HTMLInputElement>('input[aria-label="网页版密码"]')!
  await type(field(), '1234🙂')
  expect(button('保存密码')?.disabled).toBe(true)
  const password = '  密码🙂!' + 'a'.repeat(30) + ' '
  await type(field(), password)
  await click('保存密码')
  expect(calls('mobile.saveSettings')).toEqual([{ hubWebPassword: password }])
  await click('修改密码')
  expect(field().value).toBe('')
  others['mobile.saveSettings'] = { hasHubWebPassword: false }
  await click('移除密码')
  expect(calls('mobile.saveSettings').at(-1)).toEqual({ hubWebPassword: null })
  expect(button('设置密码')).toBeTruthy()
})

it('opens both web apps on the published IP address', async () => {
  const origin = 'http://203.0.113.10:16003'
  hub = { ...sharing, web: { origin, httpOrigin: origin, ip: true } }
  hubDevices = [{ ...webDevice, webHttp: true }]
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  try {
    await render()
    await click('打开网页', host.querySelector('[aria-label="手机网页版"]')!)
    await click('打开网页', host.querySelector('[aria-label="电脑网页版"]')!)
    expect(open.mock.calls.map(([url]) => url)).toEqual([origin + '/web/', origin + '/web/workbench/'])
    expect(button('使用 HTTPS 反代地址')).toBeUndefined()
  } finally {
    open.mockRestore()
  }
})

it('opens and copies Hub URLs, switches proxy links and pairs a browser without granting access', async () => {
  hub = { ...sharing, web }
  hubDevices = [{ ...webDevice, webHttp: true }]
  others['mobile.hubPairingInfo'] = { link: 'x', text: 'x', rows: ['1'] }
  phones = [device('Chrome', { browser: true, online: true }), device('Pixel')]
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  try {
    await render()
    const section = host.querySelector('section[aria-label="网页版访问"]')!
    const mobile = section.querySelector('[aria-label="手机网页版"]')!
    const desktop = section.querySelector('[aria-label="电脑网页版"]')!
    expect(section.textContent).toContain('明文传输')
    expect(section.textContent).toContain('浏览器设备（1/1 在线）')
    expect(section.textContent).toContain('Chrome')
    expect(section.textContent).not.toContain('Pixel')
    await click('打开网页', desktop)
    expect(open).toHaveBeenCalledWith(origin + '/web/workbench/', '_blank', 'noopener,noreferrer')
    await click('复制链接', mobile)
    expect(vi.mocked(copyText).mock.calls[0]?.[0]).toBe(origin + '/web/')
    await click('二维码', mobile)
    expect(section.querySelector('[aria-label="手机网页版二维码"]')).toBeTruthy()
    await click('使用 HTTPS 反代地址')
    expect(section.textContent).toContain(web.proxyOrigin + '/web/workbench/')
    expect(section.querySelector('[aria-label="手机网页版二维码"]')).toBeNull()
    await click('配对浏览器')
    expect(section.querySelector('[aria-label="浏览器配对二维码"]')).toBeTruthy()
    expect(calls('mobile.hubPairingInfo')).toHaveLength(1)
    expect(calls('mobile.setDeviceWorkbench')).toHaveLength(0)
    await choose('Chrome', '允许使用完整工作台')
    await click('确认允许')
    expect(calls('mobile.setDeviceWorkbench')).toEqual([{ id: 'Chrome', enabled: true }])
    await choose('Chrome', '移除')
    await click('确认移除')
    expect(calls('mobile.revokeDevice')).toEqual([{ id: 'Chrome' }])
  } finally {
    open.mockRestore()
  }
})

it('routes a split short login to Hub and prefers the shared portal on upgraded servers', async () => {
  hub = signedOut
  account = none
  others['mobile.hubLogin'] = () => { hub = { ...sharing, endpoint: '127.0.0.1:16003' }; return hub }
  others['account.autoCreate'] = () => { account = ready; return { result: 'created' } }
  hubDevices = [{ ...webDevice, portal: true }]
  await render()
  const name = 'alice@' + 'a'.repeat(60)
  await type(host.querySelector('input')!, name)
  await type(host.querySelectorAll('input')[1]!, 'a'.repeat(22))
  await click('继续')
  expect(calls('mobile.hubLogin')).toEqual([{ code: name + ':' + 'a'.repeat(22) }])
  expect(calls('account.join')).toHaveLength(0)
  expect(host.textContent).toContain('https://127.0.0.1:16003/web/')
})
