import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { modelPrefsOf, selectedQueuedSends, useApp } from './store'
import { EventStreamController } from './transport'

it('普通新会话沿用最近确认发送的模型和推理强度', async () => {
  const gateway = createGateway()
  const conn = {
    id: 'model-defaults', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const state = useApp.getState
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => state().handleGatewayEvent(event),
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const advance = async <T>(task: Promise<T>, ms = 90): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  const earlier = { model: 'gpt-5.5-codex', effort: 'high', serviceTier: null }
  const queued = { model: 'gpt-5.5-mini', effort: 'low', serviceTier: null }
  const unsent = { ...earlier, effort: 'medium' }
  const prefs = (id: string | null) => modelPrefsOf(state(), 'local', 'codex', id)
  const actualRpc = gateway.rpc.bind(gateway)
  let rejectSend = false
  let modelGate: Promise<void> | undefined
  let releaseModels = () => {}
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, value] = args
    const msg = (value as { msg?: { method: string } })?.msg
    if (rejectSend && method === 'codex.send' && msg?.method === 'turn/start') throw new Error('发送失败')
    if (method === 'codex.send' && msg?.method === 'model/list' && modelGate) await modelGate
    return actualRpc(...args)
  })

  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    await advance(state().activate(conn.id))
    controller.start()
    await vi.advanceTimersByTimeAsync(20)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'), 250)
    await expect(advance(state().openThread('t-demo', 'codex'))).resolves.toBe(true)
    await advance(state().loadModels('local', 'codex'))
    state().setModelPrefs('local', 'codex', earlier, 't-demo')
    state().setModelPrefs('local', 'codex', queued, 'another-thread')
    expect(prefs(null).model).toBeNull()
    await expect(advance(state().send('继续旧对话'))).resolves.toBe(true)
    expect(prefs(null)).toEqual(earlier)

    state().setModelPrefs('local', 'codex', queued, 't-demo')
    await expect(advance(state().send('排队'))).resolves.toBe(true)
    expect(selectedQueuedSends(state())).toHaveLength(1)
    expect(prefs(null)).toEqual(earlier)
    state().setModelPrefs('local', 'codex', unsent, 't-demo')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(prefs(null)).toEqual(queued)
    expect(prefs('t-demo')).toMatchObject(unsent)

    rejectSend = true
    await expect(advance(state().send('失败的发送'))).resolves.toBe(false)
    expect(prefs(null)).toEqual(queued)
    rejectSend = false

    useApp.setState({ models: {} })
    modelGate = new Promise<void>((resolve) => { releaseModels = resolve })
    const create = state().newThread('codex')
    await vi.advanceTimersByTimeAsync(90)
    const id = state().selectedThreadId!
    expect(id).not.toBe('t-demo')
    await expect(create).resolves.toBe(true)
    expect(state().models['codex:local']?.loading).toBe(true)
    expect(prefs(id)).toMatchObject(queued)
    const send = state().send('新对话')
    await vi.advanceTimersByTimeAsync(90)
    expect(state().sending).toBe(true)
    releaseModels()
    await expect(advance(send)).resolves.toBe(true)
    const sends = rpc.mock.calls.flatMap(([, method, value]) => {
      const msg = (value as { msg?: { method: string; params: unknown } })?.msg
      return method === 'codex.send' && msg?.method === 'turn/start' ? [msg.params] : []
    })
    expect(sends).toMatchObject([
      { threadId: 't-demo', model: earlier.model, effort: earlier.effort },
      { threadId: 't-demo', model: queued.model, effort: queued.effort },
      { threadId: 't-demo', model: unsent.model, effort: unsent.effort },
      { threadId: id, model: queued.model, effort: queued.effort },
    ])
  } finally {
    releaseModels()
    controller.stop()
    vi.useRealTimers()
  }
})
