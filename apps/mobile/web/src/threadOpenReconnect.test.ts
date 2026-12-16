import { expect, it, vi } from 'vitest'
import { createGateway, setGateway, type Gateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { useApp } from './store'
import { releaseEventStream } from './store/desktopConnection'
import type { AgentKind } from './types'
import { AGENT_CAPABILITIES } from '@qn/codex-client'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
;(AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true

it('首次接入失败可重试，解锁后已有 Agent 的对话可在事件重连期间打开', async () => {
  const gateway = createGateway()
  const app = useApp.getState
  const conn = {
    id: 'thread-open-reconnect', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  let stream = 0
  let receive: Parameters<Gateway['onStream']>[0] | undefined
  let holdStream: Promise<void> | undefined
  vi.spyOn(gateway, 'openEvents').mockImplementation(async () => {
    await holdStream
    return String(++stream)
  })
  vi.spyOn(gateway, 'onStream').mockImplementation((listener) => {
    receive = listener
    return () => { if (receive === listener) receive = undefined }
  })
  vi.spyOn(gateway, 'closeEvents').mockResolvedValue(undefined)
  const actualRpc = gateway.rpc.bind(gateway)
  let attachCount = 0
  let holdOpen = false
  let rejectOpen: ((error: Error) => void) | undefined
  let delayFirstReply = false
  let releaseAttach: (() => void) | undefined
  let releaseHistory: (() => void) | undefined
  let delayRefresh = false
  const refreshReleases = new Map<string, () => void>()
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; threadId?: string; params?: { agent?: AgentKind }; msg?: { id: string; method: string } }
    if (delayRefresh && (method === 'targets.list' || method === 'mobile.agents')) {
      await new Promise<void>((resolve) => { refreshReleases.set(method, resolve) })
    }
    if (holdOpen && method === 'server.req' && request.method === 'codex.open') {
      return new Promise<never>((_, reject) => { rejectOpen = reject })
    }
    if (method === 'server.req' && request.method === 'codex.open' && request.params?.agent === 'pi') {
      return { lastSeq: 1 }
    }
    if (method === 'server.req' && request.method === 'codex.attach') {
      attachCount += 1
      if (delayFirstReply && attachCount === 1) {
        await new Promise<void>((resolve) => { releaseAttach = resolve })
        return { lastSeq: 1 }
      }
      return { lastSeq: 1, isolatedReplay: true, truncated: delayRefresh }
    }
    if (method === 'mobile.agents') return { ...await actualRpc<object>(...args), fastHistoryOpen: true }
    if (method === 'mobile.history.open') {
      return { thread: { id: request.threadId, cwd: '/project', turns: [] }, earlier: null, resumed: true }
    }
    if (delayRefresh && method === 'codex.send' && request.msg?.method === 'thread/read') {
      await new Promise<void>((resolve) => { releaseHistory = resolve })
    }
    if (method === 'codex.send' && request.msg?.method === 'thread/start') {
      receive?.({ stream: String(stream), event: { name: 'codex.recv', payload: {
        targetId: 'local', agent: 'codex', seq: null,
        msg: { id: request.msg.id, result: { thread: { id: 't-created', cwd: '/project', turns: [] } } },
      } } })
      return null
    }
    return actualRpc(...args)
  })
  const complete = (streamId: number, agent: AgentKind) => receive?.({
    stream: String(streamId),
    event: { name: 'mobile.replay.complete', payload: { targetId: 'local', agent, lastSeq: 1 } },
  })

  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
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

    const stalled = app().ensureOpen('local', 'codex')
    await vi.advanceTimersByTimeAsync(500)
    expect(attachCount).toBe(1)
    expect(app().sessions['codex:local']).toMatchObject({ opened: false, opening: true })

    // HTTP 已返回，事件流仍在线，但没有收到该 Agent 的回放结束事件。
    receive?.({ stream: String(stream), event: { name: 'ping' } })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(app().eventsConnected).toBe(true)
    expect(app().sessions['codex:local']).toMatchObject({ opened: false, opening: false, lastSeq: null, openErrorCode: 'timeout' })
    await expect(stalled).resolves.toBe(false)

    // 启动请求还卡在旧网络，默认网络丢失应立即释放等待，联网后可直接重试。
    holdOpen = true
    const pendingOpen = app().ensureOpen('local', 'codex')
    await vi.advanceTimersByTimeAsync(0)
    expect(rejectOpen).toBeTypeOf('function')
    window.__qnNetworkLost?.()
    expect(app().eventsConnected).toBe(false)
    await expect(pendingOpen).resolves.toBe(false)
    holdOpen = false
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(100)
    const retryAttach = app().ensureOpen('local', 'codex')
    await vi.advanceTimersByTimeAsync(500)
    expect(attachCount).toBe(2)
    complete(stream, 'codex')
    await expect(retryAttach).resolves.toBe(true)
    rejectOpen?.(Object.assign(new Error('旧网络的迟到错误'), { code: 'fingerprint' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(app().needsRepair[conn.id]).toBeUndefined()
    expect(app().sessions['codex:local']).toMatchObject({ opened: true, opening: false, lastSeq: 1 })
    const freshActivation = app().activate(conn.id)
    await vi.advanceTimersByTimeAsync(500)
    await freshActivation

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
      expect(app()).toMatchObject({ eventsConnected: false, openingThread: null, error: '正在恢复对话，连接后将自动打开' })
      await expect(first).resolves.toBe(false)
      await vi.advanceTimersByTimeAsync(1_500)
      expect(app().eventsConnected).toBe(true)

      await vi.advanceTimersByTimeAsync(1_000)
      expect(attachCount).toBe(2)
      complete(closedStream, agent)
      releaseAttach?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(app().openingThread).toMatchObject({ threadId })

      complete(stream, agent)
      await vi.advanceTimersByTimeAsync(500)
      expect(app()).toMatchObject({ page: 'chat', selectedThreadId: threadId, openingThread: null, error: null })
      app().goBack()
      const activation = app().activate(conn.id)
      await vi.advanceTimersByTimeAsync(500)
      await activation
    }

    delayFirstReply = false
    for (const [agent, id] of [['codex', 't-demo'], ['claude', 'c-demo']] as const) {
      const opening = app().openThread(id, agent, undefined, { targetId: 'local' })
      await vi.advanceTimersByTimeAsync(500)
      complete(stream, agent)
      await vi.advanceTimersByTimeAsync(500)
      await expect(opening).resolves.toBe(true)
    }

    delayRefresh = true
    const previousAttachCount = attachCount
    let resumeStream!: () => void
    holdStream = new Promise<void>((resolve) => { resumeStream = resolve })
    // 锁屏期间换网，解锁后必须换新事件流。
    window.__qnPause?.()
    window.__qnNetworkLost?.()
    window.__qnNetworkAvailable?.()
    window.__qnResume?.(30_000)
    expect(app().eventsConnected).toBe(false)

    const reopen = (threadId: string) => app().openThread(threadId, 'codex', undefined, { targetId: 'local' })
    const historyReads = () => rpc.mock.calls.filter(([, method]) => method === 'mobile.history.open').length
    const beforeReconnect = historyReads()
    const localQueueKey = JSON.stringify([conn.id, 'local', 'codex', 't-demo'])
    useApp.setState((state) => ({ queuedSends: { ...state.queuedSends, [localQueueKey]: [{
      id: 'local-queued', text: '手机本地待发', annotations: [], attachments: [], delegate: false, overrides: {}, error: '已暂停',
    }] } }))
    const beforeStream = reopen('t-demo')
    await vi.advanceTimersByTimeAsync(500)
    expect(historyReads()).toBe(beforeReconnect + 1)
    await expect(beforeStream).resolves.toBe(true)
    expect(app()).toMatchObject({ selectedThreadId: 't-demo', openingThread: null, eventsConnected: false })
    expect(app().queuedSends[localQueueKey]?.map((item) => item.id)).toEqual(['local-queued'])

    resumeStream()
    await vi.advanceTimersByTimeAsync(500)
    expect(app().eventsConnected).toBe(true)
    expect(new Set(refreshReleases.keys())).toEqual(new Set(['targets.list', 'mobile.agents']))
    expect(attachCount).toBe(previousAttachCount + 2)

    const switching = reopen('another-thread')
    await vi.advanceTimersByTimeAsync(500)
    expect(app()).toMatchObject({ selectedThreadId: 'another-thread', openingThread: null, error: null })
    await expect(switching).resolves.toBe(true)
    expect(historyReads()).toBe(beforeReconnect + 2)

    // 新建等 Codex 回放，但旧对话的历史补读可晚于新建完成。
    const creating = app().newThread('codex')
    await vi.advanceTimersByTimeAsync(500)
    expect(app().selectedThreadId).toBe('another-thread')
    complete(stream, 'codex')
    await vi.advanceTimersByTimeAsync(500)
    expect(releaseHistory).toBeTypeOf('function')
    expect(app()).toMatchObject({ selectedThreadId: 't-created', page: 'chat', error: null })
    expect(refreshReleases.size).toBe(2)
    await expect(creating).resolves.toBe(true)

    releaseHistory?.()
    complete(stream, 'claude')
    delayRefresh = false
    for (const release of refreshReleases.values()) release()
    refreshReleases.clear()
    await vi.advanceTimersByTimeAsync(500)
    expect(app().selectedThreadId).toBe('t-created')
  } finally {
    releaseHistory?.()
    releaseAttach?.()
    for (const release of refreshReleases.values()) release()
    releaseEventStream()
    setGateway(null)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
