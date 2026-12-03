import { expect, it, vi } from 'vitest'
import { MOCK_FP } from './mock'
import { draftKey, serializeConnections } from './state'

const conn = {
  id: 'offline-draft-recovery', name: '电脑', host: '192.0.2.10', port: 38500,
  fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
}

async function setup() {
  vi.resetModules()
  const [{ createGateway, setGateway }, { useApp }] = await Promise.all([import('./client'), import('./store')])
  const gateway = createGateway()
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  setGateway(gateway)
  const advance = async <T>(task: Promise<T>, time = 500): Promise<T> => {
    await vi.advanceTimersByTimeAsync(time)
    return task
  }
  const state = useApp.getState
  await advance(Promise.all([
    gateway.storageSet('connections', serializeConnections([conn])), gateway.storageSet('active', conn.id),
  ]))
  state().init()
  await vi.advanceTimersByTimeAsync(500)
  const projects = await advance(gateway.rpc<Array<{ id: string; targetId: string; name: string; path: string; lastOpenedAt: number }>>(
    conn, 'projects.list', { targetId: 'local' }))
  const project = projects.find((item) => item.id === 'p-local')!
  const workspace = { project, projects, threads: [] }
  const close = async () => {
    await advance(state().removeConnection(conn.id))
    setGateway(null)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
  return { gateway, useApp, state, workspace, advance, close }
}

it('离线新建和编辑只保存本机，取消未派发的首条消息可继续编辑', async () => {
  const { gateway, state, workspace, advance, close } = await setup()
  const rpc = vi.spyOn(gateway, 'rpc')
  try {
    window.__qnNetworkLost?.()
    await expect(advance(state().openLocalDraft('codex', workspace))).resolves.toBe(true)
    const id = state().selectedLocalDraftId!
    state().setDraftText('离线首条')
    expect(state()).toMatchObject({ page: 'chat', selectedThreadId: null, eventsConnected: false, draftText: '离线首条' })
    expect(rpc.mock.calls.filter(([, method]) => method === 'codex.send')).toHaveLength(0)
    await expect(advance(state().send('离线首条'))).resolves.toBe(true)
    expect(state().localDrafts[id]?.pending).toMatchObject({ text: '离线首条' })
    expect(JSON.parse((await advance(gateway.storageGet('offlineDrafts'))) ?? '{}')[id]?.pending?.text).toBe('离线首条')
    await expect(advance(state().cancelLocalDraftSend())).resolves.toBe(true)
    expect(state().draftText).toBe('离线首条')
    expect(state().localDrafts[id]?.pending).toBeUndefined()
    expect(rpc.mock.calls.filter(([, method]) => method === 'codex.send')).toHaveLength(0)
  } finally {
    await close()
  }
})

it('恢复后读取新建和首发回执，两个 HTTP 回包丢失也各派发一次', async () => {
  const { gateway, state, workspace, advance, close } = await setup()
  const actual = gateway.rpc.bind(gateway)
  const sent: string[] = []
  const receipts = new Map<string, unknown>()
  const reads = new Set<string>()
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, raw] = args
    const value = raw as { operationId?: string; creationOperationId?: string; msg?: { method: string; params: Record<string, unknown> } }
    if (method === 'mobile.agents') return { ...await actual(...args) as object, operationReceipts: true } as never
    if (method === 'mobile.operation.get' && value.operationId) {
      reads.add(value.operationId)
      return { state: 'confirmed', reply: receipts.get(value.operationId) } as never
    }
    if (value?.operationId && value.msg) {
      const create = value.msg.method === 'thread/start'
      sent.push(value.msg.method)
      if (!create) {
        expect(receipts.has(value.creationOperationId!)).toBe(true)
        expect(value.msg.params).toMatchObject({ threadId: 't-demo', clientUserMessageId: value.operationId })
      }
      receipts.set(value.operationId, { result: create ? { thread: { id: 't-demo' } } : { turn: { id: 'turn-confirmed' } } })
      throw Object.assign(new Error('回包断开'), { code: 'network' })
    }
    return actual(...args)
  })
  try {
    window.__qnNetworkLost?.()
    await advance(state().openLocalDraft('codex', workspace))
    const id = state().selectedLocalDraftId!
    await advance(state().send('恢复后发送'))
    const sendId = state().localDrafts[id]?.pending?.sendId
    expect(sent).toEqual([])
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(sent).toEqual(['thread/start', 'turn/start'])
    expect(reads.size).toBe(2)
    expect(state().localDrafts[id]).toBeUndefined()
    expect(state()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo', selectedLocalDraftId: null })
    const key = draftKey(conn.id, 'local', workspace.project.id, 'codex', 't-demo', conn.fp)
    expect(state().sendPreviews[key]).toMatchObject({ id: sendId, text: '恢复后发送', awaitingFirstEcho: true })
  } finally {
    await close()
  }
})

it('离线显示本地历史，重连接回当前对话后立即退出缓存状态', async () => {
  const { gateway, state, advance, close } = await setup()
  const actualRpc = gateway.rpc.bind(gateway)
  let holdHistory = false
  const stalled = vi.fn()
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const msg = (params as { msg?: { method: string; params?: { threadId?: string } } } | undefined)?.msg
    if (holdHistory && method === 'codex.send' && (msg?.method === 'thread/resume' ||
        (msg?.method === 'thread/read' && msg.params?.threadId === 'other-thread'))) {
      stalled(msg.method)
      return new Promise<never>(() => {})
    }
    return actualRpc(...args)
  })
  try {
    await expect(advance(state().openThread('t-demo', 'codex', undefined, { targetId: 'local' }))).resolves.toBe(true)
    expect(state().sessions['codex:local']?.state.threads['t-demo']?.items.length).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(500)
    const dial = vi.spyOn(gateway, 'openEvents')
    window.__qnNetworkLost?.()
    await advance(state().activate(conn.id))
    expect(dial).not.toHaveBeenCalled()
    expect(state()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo', eventsConnected: false })
    expect(state().cachedConversation).toMatchObject({ desktopId: conn.id, threadId: 't-demo' })
    expect(state().sessions['codex:local']?.state.threads['t-demo']?.items.length).toBeGreaterThan(0)

    holdHistory = true
    const session = state().sessions['codex:local']!
    session.queueHistoryPending.add('other-thread')
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(700)
    expect(stalled).toHaveBeenCalledWith('thread/read')
    expect(state()).toMatchObject({ cachedConversation: null, openingThread: null, selectedThreadId: 't-demo', eventsConnected: true })
    expect(state().sessions['codex:local']).toMatchObject({ opened: true, linkInterrupted: false })
    expect(session.loadedThreads.has('t-demo')).toBe(true)
    expect(session.queueHistoryPending.has('other-thread')).toBe(true)
  } finally {
    await close()
  }
})

it('同一电脑重新配对后不会用新设备身份重发旧配对的首条消息', async () => {
  const { gateway, useApp, state, workspace, advance, close } = await setup()
  const rpc = vi.spyOn(gateway, 'rpc')
  try {
    window.__qnNetworkLost?.()
    await advance(state().openLocalDraft('codex', workspace))
    const id = state().selectedLocalDraftId!
    await advance(state().send('原设备的消息'))
    const item = state().localDrafts[id]!
    useApp.setState({ localDrafts: { ...state().localDrafts, [id]: { ...item, pending: { ...item.pending!, createAttempt: 'tracked' } } },
      connections: [{ ...conn, pairingId: 'new-pairing' }] })
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(4000)
    expect(state().localDrafts[id]?.pending?.error).toBe('发送结果待核对')
    expect(rpc.mock.calls.some(([, method]) => method === 'mobile.operation.get' || method === 'codex.send')).toBe(false)
  } finally {
    await close()
  }
})
