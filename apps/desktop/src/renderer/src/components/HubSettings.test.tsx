// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { call } from '../lib/backend'
import { copyText } from '../lib/clipboard'
import { HubSettings } from './HubSettings'
import { TooltipProvider } from './primitives'

vi.mock('../lib/backend', () => ({ call: vi.fn() }))
vi.mock('../lib/clipboard', () => ({ copyText: vi.fn() }))

it('copies the same one-time connection information shown in the QR code', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const text = 'qingcode-next://pair?v=1&code=test'
  vi.mocked(copyText).mockResolvedValue(true)
  vi.mocked(call).mockImplementation(async (method) => {
    switch (method) {
      case 'mobile.hubStatus': return { endpoint: '127.0.0.1:16000', address: '127.0.0.1:20000', deviceId: 'this', enabled: true, connection: 'connecting' }
      case 'mobile.hubDevices': return [{ id: 'this', name: 'Current desktop', online: true, bytes: 2048 }]
      case 'mobile.hubPairingInfo': return { link: text, text, rows: ['1'] }
      default: throw new Error(`Unexpected backend method ${method}`)
    }
  })
  const click = (label: string) => Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.trim() === label)?.click()
  try {
    await act(async () => root.render(<TooltipProvider><HubSettings /></TooltipProvider>))
    expect(host.textContent).toContain('Current desktop（本机）')
    expect(host.textContent).toContain('已传输 2.0 KiB')
    await act(async () => click('生成配对信息'))
    expect(host.querySelector('[aria-label="Hub 手机配对二维码"]')).toBeTruthy()
    await act(async () => click('复制配对信息'))
    expect(copyText).toHaveBeenCalledWith(text, expect.any(HTMLButtonElement))
    expect(vi.mocked(call).mock.calls.filter(([method]) => method === 'mobile.hubPairingInfo')).toHaveLength(1)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
