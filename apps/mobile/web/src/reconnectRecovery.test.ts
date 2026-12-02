import { expect, it, vi } from 'vitest'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'

const conn = {
  id: 'reconnect-recovery', name: '测试电脑', host: '192.168.1.2', port: 38500,
  fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
}

async function setup() {
  vi.resetModules()
  const [{ createGateway, setGateway }, { useApp }] = await Promise.all([import('./client'), import('./store')])
  const gateway = createGateway()
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  setGateway(gateway)
  const saved = Promise.all([
    gateway.storageSet('connections', serializeConnections([conn])),
    gateway.storageSet('active', conn.id),
  ])
  await vi.advanceTimersByTimeAsync(200)
  await saved
  useApp.getState().init()
  await vi.advanceTimersByTimeAsync(500)
  const teardown = async () => {
    const removing = useApp.getState().removeConnection(conn.id)
    await vi.advanceTimersByTimeAsync(500)
    await removing
    setGateway(null)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
  return { gateway, useApp, teardown }
}

it('打开对话时电脑连接迟迟未恢复会提示，事件流恢复后自动打开', async () => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualOpen = gateway.openEvents.bind(gateway)
  const openEvents = vi.spyOn(gateway, 'openEvents')
  try {
    expect(state().eventsConnected).toBe(true)
    openEvents.mockRejectedValue(Object.assign(new Error('电脑当前不可达'), { code: 'network' }))
    window.__qnNetworkLost?.()
    expect(state().eventsConnected).toBe(false)

    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(15_500)
    await expect(opening).resolves.toBe(false)
    expect(state()).toMatchObject({ page: 'workspace', error: '电脑连接尚未恢复，连上后会自动打开这条对话' })

    openEvents.mockImplementation(actualOpen)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(state()).toMatchObject({ eventsConnected: true, page: 'chat', selectedThreadId: 't-demo', error: null })
  } finally {
    await teardown()
  }
})

it('正在看的对话恢复遇到非网络错误时按退避继续接回', async () => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  let failAttach = 0
  let attaches = 0
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    if (method === 'server.req' && (params as { method?: string }).method === 'codex.attach') {
      attaches++
      if (failAttach > 0) {
        failAttach--
        throw Object.assign(new Error('目标服务内部错误'), { code: 'internal' })
      }
    }
    return actualRpc(...args)
  })
  try {
    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    expect(state().sessions['codex:local']).toMatchObject({ opened: true })

    failAttach = 2
    const before = attaches
    window.__qnNetworkLost?.()
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(attaches).toBe(before + 1)
    expect(state().sessions['codex:local']).toMatchObject({ opened: true, linkInterrupted: true })

    await vi.advanceTimersByTimeAsync(5_000)
    expect(attaches).toBe(before + 3)
    expect(state().sessions['codex:local']).toMatchObject({ opened: true, linkInterrupted: false, openError: null })
    expect(state()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo' })
  } finally {
    await teardown()
  }
})
