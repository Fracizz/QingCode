import { expect, it, vi } from 'vitest'
import { createGateway, setGateway, type Gateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { useApp } from './store'
import { releaseEventStream } from './store/desktopConnection'
import type { AgentKind } from './types'

it('首次接入回放被断开后结束打开，重连可从同一目标和 Agent 重试', async () => {
  const gateway = createGateway()
  const app = useApp.getState
  const conn = {
    id: 'thread-open-reconnect', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  let stream = 0
  let receive: Parameters<Gateway['onStream']>[0] | undefined
  vi.spyOn(gateway, 'openEvents').mockImplementation(async () => String(++stream))
  vi.spyOn(gateway, 'onStream').mockImplementation((listener) => {
    receive = listener
    return () => { if (receive === listener) receive = undefined }
  })
  vi.spyOn(gateway, 'closeEvents').mockResolvedValue(undefined)
  const actualRpc = gateway.rpc.bind(gateway)
  let attachCount = 0
  let delayFirstReply = false
  let releaseAttach: (() => void) | undefined
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; threadId?: string; params?: { agent?: AgentKind } }
    if (method === 'server.req' && request.method === 'codex.open' && request.params?.agent === 'pi') {
      return { lastSeq: 1 }
    }
    if (method === 'server.req' && request.method === 'codex.attach') {
      attachCount += 1
      if (delayFirstReply && attachCount === 1) {
        await new Promise<void>((resolve) => { releaseAttach = resolve })
        return { lastSeq: 1 }
      }
      return { lastSeq: 1, isolatedReplay: true }
    }
    if (method === 'mobile.agents') return { ...await actualRpc<object>(...args), fastHistoryOpen: true }
    if (method === 'mobile.history.open') {
      return { thread: { id: request.threadId, cwd: '/project', turns: [] }, earlier: null, resumed: true }
    }
    return actualRpc(...args)
  })
  const complete = (streamId: number, agent: AgentKind) => receive?.({
    stream: String(streamId),
    event: { name: 'mobile.replay.complete', payload: { targetId: 'local', agent, lastSeq: 1 } },
  })

  vi.useFakeTimers()
  setGateway(gateway)
  try {
    const saved = Promise.all([
      gateway.storageSet('connections', serializeConnections([conn])),
      gateway.storageSet('active', conn.id),
    ])
    await vi.advanceTimersByTimeAsync(150)
    await saved
    app().init()
    await vi.advanceTimersByTimeAsync(500)

    for (const [agent, threadId, replyPending] of [
      ['codex', 't-demo', false],
      ['claude', 'c-demo', true],
      ['pi', 'p-demo', false],
    ] as const) {
      attachCount = 0
      delayFirstReply = replyPending
      const open = () => app().openThread(threadId, agent, undefined, { targetId: 'local' })
      const closedStream = stream
      const first = open()
      await vi.advanceTimersByTimeAsync(500)
      expect(attachCount).toBe(1)
      expect(app().sessions[`${agent}:local`]).toMatchObject({ opened: false, opening: true })

      receive?.({ stream: String(closedStream), closed: true, error: null })
      await vi.advanceTimersByTimeAsync(0)
      expect(app()).toMatchObject({ eventsConnected: false, openingThread: null, error: '事件连接已断开' })
      await expect(first).resolves.toBe(false)
      await vi.advanceTimersByTimeAsync(1_500)
      expect(app().eventsConnected).toBe(true)

      const retry = open()
      await vi.advanceTimersByTimeAsync(500)
      expect(attachCount).toBe(2)
      complete(closedStream, agent)
      releaseAttach?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(app().openingThread).toMatchObject({ threadId })

      complete(stream, agent)
      await vi.advanceTimersByTimeAsync(500)
      expect(app()).toMatchObject({ page: 'chat', selectedThreadId: threadId, openingThread: null, error: null })
      await expect(retry).resolves.toBe(true)
      const activation = app().activate(conn.id)
      await vi.advanceTimersByTimeAsync(500)
      await activation
    }
  } finally {
    releaseAttach?.()
    releaseEventStream()
    setGateway(null)
    vi.useRealTimers()
  }
})
