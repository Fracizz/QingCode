import { describe, expect, it, vi } from 'vitest'
import { BackendRouter, type WirePort } from '../router'
import { createWorkbenchSession } from './session'

function setup() {
  const main = new BackendRouter()
  const manager = { disconnect: vi.fn(), shutdown: vi.fn() }
  const routers: BackendRouter[] = []
  const open = () => {
    const sent: unknown[] = []
    let receive: (event: { data: unknown }) => void = () => undefined
    const session = createWorkbenchSession(main, (router) => {
      routers.push(router)
      router.register('targets.list', () => [])
      return manager
    })
    const port: WirePort = { postMessage: (message) => sent.push(message), on: (_event, listener) => { receive = listener }, start: () => undefined, close: () => undefined }
    session.attach(port)
    let id = 0
    const call = async (method: string, params?: unknown) => {
      const request = ++id
      receive({ data: { t: 'req', id: request, method, params } })
      return vi.waitFor(() => {
        const found = sent.find((item) => (item as { t: string; id?: number }).t === 'res' && (item as { id?: number }).id === request)
        expect(found).toBeDefined()
        return found as { ok: boolean; result?: unknown; error?: { code: string } }
      })
    }
    const events = () => sent.filter((item) => (item as { t: string }).t === 'evt') as { name: string }[]
    return { session, call, events }
  }
  return { main, manager, routers, open }
}

describe('工作台会话', () => {
  it('目标请求在会话内执行，配置交给桌面，配对与导出一律拒绝', async () => {
    const { main, open } = setup()
    main.register('targets.list', () => { throw new Error('不应使用桌面的连接') })
    main.register('app.info', () => ({ version: '1' }) as never)
    main.register('mobile.getSettings', () => ({ password: 'secret' }) as never)
    const { call } = open()
    await expect(call('targets.list')).resolves.toMatchObject({ ok: true, result: [] })
    await expect(call('app.info')).resolves.toMatchObject({ ok: true, result: { version: '1' } })
    for (const method of ['mobile.getSettings', 'mobile.setDeviceWorkbench', 'config.export', 'target.revealSecret', 'legacy.detect', 'plugins.import', 'unknown.method']) {
      await expect(call(method)).resolves.toMatchObject({ ok: false, error: { code: 'forbidden' } })
    }
  })

  it('配置变更在各窗口间各送达一次，会话状态不外传', () => {
    const { main, manager, routers, open } = setup()
    const desktop = vi.fn()
    main.onEmit(desktop)
    const first = open()
    const second = open()

    routers[0]!.emit('projects.changed', { targetId: 'a' } as never)
    expect(desktop).toHaveBeenCalledTimes(1)
    expect(first.events()).toHaveLength(1)
    expect(second.events()).toHaveLength(1)

    routers[0]!.emit('target.state', { id: 'a', state: 'ready' })
    expect(desktop).toHaveBeenCalledTimes(1)
    expect(second.events()).toHaveLength(1)

    main.emit('target.removed', { id: 'a' })
    expect(manager.disconnect).toHaveBeenCalledTimes(2)

    first.session.dispose()
    main.emit('projects.changed', { targetId: 'a' } as never)
    expect(first.events()).toHaveLength(3)
    expect(second.events()).toHaveLength(3)
    expect(manager.shutdown).toHaveBeenCalledOnce()
  })
})
