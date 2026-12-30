import { expect, it, vi } from 'vitest'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
vi.mock('@qn/codex-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qn/codex-client')>()
  ;(actual.AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true
  return actual
})

const conn = {
  id: 'reconnect-recovery', name: '测试电脑', host: '192.168.1.2', port: 38500,
  fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
}

async function setup() {
  vi.resetModules()
  const [{ createGateway, setGateway }, { useApp }] = await Promise.all([import('./client'), import('./store')])
  const gateway = createGateway()
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  setGateway(gateway)
  const saved = Promise.all([
    gateway.storageSet('connections', serializeConnections([conn])),
    gateway.storageSet('active', conn.id),
  ])
  await vi.advanceTimersByTimeAsync(200)
  await saved
  useApp.getState().init()
  await vi.advanceTimersByTimeAsync(500)
  const teardown = async () => {
    const removing = useApp.getState().removeConnection(conn.id)
    await vi.advanceTimersByTimeAsync(500)
    await removing
    setGateway(null)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
  return { gateway, useApp, teardown }
}

it('打开对话时电脑连接迟迟未恢复会提示，事件流恢复后自动打开', async () => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualOpen = gateway.openEvents.bind(gateway)
  const openEvents = vi.spyOn(gateway, 'openEvents')
  try {
    expect(state().eventsConnected).toBe(true)
    openEvents.mockRejectedValue(Object.assign(new Error('电脑当前不可达'), { code: 'network' }))
    window.__qnNetworkLost?.()
    expect(state().eventsConnected).toBe(false)

    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(15_500)
    await expect(opening).resolves.toBe(false)
    expect(state()).toMatchObject({ page: 'workspace', error: '电脑连接尚未恢复，连上后会自动打开这条对话' })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(openEvents).not.toHaveBeenCalled()

    openEvents.mockImplementation(actualOpen)
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(state()).toMatchObject({ eventsConnected: true, page: 'chat', selectedThreadId: 't-demo', error: null })
  } finally {
    await teardown()
  }
})

it.each(['codex.open', 'thread/resume'])('打开对话时 %s 遇到事件流断开，重连后自动补齐', async (interruptedMethod) => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  let interrupted = false
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; msg?: { method?: string } } | undefined
    const agentMethod = method === 'server.req' ? request?.method : method === 'codex.send' ? request?.msg?.method : undefined
    if (!interrupted && agentMethod === interruptedMethod) {
      interrupted = true
      return new Promise<never>(() => {})
    }
    return actualRpc(...args)
  })
  try {
    const opening = state().openThread('c-demo', 'claude', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    expect(interrupted).toBe(true)
    window.__qnNetworkLost?.()
    await vi.advanceTimersByTimeAsync(0)
    await expect(opening).resolves.toBe(false)
    expect(state()).toMatchObject({ eventsConnected: false, error: '正在恢复对话，连接后将自动打开' })

    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(state()).toMatchObject({ eventsConnected: true, page: 'chat', selectedThreadId: 'c-demo', error: null })
    expect(state().sessions['claude:local']?.state.threads['c-demo']?.items.length).toBeGreaterThan(0)
  } finally {
    rpc.mockRestore()
    await teardown()
  }
})

it('手动刷新读取最新路由、跳过退避，并接回正在看的对话', async () => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const openEvents = vi.spyOn(gateway, 'openEvents')
  let network = { available: false, revision: 1 }
  Object.assign(window, { QnNative: { networkState: () => JSON.stringify(network) } })
  try {
    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    state().setDraftText('断线前的草稿')
    window.__qnNetworkLost?.(1)

    await expect(state().retryRecovery(false)).resolves.toBe(false)
    expect(openEvents).not.toHaveBeenCalled()
    expect(state().eventsError).toBe('手机网络已断开，联网后将自动重连。')

    // 系统已恢复网络，WebView 漏收了恢复通知。第一次手动拨号时电脑仍不可达。
    network = { available: true, revision: 2 }
    openEvents.mockRejectedValueOnce(new Error('电脑暂时不可达'))
    await expect(state().retryRecovery(false)).resolves.toBe(false)
    expect(state().eventsError).toBe('暂时无法连接电脑，正在自动重试。')

    const first = state().retryRecovery(false)
    const second = state().retryRecovery(true)
    expect(openEvents).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(500)
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(state()).toMatchObject({ page: 'chat', eventsConnected: true, eventsError: null,
      selectedThreadId: 't-demo', draftText: '断线前的草稿' })
    expect(state().sessions['codex:local']).toMatchObject({ opened: true, linkInterrupted: false })
    await vi.advanceTimersByTimeAsync(1000)
    expect(openEvents).toHaveBeenCalledTimes(2)

    // 换网时漏收两条通知，手动刷新应换掉仍显示已连接的旧流。
    network = { available: true, revision: 3 }
    const switched = state().retryRecovery(false)
    expect(openEvents).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(500)
    await expect(switched).resolves.toBe(true)
  } finally {
    await teardown()
  }
})

it('锁屏后对话接入超时，手动重试可替换弱网下未完成的拨号并补读原对话', async () => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  let attachTimeouts = 0
  const reads = vi.fn()
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; msg?: { method?: string; params?: { threadId?: string } } }
    if (method === 'server.req' && request.method === 'codex.attach' && attachTimeouts > 0) {
      attachTimeouts--
      // Android 原生桥使用 network 上报 HTTPS 读取超时。
      throw Object.assign(new Error('连接或读取超时，请检查电脑是否在线以及地址/端口是否正确'), { code: 'network' })
    }
    if (method === 'codex.send' && request.msg?.method === 'thread/read') reads(request.msg.params?.threadId)
    return actualRpc(...args)
  })
  const openEvents = vi.spyOn(gateway, 'openEvents')
  try {
    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    state().setDraftText('锁屏前未发送')
    attachTimeouts = 2
    window.__qnPause?.()
    window.__qnResume?.(30_000)
    await vi.advanceTimersByTimeAsync(500)
    expect(state().sessions['codex:local']).toMatchObject({ linkInterrupted: true, recoveryError: undefined })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(state().sessions['codex:local']).toMatchObject({ linkInterrupted: true, recoveryError: '暂时无法接回对话' })
    reads.mockClear()

    openEvents.mockImplementationOnce(() => new Promise(() => {}))
    const stalled = state().retryRecovery()
    await vi.advanceTimersByTimeAsync(12_000)
    const retried = state().retryRecovery()
    await vi.advanceTimersByTimeAsync(500)
    await expect(retried).resolves.toBe(true)
    await stalled
    expect(openEvents.mock.calls.some(([, signal]) => signal?.aborted)).toBe(true)
    expect(reads).toHaveBeenCalledWith('t-demo')
    expect(state().sessions['codex:local']).toMatchObject({ opened: true, linkInterrupted: false, recoveryError: undefined })
    expect(state()).toMatchObject({ eventsConnected: true, selectedThreadId: 't-demo', draftText: '锁屏前未发送' })
  } finally {
    await teardown()
  }
})

it.each([
  { frames: '持续抵达', recovered: true },
  { frames: '中途停住', recovered: false },
])('慢网下接入请求先超时，回放 $frames 时按事件流判断', async ({ recovered }) => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  let slow = false
  let attaches = 0
  const reads = vi.fn()
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; msg?: { method?: string; params?: { threadId?: string } } }
    if (slow && method === 'server.req' && request.method === 'codex.attach') {
      attaches++
      return new Promise((_, reject) => setTimeout(() =>
        reject(Object.assign(new Error('连接或读取超时'), { code: 'network' })), 30_000))
    }
    if (method === 'codex.send' && request.msg?.method === 'thread/read') reads(request.msg.params?.threadId)
    return actualRpc(...args)
  })
  try {
    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    const base = { targetId: 'local', agent: 'codex' }
    const cursor = state().sessions['codex:local']!.transport.getLastSeq() ?? 0
    slow = true
    window.__qnNetworkLost?.()
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(attaches).toBe(1)
    reads.mockClear()
    const frames = recovered ? 8 : 1
    for (let index = 1; index <= frames; index++) {
      await vi.advanceTimersByTimeAsync(5_000)
      state().handleGatewayEvent({ name: 'codex.recv', payload: { ...base, replay: true, seq: cursor + index,
        msg: { method: 'thread/name/updated', params: { threadId: 't-demo' } } } })
    }
    if (recovered) {
      expect(state().sessions['codex:local']).toMatchObject({ recoveryError: undefined })
      state().handleGatewayEvent({ name: 'mobile.replay.complete', payload: {
        ...base, lastSeq: cursor + frames, truncated: true, accessModes: true, pendingInteractionIds: [],
      } })
      await vi.advanceTimersByTimeAsync(500)
      expect(attaches).toBe(1)
      expect(reads).toHaveBeenCalledWith('t-demo')
      expect(state().sessions['codex:local']).toMatchObject({ opened: true, linkInterrupted: false, recoveryError: undefined })
    } else {
      await vi.advanceTimersByTimeAsync(27_000)
      expect(attaches).toBe(2)
    }
  } finally {
    await teardown()
  }
})

it('没有事件游标时从 Agent 当前游标接入，并补读原对话', async () => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  const cursors: number[] = []
  let recovering = false
  const read = vi.fn()
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; params?: { sinceSeq: number }; msg?: { method: string; params: { threadId: string } } }
    if (recovering && method === 'server.req' && request.method === 'codex.open') return { lastSeq: 12_000 }
    if (recovering && method === 'server.req' && request.method === 'codex.attach') {
      cursors.push(request.params!.sinceSeq)
      return { lastSeq: 12_000 }
    }
    if (recovering && method === 'codex.send' && request.msg?.method === 'thread/read') read(request.msg.params.threadId)
    return actualRpc(...args)
  })
  try {
    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    const session = state().sessions['codex:local']!
    session.transport.resetSequence()
    useApp.setState({ sessions: { ...state().sessions, [session.key]: { ...session, opened: false, lastSeq: null } } })
    state().setDraftText('重连时保留草稿')
    recovering = true
    window.__qnNetworkLost?.()
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(cursors).toEqual([12_000])
    expect(read).toHaveBeenCalledWith('t-demo')
    expect(session.transport.getLastSeq()).toBe(12_000)
    expect(state().sessions[session.key]).toMatchObject({ opened: true, linkInterrupted: false, recoveryError: undefined })
    expect(state()).toMatchObject({ eventsConnected: true, selectedThreadId: 't-demo', draftText: '重连时保留草稿' })
  } finally {
    await teardown()
  }
})

it.each([
  { route: 'direct', expectedReads: ['http'] },
  { route: 'timeout', expectedReads: ['http', 'event'] },
  { route: 'forbidden', expectedReads: ['http', 'event'] },
  { route: 'legacy', expectedReads: ['event'] },
])('事件流重连后补齐历史（$route）', async ({ route, expectedReads }) => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  const reads: string[] = []
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { msg?: { method: string } } | undefined
    if (method === 'mobile.agents' && route !== 'legacy') {
      return { ...await actualRpc<object>(...args), fastHistoryRead: true }
    }
    if (method === 'mobile.history.read') {
      reads.push('http')
      if (route === 'timeout') throw Object.assign(new Error('HTTP 读取超时'), { code: 'timeout' })
      if (route === 'forbidden') throw Object.assign(new Error('旧网关不支持只读历史'), { code: 'forbidden' })
      return {
        thread: { id: 't-demo', status: { type: 'idle' }, turns: [
          { id: 'new-turn', status: 'completed', items: [{ id: 'new-reply', type: 'agentMessage', text: '电脑的新回复' }] },
        ] },
        earlier: null, resumed: false,
      }
    }
    if (method === 'codex.send' && request?.msg?.method === 'thread/read') reads.push('event')
    return actualRpc(...args)
  })
  try {
    const settings = state().loadAgentSettings('invalidate')
    await vi.advanceTimersByTimeAsync(500)
    await settings
    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    state().setDraftText('重连前的草稿')
    useApp.setState((snap) => ({
      sessions: { ...snap.sessions, 'codex:local': { ...snap.sessions['codex:local']!, linkInterrupted: true } },
    }))
    reads.length = 0

    window.__qnNetworkLost?.()
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(1_000)

    expect(reads).toEqual(expectedReads)
    const session = state().sessions['codex:local']
    const ids = session?.state.threads['t-demo']?.items.map((item) => item.id)
    if (route === 'direct') expect(ids).toContain('new-reply')
    expect(session).toMatchObject({ opened: true, linkInterrupted: false, recoveryError: undefined })
    expect(state()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo', draftText: '重连前的草稿' })
  } finally {
    rpc.mockRestore()
    await teardown()
  }
})

it('正在看的对话恢复遇到非网络错误时按退避继续接回', async () => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  let failAttach = 0
  let attaches = 0
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    if (method === 'server.req' && (params as { method?: string }).method === 'codex.attach') {
      attaches++
      if (failAttach > 0) {
        failAttach--
        throw Object.assign(new Error('目标服务内部错误'), { code: 'internal' })
      }
    }
    return actualRpc(...args)
  })
  try {
    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    expect(state().sessions['codex:local']).toMatchObject({ opened: true })

    failAttach = 2
    const before = attaches
    window.__qnNetworkLost?.()
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(attaches).toBe(before + 1)
    expect(state().sessions['codex:local']).toMatchObject({
      opened: true, linkInterrupted: true, recoveryError: '目标服务内部错误',
    })

    await vi.advanceTimersByTimeAsync(5_000)
    expect(attaches).toBe(before + 3)
    expect(state().sessions['codex:local']).toMatchObject({ opened: true, linkInterrupted: false, openError: null })
    expect(state().sessions['codex:local']?.recoveryError).toBeUndefined()
    expect(state()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo' })
  } finally {
    await teardown()
  }
})

it('重新打开已同步的当前对话时复用历史，即使同一 Agent 的其他对话仍在补读', async () => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  const historyRequests: string[] = []
  let finishOtherRead: (() => void) | undefined
  let holdBackground = false
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const msg = (params as { msg?: { method: string; params?: { threadId?: string } } })?.msg
    if (method === 'codex.send' && msg && ['thread/read', 'thread/resume'].includes(msg.method)) {
      const threadId = msg.params?.threadId
      if (threadId) historyRequests.push(threadId)
      if (holdBackground && threadId === 'background-thread') {
        await new Promise<void>((resolve) => { finishOtherRead = resolve })
      }
    }
    return actualRpc(...args)
  })
  try {
    const open = () => state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    const opening = open()
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    state().setDraftText('保留在当前对话')
    const session = state().sessions['codex:local']!
    session.queueHistoryPending.add('background-thread')
    useApp.setState({ sessions: { ...state().sessions, 'codex:local': { ...session, linkInterrupted: true } } })
    holdBackground = true
    window.__qnNetworkLost?.()
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(500)
    expect(finishOtherRead).toBeTypeOf('function')
    expect(session.loadedThreads.has('t-demo')).toBe(true)
    expect(state().sessions['codex:local']?.linkInterrupted).toBe(false)

    historyRequests.length = 0
    const reopened = open()
    await vi.advanceTimersByTimeAsync(500)
    await expect(reopened).resolves.toBe(true)
    expect(historyRequests).toEqual([])
    expect(state()).toMatchObject({ selectedThreadId: 't-demo', cachedConversation: null, draftText: '保留在当前对话' })
  } finally {
    finishOtherRead?.()
    rpc.mockRestore()
    await teardown()
  }
})

it.each([
  { agent: 'codex', targetReconnected: false, cancelled: false },
  { agent: 'claude', targetReconnected: true, cancelled: false },
  { agent: 'pi', targetReconnected: false, cancelled: false },
  { agent: 'codex', targetReconnected: false, cancelled: true },
] as const)('解锁后首次回放失败时新建 $agent（目标重连 $targetReconnected，取消 $cancelled）', async ({ agent, targetReconnected, cancelled }) => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  let failRecovery = false
  let rejectRecovery: ((error: Error) => void) | undefined
  const starts = vi.fn()
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; params?: { agent?: string }; msg?: { method: string }; agent?: string }
    if (method === 'server.req' && request.method === 'codex.open' && request.params?.agent === 'pi') return { lastSeq: 0 }
    if (method === 'server.req' && request.method === 'codex.attach' && request.params?.agent === agent && failRecovery) {
      failRecovery = false
      return new Promise<never>((_, reject) => { rejectRecovery = reject })
    }
    if (method === 'codex.send' && request.msg?.method === 'thread/start') starts(request.agent)
    return actualRpc(...args)
  })
  try {
    const project = { id: 'p-local', targetId: 'local', path: '/project', name: '项目', lastOpenedAt: 0 }
    const workspace = { project, projects: [project], threads: [] }
    const setupChat = state().newThread(agent, workspace)
    await vi.advanceTimersByTimeAsync(500)
    await expect(setupChat).resolves.toBe(true)
    const threadId = state().selectedThreadId
    starts.mockClear()
    state().goBack()
    expect(state().page).toBe('workspace')

    failRecovery = true
    window.__qnPause?.()
    window.__qnResume?.(30_000)
    await vi.advanceTimersByTimeAsync(100)
    expect(rejectRecovery).toBeTypeOf('function')
    const cancellation = new AbortController()
    const creating = state().newThread(agent, workspace, undefined, cancellation.signal)
    await vi.advanceTimersByTimeAsync(100)
    expect(starts).not.toHaveBeenCalled()
    if (targetReconnected) {
      state().handleGatewayEvent({ name: 'target.state', payload: { id: 'local', state: 'connecting' } })
      state().handleGatewayEvent({ name: 'target.state', payload: { id: 'local', state: 'ready' } })
    }
    rejectRecovery?.(Object.assign(new Error('接入超时'), { code: 'timeout' }))
    if (cancelled) {
      await vi.advanceTimersByTimeAsync(200)
      cancellation.abort()
    }
    await vi.advanceTimersByTimeAsync(2_500)
    if (cancelled) {
      await expect(creating).resolves.toBe(false)
      expect(starts).not.toHaveBeenCalled()
      expect(state()).toMatchObject({ page: 'workspace', error: null })
      return
    }
    await expect(creating).resolves.toBe(true)
    expect(state()).toMatchObject({ page: 'chat', selectedTargetId: 'local', error: null })
    expect(state().selectedThreadId).not.toBe(threadId)
    expect(starts).toHaveBeenCalledExactlyOnceWith(agent)
  } finally {
    rejectRecovery?.(new Error('测试结束'))
    await teardown()
  }
})

it('锁屏期间的断线提示不带回前台，系统漏发恢复通知时自动复查网络', async () => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const openEvents = vi.spyOn(gateway, 'openEvents')
  let network = { available: true, revision: 1 }
  Object.assign(window, { QnNative: { networkState: () => JSON.stringify(network) } })
  try {
    // 锁屏后系统限制后台联网，页面收到断网通知。解锁时网络已恢复。
    window.__qnPause?.()
    expect(state().foregroundSince).toBeNull()
    network = { available: false, revision: 2 }
    window.__qnNetworkLost?.(2)
    expect(state().eventsError).toContain('手机网络已断开')
    await vi.advanceTimersByTimeAsync(60_000)
    network = { available: true, revision: 3 }
    window.__qnResume?.(60_000)
    expect(state()).toMatchObject({ eventsError: null, foregroundSince: Date.now() })
    await vi.advanceTimersByTimeAsync(500)
    expect(state().eventsConnected).toBe(true)

    // 解锁瞬间仍读到无网络，之后没有通知，也能自行恢复。
    window.__qnPause?.()
    network = { available: false, revision: 4 }
    window.__qnNetworkLost?.(4)
    await vi.advanceTimersByTimeAsync(60_000)
    window.__qnResume?.(60_000)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(state()).toMatchObject({ eventsConnected: false, eventsError: '手机网络已断开，联网后将自动重连。' })
    network = { available: true, revision: 5 }
    openEvents.mockClear()
    await vi.advanceTimersByTimeAsync(2_500)
    expect(openEvents).toHaveBeenCalledTimes(1)
    expect(state()).toMatchObject({ eventsConnected: true, eventsError: null })
  } finally {
    await teardown()
  }
})

it('松手打开同一个对话时复用触摸期间的只读历史，不再恢复或读取', async () => {
  const { gateway, useApp, teardown } = await setup()
  const { prepareHistory } = await import('./historyPreload')
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  const reads: string[] = []
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    if (method === 'mobile.agents') {
      return { ...await actualRpc<object>(...args), historyPreload: true, fastHistoryRead: true, fastHistoryOpen: true }
    }
    if (method === 'mobile.history.read') {
      reads.push(method)
      return { thread: { id: 't-demo', status: { type: 'idle' }, turns: [
        { id: 'turn', status: 'completed', items: [{ id: 'reply', type: 'agentMessage', text: '提前加载的历史' }] },
      ] }, earlier: null, resumed: false }
    }
    const op = (params as { msg?: { method?: string } })?.msg?.method
    if (method === 'mobile.history.open' || op === 'thread/read' || op === 'thread/resume') reads.push(op ?? method)
    return actualRpc(...args)
  })
  try {
    const settings = state().loadAgentSettings('invalidate')
    await vi.advanceTimersByTimeAsync(500)
    await settings
    const ready = state().ensureOpen('local', 'codex', { waitFor: 'agent' })
    await vi.advanceTimersByTimeAsync(500)
    expect(await ready).toBeTruthy()
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
    const before = state().selectedThreadId
    useApp.setState({ targetStates: { local: { id: 'local', state: 'ready' } } })
    prepareHistory(state, { targetId: 'local', agent: 'codex', id: 't-demo' })
    await vi.advanceTimersByTimeAsync(80)
    expect(reads).toEqual(['mobile.history.read'])
    expect(state().selectedThreadId).toBe(before)
    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    expect(state().sessions['codex:local']?.state.threads['t-demo']?.items).toContainEqual(expect.objectContaining({ text: '提前加载的历史' }))
    expect(reads).toEqual(['mobile.history.read'])
  } finally {
    rpc.mockRestore()
    await teardown()
  }
})

it.each(['完整', '回放精简', '实例更换', '游标不符', '旧网关'] as const)('运行中的对话重连仅在连续回放时免补读（%s）', async (scenario) => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  const reads = vi.fn()
  let restoring = false
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; params?: { sinceSeq: number }; msg?: { method: string } }
    if (method === 'server.req' && request.method === 'codex.attach') {
      const sinceSeq = request.params!.sinceSeq
      const base = { targetId: 'local', agent: 'codex' }
      const lastSeq = sinceSeq + 1
      const instance = restoring && scenario === '实例更换' ? 'new' : 'current'
      const meta = { ...base, lastSeq, instance, sinceSeq, truncated: restoring && scenario === '回放精简' }
      if (restoring && scenario === '旧网关') return { lastSeq: sinceSeq, truncated: false }
      if (restoring && scenario === '游标不符') meta.sinceSeq++
      state().handleGatewayEvent({ name: 'mobile.replay.complete', payload: meta })
      return { ...meta, isolatedReplay: true }
    }
    if (restoring && (method === 'mobile.history.read' || (method === 'codex.send' && request.msg?.method === 'thread/read'))) reads()
    return actualRpc(...args)
  })
  try {
    const opening = state().openThread('t-demo', 'codex', undefined, { targetId: 'local' })
    await vi.advanceTimersByTimeAsync(500)
    await expect(opening).resolves.toBe(true)
    const session = state().sessions['codex:local']!
    expect(session.loadedThreads.has('t-demo')).toBe(true)
    const view = session.state.threads['t-demo']!
    useApp.setState({ sessions: { ...state().sessions, [session.key]: {
      ...session, state: { ...session.state, threads: { ...session.state.threads, 't-demo': { ...view, status: 'running' } } },
    } } })
    restoring = true
    window.__qnNetworkLost?.()
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(1000)
    expect(reads).toHaveBeenCalledTimes(scenario === '完整' ? 0 : 1)
    expect(session.loadedThreads.has('t-demo')).toBe(true)
    expect(state().sessions[session.key]).toMatchObject({ opened: true, linkInterrupted: false })
  } finally {
    await teardown()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s applies a delayed title only to the matching thread', async agent => {
  const { gateway, useApp, teardown } = await setup()
  const state = useApp.getState
  const actualRpc = gateway.rpc.bind(gateway)
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const request = params as { method?: string; params?: { agent?: string } }
    if (method === 'server.req' && request.method === 'codex.open' && request.params?.agent === 'pi') return { lastSeq: 0 }
    return actualRpc(...args)
  })
  try {
    const project = { id: 'p-local', targetId: 'local', path: '/project', name: '项目', lastOpenedAt: 0 }
    const creating = state().newThread(agent, { project, projects: [project], threads: [] })
    await vi.advanceTimersByTimeAsync(500)
    await expect(creating).resolves.toBe(true)
    const threadId = state().selectedThreadId!
    const row = { agent, id: threadId, title: 'Login review', preview: '', updatedAt: 1, cwd: '/project' }
    useApp.setState({ threads: [row, { ...row, agent: agent === 'pi' ? 'codex' : 'pi' }] })
    state().handleGatewayEvent({ name: 'codex.recv', payload: { targetId: 'local', agent, seq: null,
      msg: { method: 'thread/name/updated', params: { threadId, threadName: '登录检查' } } } })
    expect(state().threads.map(thread => thread.title)).toEqual(['登录检查', 'Login review'])
  } finally {
    await teardown()
  }
})
