import { expect, it, vi } from 'vitest'
import { MobileQueueRelay, parseRelayPut } from '../../../desktop/src/backend/mobile/queue'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { selectedQueuedSends, useApp } from './store'

it('手机反复断线时电脑继续代发，重进对话补齐记录并移除已消费的消息', async () => {
  const conn = {
    id: 'desktop-queue-recovery', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
  }
  const address = { targetId: 'local', agent: 'codex', threadId: 't-demo' } as const
  const device = 'phone'
  const gateway = createGateway()
  const actualRpc = gateway.rpc.bind(gateway)
  const state = useApp.getState
  const queue = () => selectedQueuedSends(state()) ?? []
  const view = () => state().sessions['codex:local']?.state.threads[address.threadId]
  const sent: string[] = []
  const finished = new Set<string>()
  const replies = new Map<string, (reply: unknown) => void>()
  let desktopStream: string | undefined
  let receiveProgress = true
  let archived = false
  let rejectRestore = false
  let holdAgentSettings: Promise<void> | undefined
  let releaseAgentSettings: (() => void) | undefined
  let holdAttach: Promise<void> | undefined
  let releaseAttach: (() => void) | undefined
  let holdTake: Promise<void> | undefined
  let releaseTake: (() => void) | undefined
  let restoringSettings = false
  const archivedError = { code: -32600, message: 'session t-demo is archived. Run `codex unarchive t-demo` to unarchive it first.' }
  const desktop = new MobileQueueRelay({
    notify: (_device, payload) => {
      if (receiveProgress && state().eventsConnected) state().handleGatewayEvent({ name: 'mobile.queue', payload })
    },
    send: async ({ method, params }) => {
      if (archived) return { error: archivedError }
      const args = params.msg.params as { input: { text: string }[]; clientUserMessageId: string }
      sent.push(args.input[0]!.text)
      const id = `desktop:${args.clientUserMessageId}`
      const reply = new Promise((resolve) => { replies.set(id, resolve) })
      await actualRpc(conn, method, { ...params, msg: { ...params.msg, id } })
      return reply
    },
  })
  const unlisten = gateway.onStream((message) => {
    if (!('event' in message) || message.stream !== desktopStream || message.event.name !== 'codex.recv') return
    const { targetId, agent, seq, msg } = message.event.payload as {
      targetId: string; agent: string; seq: number | null
      msg: { id?: string; method?: string; params?: { turn?: { items?: { content?: { text: string }[] }[] } } }
    }
    if (msg.id) {
      replies.get(msg.id)?.(msg)
      replies.delete(msg.id)
    }
    if (msg.method === 'turn/completed') {
      const text = msg.params?.turn?.items?.[0]?.content?.[0]?.text
      if (text) finished.add(text)
    }
    desktop.onNotification(targetId, agent, msg, seq ?? undefined)
  })
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const msg = (params as { msg?: { id: string; method: string; params?: { threadId?: string } } })?.msg
    if (method === 'codex.send' && msg?.params?.threadId === address.threadId && archived) {
      if (msg.method === 'thread/resume') return { reply: { id: msg.id, error: archivedError } } as never
      if (msg.method === 'thread/unarchive') {
        if (rejectRestore) throw new Error('目标暂时无法恢复对话')
        archived = false
      }
    }
    if (method === 'server.req' && (params as { method?: string })?.method === 'codex.attach') await holdAttach
    if (method === 'mobile.agents') {
      const settings = { ...await actualRpc(...args) as object, backgroundQueue: true, queueStatus: true,
        queueSession: desktop.sessionFor(device) }
      if (holdAgentSettings) {
        restoringSettings = true
        await holdAgentSettings
        restoringSettings = false
      }
      return settings as never
    }
    if (method === 'mobile.queue.put') {
      const put = parseRelayPut(params)!
      const { session } = params as { session: string }
      expect(desktop.put(device, put.address, put.item, put.running, put.activeTurnId, session)).toBe(true)
      return { ok: true } as never
    }
    if (method === 'mobile.queue.status') {
      return { queues: desktop.status(device, (params as { session: string }).session) } as never
    }
    if (method === 'mobile.queue.take') {
      const { session } = params as { session?: string }
      const receipt = session ? await desktop.takeSession(device, session) : { queues: await desktop.take(device) }
      await holdTake
      return receipt as never
    }
    if (method === 'mobile.queue.ack') {
      desktop.acknowledge(device, (params as { session: string }).session)
      return { ok: true } as never
    }
    return actualRpc(...args)
  })
  const count = (method: string) => rpc.mock.calls.filter(([, called]) => called === method).length
  const advance = async <T>(task: Promise<T>, ms = 150): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }

  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  setGateway(gateway)
  try {
    desktopStream = await advance(gateway.openEvents(conn))
    await advance(Promise.all([
      gateway.storageSet('connections', serializeConnections([conn])), gateway.storageSet('active', conn.id),
    ]))
    state().init()
    await vi.advanceTimersByTimeAsync(400)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'), 300)
    await expect(advance(state().openThread(address.threadId, address.agent))).resolves.toBe(true)
    useApp.setState({ backgroundConnectionEnabled: false })

    await expect(advance(state().send('慢速第一轮'))).resolves.toBe(true)
    expect(sent).toEqual(['慢速第一轮'])
    expect(queue()).toEqual([])
    const firstTurn = view()?.activeTurnId
    expect(firstTurn).toBeTruthy()
    const steeringText = '/project-check 引导当前轮'
    await expect(advance(state().send(steeringText))).resolves.toBe(true)
    expect(queue()[0]?.relayAccepted).toBe(true)
    // 恢复当前会话时，桌面设置可能比对话状态更晚返回。
    useApp.setState({ backgroundConnectionEnabled: true })
    holdAgentSettings = new Promise<void>((resolve) => { releaseAgentSettings = resolve })
    holdAttach = new Promise<void>((resolve) => { releaseAttach = resolve })
    window.__qnResume?.(5000)
    await vi.advanceTimersByTimeAsync(150)
    expect(restoringSettings).toBe(true)
    expect(state().eventsConnected).toBe(true)
    const steering = state().steerQueuedSend(queue()[0]!.id)
    const settled = vi.fn()
    void steering.then(settled)
    await vi.advanceTimersByTimeAsync(150)
    expect(settled).not.toHaveBeenCalled()
    expect(view()?.items.some((item) => item.kind === 'user' && item.text === steeringText)).toBe(false)
    releaseAttach?.()
    await expect(advance(steering)).resolves.toBe(true)
    expect(restoringSettings).toBe(true)
    expect(view()?.activeTurnId).toBe(firstTurn)
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === steeringText)).toHaveLength(1)
    expect(queue()).toEqual([])
    holdAgentSettings = undefined
    releaseAgentSettings?.()
    useApp.setState({ backgroundConnectionEnabled: false })

    await expect(advance(state().send('取消这条'))).resolves.toBe(true)
    expect(queue()[0]?.relayAccepted).toBe(true)
    // 收回期间另一端结束原轮并开始新一轮，引导不能落进新轮。
    holdTake = new Promise<void>((resolve) => { releaseTake = resolve })
    const steerAfterTake = state().steerQueuedSend(queue()[0]!.id)
    await vi.advanceTimersByTimeAsync(100)
    const otherDevice = (method: string, params: object) => advance(actualRpc(conn, 'codex.send', {
      targetId: address.targetId, agent: address.agent, msg: { id: `other:${method}`, method, params: { threadId: address.threadId, ...params } },
    }))
    await otherDevice('turn/interrupt', { turnId: firstTurn })
    await otherDevice('turn/start', { input: [{ type: 'text', text: '另一端开启的慢速轮次' }] })
    expect(view()?.status).toBe('running')
    expect(view()?.activeTurnId).not.toBe(firstTurn)
    holdTake = undefined
    releaseTake?.()
    await expect(advance(steerAfterTake)).resolves.toBe(false)
    expect(state().notice).toBe('当前无法引导，消息继续排队')
    expect(queue()[0]?.text).toBe('取消这条')
    expect(view()?.items.some((item) => item.kind === 'user' && item.text === '取消这条')).toBe(false)
    state().removeQueuedSend(queue()[0]!.id)
    await vi.advanceTimersByTimeAsync(250)
    expect(queue()).toEqual([])

    for (const text of ['慢速离线代发', '再次断网后执行']) {
      await expect(advance(state().send(text))).resolves.toBe(true)
    }
    expect(queue().map(({ text, relayAccepted }) => [text, relayAccepted])).toEqual([
      ['慢速离线代发', true], ['再次断网后执行', true],
    ])
    const takeCount = count('mobile.queue.take')
    const putCount = count('mobile.queue.put')
    receiveProgress = false
    window.__qnPause?.()
    window.__qnNetworkLost?.()
    for (let elapsed = 0; sent.length === 1 && elapsed < 25_000; elapsed += 250) {
      await vi.advanceTimersByTimeAsync(250)
    }
    expect(state().eventsConnected).toBe(false)
    expect(sent).toEqual(['慢速第一轮', '慢速离线代发'])

    window.__qnNetworkAvailable?.()
    window.__qnResume?.()
    await vi.advanceTimersByTimeAsync(1500)
    expect(state().selectedThreadId).toBe(address.threadId)
    expect(state().eventsConnected).toBe(true)
    expect(queue().map(({ text }) => text)).toEqual(['再次断网后执行'])
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '慢速离线代发')).toHaveLength(1)
    expect(count('mobile.queue.status')).toBeGreaterThan(0)
    expect(count('mobile.queue.take')).toBe(takeCount)

    window.__qnNetworkLost?.()
    await vi.advanceTimersByTimeAsync(25_000)
    expect(state().eventsConnected).toBe(false)
    expect(finished.has('再次断网后执行')).toBe(true)
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(1500)
    expect(queue()).toEqual([])
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '再次断网后执行')).toHaveLength(1)
    expect(view()?.items.some((item) => item.kind === 'agent' && item.text.includes('收到：再次断网后执行'))).toBe(true)
    expect(sent).toEqual(['慢速第一轮', '慢速离线代发', '再次断网后执行'])
    expect(count('mobile.queue.take')).toBe(takeCount)
    expect(count('mobile.queue.put')).toBe(putCount)

    receiveProgress = true
    await expect(advance(state().send('慢速待中断'))).resolves.toBe(true)
    await advance(state().interrupt())
    expect(view()?.activity).toBe('interrupted')
    expect(queue()).toEqual([])

    const turnStarts = (text: string) => rpc.mock.calls.filter(([, method, params]) => {
      const msg = (params as { msg?: { method?: string; params?: { input?: { text?: string }[] } } })?.msg
      return method === 'codex.send' && msg?.method === 'turn/start' && msg.params?.input?.[0]?.text === text
    })
    await expect(advance(state().send('中断后直接发送慢速消息'), 450)).resolves.toBe(true)
    expect(turnStarts('中断后直接发送慢速消息')).toHaveLength(1)
    expect(view()?.activity).toBe('running')
    expect(queue()).toEqual([])

    await expect(advance(state().send('原先排队的消息'))).resolves.toBe(true)
    expect(queue()[0]?.relayAccepted).toBe(true)
    await advance(state().interrupt())
    expect(queue()[0]?.error).toContain('队列已暂停')
    await expect(advance(state().send('有暂停队列也直接发送'), 450)).resolves.toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(turnStarts('有暂停队列也直接发送')).toHaveLength(1)
    // 直接发送的一轮正常完成后，因中断暂停的队列自动恢复。
    await vi.advanceTimersByTimeAsync(1500)
    expect(turnStarts('原先排队的消息')).toHaveLength(1)
    expect(queue()).toEqual([])

    await vi.advanceTimersByTimeAsync(1000)
    await expect(advance(state().send('慢速待停止'))).resolves.toBe(true)
    const queuedText = '/project-check all'
    await expect(advance(state().send(queuedText))).resolves.toBe(true)
    await advance(state().interrupt())
    await expect(advance(state().send('中断后慢速新一轮'), 450)).resolves.toBe(true)
    const activeTurn = view()?.activeTurnId
    expect(activeTurn).toBeTruthy()
    expect(queue()[0]?.error).toContain('队列已暂停')
    await advance(state().retryQueuedSend(), 450)
    expect(view()?.activeTurnId).toBe(activeTurn)
    expect(queue()[0]?.error).toBeUndefined()
    expect(queue()[0]?.relayAccepted).toBe(true)
    expect(sent).not.toContain(queuedText)
    await vi.advanceTimersByTimeAsync(25_000)
    expect(sent.filter((text) => text === queuedText)).toHaveLength(1)
    expect(turnStarts(queuedText)).toHaveLength(0)
    expect(queue()).toEqual([])

    archived = true
    await expect(advance(state().send('归档后待发的消息'))).resolves.toBe(true)
    expect(queue()[0]).toMatchObject({ relayAccepted: true, error: archivedError.message })
    await advance(state().retryQueuedSend(), 450)
    expect(archived).toBe(true)
    expect(state().error).toBeNull()
    expect(queue()[0]).toMatchObject({ text: '归档后待发的消息', error: '对话已归档，请先恢复。' })

    rejectRestore = true
    await advance(state().retryQueuedSend(undefined, true), 450)
    expect(state().error).toBe('目标暂时无法恢复对话')
    expect(turnStarts('归档后待发的消息')).toHaveLength(0)
    expect(queue()).toHaveLength(1)

    rejectRestore = false
    await advance(state().retryQueuedSend(undefined, true), 600)
    expect(archived).toBe(false)
    expect(turnStarts('归档后待发的消息')).toHaveLength(1)
    expect(queue()).toEqual([])
  } finally {
    releaseTake?.()
    releaseAttach?.()
    releaseAgentSettings?.()
    unlisten()
    if (desktopStream) await advance(gateway.closeEvents(desktopStream))
    await advance(state().removeConnection(conn.id))
    useApp.setState({ backgroundConnectionEnabled: true })
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setGateway(null)
  }
})
