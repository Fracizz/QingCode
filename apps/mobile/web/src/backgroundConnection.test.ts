import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { useApp } from './store'
import { releaseEventStream } from './store/desktopConnection'

it('关闭后台保持连接后，锁屏期间完成的电脑恢复和地址修改都等回到前台再连接', async () => {
  const gateway = createGateway()
  const opened = vi.spyOn(gateway, 'openEvents')
  const rpc = vi.spyOn(gateway, 'rpc')
  const app = useApp.getState
  const conn = {
    id: 'background', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
  }
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  setGateway(gateway)
  try {
    const stored = Promise.all([
      gateway.storageSet('connections', serializeConnections([conn])),
      gateway.storageSet('active', conn.id),
    ])
    await vi.advanceTimersByTimeAsync(100)
    await stored
    useApp.setState({ backgroundConnectionEnabled: false })
    app().init()
    window.__qnPause?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(app().activeId).toBe(conn.id)
    expect(opened).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()

    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(app().eventsConnected).toBe(true)
    expect(app().targets[0]?.id).toBe('local')

    app().openEditForm(conn.id)
    app().updateDraft('host', '192.168.1.3')
    const saved = app().saveEdit()
    window.__qnPause?.()
    window.__qnNetworkLost?.()
    rpc.mockClear()
    await vi.advanceTimersByTimeAsync(500)
    await saved
    expect(app().eventsConnected).toBe(false)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(rpc).not.toHaveBeenCalled()

    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(app().eventsError).toContain('手机网络已断开')
    expect(opened).toHaveBeenCalledTimes(1)
    expect(rpc).not.toHaveBeenCalled()
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(opened).toHaveBeenCalledTimes(2)
    expect(opened.mock.calls[1]?.[0]).toMatchObject({ id: conn.id, host: '192.168.1.3' })
    expect(app().eventsConnected).toBe(true)

    // 快速恢复时，前台回调可能早于本地缓存读取完成，仍只应拨号一次。
    const activation = app().activate(conn.id)
    window.__qnPause?.()
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(500)
    await activation
    expect(opened).toHaveBeenCalledTimes(3)
    expect(app().eventsConnected).toBe(true)

    // 保存期间切网又立刻解锁，应等写入完成再按最终地址恢复。
    app().openEditForm(conn.id)
    app().updateDraft('host', '192.168.1.4')
    const changing = app().saveEdit()
    window.__qnPause?.()
    window.__qnNetworkLost?.(1)
    window.__qnNetworkAvailable?.(2)
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(500)
    await changing
    expect(opened).toHaveBeenCalledTimes(4)
    expect(opened.mock.calls[3]?.[0].host).toBe('192.168.1.4')
    expect(app().eventsConnected).toBe(true)

    app().openEditForm(conn.id)
    app().updateDraft('host', '192.168.1.5')
    const write = gateway.storageSet.bind(gateway)
    vi.spyOn(gateway, 'storageSet').mockImplementation((key, value) =>
      key === 'connections' ? Promise.reject(new Error('保存失败')) : write(key, value))
    const failed = app().saveEdit()
    window.__qnPause?.()
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(500)
    await failed
    expect(app().form?.error).toBe('保存失败')
    expect(opened).toHaveBeenCalledTimes(5)
    expect(opened.mock.calls[4]?.[0].host).toBe('192.168.1.4')
    expect(app().eventsConnected).toBe(true)

    // 关闭后台保持的原生回包也可能晚于锁屏，换网后继续暂停直至解锁。
    app().closeForm()
    useApp.setState({ backgroundConnectionEnabled: true })
    window.__qnPause?.()
    useApp.setState({ backgroundConnectionEnabled: false })
    window.__qnNetworkLost?.(3)
    window.__qnNetworkAvailable?.(4)
    await vi.advanceTimersByTimeAsync(61_000)
    expect(app().eventsConnected).toBe(false)
    expect(opened).toHaveBeenCalledTimes(5)
    window.__qnResume?.(61_000)
    await vi.advanceTimersByTimeAsync(500)
    expect(opened).toHaveBeenCalledTimes(6)
    expect(app().eventsConnected).toBe(true)
  } finally {
    releaseEventStream()
    setGateway(null)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
