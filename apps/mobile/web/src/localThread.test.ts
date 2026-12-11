import { expect, it, vi } from 'vitest'
import { sessionStatus } from '@qn/codex-client'
import { sessionKey } from './agents'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { useApp } from './store'
import { EventStreamController } from './transport'
import { AGENT_CAPABILITIES } from '@qn/codex-client'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
;(AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true

/** 模拟首轮落盘前 thread/list 查不到新会话。 */
function hideThreads(value: unknown, hidden: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) {
    return value.filter((item) => !hidden.has((item as { id?: string })?.id ?? '')).map((item) => hideThreads(item, hidden))
  }
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, key === 'data' ? hideThreads(item, hidden) : key === 'msg' || key === 'result' || key === 'payload' ? hideThreads(item, hidden) : item]))
}

it.each(['codex', 'claude', 'pi'] as const)('%s 新会话发出首条消息后立即进列表并显示运行中', async (agent) => {
  const gateway = createGateway()
  const invoke = gateway.rpc.bind(gateway)
  vi.spyOn(gateway, 'rpc').mockImplementation((...args) => {
    const [, method, value] = args
    const request = value as { method?: string; params?: { agent?: string } }
    // 默认 mock 不安装 pi，此场景模拟目标已安装。
    if (method === 'server.req' && request.method === 'codex.open' && request.params?.agent === 'pi') {
      return Promise.resolve({ initialize: null, lastSeq: 0 }) as ReturnType<typeof gateway.rpc>
    }
    return invoke(...args)
  })
  const conn = {
    id: 'local-thread-desktop', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const state = useApp.getState
  const hidden = new Set<string>()
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => state().handleGatewayEvent(hideThreads(event, hidden) as typeof event),
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const advance = async <T>(task: Promise<T>, ms = 300): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  const listed = (id: string) => state().threads.filter((thread) => thread.id === id)

  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    await advance(state().activate(conn.id))
    controller.start()
    await vi.advanceTimersByTimeAsync(20)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'))

    // 点“新建”后尚未发消息，不占列表位置。
    await expect(advance(state().newThread(agent))).resolves.toBe(true)
    const created = state().selectedThreadId!
    hidden.add(created)
    await advance(state().refreshThreads())
    expect(listed(created)).toHaveLength(0)

    const projects = state().projects
    useApp.setState({ projects: projects.map((project) => project.id === 'p-local'
      ? { ...project, path: '/D:/code/QingCode-Next' } : project) })
    await expect(advance(state().send('第一条慢消息'))).resolves.toBe(true)
    expect(listed(created)).toMatchObject([{ title: '第一条慢消息', agent }])
    await advance(state().refreshThreads())
    expect(listed(created)).toHaveLength(1)
    const view = state().sessions[sessionKey('local', agent)]?.state.threads[created]
    expect(sessionStatus(view, listed(created)[0]?.activity)).toBe('running')

    // 服务端列出后以服务端为准，不重复。
    hidden.clear()
    useApp.setState({ projects })
    await advance(state().refreshThreads())
    expect(listed(created)).toHaveLength(1)
  } finally {
    controller.stop()
    await advance(state().removeConnection(conn.id))
    vi.useRealTimers()
  }
})

/** 模拟服务端先列出新会话、但摘要还没写入。 */
function blankThreads(value: unknown, blank: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => blankThreads(item, blank))
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  if (typeof record.id === 'string' && blank.has(record.id) && 'preview' in record) return { ...record, preview: '', name: null }
  return Object.fromEntries(Object.entries(record).map(([key, item]) =>
    [key, ['data', 'msg', 'result', 'payload'].includes(key) ? blankThreads(item, blank) : item]))
}

it('服务端先返回空白行时，列表沿用首条消息作标题，摘要写入后以服务端为准', async () => {
  const gateway = createGateway()
  const conn = {
    id: 'blank-thread-desktop', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const state = useApp.getState
  const blank = new Set<string>()
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => state().handleGatewayEvent(blankThreads(event, blank) as typeof event),
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const advance = async <T>(task: Promise<T>, ms = 300): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  const listed = (id: string) => state().threads.filter((thread) => thread.id === id)

  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    await advance(state().activate(conn.id))
    controller.start()
    await vi.advanceTimersByTimeAsync(20)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'))
    await expect(advance(state().newThread('codex'))).resolves.toBe(true)
    const created = state().selectedThreadId!
    blank.add(created)
    await expect(advance(state().send('空白行也要有标题'))).resolves.toBe(true)
    await advance(state().refreshThreads())
    expect(listed(created)).toMatchObject([{ title: '空白行也要有标题' }])
    // 再次刷新仍保留占位标题，不会退回「未命名对话」。
    await advance(state().refreshThreads())
    expect(listed(created)).toMatchObject([{ title: '空白行也要有标题' }])

    blank.clear()
    await advance(state().refreshThreads())
    expect(listed(created)).toHaveLength(1)
    expect(listed(created)[0]?.title).not.toBe('未命名对话')
  } finally {
    controller.stop()
    await advance(state().removeConnection(conn.id))
    vi.useRealTimers()
  }
})

it('新建超时或关闭后保留当前对话，迟到的结果不影响重试', async () => {
  const gateway = createGateway()
  const app = useApp.getState
  const previous = app()
  const conn = {
    id: 'new-thread-timeout', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => app().handleGatewayEvent(event),
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const actual = gateway.rpc.bind(gateway)
  let releaseReady!: (ready: boolean) => void
  let releaseReply!: () => void
  const ready = new Promise<boolean>((resolve) => { releaseReady = resolve })
  const reply = new Promise<void>((resolve) => { releaseReply = resolve })
  const starts = vi.fn()
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    if (method === 'codex.send' && (params as { msg?: { method?: string } }).msg?.method === 'thread/start') {
      starts()
      if (starts.mock.calls.length === 1) await reply
      if (starts.mock.calls.length === 2) throw Object.assign(new Error('连接中断'), { code: 'network' })
    }
    return actual(...args)
  })

  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    const activation = app().activate(conn.id)
    await vi.advanceTimersByTimeAsync(200)
    await activation
    controller.start()
    await vi.advanceTimersByTimeAsync(30)
    useApp.setState({ page: 'chat', selectedTargetId: 'local', selectedThreadId: 't-demo', ensureOpen: () => ready })

    const stalled = app().newThread('codex')
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(stalled).resolves.toBe(false)
    expect(app()).toMatchObject({ selectedThreadId: 't-demo', error: '新建对话超时，请检查电脑连接后重试' })
    const interrupted = app().newThread('codex')
    useApp.setState({ eventsConnected: false })
    await expect(interrupted).resolves.toBe(false)
    expect(app()).toMatchObject({ selectedThreadId: 't-demo', error: '事件连接已断开' })
    useApp.setState({ eventsConnected: true })
    releaseReady(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(starts).not.toHaveBeenCalled()

    useApp.setState({ ensureOpen: previous.ensureOpen })
    const dismissed = new AbortController()
    const pending = app().newThread('codex', undefined, undefined, dismissed.signal)
    await vi.advanceTimersByTimeAsync(250)
    expect(starts).toHaveBeenCalledTimes(1)
    dismissed.abort()
    await expect(pending).resolves.toBe(false)
    expect(app()).toMatchObject({ selectedThreadId: 't-demo', error: null })

    const lostReply = app().newThread('codex')
    await vi.advanceTimersByTimeAsync(250)
    await expect(lostReply).resolves.toBe(false)
    expect(app()).toMatchObject({ selectedThreadId: 't-demo', error: '新建对话结果未确认，请检查电脑连接后重试' })
    expect(starts).toHaveBeenCalledTimes(2)

    const retry = app().newThread('codex')
    await vi.advanceTimersByTimeAsync(250)
    await expect(retry).resolves.toBe(true)
    const selected = app().selectedThreadId
    expect(selected).toBeTruthy()
    expect(selected).not.toBe('t-demo')

    releaseReply()
    await vi.advanceTimersByTimeAsync(250)
    expect(app()).toMatchObject({ selectedThreadId: selected, error: null })
    expect(starts).toHaveBeenCalledTimes(3)
  } finally {
    releaseReady(false)
    releaseReply()
    rpc.mockRestore()
    controller.stop()
    const removal = app().removeConnection(conn.id)
    await vi.advanceTimersByTimeAsync(250)
    await removal
    useApp.setState(previous, true)
    setGateway(null)
    vi.useRealTimers()
  }
})
