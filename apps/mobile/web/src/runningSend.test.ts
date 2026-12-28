import { asyncQuestionReply, chatQuestions, parseAsyncQuestions, type ItemView } from '@qn/codex-client'
import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { restoreQueues, UNCONFIRMED_QUEUED_SEND } from './queuedSends'
import { selectedQueuedSends, useApp } from './store'
import { EventStreamController } from './transport'

it('引导不可用时消息转入排队，打断失败时留在队首，结果未确认时保留草稿', async () => {
  const gateway = createGateway()
  const conn = {
    id: 'running-send', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const state = useApp.getState
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => state().handleGatewayEvent(event),
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const advance = async <T>(task: Promise<T>, ms = 30): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  const view = () => state().sessions['codex:local']?.state.threads['t-demo']
  const queue = () => selectedQueuedSends(state()) ?? []
  const actualRpc = gateway.rpc.bind(gateway)
  // 让模拟网关按过期的轮次编号拒绝请求，或让引导请求发不出去。
  let failure: 'steer' | 'interrupt' | 'network' | null = null
  const methods: string[] = []
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (connection, method, params, agent, timeout) => {
    const msg = (params as { msg?: { method?: string; params?: Record<string, unknown> } } | undefined)?.msg
    if (method === 'codex.send' && msg?.method?.startsWith('turn/')) {
      methods.push(msg.method)
      if (failure === 'network' && msg.method === 'turn/steer') throw new Error('测试：网络中断')
      if (failure && msg.method === `turn/${failure}`) {
        const stale = { ...msg, params: { ...msg.params, expectedTurnId: 'stale', turnId: 'stale' } }
        return actualRpc(connection, method, { ...(params as object), msg: stale }, agent, timeout)
      }
    }
    return actualRpc(connection, method, params, agent, timeout)
  })

  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    await advance(state().activate(conn.id), 90)
    controller.start()
    await vi.advanceTimersByTimeAsync(20)
    await advance(state().selectTarget('local'), 90)
    await advance(state().selectProject('p-local'), 250)
    await expect(advance(state().openThread('t-demo', 'codex'), 90)).resolves.toBe(true)
    await expect(advance(state().send('开始一轮'), 25)).resolves.toBe(true)
    expect(view()?.status).toBe('running')
    methods.length = 0

    await expect(advance(state().send('/goal 看一下', [], false, 'steer'), 60)).resolves.toBe(true)
    expect(methods).toEqual([])
    expect(queue().map((item) => item.text)).toEqual(['/goal 看一下'])
    await expect(state().steerQueuedSend(queue()[0]!.id)).resolves.toBe(false)
    expect(methods).toEqual([])
    state().removeQueuedSend(queue()[0]!.id)

    failure = 'steer'
    await expect(advance(state().send('被拒绝的补充', [], false, 'steer'), 60)).resolves.toBe(true)
    expect(methods).toEqual(['turn/steer'])
    expect(queue().map((item) => item.text)).toEqual(['被拒绝的补充'])
    expect(state().notice).toBe('当前无法引导，消息已排队')
    await expect(advance(state().steerQueuedSend(queue()[0]!.id), 30)).resolves.toBe(false)
    expect(queue()[0]).toMatchObject({ text: '被拒绝的补充', sending: false })
    expect(queue()[0]?.error).toBeUndefined()

    failure = 'network'
    state().setDraftText('结果未确认')
    await expect(advance(state().send('结果未确认', [], false, 'steer'), 60)).resolves.toBe(false)
    expect(state().draftText).toBe('结果未确认')
    expect(queue().map((item) => item.text)).toEqual(['被拒绝的补充'])
    expect(queue()[0]?.error).toBeUndefined()

    failure = 'interrupt'
    methods.length = 0
    await expect(advance(state().send('打断修正', [], false, 'immediate'), 60)).resolves.toBe(true)
    expect(methods).toEqual(['turn/interrupt'])
    expect(queue().map((item) => item.text)).toEqual(['打断修正', '被拒绝的补充'])
    expect(queue()[0]?.error).toBe('打断未成功，消息已保留在队列')

    const [failed, rest] = queue()
    await expect(state().moveQueuedSend(failed!.id, rest!.id, 'after')).resolves.toBe(true)
    expect(queue().map((item) => [item.text, item.error])).toEqual([
      ['被拒绝的补充', '队列已暂停'], ['打断修正', '打断未成功，消息已保留在队列'],
    ])
    expect(view()?.status).toBe('running')
    methods.length = 0
    await advance(state().retryQueuedSend(), 60)
    expect(methods).toEqual([])
    expect(queue()[0]?.error).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1500)
    expect(methods).toEqual(['turn/start'])
    expect(queue()).toMatchObject([{ text: '打断修正', error: '打断未成功，消息已保留在队列' }])
  } finally {
    controller.stop()
    await advance(state().removeConnection(conn.id), 90)
    rpc.mockRestore()
    vi.useRealTimers()
  }
})

it.each([
  { running: false, delivered: false },
  { running: true, delivered: false },
  { running: true, delivered: true },
])('断网重开后核对异步答案（运行中 $running，已送达 $delivered）', async ({ running, delivered }) => {
  const gateway = createGateway()
  const conn = {
    id: 'answer-recovery', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const [question] = parseAsyncQuestions('question', [{ title: '选择范围', options: ['仅移动端'] }])
  const reply = asyncQuestionReply([question!], { [question!.id]: ['仅移动端'] })
  const state = useApp.getState
  const queue = () => selectedQueuedSends(state()) ?? []
  const view = () => state().sessions['codex:local']?.state.threads['t-demo']
  let lostReplyId: string | undefined
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => {
      const msg = (event.payload as { msg?: { id?: string; params?: { item?: { type: string; content: { text?: string }[] } } } })?.msg
      if (lostReplyId && msg?.id === lostReplyId) return
      if (msg?.params?.item?.type === 'userMessage' && msg.params.item.content.some(({ text }) => text === reply)) return
      state().handleGatewayEvent(event)
    },
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const actualRpc = gateway.rpc.bind(gateway)
  let saved: string | null = null
  const methods: string[] = []
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const msg = (params as { msg?: { id: string; method: string; params?: { input?: { text?: string }[] } } })?.msg
    if (method !== 'codex.send' || !msg?.params?.input?.some(({ text }) => text === reply)) return actualRpc(...args)
    methods.push(msg.method)
    if (methods.length > 1) return actualRpc(...args)
    // 原生进程关闭在 HTTP 回执到达前，磁盘仍要带着完整答案和发送中的标记。
    saved = await gateway.storageGet('queuedSends')
    lostReplyId = msg.id
    if (delivered) await actualRpc(...args)
    throw Object.assign(new Error('网络连接已中断'), { code: 'network' })
  })
  const advance = async <T>(task: Promise<T>, ms = 120): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    await advance(state().activate(conn.id))
    controller.start()
    await vi.advanceTimersByTimeAsync(30)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'), 300)
    await expect(advance(state().openThread('t-demo', 'codex'))).resolves.toBe(true)
    if (running) await expect(advance(state().send('开始一轮'), 30)).resolves.toBe(true)
    state().setDraftText('仍在写的草稿')
    // 已送达的引导只丢失 SSE 和 HTTP 回执，不能自动重发。
    await expect(advance(state().send(reply, [], false, 'steer', { keepDraft: true }))).resolves.toBe(false)
    expect(methods).toEqual([running ? 'turn/steer' : 'turn/start'])
    expect(state().draftText).toBe('仍在写的草稿')
    expect(queue()).toMatchObject([{ text: reply, sending: false, error: UNCONFIRMED_QUEUED_SEND }])
    expect(view()?.items.some((item) => item.kind === 'user' && item.pendingSteer)).toBe(false)
    const restored = restoreQueues(saved, [conn], {})
    expect(Object.values(restored).flat()).toMatchObject([{ text: reply, sending: false, error: UNCONFIRMED_QUEUED_SEND }])

    await advance(state().activate(conn.id))
    useApp.setState({ eventsConnected: true, queuedSends: restored })
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'), 300)
    await expect(advance(state().openThread('t-demo', 'codex'))).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(1800)
    expect(methods).toHaveLength(1)
    if (delivered) {
      expect(queue()).toEqual([])
      expect(view()?.items.filter((item) => item.kind === 'user' && item.answeredQuestions?.some((answer) => answer.questionItemId === question!.id))).toHaveLength(1)
    } else {
      expect(queue()).toMatchObject([{ text: reply, sending: false, error: UNCONFIRMED_QUEUED_SEND }])
      // 继续发送与在提问面板重新提交，都只送出一次并清掉原排队项。
      if (running) await advance(state().retryQueuedSend(), 300)
      else await expect(advance(state().send(reply, [], false, 'steer', { keepDraft: true, replaced: [queue()[0]!.id] }), 300)).resolves.toBe(true)
      expect(methods).toEqual([running ? 'turn/steer' : 'turn/start', 'turn/start'])
      expect(queue()).toEqual([])
    }
  } finally {
    controller.stop()
    await advance(state().removeConnection(conn.id))
    rpc.mockRestore()
    vi.useRealTimers()
  }
})

it('电脑受理异步答案后收起提问，答案留在本地队列等回显', async () => {
  const gateway = createGateway()
  const conn = {
    id: 'answer-accepted', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const questions = parseAsyncQuestions('question', [{ title: '选择范围', options: ['仅移动端'] }])
  const asked: ItemView = { kind: 'agent', id: 'question', text: '', streaming: false, asyncQuestions: questions }
  const reply = asyncQuestionReply(questions, { [questions[0]!.id]: ['仅移动端'] })
  const state = useApp.getState
  const held: Parameters<ReturnType<typeof useApp.getState>['handleGatewayEvent']>[0][] = []
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => {
      if (JSON.stringify(event).includes('"userMessage"') && JSON.stringify(event).includes('send_user_message_question_reply')) held.push(event)
      else state().handleGatewayEvent(event)
    },
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const panel = () => chatQuestions([], [asked, ...state().sessions['codex:local']!.state.threads['t-demo']!.items
    .filter((item) => item.kind === 'user' && item.answeredQuestions)], selectedQueuedSends(state()))
  const advance = async <T>(task: Promise<T>, ms = 120): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    await advance(state().activate(conn.id))
    controller.start()
    await vi.advanceTimersByTimeAsync(30)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'), 300)
    await advance(state().openThread('t-demo', 'codex'))
    await advance(state().send('开始一轮'), 30)
    expect(panel().groups).toHaveLength(1)
    await expect(advance(state().send(reply, [], false, 'steer', { keepDraft: true }), 60)).resolves.toBe(true)
    expect(selectedQueuedSends(state())).toMatchObject([{ text: reply, sending: true }])
    expect(panel()).toMatchObject({ groups: [], settling: [{ itemId: 'question' }] })
    await vi.advanceTimersByTimeAsync(300)
    expect(held.length).toBeGreaterThan(0)
    for (const event of held) state().handleGatewayEvent(event)
    await vi.advanceTimersByTimeAsync(30)
    expect(selectedQueuedSends(state()) ?? []).toEqual([])
    expect(panel()).toMatchObject({ groups: [], settling: [] })
  } finally {
    controller.stop()
    await advance(state().removeConnection(conn.id))
    vi.useRealTimers()
  }
})
