// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { copyText } from '../lib/clipboard'
import { useMobile } from '../store/mobile'
import { MobileSettings } from './MobileSettings'
import { TooltipProvider } from './primitives'

vi.mock('../lib/clipboard', () => ({ copyText: vi.fn() }))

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
  vi.mocked(copyText).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  try {
    await act(() => root.render(<TooltipProvider><MobileSettings /></TooltipProvider>))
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
