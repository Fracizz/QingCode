import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import type { RelayRequest } from './queuedSends'
import { serializeConnections } from './state'
import { modelPrefsOf, selectedQueuedSends, useApp } from './store'

it('锁屏后主动重连并补齐代发消息，收回请求遇到短暂断网后自动重试', async () => {
  const gateway = createGateway()
  const conn = {
    id: 'relay-resume', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const state = useApp.getState
  const view = () => state().sessions['codex:local']?.state.threads['t-demo']
  const queue = () => selectedQueuedSends(state()) ?? []
  const shown = () => view()?.items.filter((item) => item.kind === 'user' && item.text === '锁屏后排队') ?? []
  const relayed: { id: string; activeTurnId?: string; request: RelayRequest }[] = []
  const opened = vi.spyOn(gateway, 'openEvents')
  let failedTake = false
  let locked = false
  let completeCreate: (() => void) | undefined
  let holdTargets: Promise<void> | undefined
  let releaseTargets: (() => void) | undefined
  const actualOnStream = gateway.onStream.bind(gateway)
  // 锁屏时 WebView 收不到事件，事件流本身还没报告断开。
  vi.spyOn(gateway, 'onStream').mockImplementation((listener) => actualOnStream((message) => {
    if (locked && 'event' in message && message.event.name === 'codex.recv') return
    listener(message)
  }))
  const actualRpc = gateway.rpc.bind(gateway)
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    if (method === 'targets.list') await holdTargets
    if (method === 'codex.send') {
      const request = params as { msg?: { id: string; method: string }; replyViaHttp?: boolean }
      if (request.msg?.method === 'thread/start') {
        expect(request.replyViaHttp).toBe(true)
        await new Promise<void>((resolve) => { completeCreate = resolve })
        return { reply: { id: request.msg.id, result: { thread: { id: 'resumed-create', turns: [] } } } }
      }
    }
    if (method === 'mobile.queue.put') {
      const item = params as typeof relayed[number]
      const key = JSON.stringify([conn.id, 'local', 'codex', 't-demo'])
      const persisted = JSON.parse(await gateway.storageGet('queuedSends') ?? '{}')
      expect(persisted[key]?.items).toContainEqual(expect.objectContaining({ id: item.id, relayPending: true }))
      relayed.push(item)
      return { ok: true } as never
    }
    if (method === 'mobile.queue.take') {
      if (relayed.length && !failedTake) {
        failedTake = true
        throw Object.assign(new Error('网络尚未恢复'), { code: 'network' })
      }
      return { queues: [{ targetId: 'local', agent: 'codex', threadId: 't-demo', sentIds: relayed.map((item) => item.id) }] } as never
    }
    const result = await actualRpc(...args)
    if (method === 'mobile.agents') return { ...result as object, backgroundQueue: true } as never
    return result
  })
  const advance = async <T>(task: Promise<T>, ms = 150): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const changeVisibility = (visibility: 'visible' | 'hidden') => {
    document.visibilityState = visibility
    document.dispatchEvent(new Event('visibilitychange'))
  }

  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', document)
  setGateway(gateway)
  try {
    await advance(Promise.all([
      gateway.storageSet('connections', serializeConnections([conn])),
      gateway.storageSet('active', conn.id),
    ]))
    state().init()
    await vi.advanceTimersByTimeAsync(300)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'), 300)
    await expect(advance(state().openThread('t-demo', 'codex'))).resolves.toBe(true)
    await advance(state().loadModels('local', 'codex'))

    const first = { model: 'gpt-5.5-codex', effort: 'high', serviceTier: null }
    const relayedPrefs = { model: 'gpt-5.5-mini', effort: 'minimal', serviceTier: null }
    const defaults = () => modelPrefsOf(state(), 'local', 'codex', null)
    state().setModelPrefs('local', 'codex', first, 't-demo')
    await expect(advance(state().send('第一轮'), 30)).resolves.toBe(true)
    state().setModelPrefs('local', 'codex', relayedPrefs, 't-demo')
    await expect(advance(state().send('锁屏后排队'), 30)).resolves.toBe(true)
    window.__qnPause?.()
    await vi.advanceTimersByTimeAsync(100)
    expect(relayed).toHaveLength(1)
    expect(relayed[0]?.activeTurnId).toBe(view()?.activeTurnId)
    expect(defaults()).toEqual(first)

    // 刚进后台时手机还收得到第一轮结束，之后事件开始丢失。
    await vi.advanceTimersByTimeAsync(30_000)
    expect(view()?.status).toBe('idle')
    locked = true
    // 电脑在第一轮结束后代发。
    const { request } = relayed[0]!
    await advance(actualRpc(conn, request.method, { ...request.params, msg: { ...request.params.msg, id: 'relay-1' } }), 30)
    await vi.advanceTimersByTimeAsync(30)
    locked = false
    expect(shown()).toHaveLength(0)

    expect(opened).toHaveBeenCalledTimes(1)
    changeVisibility('hidden')
    window.__qnResume?.()
    expect(opened).toHaveBeenCalledTimes(1)
    holdTargets = new Promise<void>((resolve) => { releaseTargets = resolve })
    changeVisibility('visible')
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(2)
    expect(failedTake).toBe(true)
    expect(queue()[0]?.relayPending).toBe(true)

    await vi.advanceTimersByTimeAsync(1200)
    expect(queue()).toEqual([])
    expect(defaults()).toEqual(relayedPrefs)
    expect(shown()).toHaveLength(1)
    expect(view()?.status).toBe('idle')
    releaseTargets?.()

    window.__qnPause?.()
    window.__qnNetworkAvailable?.()
    expect(opened).toHaveBeenCalledTimes(2)
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(3)

    // 系统已暂停 WebView，页面没收到隐藏通知，仍按原生上报的时长恢复。
    window.__qnResume?.(30_000)
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(4)

    useApp.setState({ backgroundConnectionEnabled: false })
    const creating = state().newThread('codex')
    await vi.advanceTimersByTimeAsync(30)
    expect(completeCreate).toBeTypeOf('function')

    // 短暂锁屏也可能漏掉暂停通知，回包随原请求返回时仍能确认这次新建。
    window.__qnResume?.(5_000)
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(5)
    expect(state().selectedThreadId).toBe('t-demo')
    completeCreate?.()
    await expect(advance(creating)).resolves.toBe(true)
    expect(state().selectedThreadId).toBe('resumed-create')
  } finally {
    releaseTargets?.()
    completeCreate?.()
    await advance(state().removeConnection(conn.id))
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setGateway(null)
  }
})
