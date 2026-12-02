import { expect, it, vi } from 'vitest'
import { createGateway, setGateway, type Gateway } from './client'
import { MOCK_FP } from './mock'
import { releaseEventStream } from './store/desktopConnection'
import { useApp } from './store'

it('手机网页版在网络恢复后读取会话，从往返缓存或长时间后台返回后重新接入', async () => {
  const conn = {
    id: 'browser-resume', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
  }
  const gateway: Gateway = createGateway()
  const offline = Object.assign(new Error('无法连接电脑'), { code: 'network' })
  let rejectPendingSession: ((error: Error) => void) | undefined
  const readSession = vi.fn(async () => conn).mockRejectedValueOnce(offline)
    .mockImplementationOnce(() => new Promise<never>((_, reject) => { rejectPendingSession = reject }))
  gateway.browser = { readSession, pair: vi.fn(), signOut: vi.fn(), downloadTicket: vi.fn() }
  const opened = vi.spyOn(gateway, 'openEvents')
  const window = new EventTarget()
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const navigator = { onLine: true }
  const visibility = (value: 'hidden' | 'visible') => {
    document.visibilityState = value
    document.dispatchEvent(new Event('visibilitychange'))
  }

  vi.useFakeTimers()
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', document)
  vi.stubGlobal('navigator', navigator)
  setGateway(gateway)
  try {
    useApp.getState().init()
    await vi.advanceTimersByTimeAsync(300)
    expect(useApp.getState()).toMatchObject({ booting: false, activeId: null, error: '无法连接电脑' })
    expect(opened).not.toHaveBeenCalled()

    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('online'))
    expect(readSession).toHaveBeenCalledTimes(2)
    rejectPendingSession?.(offline)
    await vi.advanceTimersByTimeAsync(300)
    expect(readSession).toHaveBeenCalledTimes(3)
    expect(useApp.getState()).toMatchObject({ activeId: conn.id, eventsConnected: true, error: null })
    expect(opened).toHaveBeenCalledTimes(1)

    navigator.onLine = false
    window.dispatchEvent(new Event('offline'))
    expect(useApp.getState().eventsConnected).toBe(false)
    navigator.onLine = true
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(300)
    expect(useApp.getState().eventsConnected).toBe(true)
    expect(opened).toHaveBeenCalledTimes(2)

    visibility('hidden')
    await vi.advanceTimersByTimeAsync(1_000)
    visibility('visible')
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(2)

    window.dispatchEvent(new Event('pagehide'))
    await vi.advanceTimersByTimeAsync(1_000)
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(3)

    visibility('hidden')
    await vi.advanceTimersByTimeAsync(30_000)
    visibility('visible')
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(4)
    expect(useApp.getState().eventsConnected).toBe(true)

    navigator.onLine = false
    window.dispatchEvent(new Event('offline'))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(useApp.getState().eventsConnected).toBe(false)
    expect(opened).toHaveBeenCalledTimes(4)

    // 快速恢复时 JS 可能收不到 online，或晚到的 offline 在恢复后才执行。
    navigator.onLine = true
    window.dispatchEvent(new Event('offline'))
    await vi.advanceTimersByTimeAsync(1_500)
    expect(useApp.getState()).toMatchObject({ eventsConnected: true, eventsError: null })
    expect(opened).toHaveBeenCalledTimes(5)
  } finally {
    rejectPendingSession?.(offline)
    releaseEventStream()
    setGateway(null)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
