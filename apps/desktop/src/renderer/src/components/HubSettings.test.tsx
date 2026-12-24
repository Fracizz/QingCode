// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { call } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { useMobile } from '../store/mobile'
import { HubSettings } from './HubSettings'
import { TooltipProvider } from './primitives'

vi.mock('../lib/backend', () => ({ call: vi.fn() }))
vi.mock('../lib/clipboard', () => ({ copyText: vi.fn() }))

const openAccount = vi.fn()

it('opens the GitHub setup guide before Hub sign-in', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  vi.mocked(call).mockResolvedValueOnce({ enabled: false, connection: 'disabled' })
  try {
    await act(async () => root.render(<TooltipProvider><HubSettings onOpenAccount={openAccount} /></TooltipProvider>))
    const guide = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('AI 提示词'))
    guide?.click()
    expect(open).toHaveBeenCalledExactlyOnceWith('https://github.com/Fracizz/QingCode/blob/test/apps/hub/README.md', '_blank', 'noopener,noreferrer')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    open.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('copies the same one-time connection information shown in the QR code', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const text = 'qingcode-next://pair?v=1&code=test'
  let newPhone = false
  vi.mocked(copyText).mockResolvedValue(true)
  vi.mocked(call).mockImplementation(async (method) => {
    switch (method) {
      case 'mobile.hubStatus': return { endpoint: '127.0.0.1:16000', address: '127.0.0.1:20000', deviceId: 'this', enabled: true, connection: 'connecting' }
      case 'mobile.hubDevices': return [{ id: 'this', name: 'Current desktop', online: true, bytes: 2048 }]
      case 'mobile.devices': return [
        { id: 'old', name: 'Old phone', pairedAt: 1, lastSeenAt: 1, lastIp: '10.0.0.2', online: false },
        { id: 'phone', name: 'Hub phone', pairedAt: 1, lastSeenAt: 2, lastIp: 'hub', online: true },
        ...(newPhone ? [{ id: 'new', name: 'New phone', pairedAt: 3, lastSeenAt: 3, lastIp: 'hub', online: true }] : []),
      ]
      case 'mobile.revokeDevice': return undefined
      case 'mobile.hubPairingInfo': return { link: text, text, rows: ['1'] }
      default: throw new Error(`Unexpected backend method ${method}`)
    }
  })
  const click = (label: string) => Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.trim() === label)?.click()
  try {
    await act(async () => root.render(<TooltipProvider><HubSettings onOpenAccount={openAccount} /></TooltipProvider>))
    expect(host.textContent).not.toContain('AI 提示词')
    expect(host.textContent).toContain('Current desktop（本机）')
    expect(host.textContent).toContain('已传输 2.0 KiB')
    const rows = () => Array.from(host.querySelectorAll('[aria-label="Hub 设备"] li'))
    expect(rows().map((row) => row.querySelector('.text-ui')?.textContent)).toEqual(['Current desktop（本机）', 'Hub phone', 'Old phone'])
    expect(rows()[1]!.textContent).toMatch(/^Hub phone在线.*QingCode Hub撤销$/)
    expect(rows()[2]!.textContent).toMatch(/^Old phone离线.*10\.0\.0\.2撤销$/)
    await act(async () => rows()[2]!.querySelector('button')!.click())
    expect(call).not.toHaveBeenCalledWith('mobile.revokeDevice', expect.anything())
    await act(async () => click('确认撤销'))
    expect(call).toHaveBeenCalledWith('mobile.revokeDevice', { id: 'old' })
    await act(async () => click('生成配对信息'))
    expect(host.querySelector('[aria-label="Hub 手机配对二维码"]')).toBeTruthy()
    await act(async () => click('复制配对信息'))
    expect(copyText).toHaveBeenCalledWith(text, expect.any(HTMLButtonElement))
    expect(vi.mocked(call).mock.calls.filter(([method]) => method === 'mobile.hubPairingInfo')).toHaveLength(1)
    expect(host.querySelector('[role="status"]')).toBeNull()
    newPhone = true
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="刷新 Hub 设备"]')!.click())
    expect(host.querySelector('[aria-label="Hub 手机配对二维码"]')).toBeNull()
    expect(host.querySelector('[role="status"]')?.textContent).toContain('手机连上了')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('首次连接手机时三步引导随登录、生成配对信息和配对完成推进，下次进入不再显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const previous = useMobile.getState()
  useMobile.setState({ devices: [] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let signedIn = false
  let paired = false
  const status = () => signedIn
    ? { endpoint: '127.0.0.1:16000', address: '127.0.0.1:20000', deviceId: 'this', enabled: true, connection: 'online' }
    : { enabled: false, connection: 'disabled' }
  vi.mocked(call).mockImplementation((async (method: string) => {
    switch (method) {
      case 'mobile.hubLogin':
        signedIn = true
        return status()
      case 'account.autoCreate': return { result: 'created' }
      case 'mobile.hubStatus': return status()
      case 'mobile.hubDevices': return []
      case 'mobile.devices': return paired ? [{ id: 'new', name: 'Pixel', pairedAt: 1, lastSeenAt: 1, lastIp: 'hub', online: true }] : []
      case 'mobile.hubPairingInfo': return { link: 'x', text: 'x', rows: ['1'] }
      default: throw new Error(`Unexpected backend method ${method}`)
    }
  }) as typeof call)
  const guide = () => host.querySelector('section[aria-label="第一次连接手机"]')
  const current = () => guide()?.querySelector('[aria-current="step"]')?.textContent
  const click = (label: string) => act(async () => Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.trim() === label)!.click())
  try {
    await act(async () => root.render(<TooltipProvider><HubSettings onOpenAccount={openAccount} /></TooltipProvider>))
    expect(current()).toContain('粘贴登录码')
    const input = host.querySelector('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'qnhub://login?x')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('登录')
    expect(current()).toContain('生成配对信息')
    expect(call).toHaveBeenCalledWith('account.autoCreate', { autostart: true })
    expect(host.textContent).toContain('已创建「我的设备」账户')
    await click('打开「我的设备」')
    expect(openAccount).toHaveBeenCalledOnce()
    await click('生成配对信息')
    expect(current()).toContain('扫码连接')
    paired = true
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="刷新 Hub 设备"]')!.click())
    expect(guide()?.textContent).toContain('手机连上了')
    expect(current()).toBeUndefined()
    expect(host.textContent!.split('手机连上了')).toHaveLength(2)
    await act(async () => root.render(<TooltipProvider><HubSettings key="again" onOpenAccount={openAccount} /></TooltipProvider>))
    expect(guide()).toBeNull()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    useMobile.setState(previous, true)
    vi.unstubAllGlobals()
  }
})
