import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { useApp } from './store'

it('几秒内切回上一台设备时沿用原连接，界面不经过「连接中」', async () => {
  const gateway = createGateway()
  const first = {
    id: 'desktop-a', name: '电脑 A', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑 A', createdAt: 0,
  }
  const second = { ...first, id: 'desktop-b', name: '电脑 B', host: '192.168.1.3' }
  const open = vi.spyOn(gateway, 'openEvents')
  const state = useApp.getState
  const switchTo = (id: string) => state().activate(id, 'workspace', { restore: false })
  setGateway(gateway)
  try {
    await Promise.all([
      gateway.storageSet('connections', serializeConnections([first, second])),
      gateway.storageSet('active', first.id),
    ])
    state().init()
    await vi.waitFor(() => { expect(state().eventsConnected).toBe(true); expect(state().targets).not.toEqual([]) })
    await switchTo(second.id)
    await vi.waitFor(() => { expect(state().activeId).toBe(second.id); expect(state().eventsConnected).toBe(true) })
    expect(open).toHaveBeenCalledTimes(2)

    const switching = switchTo(first.id)
    // 不等任何异步步骤，同一次更新里就已连上并带着上次的主机。
    expect(state()).toMatchObject({ activeId: first.id, eventsConnected: true })
    expect(state().cachedQuotaTargets).not.toEqual([])
    await switching
    expect(state().targets).not.toEqual([])
    expect(open).toHaveBeenCalledTimes(2)
  } finally {
    await state().removeConnection(first.id)
    await state().removeConnection(second.id)
    setGateway(null)
  }
})
