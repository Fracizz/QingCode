// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { copyText } from '../lib/clipboard'
import { useMobile } from '../store/mobile'
import { MobileSettings } from './MobileSettings'
import { TooltipProvider } from './primitives'

vi.mock('../lib/clipboard', () => ({ copyText: vi.fn() }))

it('网页版链接复制成功时仅当前行显示勾，提示结束后恢复复制图标', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.useFakeTimers()
  const previous = useMobile.getState()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const links = ['http://127.0.0.1:38500/web/', 'https://example.com/web/']
  useMobile.setState({ load: async () => {}, settings: {
    enabled: true, running: true, port: 38500, hasPassword: true,
    lanAddresses: [], publicAddresses: [], fingerprint: 'a'.repeat(64), webHttpAddresses: links,
  } })
  vi.mocked(copyText).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  try {
    await act(() => root.render(<TooltipProvider><MobileSettings /></TooltipProvider>))
    const [first, second] = Array.from(host.querySelectorAll('button')).filter((button) => button.textContent === '复制网页版链接')
    expect(first?.querySelector('.lucide-copy')).toBeTruthy()
    expect(second?.querySelector('.lucide-copy')).toBeTruthy()

    await act(() => first!.click())
    expect(first?.querySelector('.lucide-check')).toBeNull()
    await act(() => second!.click())
    expect(copyText).toHaveBeenLastCalledWith(links[1])
    expect(first?.querySelector('.lucide-copy')).toBeTruthy()
    expect(second?.querySelector('.lucide-check')).toBeTruthy()
    expect(second?.textContent).toContain('已复制')

    await act(() => vi.advanceTimersByTime(1600))
    expect(second?.querySelector('.lucide-copy')).toBeTruthy()
    expect(second?.textContent).toBe('复制网页版链接')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useMobile.setState(previous, true)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
