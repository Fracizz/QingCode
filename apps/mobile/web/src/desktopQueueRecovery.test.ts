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
    if (method === 'mobile.agents') {
      return { ...await actualRpc(...args) as object, backgroundQueue: true, queueStatus: true,
        queueSession: desktop.sessionFor(device) } as never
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
      return (session ? await desktop.takeSession(device, session) : { queues: await desktop.take(device) }) as never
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
    await expect(advance(state().send('引导当前轮'))).resolves.toBe(true)
    expect(queue()[0]?.relayAccepted).toBe(true)
    await expect(advance(state().steerQueuedSend(queue()[0]!.id))).resolves.toBe(true)
    expect(view()?.activeTurnId).toBe(firstTurn)
    expect(queue()).toEqual([])

    await expect(advance(state().send('取消这条'))).resolves.toBe(true)
    expect(queue()[0]?.relayAccepted).toBe(true)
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
    expect(sent).not.toContain('原先排队的消息')
    expect(queue()).toMatchObject([{ text: '原先排队的消息', error: expect.stringContaining('队列已暂停') }])
    await advance(state().retryQueuedSend(), 450)
    expect(turnStarts('原先排队的消息')).toHaveLength(1)
    expect(queue()).toEqual([])

    await vi.advanceTimersByTimeAsync(1000)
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
    unlisten()
    if (desktopStream) await advance(gateway.closeEvents(desktopStream))
    await advance(state().removeConnection(conn.id))
    useApp.setState({ backgroundConnectionEnabled: true })
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setGateway(null)
  }
})
