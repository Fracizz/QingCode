import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { QUEUE_STORAGE_KEY, type RelayRequest } from './queuedSends'
import { serializeConnections } from './state'
import { modelPrefsOf, selectedQueuedSends, useApp } from './store'

it('锁屏时保存完成后补交排队消息，解锁后按游标补齐并收回电脑代发队列', async () => {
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
  // 每轮会话恢复都会重读目标列表；后台保持连接时解锁沿用原事件流，只做恢复。
  let targetReads = 0
  let targetReadMark = 0
  const recoveredSince = () => {
    const count = targetReads - targetReadMark
    targetReadMark = targetReads
    return count
  }
  let failedTake = false
  let sentIds: string[] = []
  let historyReadsBeforeTake = 0
  let historyReadsAfterTake = 0
  let readAfterTakeFailures = 0
  let checkHistoryRecovery = false
  let tookRemainingQueue = false
  let firstHistoryRead: Promise<void> | undefined
  let finishFirstHistoryRead: (() => void) | undefined
  let locked = false
  let completeCreate: (() => void) | undefined
  let holdTargets: Promise<void> | undefined
  let releaseTargets: (() => void) | undefined
  let holdAgentSettings: Promise<void> | undefined
  let releaseAgentSettings: (() => void) | undefined
  let holdClaudeAttach: Promise<void> | undefined
  let releaseClaudeAttach: (() => void) | undefined
  let holdQueueSave: Promise<void> | undefined
  let releaseQueueSave: (() => void) | undefined
  let manualHistoryFailures = 0
  const actualStorageSet = gateway.storageSet.bind(gateway)
  vi.spyOn(gateway, 'storageSet').mockImplementation(async (key, value) => {
    if (key === QUEUE_STORAGE_KEY) await holdQueueSave
    return actualStorageSet(key, value)
  })
  const actualOnStream = gateway.onStream.bind(gateway)
  // 锁屏时 WebView 收不到事件，事件流本身还没报告断开。
  vi.spyOn(gateway, 'onStream').mockImplementation((listener) => actualOnStream((message) => {
    if (locked && 'event' in message && message.event.name === 'codex.recv') return
    listener(message)
  }))
  const actualRpc = gateway.rpc.bind(gateway)
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    if (method === 'targets.list') {
      targetReads++
      await holdTargets
    }
    if (method === 'server.req') {
      const request = params as { method: string; params?: { agent?: string } }
      if (request.method === 'codex.attach' && request.params?.agent === 'claude') await holdClaudeAttach
    }
    if (method === 'codex.send') {
      const request = params as { msg?: { id: string; method: string }; replyViaHttp?: boolean }
      if (request.msg?.method === 'thread/resume' && manualHistoryFailures > 0) {
        manualHistoryFailures--
        throw Object.assign(new Error('历史请求超时'), { code: 'timeout' })
      }
      if (request.msg?.method === 'thread/start') {
        expect(request.replyViaHttp).toBe(true)
        await new Promise<void>((resolve) => { completeCreate = resolve })
        return { reply: { id: request.msg.id, result: { thread: { id: 'resumed-create', turns: [] } } } }
      }
      if (checkHistoryRecovery && request.msg?.method === 'thread/read') {
        if (!tookRemainingQueue) {
          historyReadsBeforeTake++
          finishFirstHistoryRead?.()
          throw Object.assign(new Error('历史请求超时'), { code: 'timeout' })
        }
        historyReadsAfterTake++
        if (readAfterTakeFailures > 0) {
          readAfterTakeFailures--
          throw Object.assign(new Error('历史请求超时'), { code: 'timeout' })
        }
      }
    }
    if (method === 'mobile.queue.put') {
      const item = params as typeof relayed[number]
      const key = JSON.stringify([conn.id, 'local', 'codex', 't-demo'])
      const persisted = JSON.parse(await gateway.storageGet(QUEUE_STORAGE_KEY) ?? '{}')
      expect(persisted[key]?.items).toContainEqual(expect.objectContaining({ id: item.id, relayPending: true }))
      relayed.push(item)
      return { ok: true } as never
    }
    if (method === 'mobile.queue.take') {
      if (sentIds.length && !failedTake) {
        failedTake = true
        throw Object.assign(new Error('网络尚未恢复'), { code: 'network' })
      }
      if (checkHistoryRecovery) {
        await firstHistoryRead
        tookRemainingQueue = true
      }
      const queues = relayed.length ? [{ targetId: 'local', agent: 'codex', threadId: 't-demo', sentIds }] : []
      sentIds = []
      return { queues } as never
    }
    const result = await actualRpc(...args)
    if (method === 'mobile.agents') {
      await holdAgentSettings
      return { ...result as object, backgroundQueue: true } as never
    }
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
    await expect(advance(state().ensureOpen('local', 'claude'))).resolves.toBe(true)

    const first = { model: 'gpt-5.5-codex', effort: 'high', serviceTier: null }
    const relayedPrefs = { model: 'gpt-5.5-mini', effort: 'minimal', serviceTier: null }
    const defaults = () => modelPrefsOf(state(), 'local', 'codex', null)
    state().setModelPrefs('local', 'codex', first, 't-demo')
    await expect(advance(state().send('第一轮'), 30)).resolves.toBe(true)
    state().setModelPrefs('local', 'codex', relayedPrefs, 't-demo')
    holdQueueSave = new Promise<void>((resolve) => { releaseQueueSave = resolve })
    const queued = state().send('锁屏后排队')
    await vi.advanceTimersByTimeAsync(30)
    expect(queue()[0]?.saving).toBe(true)
    window.__qnPause?.()
    expect(relayed).toHaveLength(0)
    releaseQueueSave?.()
    await expect(advance(queued, 30)).resolves.toBe(true)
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
    sentIds = [relayed[0]!.id]
    locked = false
    expect(shown()).toHaveLength(0)

    expect(opened).toHaveBeenCalledTimes(1)
    recoveredSince()
    changeVisibility('hidden')
    window.__qnResume?.()
    expect(opened).toHaveBeenCalledTimes(1)
    expect(recoveredSince()).toBe(0)
    holdTargets = new Promise<void>((resolve) => { releaseTargets = resolve })
    holdAgentSettings = new Promise<void>((resolve) => { releaseAgentSettings = resolve })
    holdClaudeAttach = new Promise<void>((resolve) => { releaseClaudeAttach = resolve })
    changeVisibility('visible')
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(recoveredSince()).toBe(1)
    expect(shown()).toHaveLength(1)
    expect(failedTake).toBe(true)
    expect(queue()[0]?.relayPending).toBe(true)

    await vi.advanceTimersByTimeAsync(1200)
    expect(queue()).toEqual([])
    expect(JSON.parse(await advance(gateway.storageGet(QUEUE_STORAGE_KEY)) ?? '{}')).toEqual({})
    expect(defaults()).toEqual(relayedPrefs)
    expect(shown()).toHaveLength(1)
    expect(view()?.status).toBe('idle')
    releaseTargets?.()
    releaseAgentSettings?.()
    await vi.advanceTimersByTimeAsync(0)

    const nextSend = state().send('慢慢完成下一轮')
    await vi.advanceTimersByTimeAsync(200)
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '慢慢完成下一轮')).toHaveLength(1)
    expect(queue()).toEqual([])
    releaseClaudeAttach?.()
    await expect(advance(nextSend, 0)).resolves.toBe(true)
    await expect(advance(state().send('收回后续发'), 30)).resolves.toBe(true)
    window.__qnPause?.()
    await vi.advanceTimersByTimeAsync(100)
    expect(relayed).toHaveLength(2)
    checkHistoryRecovery = true
    firstHistoryRead = new Promise<void>((resolve) => { finishFirstHistoryRead = resolve })
    readAfterTakeFailures = 1
    window.__qnResume?.(30_000)
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(recoveredSince()).toBe(1)
    expect(historyReadsBeforeTake).toBe(1)
    expect(historyReadsAfterTake).toBe(1)
    expect(view()?.status).toBe('running')
    expect(queue()[0]?.text).toBe('收回后续发')
    expect(queue()[0]?.relayPending).toBeUndefined()
    expect(queue()[0]?.error).toBeUndefined()
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '收回后续发')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1600)
    expect(historyReadsAfterTake).toBeGreaterThan(1)
    checkHistoryRecovery = false
    await vi.advanceTimersByTimeAsync(30_000)
    expect(queue()).toEqual([])
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '收回后续发')).toHaveLength(1)

    // 队列等待补读历史时，手动确认最新轮次后可以发送队首。
    const queueKey = JSON.stringify([conn.id, 'local', 'codex', 't-demo'])
    state().sessions['codex:local']?.queueHistoryPending.add('t-demo')
    await expect(advance(state().send('手动发送的队首'))).resolves.toBe(true)
    const waiting = queue()[0]!
    expect(waiting).toMatchObject({ text: '手动发送的队首' })
    expect(waiting.error).toBeUndefined()
    await advance(state().retryQueuedSend('已离开队列的消息'))
    expect(queue()[0]?.id).toBe(waiting.id)
    manualHistoryFailures = 1
    const retry = state().retryQueuedSend(waiting.id)
    await vi.advanceTimersByTimeAsync(300)
    expect(manualHistoryFailures).toBe(0)
    expect(queue()[0]?.id).toBe(waiting.id)
    await advance(retry, 1100)
    expect(state().queuedSends[queueKey]).toBeUndefined()
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === waiting.text)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(30_000)

    state().sessions['codex:local']?.queueHistoryPending.add('t-demo')
    await expect(advance(state().send('核对期间取消'))).resolves.toBe(true)
    const cancelled = queue()[0]!
    manualHistoryFailures = 1
    const pending = state().retryQueuedSend(cancelled.id)
    await vi.advanceTimersByTimeAsync(100)
    expect(manualHistoryFailures).toBe(0)
    state().removeQueuedSend(cancelled.id)
    await advance(pending, 1100)
    expect(queue()).toEqual([])
    expect(view()?.items.some((item) => item.kind === 'user' && item.text === cancelled.text)).toBe(false)
    state().sessions['codex:local']?.queueHistoryPending.delete('t-demo')

    await expect(advance(state().send('切换网络前的一轮'), 30)).resolves.toBe(true)
    window.__qnNetworkLost?.()
    await expect(advance(state().send('后台联网后交接'), 30)).resolves.toBe(true)
    window.__qnPause?.()
    expect(relayed).toHaveLength(2)
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(2)
    expect(recoveredSince()).toBe(1)
    expect(relayed).toHaveLength(3)
    expect(relayed[2]?.request.params.msg.params.input).toEqual([expect.objectContaining({ text: '后台联网后交接' })])
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(2)
    expect(recoveredSince()).toBe(1)

    // 系统已暂停 WebView，页面没收到隐藏通知，仍按原生上报的时长恢复。
    window.__qnResume?.(30_000)
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(2)
    expect(recoveredSince()).toBe(1)

    useApp.setState({ backgroundConnectionEnabled: true })
    const creating = state().newThread('codex')
    await vi.advanceTimersByTimeAsync(30)
    expect(completeCreate).toBeTypeOf('function')

    // 短暂锁屏也可能漏掉暂停通知，回包随原请求返回时仍能确认这次新建。
    window.__qnResume?.(5_000)
    await vi.advanceTimersByTimeAsync(300)
    expect(opened).toHaveBeenCalledTimes(2)
    expect(recoveredSince()).toBe(1)
    expect(state().selectedThreadId).toBe('t-demo')
    completeCreate?.()
    await expect(advance(creating)).resolves.toBe(true)
    expect(state().selectedThreadId).toBe('resumed-create')
  } finally {
    releaseQueueSave?.()
    releaseTargets?.()
    releaseAgentSettings?.()
    releaseClaudeAttach?.()
    finishFirstHistoryRead?.()
    completeCreate?.()
    await advance(state().removeConnection(conn.id))
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setGateway(null)
  }
})
