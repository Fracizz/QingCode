// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { call } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { useMobile } from '../store/mobile'
import { MobileSettings } from './MobileSettings'
import { TooltipProvider } from './primitives'

vi.mock('../lib/clipboard', () => ({ copyText: vi.fn() }))
vi.mock('../lib/backend', async (load) => ({ ...await load<typeof import('../lib/backend')>(), call: vi.fn() }))

/** 默认停在「我的设备」，直连设置要先切过去。Radix 页签在 mousedown 时切换。 */
const openDirect = (host: HTMLElement) => act(async () => {
  Array.from(host.querySelectorAll('[role="tab"]')).find((item) => item.textContent === '直连访问')!
    .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
})
const backend = (paired: () => unknown[] = () => []) => (async (method: string) => {
  switch (method) {
    case 'mobile.pairQr': return { rows: ['1'] }
    case 'mobile.hubStatus': return { enabled: false, connection: 'disabled' }
    case 'account.status': return { state: 'none', machines: [], clients: [], candidates: [], pendingSync: 0 }
    default: return paired()
  }
}) as typeof call

it('多网卡只显示一组网页操作，复制所选地址成功后短暂显示勾', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.useFakeTimers()
  const previous = useMobile.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const lanAddresses = ['172.17.48.1:38500', '192.168.10.25:38500']
  const links = lanAddresses.map((address) => 'http://' + address + '/web/')
  useMobile.setState({ load: async () => {}, settings: {
    enabled: true, running: true, port: 38500, hasPassword: true,
    lanAddresses, webHttpEnabled: true, webOrigin: 'https://example.com', publicAddresses: [], fingerprint: 'a'.repeat(64), webHttpAddresses: links,
  } })
  vi.mocked(call).mockImplementation(backend())
  vi.mocked(copyText).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  try {
    await act(async () => root.render(<TooltipProvider><MobileSettings /></TooltipProvider>))
    await openDirect(host)
    const buttons = Array.from(host.querySelectorAll('button')).filter((button) => button.textContent === '复制网页链接')
    expect(buttons).toHaveLength(1)
    const copy = buttons[0]!
    expect(host.querySelectorAll('[aria-label="显示网页二维码"]')).toHaveLength(1)
    expect(host.querySelector('[aria-label="网页访问地址"]')?.textContent).toBe(links[1])
    expect(host.querySelector('[aria-label="连接地址"]')?.textContent).toBe(lanAddresses[1])
    expect(copy.querySelector('.lucide-copy')).toBeTruthy()
    await act(() => copy.click())
    expect(copy.querySelector('.lucide-check')).toBeNull()
    await act(() => copy.click())
    expect(copyText).toHaveBeenLastCalledWith(links[1])
    expect(copy.querySelector('.lucide-check')).toBeTruthy()
    expect(copy.textContent).toContain('已复制')
    await act(() => vi.advanceTimersByTime(1600))
    expect(copy.querySelector('.lucide-copy')).toBeTruthy()
    expect(copy.textContent).toBe('复制网页链接')
    const external = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === '网页版外部地址')!
    await act(() => external.click())
    expect(host.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe('https://example.com')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useMobile.setState(previous, true)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('还没有配对手机时给出三步引导，随保存设置、显示二维码和配对完成推进', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.useFakeTimers()
  const previous = useMobile.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const settings = {
    enabled: false, running: false, port: 38500, hasPassword: false, lanAddresses: ['192.168.10.25:38500'],
    webHttpEnabled: false, webOrigin: '', publicAddresses: [], fingerprint: 'a'.repeat(64), webHttpAddresses: [],
  }
  const phone = { id: 'phone', name: 'Pixel', pairedAt: 1, lastSeenAt: 1, lastIp: '192.168.10.30', online: true }
  let paired = false
  vi.mocked(call).mockImplementation(backend(() => paired ? [phone] : []))
  useMobile.setState({ load: async () => {}, settings, devices: [] })
  const guide = () => host.querySelector('section[aria-label="第一次连接手机"]')
  const current = () => guide()?.querySelector('[aria-current="step"]')?.textContent
  try {
    await act(async () => root.render(<TooltipProvider><MobileSettings /></TooltipProvider>))
    expect(current()).toContain('使用账号和密码登录 Hub')
    await openDirect(host)
    expect(current()).toContain('保存设置')
    // 直连和 Hub 的配对信息不通用，要说明并能互相切换。
    const click = (label: string) => act(async () => Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.trim() === label)!.click())
    expect(host.textContent).toContain('直连适合手机和电脑在同一 Wi-Fi')
    await click('改用 QingCode Hub')
    expect(current()).toContain('使用账号和密码登录 Hub')
    await click('添加手机')
    await click('改用直连')
    expect(current()).toContain('保存设置')
    await act(() => useMobile.setState({ settings: { ...settings, enabled: true, running: true, hasPassword: true } }))
    // 未保存的草稿仍是旧值，重新挂载后按已保存的设置判断。
    await act(async () => root.render(<TooltipProvider><MobileSettings key="saved" /></TooltipProvider>))
    await openDirect(host)
    expect(current()).toContain('点「二维码」')
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="显示配对二维码"]')!.click())
    expect(current()).toContain('扫码连接')
    paired = true
    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(guide()?.textContent).toContain('手机连上了')
    expect(current()).toBeUndefined()
    await act(async () => root.render(<TooltipProvider><MobileSettings key="again" /></TooltipProvider>))
    await openDirect(host)
    expect(guide()).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useMobile.setState(previous, true)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
