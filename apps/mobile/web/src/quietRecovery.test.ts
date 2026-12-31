import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP, MockNativePort } from './mock'
import { serializeConnections } from './state'
import { useApp } from './store'

it('resends only once to the intended mobile thread, including a new branch', async () => {
  let port!: MockNativePort
  const gateway = createGateway(hub => port = new MockNativePort(hub))
  const conn = { id: 'desktop', name: 'PC', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: 'PC', createdAt: 0 }
  const state = useApp.getState
  const advance = async <T>(task: Promise<T>, ms = 300) => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  vi.useFakeTimers()
  setGateway(gateway)
  try {
    await advance(Promise.all([gateway.storageSet('connections', serializeConnections([conn])), gateway.storageSet('active', conn.id)]))
    state().init()
    await vi.advanceTimersByTimeAsync(300)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'))
    await advance(state().openThread('t-demo', 'codex'))
    const spy = vi.spyOn(gateway, 'rpc')
    for (const mode of ['retry', 'fork'] as const) {
      port.holdNextReply = true
      spy.mockClear()
      await expect(advance(state().send('hello'))).resolves.toBe(true)
      await vi.advanceTimersByTimeAsync(61000)
      const active = state().sessions['codex:local']!.state.threads['t-demo']!.activeTurnId!
      expect(active).toBeTruthy()
      const starts = () => spy.mock.calls.filter(([, method, params]) => method === 'codex.send' &&
        (params as { msg: { method: string } }).msg.method === 'turn/start')
      expect(starts()).toHaveLength(1)
      const retry = state().retryQuietTurn(active, mode)
      expect(await advance(retry, 1200), state().error ?? '').toBe(true)
      expect(starts()).toHaveLength(2)
      const id = state().selectedThreadId
      expect(id === 't-demo').toBe(mode === 'retry')
      expect(port.lastTurnParams).toMatchObject({ threadId: id, input: [{ text: 'hello' }] })
    }
  } finally {
    await advance(state().removeConnection(conn.id))
    vi.useRealTimers()
    setGateway(null)
  }
})
