import { expect, it, vi } from 'vitest'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
vi.mock('@qn/codex-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qn/codex-client')>()
  ;(actual.AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true
  return actual
})

it.each(['codex', 'claude', 'pi'] as const)('解锁后恢复 %s 对话，保留缓存并重试临时失败的历史读取', async (agent) => {
  vi.resetModules()
  const [{ createGateway, setGateway }, { useApp }] = await Promise.all([import('./client'), import('./store')])
  const gateway = createGateway()
  const conn = {
    id: 'chat-resume', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const state = useApp.getState
  const key = `${agent}:local`
  const session = () => state().sessions[key]
  const view = () => session()?.state.threads['t-demo']
  const actualRpc = gateway.rpc.bind(gateway)
  let targetOffline = false
  let historyReads = 0
  let historyTimeouts = 0
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; msg?: { method: string; params?: { threadId?: string } } }
    if (method === 'server.req' && request.method === 'codex.open') {
      if (targetOffline) throw Object.assign(new Error('目标未连接'), { code: 'not_connected' })
      if (agent === 'pi') return { lastSeq: 0 }
    }
    if (method === 'target.connect') targetOffline = false
    if (method === 'codex.send' && request.msg?.method === 'thread/read' && request.msg.params?.threadId === 't-demo') {
      historyReads++
      if (historyTimeouts > 0) {
        historyTimeouts--
        throw Object.assign(new Error('读取历史超时'), { code: 'timeout' })
      }
    }
    return actualRpc(...args)
  })
  const advance = async <T>(task: Promise<T>, ms = 200): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }

  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  setGateway(gateway)
  try {
    await advance(Promise.all([
      gateway.storageSet('connections', serializeConnections([conn])),
      gateway.storageSet('active', conn.id),
    ]))
    state().init()
    await vi.advanceTimersByTimeAsync(500)
    await expect(advance(state().openThread('t-demo', agent, undefined, { targetId: 'local' }))).resolves.toBe(true)
    const cachedItems = view()?.items
    expect(cachedItems).toHaveLength(2)
    state().setDraftText('继续刚才的话题')

    window.__qnPause?.()
    targetOffline = true
    state().handleGatewayEvent({ name: 'target.state', payload: { id: 'local', state: 'idle' } })
    expect(session()?.opened).toBe(false)
    historyTimeouts = 1
    window.__qnResume?.(30_000)
    await vi.advanceTimersByTimeAsync(700)
    expect(rpc.mock.calls.filter(([, method]) => method === 'target.connect')).toHaveLength(1)
    expect(historyReads).toBe(1)
    expect(session()).toMatchObject({ opened: true, linkInterrupted: true })
    expect(state()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo', draftText: '继续刚才的话题' })
    expect(view()?.items).toEqual(cachedItems)

    await vi.advanceTimersByTimeAsync(1000)
    expect(historyReads).toBe(2)
    expect(session()).toMatchObject({ opened: true, linkInterrupted: false })
    expect(view()?.items).toEqual(cachedItems)

    // 即使游标回放完整，当前只有状态占位的对话也需要补齐历史。
    useApp.setState((current) => {
      const currentSession = current.sessions[key]!
      const threads = currentSession.state.threads
      return { sessions: { ...current.sessions, [key]: {
        ...currentSession, state: { threads: { ...threads, 't-demo': { ...threads['t-demo']!, items: [], turns: [] } } },
      } } }
    })
    window.__qnResume?.(5_000)
    await vi.advanceTimersByTimeAsync(300)
    expect(historyReads).toBe(3)
    expect(view()?.items).toEqual(cachedItems)

    window.__qnPause?.()
    state().handleGatewayEvent({ name: 'server.evt', payload: { targetId: 'local', name: 'codex.exited', payload: { agent } } })
    expect(session()?.opened).toBe(false)
    window.__qnResume?.(5_000)
    await vi.advanceTimersByTimeAsync(300)
    expect(historyReads).toBe(4)
    expect(session()).toMatchObject({ opened: true, linkInterrupted: false, openError: null })
    expect(view()?.items).toEqual(cachedItems)
    await expect(advance(state().send(state().draftText))).resolves.toBe(true)
    expect(view()?.items.filter((item) => item.kind === 'user' && item.text === '继续刚才的话题')).toHaveLength(1)
    expect(state().draftText).toBe('')

    await vi.advanceTimersByTimeAsync(1500)
    expect(view()?.status).toBe('idle')
    expect(state().queuedSends).toEqual({})
    window.__qnNetworkLost?.()
    expect(state().eventsConnected).toBe(false)
    const desktopMessages = ['电脑离线期间第一轮', '电脑离线期间第二轮', '电脑离线期间第三轮']
    for (const [index, text] of desktopMessages.entries()) {
      await advance(actualRpc(conn, 'codex.send', { targetId: 'local', agent, msg: {
        id: `desktop-${index}`, method: 'turn/start', params: { threadId: 't-demo', input: [{ type: 'text', text }] },
      } }), 1500)
    }
    const desktopUsers = () => view()?.items.flatMap((item) => item.kind === 'user' && desktopMessages.includes(item.text) ? [item.text] : [])
    expect(desktopUsers()).toEqual([])
    const readsBeforeReconnect = historyReads
    historyTimeouts = 1
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(historyReads).toBe(readsBeforeReconnect + 1)
    expect(desktopUsers()).toEqual([])
    await vi.advanceTimersByTimeAsync(1700)
    expect(historyReads).toBe(readsBeforeReconnect + 2)
    expect(state()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo', eventsConnected: true })
    expect(desktopUsers()).toEqual(desktopMessages)
    for (const text of desktopMessages) {
      expect(view()?.items.filter((item) => item.kind === 'agent' && item.text.startsWith(`收到：${text}`))).toHaveLength(1)
    }

    // 电脑上强制重启时说明中断原因，进程自行退出时沿用原提示。
    for (const [restarting, reason] of [[true, '的运行任务因强制重启已中断'], [false, '进程已退出']] as const) {
      useApp.setState((current) => {
        const currentSession = current.sessions[key]!
        const { threads } = currentSession.state
        return { sessions: { ...current.sessions, [key]: {
          ...currentSession, state: { threads: { ...threads, 't-demo': { ...threads['t-demo']!, status: 'running' } } },
        } } }
      })
      state().handleGatewayEvent({ name: 'server.evt', payload: {
        targetId: 'local', name: 'codex.exited', payload: { agent, ...(restarting ? { restarting } : {}) },
      } })
      expect(view()).toMatchObject({ status: 'error', error: expect.stringContaining(reason) })
    }
  } finally {
    await advance(state().removeConnection(conn.id))
    setGateway(null)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
