// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { App } from './App'
import { BrowserPairLockedError } from './browserGateway'
import { createGateway, setGateway } from './client'
import { MOCK_FP, MOCK_SAMPLE_TEXT, MOCK_TOKEN } from './mock'
import { useApp } from './store'
import { releaseEventStream } from './store/desktopConnection'

vi.mock('./browserGateway', async (importOriginal) => ({
  ...await importOriginal<typeof import('./browserGateway')>(),
  browserBuild: true,
}))

it('网页恢复登录后先打开连接页，授权撤销后可粘贴信息重新配对', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const desktop = { id: 'web-device', name: '测试电脑', desktopName: '测试电脑', host: '127.0.0.1',
    port: 38500, fp: MOCK_FP, token: MOCK_TOKEN, createdAt: 1000 }
  const pair = vi.fn().mockRejectedValue(new BrowserPairLockedError(600))
  setGateway(Object.assign(createGateway(), {
    browser: { readSession: async () => desktop, pair, signOut: vi.fn(), downloadTicket: vi.fn() },
  }))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (label: string) => [...host.querySelectorAll('button')].find((item) => item.textContent === label)!
  try {
    await act(() => root.render(<App />))
    await act(() => vi.advanceTimersByTimeAsync(100))
    expect(useApp.getState()).toMatchObject({ activeId: desktop.id, page: 'connections', booting: false })
    expect(host.querySelector('[aria-current="page"]')?.textContent).toBe('连接')
    expect(host.textContent).toContain(desktop.name)

    await act(() => useApp.getState().handleGatewayEvent({ name: 'unauthorized', payload: {} }))
    expect(host.querySelector('nav')).toBeNull()
    expect(host.textContent).toContain('网页登录已失效，请重新登录')
    const textarea = host.querySelector('textarea')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, MOCK_SAMPLE_TEXT)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => button('导入信息').click())
    expect(host.textContent).toContain('的连接信息')
    expect(textarea.value).toBe('')
    expect(pair).not.toHaveBeenCalled()

    await act(() => button('登录').click())
    expect(pair).toHaveBeenCalledExactlyOnceWith('mock1234', MOCK_FP)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('10 分钟后重试')
    expect(button('登录').disabled).toBe(true)
    await act(() => vi.advanceTimersByTime(600_000))
    expect(button('登录').disabled).toBe(false)
  } finally {
    await act(() => root.unmount())
    releaseEventStream()
    setGateway(null)
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
