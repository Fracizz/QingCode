import { expect, it, vi } from 'vitest'
import { MobileQueueRelay, type RelayRequest } from '../../../desktop/src/backend/mobile/queue'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { selectedQueuedSends, useApp } from './store'

const chats = [
  { agent: 'codex', threadId: 't-demo' },
  { agent: 'claude', threadId: 'c-demo' },
] as const

it('电脑代发的 Codex 和 Claude 队列先收回再排序，并按新顺序发送', async () => {
  const conn = {
    id: 'relay-sort', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
  }
  const device = 'phone'
  const gateway = createGateway()
  const actualRpc = gateway.rpc.bind(gateway)
  const state = useApp.getState
  const queue = () => selectedQueuedSends(state()) ?? []
  const sends: string[] = []
  const desktop = new MobileQueueRelay({
    notify: () => {},
    send: async ({ params }) => {
      sends.push((params.msg.params as { input: { text: string }[] }).input[0]!.text)
      return { result: { turn: { id: 'desktop-' + sends.length, status: 'completed' } } }
    },
  })
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    if (method === 'mobile.agents') {
      return { ...await actualRpc(...args) as object, claudeDefaultView: 'sdk', backgroundQueue: true, queueStatus: true,
        queueSession: desktop.sessionFor(device) } as never
    }
    if (method === 'mobile.queue.put') {
      const { session, id, request, running, activeTurnId, agent, threadId } = params as (typeof chats)[number] & {
        session: string; id: string; request: RelayRequest; running: boolean; activeTurnId: string
      }
      expect(desktop.put(device, { targetId: 'local', agent, threadId }, { id, request }, running, activeTurnId, session)).toBe(true)
      return { ok: true } as never
    }
    if (method === 'mobile.queue.take') return await desktop.takeSession(device, (params as { session: string }).session) as never
    if (method === 'mobile.queue.ack') {
      desktop.acknowledge(device, (params as { session: string }).session)
      return { ok: true } as never
    }
    const result = await actualRpc(...args)
    if (method === 'server.req' && (params as { method?: string }).method === 'codex.open') {
      return { ...result as object, capabilities: { chat: true } } as never
    }
    return result
  })
  const advance = async <T>(task: Promise<T>, ms = 150): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }

  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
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
    for (const { agent, threadId } of chats) {
      await expect(advance(state().openThread(threadId, agent))).resolves.toBe(true)
      // 首条由手机直发，让模拟目标进入运行中，之后的消息再交给电脑代发。
      const versioned = (enabled: boolean) => useApp.setState(({ agentSettings }) => ({
        agentSettings: { ...agentSettings!, queueStatus: enabled || undefined },
      }))
      versioned(false)
      await expect(advance(state().send('慢慢处理'), 30)).resolves.toBe(true)
      versioned(true)
      const activeTurnId = state().sessions[`${agent}:local`]?.state.threads[threadId]?.activeTurnId
      expect(activeTurnId, agent).toBeTruthy()
      for (const text of ['第一条', '第二条']) await expect(advance(state().send(text), 30)).resolves.toBe(true)
      const [first, second] = queue()
      expect([first!.relayAccepted, second!.relayAccepted]).toEqual([true, true])

      await expect(advance(state().moveQueuedSend(second!.id, first!.id, 'before'), 200)).resolves.toBe(true)
      expect(queue().map((item) => [item.text, item.relayAccepted])).toEqual([['第二条', true], ['第一条', true]])
      desktop.onNotification('local', agent, { method: 'turn/completed', params: {
        threadId, turn: { id: activeTurnId, status: 'completed' },
      } })
      await vi.advanceTimersByTimeAsync(100)
      expect(sends.splice(0)).toEqual(['第二条', '第一条'])
    }
  } finally {
    await advance(state().removeConnection(conn.id))
    vi.unstubAllGlobals()
    vi.useRealTimers()
    setGateway(null)
  }
})
