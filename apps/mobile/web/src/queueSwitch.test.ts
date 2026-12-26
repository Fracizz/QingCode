import { expect, it, vi } from 'vitest'
import { MobileQueueRelay, parseRelayPut } from '../../../desktop/src/backend/mobile/queue'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { useApp } from './store'
import { sendKey } from './store/chatState'

const hub = `${'a'.repeat(32)}.203.0.113.10.qnhub.invalid`
const paired = {
  id: 'paired', name: 'A', host: '192.168.1.2', port: 38500, linkedNode: 'a'.repeat(32),
  fp: MOCK_FP, token: 'mock-token', desktopName: 'A', createdAt: 0,
}
const node = {
  ...paired, id: 'node-' + paired.linkedNode, linkedNode: undefined, accountNode: paired.linkedNode,
  host: hub, port: 16003,
}
const address = { targetId: 'local', agent: 'codex', threadId: 't-demo' } as const
const key = sendKey({ desktopId: paired.id, ...address })
const app = useApp.getState
const queue = () => app().queuedSends[key] ?? []
const advance = async <T>(task: Promise<T>, ms = 300): Promise<T> => {
  await vi.advanceTimersByTimeAsync(ms)
  return task
}

it('配对线路改走 Hub、修改地址和切换账户节点时，原队列继续代发，切回只核对回执', async () => {
  vi.useFakeTimers()
  const gateway = createGateway()
  setGateway(gateway)
  const actual = gateway.rpc.bind(gateway)
  const sent: string[] = []
  const relay = new MobileQueueRelay({
    notify: () => {},
    send: async ({ params }) => {
      sent.push((params.msg.params as { clientUserMessageId: string }).clientUserMessageId)
      return { result: { turn: { id: 'turn-' + sent.length, status: 'completed' } } }
    },
  })
  let holdPut: Promise<void> | undefined
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [conn, method, params] = args
    if (conn.id !== paired.id) return actual(...args)
    const session = relay.sessionFor('phone')
    if (method === 'mobile.agents') return {
      ...await actual(...args) as object, backgroundQueue: true, queueStatus: true, queueSession: session,
    } as never
    if (method === 'mobile.queue.put') {
      const put = parseRelayPut(params)!
      relay.put('phone', put.address, put.item, put.running, put.activeTurnId, (params as { session: string }).session)
      await holdPut
      return { ok: true } as never
    }
    if (method === 'mobile.queue.status') return { queues: relay.status('phone', session) } as never
    return actual(...args)
  })
  try {
    await advance(Promise.all([
      gateway.storageSet('connections', serializeConnections([paired, node])),
      gateway.storageSet('active', paired.id),
    ]))
    app().init()
    await vi.advanceTimersByTimeAsync(400)
    await advance(app().selectTarget('local'))
    await advance(app().selectProject('p-local'))
    await expect(advance(app().openThread(address.threadId, address.agent))).resolves.toBe(true)
    app().handleGatewayEvent({ name: 'codex.recv', payload: { ...address, seq: 10, msg: {
      method: 'turn/started', params: { threadId: address.threadId, turn: { id: 'busy', status: 'inProgress', items: [] } },
    } } })
    for (const text of ['排队一', '排队二']) await expect(advance(app().send(text))).resolves.toBe(true)
    const ids = queue().map((item) => item.id)
    expect(ids).toHaveLength(2)
    const checkPending = () => {
      expect(queue().map(({ id, relayAccepted, error }) => [id, relayAccepted, error])).toEqual(ids.map((id) => [id, true, undefined]))
    }
    checkPending()
    await advance(app().routeViaHub(paired.id, hub, 16003))
    checkPending()
    app().openEditForm(paired.id)
    app().updateDraft('port', '16004')
    await advance(app().saveEdit())
    checkPending()
    await advance(app().activate(node.id, 'workspace', { restore: false, temporary: true }))
    expect(app().activeId).toBe(node.id)
    checkPending()
    expect(sent).toEqual([])
    relay.onNotification('local', 'codex', { method: 'turn/completed', params: {
      threadId: address.threadId, turn: { id: 'busy', status: 'completed' },
    } })
    await vi.advanceTimersByTimeAsync(100)
    expect(sent).toEqual(ids)
    await advance(app().activate(paired.id, 'workspace', { restore: false }))
    expect(queue()).toEqual([])
    expect(rpc.mock.calls.filter(([, method]) => method === 'mobile.queue.put').map(([conn]) => conn.id)).toEqual([paired.id, paired.id])
    // 交接回包慢时，切回工作台的核对可能先于它完成。迟到回包释放交接锁后还要继续处理队尾。
    await advance(app().selectTarget('local'))
    await advance(app().selectProject('p-local'))
    await expect(advance(app().openThread(address.threadId, address.agent))).resolves.toBe(true)
    await advance(actual(paired, 'codex.send', { targetId: 'local', agent: 'codex', msg: {
      id: 'other', method: 'turn/start', params: { threadId: address.threadId, input: [{ type: 'text', text: '慢速回复' }] },
    } }))
    const nextTurn = app().sessions['codex:local']?.state.threads[address.threadId]?.activeTurnId
    expect(nextTurn).toBeTruthy()
    relay.onNotification('local', 'codex', { method: 'turn/started', params: {
      threadId: address.threadId, turn: { id: nextTurn, status: 'inProgress' },
    } })
    let release!: () => void
    holdPut = new Promise<void>((resolve) => { release = resolve })
    for (const text of ['迟到的回包', '接着排队']) await expect(advance(app().send(text))).resolves.toBe(true)
    const nextIds = queue().map((item) => item.id)
    expect(nextIds).toHaveLength(2)
    await advance(app().activate(node.id, 'workspace', { restore: false }))
    await advance(app().activate(paired.id, 'workspace', { restore: false }))
    release()
    await vi.advanceTimersByTimeAsync(500)
    expect(queue().map((item) => item.relayAccepted)).toEqual([true, true])
    relay.onNotification('local', 'codex', { method: 'turn/completed', params: {
      threadId: address.threadId, turn: { id: nextTurn, status: 'completed' },
    } })
    await vi.advanceTimersByTimeAsync(100)
    expect(sent).toEqual([...ids, ...nextIds])
    expect(rpc.mock.calls.some(([conn, method]) => conn.id === node.id && method === 'mobile.queue.put')).toBe(false)
  } finally {
    await advance(app().removeConnection(paired.id))
    await advance(app().removeConnection(node.id))
    vi.useRealTimers()
    setGateway(null)
  }
})
