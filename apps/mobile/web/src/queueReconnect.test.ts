import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { UNCONFIRMED_QUEUED_SEND } from './queuedSends'
import { serializeConnections } from './state'
import { selectedQueuedSends, useApp } from './store'

it('重连补齐会话后续发待发消息，保留中断或提交结果未确认的消息', async () => {
  const gateway = createGateway()
  const conn = {
    id: 'desktop', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const state = useApp.getState
  const view = () => state().sessions['codex:local']?.state.threads['t-demo']
  const queue = () => selectedQueuedSends(state()) ?? []
  const openEvents = gateway.openEvents.bind(gateway)
  const opened = vi.spyOn(gateway, 'openEvents')
  const actualRpc = gateway.rpc.bind(gateway)
  let attachFailures = 0
  let readFailures = 0
  let readHeld = false
  let releaseRead: (() => void) | undefined
  let lostReply: string | undefined
  let acknowledge!: () => void
  let sendUnavailable = false
  let writerConflict = false
  const writerError = 'thread t-demo already has an active writer'
  const actualOnStream = gateway.onStream.bind(gateway)
  vi.spyOn(gateway, 'onStream').mockImplementation((listener) => actualOnStream((message) => {
    if ('event' in message && message.event.name === 'codex.recv') {
      const payload = message.event.payload as { msg?: { id?: string } }
      if (lostReply && payload.msg?.id === lostReply) return
    }
    listener(message)
  }))
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const msg = (params as { msg?: { id: string; method: string; params?: { input?: { text: string }[] } } })?.msg
    if (method === 'server.req' && (params as { method?: string })?.method === 'codex.attach' && attachFailures > 0) {
      attachFailures--
      throw Object.assign(new Error('到目标机的连接已关闭'), { code: 'closed' })
    }
    if (method === 'codex.send' && msg?.method === 'thread/read' && readFailures > 0) {
      readFailures--
      throw Object.assign(new Error('读取历史超时'), { code: 'timeout' })
    }
    if (method === 'codex.send' && msg?.method === 'thread/read' && readHeld) {
      await new Promise<void>((resolve) => { releaseRead = resolve })
    }
    if (method === 'codex.send' && msg?.method === 'turn/start' && msg.params?.input?.[0]?.text === '结果丢失') {
      lostReply = msg.id
    }
    if (method === 'codex.send' && msg?.method === 'turn/start' && msg.params?.input?.[0]?.text === '没有任何回执') {
      return {}
    }
    if (method === 'codex.send' && msg?.method === 'turn/start' && msg.params?.input?.[0]?.text === '手动停止等待') {
      acknowledge = () => state().handleGatewayEvent({
        name: 'codex.recv', payload: { targetId: 'local', agent: 'codex', seq: null,
          msg: { id: msg.id, result: { turn: { id: 'late', status: 'completed', items: [] } } } },
      })
      return {}
    }
    if (method === 'codex.send' && msg?.method === 'turn/start' && msg.params?.input?.[0]?.text === '翻译重试' &&
        !('qingcodeSkipTranslation' in msg.params)) {
      state().handleGatewayEvent({ name: 'codex.recv', payload: { targetId: 'local', agent: 'codex', seq: null,
        msg: { id: msg.id, error: { code: -32000, message: '翻译失败，未发送。HTTP 402', data: { code: 'translation_failed' } } } } })
      return {}
    }
    if (sendUnavailable && method === 'codex.send' && msg?.method === 'turn/start') {
      throw Object.assign(new Error('目标未连接'), { code: 'not_connected' })
    }
    if (writerConflict && method === 'codex.send' &&
      (msg?.method === 'thread/resume' || (msg?.method === 'turn/start' && msg.params?.input?.[0]?.text === '等待原对话关闭'))) {
      state().handleGatewayEvent({ name: 'codex.recv', payload: { targetId: 'local', agent: 'codex', seq: null,
        msg: { id: msg.id, error: { code: -32600, message: writerError } } } })
      return {}
    }
    const result = await actualRpc(...args)
    if (method === 'server.req' && typeof params === 'object' && params !== null && 'method' in params) {
      if (params.method === 'codex.attach') return { ...result as object, mobileAccessModes: undefined }
      if (params.method === 'codex.open') return { ...result as object, mobileAccessModes: true }
    }
    return result
  })
  const sent = (text: string) => rpc.mock.calls.filter(([, method, params]) => {
    const msg = (params as { msg?: { method: string; params?: { input?: { text: string }[] } } })?.msg
    return method === 'codex.send' && msg?.method === 'turn/start' && msg.params?.input?.[0]?.text === text
  })
  const advance = async <T>(task: Promise<T>, ms = 150): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  const disconnect = async () => {
    const stream = await opened.mock.results.at(-1)?.value
    await advance(gateway.closeEvents(stream), 30)
    expect(state().eventsConnected).toBe(false)
    expect(state().eventsError).toBeNull()
  }

  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const changeVisibility = (visibility: 'visible' | 'hidden') => {
    document.visibilityState = visibility
    document.dispatchEvent(new Event('visibilitychange'))
  }

  vi.useFakeTimers()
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
    expect(state().sessions['codex:local']?.accessSupported).toBe(true)

    await expect(advance(state().send('第一轮'), 30)).resolves.toBe(true)
    await expect(advance(state().send('锁屏前排队'), 30)).resolves.toBe(true)
    await disconnect()
    await expect(advance(state().send('离线时排队'), 30)).resolves.toBe(true)
    expect(queue().map((item) => [item.text, item.error])).toEqual([
      ['锁屏前排队', undefined], ['离线时排队', undefined],
    ])
    attachFailures = 1
    readFailures = 1
    await vi.advanceTimersByTimeAsync(1400)
    expect(state().eventsConnected).toBe(true)
    expect(attachFailures).toBe(0)
    expect(readFailures).toBe(1)
    expect(queue().every(({ error }) => !error)).toBe(true)
    expect(sent('锁屏前排队')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(readFailures).toBe(0)
    expect(queue().every(({ error }) => !error)).toBe(true)
    expect(sent('锁屏前排队')).toHaveLength(0)
    readHeld = true
    await vi.advanceTimersByTimeAsync(2000)
    expect(releaseRead).toBeTypeOf('function')
    expect(sent('锁屏前排队')).toHaveLength(0)
    readHeld = false
    releaseRead?.()
    await vi.advanceTimersByTimeAsync(2200)
    expect(sent('锁屏前排队')).toHaveLength(1)
    expect(sent('离线时排队')).toHaveLength(1)
    expect(queue()).toEqual([])
    expect(state().sessions['codex:local']?.accessSupported).toBe(true)
    expect(state().backgroundConnectionEnabled).toBe(true)

    await vi.advanceTimersByTimeAsync(1500)
    await expect(advance(state().send('翻译前一轮'), 30)).resolves.toBe(true)
    await expect(advance(state().send('翻译重试'), 30)).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(2000)
    const failedTranslation = queue()[0]!
    expect(failedTranslation.error).toContain('402')
    await advance(state().retryQueuedSend(undefined, false, failedTranslation.id), 1800)
    expect(sent('翻译重试')).toHaveLength(2)
    expect(sent('翻译重试')[1]![2]).toMatchObject({ msg: { params: { qingcodeSkipTranslation: true, clientUserMessageId: failedTranslation.id } } })
    expect(queue()).toEqual([])

    await expect(advance(state().send('会话被占用前的一轮'), 30)).resolves.toBe(true)
    await expect(advance(state().send('等待原对话关闭'), 30)).resolves.toBe(true)
    writerConflict = true
    await vi.advanceTimersByTimeAsync(2000)
    const blocked = queue()[0]!
    expect(blocked).toMatchObject({ text: '等待原对话关闭', error: writerError })
    await advance(state().retryQueuedSend())
    expect(queue()[0]).toMatchObject({ id: blocked.id, error: writerError })
    expect(state().error).toBeNull()
    expect(sent(blocked.text)).toHaveLength(1)
    writerConflict = false
    await advance(state().retryQueuedSend(), 1800)
    expect(queue()).toEqual([])
    expect(sent(blocked.text)).toHaveLength(2)
    expect(sent(blocked.text)[1]![2]).toMatchObject({ msg: { params: { clientUserMessageId: blocked.id } } })

    sendUnavailable = true
    await expect(advance(state().send('目标短暂失联'), 100)).resolves.toBe(true)
    expect(queue()[0]?.text).toBe('目标短暂失联')
    expect(sent('目标短暂失联')).toHaveLength(1)
    sendUnavailable = false
    await vi.advanceTimersByTimeAsync(800)
    expect(sent('目标短暂失联')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1800)
    expect(sent('目标短暂失联')).toHaveLength(2)
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '目标短暂失联')).toHaveLength(1)
    expect(queue()).toEqual([])

    sendUnavailable = true
    await expect(advance(state().send('自动重试仍失败'), 100)).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(2500)
    expect(sent('自动重试仍失败')).toHaveLength(2)
    expect(queue()[0]).toMatchObject({ text: '自动重试仍失败', sending: false, error: '目标未连接' })
    const failedId = queue()[0]!.id
    sendUnavailable = false
    await advance(state().retryQueuedSend(), 1800)
    expect(sent('自动重试仍失败')).toHaveLength(3)
    for (const [, , params] of sent('自动重试仍失败')) {
      expect(params).toMatchObject({ msg: { params: { clientUserMessageId: failedId } } })
    }
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '自动重试仍失败')).toHaveLength(1)
    expect(queue()).toEqual([])

    sendUnavailable = true
    await expect(advance(state().send('等待重试时移除'), 100)).resolves.toBe(true)
    state().removeQueuedSend(queue()[0]!.id)
    sendUnavailable = false
    await vi.advanceTimersByTimeAsync(1500)
    expect(sent('等待重试时移除')).toHaveLength(1)
    expect(queue()).toEqual([])

    state().sessions['codex:local']?.queueHistoryPending.add('t-demo')
    await expect(advance(state().send('立即发送失败后移除'))).resolves.toBe(true)
    const cancelled = queue()[0]!
    sendUnavailable = true
    const sending = state().retryQueuedSend(cancelled.id)
    await vi.advanceTimersByTimeAsync(300)
    expect(sent(cancelled.text)).toHaveLength(1)
    expect(queue()[0]?.sending).toBe(false)
    state().removeQueuedSend(cancelled.id)
    sendUnavailable = false
    await advance(sending, 1500)
    expect(sent(cancelled.text)).toHaveLength(1)
    expect(queue()).toEqual([])

    state().sessions['codex:local']?.queueHistoryPending.add('t-demo')
    await expect(advance(state().send('立即发送时重试'), 100)).resolves.toBe(true)
    const manualId = queue()[0]!.id
    sendUnavailable = true
    const manual = state().retryQueuedSend(manualId)
    await vi.advanceTimersByTimeAsync(300)
    expect(sent('立即发送时重试')).toHaveLength(1)
    expect(queue()[0]?.id).toBe(manualId)
    sendUnavailable = false
    await advance(manual, 1700)
    expect(sent('立即发送时重试')).toHaveLength(2)
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '立即发送时重试')).toHaveLength(1)
    expect(queue()).toEqual([])

    await expect(advance(state().send('目标掉线前的一轮'), 30)).resolves.toBe(true)
    await expect(advance(state().send('等待目标自动重连'), 30)).resolves.toBe(true)
    const targetState = (stateName: 'error' | 'connecting' | 'ready') => state().handleGatewayEvent({
      name: 'target.state', payload: { id: 'local', state: stateName },
    })
    targetState('error')
    await vi.advanceTimersByTimeAsync(1000)
    expect(queue().map(({ error }) => error)).toEqual([undefined])
    expect(sent('等待目标自动重连')).toHaveLength(0)
    targetState('connecting')
    targetState('ready')
    await vi.advanceTimersByTimeAsync(1900)
    expect(sent('等待目标自动重连')).toHaveLength(1)
    expect(queue()).toEqual([])

    useApp.setState({ backgroundConnectionEnabled: false })
    await expect(advance(state().send('切到后台前的一轮'), 30)).resolves.toBe(true)
    await expect(advance(state().send('等回到前台再发送'), 30)).resolves.toBe(true)
    const openedBeforePause = opened.mock.calls.length
    changeVisibility('hidden')
    await vi.advanceTimersByTimeAsync(1200)
    expect(state().eventsConnected).toBe(false)
    expect(opened).toHaveBeenCalledTimes(openedBeforePause)
    expect(sent('等回到前台再发送')).toHaveLength(0)
    expect(queue().map(({ error }) => error)).toEqual([undefined])
    changeVisibility('visible')
    await vi.advanceTimersByTimeAsync(1200)
    expect(sent('等回到前台再发送')).toHaveLength(1)
    expect(queue()).toEqual([])

    await expect(advance(state().send('后来被中断的一轮'), 30)).resolves.toBe(true)
    const interruptedTurnId = view()?.activeTurnId
    expect(interruptedTurnId).toBeTruthy()
    await expect(advance(state().send('等待手动确认'), 30)).resolves.toBe(true)
    await disconnect()
    await advance(gateway.rpc(conn, 'codex.send', {
      targetId: 'local', agent: 'codex', msg: {
        id: 'desktop-interrupt', method: 'turn/interrupt', params: { threadId: 't-demo', turnId: interruptedTurnId },
      },
    }), 30)
    await vi.advanceTimersByTimeAsync(2000)
    expect(view()?.activity).toBe('interrupted')
    expect(sent('等待手动确认')).toHaveLength(0)
    expect(queue()[0]?.error).toContain('上一轮未完成')
    state().removeQueuedSend(queue()[0]!.id)

    await expect(advance(state().send('发送结果前的一轮'), 30)).resolves.toBe(true)
    await expect(advance(state().send('结果丢失'), 30)).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(900)
    expect(sent('结果丢失')).toHaveLength(1)
    // 回包被丢弃，带同一 clientId 的事件已经证明送达，无须等到超时再手动恢复。
    expect(queue()).toEqual([])
    await disconnect()
    await vi.advanceTimersByTimeAsync(32_000)
    expect(state().error).toBeNull()
    expect(queue()).toEqual([])
    expect(sent('结果丢失')).toHaveLength(1)
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '结果丢失')).toHaveLength(1)

    await expect(advance(state().send('无回执前的一轮'), 30)).resolves.toBe(true)
    await expect(advance(state().send('没有任何回执'), 30)).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(32_000)
    expect(queue()[0]).toMatchObject({ text: '没有任何回执', sending: false, error: UNCONFIRMED_QUEUED_SEND })
    expect(sent('没有任何回执')).toHaveLength(1)
    state().removeQueuedSend(queue()[0]!.id)

    state().setDraftText('手动停止等待')
    const slow = state().send('手动停止等待')
    await vi.advanceTimersByTimeAsync(4100)
    state().slowSends![JSON.stringify([conn.id, 'local', 'codex', 't-demo'])]!.stop()
    expect(await slow).toBe(false)
    expect(state().draftText).toBe('手动停止等待')
    expect(state().error).toContain('停止等待')
    state().setDraftText('接着写下一条')
    acknowledge()
    await vi.advanceTimersByTimeAsync(20)
    expect(state().error).toBeNull()
    expect(state().draftText).toBe('接着写下一条')
    expect(sent('手动停止等待')).toHaveLength(1)

    // 切换设备时旧网关还没接管，切回后应从原会话续发，不能借用另一台设备的同名目标。
    const other = { ...conn, id: 'other', host: '192.168.1.3' }
    await advance(state().replaceConnections([conn, other]))
    await expect(advance(state().send('切换前的一轮'), 30)).resolves.toBe(true)
    await expect(advance(state().send('切回后续发'), 30)).resolves.toBe(true)
    await advance(state().activate(other.id, 'workspace', { restore: false }), 1500)
    expect(sent('切回后续发')).toHaveLength(0)
    const returning = state().activate(conn.id, 'workspace', { restore: false })
    targetState('connecting')
    await advance(returning)
    expect(sent('切回后续发')).toHaveLength(0)
    targetState('ready')
    await vi.advanceTimersByTimeAsync(2200)
    expect(state().page).toBe('workspace')
    expect(sent('切回后续发').map(([connection]) => connection.id)).toEqual([conn.id])
    const originalKey = JSON.stringify([conn.id, 'local', 'codex', 't-demo'])
    expect(state().queuedSends[originalKey]).toBeUndefined()
    // 直发已交给传输层、此时没有回执，切换设备不得重发或放行后续项。
    const pending = { id: 'in-flight', text: '等待回执', annotations: [], attachments: [], delegate: false, overrides: {} }
    useApp.setState({ queuedSends: { [originalKey]: [{ ...pending, sending: true }, { ...pending, id: 'later', text: '队尾' }] } })
    await advance(state().activate(other.id, 'workspace', { restore: false }))
    await advance(state().activate(conn.id, 'workspace', { restore: false }))
    expect(state().queuedSends[originalKey]).toMatchObject([
      { id: 'in-flight', sending: false, error: UNCONFIRMED_QUEUED_SEND }, { id: 'later' },
    ])
    expect(sent('等待回执')).toHaveLength(0)
    expect(sent('队尾')).toHaveLength(0)
    await advance(state().removeConnection(other.id))

    opened.mockRejectedValue(new Error('电脑当前不可达'))
    await disconnect()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(state().eventsError).toBeNull()
    await vi.advanceTimersByTimeAsync(17_000)
    expect(state().eventsError).toBe('暂时无法连接电脑，正在自动重试。')
    opened.mockImplementation(openEvents)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(state().eventsConnected).toBe(true)
    expect(state().eventsError).toBeNull()
  } finally {
    releaseRead?.()
    await advance(state().removeConnection(conn.id))
    useApp.setState({ backgroundConnectionEnabled: true })
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setGateway(null)
  }
})
