import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { useApp } from './store'

it('切回上一台设备时立即恢复主机列表，包括需要先恢复对话的切换', async () => {
  const gateway = createGateway()
  const first = {
    id: 'desktop-a', name: '电脑 A', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑 A', createdAt: 0,
  }
  const second = { ...first, id: 'desktop-b', name: '电脑 B', host: '192.168.1.3' }
  const open = vi.spyOn(gateway, 'openEvents')
  const state = useApp.getState
  const switchTo = (id: string) => state().activate(id, 'workspace', { restore: false })
  let dispose: (() => void) | undefined
  setGateway(gateway)
  try {
    await Promise.all([
      gateway.storageSet('connections', serializeConnections([first, second])),
      gateway.storageSet('active', first.id),
    ])
    dispose = state().init()
    await vi.waitFor(() => { expect(state().eventsConnected).toBe(true); expect(state().targets).not.toEqual([]) })
    for (const restore of [false, true]) {
      await switchTo(second.id)
      await vi.waitFor(() => { expect(state().activeId).toBe(second.id); expect(state().eventsConnected).toBe(true) })

      const switching = state().activate(first.id, 'workspace', { restore })
      expect(state()).toMatchObject({ activeId: first.id, eventsConnected: !restore })
      expect(state().targets).toEqual([])
      expect(state().cachedQuotaTargets).not.toEqual([])
      await switching
      expect(state().targets).not.toEqual([])
    }
    expect(open).toHaveBeenCalledTimes(2)
  } finally {
    await state().removeConnection(first.id)
    await state().removeConnection(second.id)
    dispose?.()
    setGateway(null)
  }
})
