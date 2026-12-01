import { expect, it, vi } from 'vitest'
import { createGateway, setGateway, type Gateway } from './client'
import { MOCK_FP } from './mock'
import { releaseEventStream } from './store/desktopConnection'
import { useApp } from './store'

it('手机网页版短暂离开后沿用健康事件流，离开满 30 秒后重新接入', async () => {
  const conn = {
    id: 'browser-resume', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
  }
  const gateway: Gateway = createGateway()
  gateway.browser = { readSession: async () => conn, pair: vi.fn(), signOut: vi.fn(), downloadTicket: vi.fn() }
  const opened = vi.spyOn(gateway, 'openEvents')
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const visibility = (value: 'hidden' | 'visible') => {
    document.visibilityState = value
    document.dispatchEvent(new Event('visibilitychange'))
  }

  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', document)
  setGateway(gateway)
  try {
    useApp.getState().init()
    await vi.advanceTimersByTimeAsync(300)
    expect(useApp.getState().eventsConnected).toBe(true)
    expect(opened).toHaveBeenCalledTimes(1)

    visibility('hidden')
    await vi.advanceTimersByTimeAsync(1_000)
    visibility('visible')
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(1)

    visibility('hidden')
    await vi.advanceTimersByTimeAsync(30_000)
    visibility('visible')
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(2)
    expect(useApp.getState().eventsConnected).toBe(true)
  } finally {
    releaseEventStream()
    setGateway(null)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
