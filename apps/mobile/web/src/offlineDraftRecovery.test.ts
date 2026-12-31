import { expect, it, vi } from 'vitest'
import { MOCK_FP } from './mock'
import { restoreLocalDrafts } from './offlineDrafts'
import { draftKey, serializeConnections } from './state'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
vi.mock('@qn/codex-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@qn/codex-client')>()
  ;(actual.AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true
  return actual
})

const conn = {
  id: 'offline-draft-recovery', name: '电脑', host: '192.0.2.10', port: 38500,
  fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
}

async function setup() {
  vi.resetModules()
  const [{ createGateway, setGateway }, { useApp, selectedAccessMode, selectedPlanReturn }] = await Promise.all([import('./client'), import('./store')])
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
  return { gateway, useApp, state, workspace, advance, close, selectedAccessMode, selectedPlanReturn }
}

it('在线新建时准备通道与写草稿并行，保存后不等握手即可编辑', async () => {
  const { gateway, state, useApp, workspace, advance, close } = await setup()
  const stored = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<boolean>()
  const ensureOpen = vi.fn(() => ready.promise)
  const save = gateway.storageSet.bind(gateway)
  vi.spyOn(gateway, 'storageSet').mockImplementation(async (key, value) => {
    if (key === 'offlineDrafts') await stored.promise
    return save(key, value)
  })
  try {
    useApp.setState({ ensureOpen, targetStates: { local: { id: 'local', state: 'ready' } } })
    const opening = state().openLocalDraft('codex', workspace)
    await vi.advanceTimersByTimeAsync(100)
    expect(ensureOpen).toHaveBeenCalledExactlyOnceWith('local', 'codex', { waitFor: 'agent' })
    expect(state().selectedLocalDraftId).toBeNull()
    stored.resolve()
    await expect(advance(opening)).resolves.toBe(true)
    expect(state().page).toBe('chat')
    expect(ensureOpen).toHaveBeenCalledTimes(1)
  } finally {
    stored.resolve()
    ready.resolve(true)
    await close()
  }
})

it.each(['claude', 'codex'] as const)('%s 重新打开旧草稿沿用当前项目信任，撤销后不能再提权', async (agent) => {
  const { state, workspace, advance, close } = await setup()
  const { selectedLocalDraftProjectTrusted } = await import('./store/chatState')
  const withTrust = (trusted: boolean) => {
    const project = { ...workspace.project, trusted }
    return { project, projects: [project], threads: [] }
  }
  try {
    for (const original of [false, true]) {
      await expect(advance(state().openLocalDraft(agent, withTrust(original)))).resolves.toBe(true)
      const id = state().selectedLocalDraftId!
      state().setDraftText('保留未发送的内容')
      state().goBack()
      expect(state().openSavedLocalDraft(id, withTrust(!original))).toBe(true)
      expect(state().draftText).toBe('保留未发送的内容')
      expect(selectedLocalDraftProjectTrusted(state())).toBe(!original)
      state().setAccessMode('auto')
      await vi.advanceTimersByTimeAsync(500)
      expect(state().localDrafts[id]?.access).toBe(original ? undefined : 'auto')
      state().goBack()
    }
  } finally {
    await close()
  }
})

it('发送途中返回工作台，会话建好后立即列出，不等目标机的列表', async () => {
  const { gateway, state, useApp, workspace, advance, close } = await setup()
  const { startWorkspaceObserver, useWorkspace } = await import('./workspace')
  const stop = startWorkspaceObserver()
  const created = Promise.withResolvers<void>()
  const actual = gateway.rpc.bind(gateway)
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const raw = args[2] as { msg?: { method?: string } } | undefined
    if (raw?.msg?.method === 'thread/start') await created.promise
    return actual(...args)
  })
  // 首轮落盘前目标机的列表里没有这条会话。
  const discover = vi.fn(async () => [])
  const listed = () => useWorkspace.getState().threads[conn.id]?.filter(({ title }) => title === '返回后也要看到') ?? []
  try {
    useApp.setState({ page: 'workspace', discoverWorkspaceSessions: discover })
    useWorkspace.setState({ tab: 'sessions', projects: { [conn.id]: { items: workspace.projects, loading: false, error: false, loaded: true } } })
    await expect(advance(state().openLocalDraft('codex', workspace))).resolves.toBe(true)
    const id = state().selectedLocalDraftId!
    await expect(advance(state().send('返回后也要看到'))).resolves.toBe(true)
    expect(state().localDrafts[id]?.pending?.sentAt).toEqual(expect.any(Number))
    state().goBack()
    expect(state()).toMatchObject({ page: 'workspace', selectedTargetId: null, selectedThreadId: null })
    expect(listed()).toHaveLength(0)

    created.resolve()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(state().localDrafts[id]).toBeUndefined()
    expect(listed()).toMatchObject([{ agent: 'codex', targetId: 'local', projectId: workspace.project.id }])
    await advance(useWorkspace.getState().loadProjects(conn.id, { refreshSettings: true }), 3_000)
    expect(discover).toHaveBeenCalled()
    expect(listed()).toHaveLength(1)
  } finally {
    created.resolve()
    stop()
    await close()
  }
})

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

it('keeps the first-message translation opt-out while offline and sends it with that message only', async () => {
  const { gateway, state, workspace, advance, close } = await setup()
  const actual = gateway.rpc.bind(gateway)
  const sent: Record<string, unknown>[] = []
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, raw] = args
    const value = raw as { operationId?: string; msg?: { method: string; params: Record<string, unknown> } }
    if (method === 'mobile.agents') return { ...await actual(...args) as object, operationReceipts: true } as never
    if (method === 'mobile.operation.get') return { state: 'missing' } as never
    if (value?.operationId && value.msg) {
      const create = value.msg.method === 'thread/start'
      if (!create) sent.push(value.msg.params)
      return { reply: { result: create ? { thread: { id: 't-demo' } } : { turn: { id: 'turn' } } } } as never
    }
    return actual(...args)
  })
  try {
    window.__qnNetworkLost?.()
    await advance(state().openLocalDraft('codex', workspace))
    const id = state().selectedLocalDraftId!
    state().setDraftSkipTranslation(true)
    await vi.advanceTimersByTimeAsync(100)
    expect(restoreLocalDrafts(await advance(gateway.storageGet('offlineDrafts')), [conn])[id]).toMatchObject({ skipTranslation: true })
    await advance(state().send('按原文发送'))
    expect(restoreLocalDrafts(await advance(gateway.storageGet('offlineDrafts')), [conn])[id]?.pending).toMatchObject({ skipTranslation: true })
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ threadId: 't-demo', qingcodeSkipTranslation: true })
    expect(state().localDrafts[id]).toBeUndefined()
  } finally {
    await close()
  }
})

it.each(['codex', 'claude', 'pi'] as const)('%s 有待发首条消息时在同一项目仍可新建并找回原消息', async (agent) => {
  const { gateway, state, workspace, advance, close } = await setup()
  const rpc = vi.spyOn(gateway, 'rpc')
  try {
    window.__qnNetworkLost?.()
    await expect(advance(state().openLocalDraft(agent, workspace))).resolves.toBe(true)
    const original = state().selectedLocalDraftId!
    await expect(advance(state().send('原对话首条消息'))).resolves.toBe(true)
    const pending = state().localDrafts[original]?.pending

    await expect(advance(state().openLocalDraft(agent, workspace))).resolves.toBe(true)
    const fresh = state().selectedLocalDraftId!
    expect(fresh).not.toBe(original)
    expect(state()).toMatchObject({ selectedThreadId: null, draftText: '' })
    expect(state().localDrafts[fresh]?.pending).toBeUndefined()
    state().setDraftText('新对话的草稿')

    expect(state().openSavedLocalDraft(original, workspace)).toBe(true)
    expect(state().localDrafts[original]?.pending).toBe(pending)
    expect(state().draftText).toBe('')
    expect(state().openSavedLocalDraft(fresh, workspace)).toBe(true)
    expect(state().draftText).toBe('新对话的草稿')
    expect(rpc.mock.calls.some(([, method]) => method === 'codex.send')).toBe(false)
  } finally {
    await close()
  }
})

it.each([false, true])('恢复后读取新建和首发回执，两个 HTTP 回包丢失也各派发一次（已新建另一对话 %s）', async (leaveDraft) => {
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
    if (leaveDraft) {
      await expect(advance(state().openLocalDraft('codex', workspace))).resolves.toBe(true)
      state().setDraftText('新对话草稿')
    }
    const selected = state().selectedLocalDraftId
    window.__qnNetworkAvailable?.()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(sent).toEqual(['thread/start', 'turn/start'])
    expect(reads.size).toBe(2)
    expect(state().localDrafts[id]).toBeUndefined()
    if (leaveDraft) {
      expect(state()).toMatchObject({ page: 'chat', selectedThreadId: null, selectedLocalDraftId: selected, draftText: '新对话草稿' })
      expect(state().threads).toEqual(expect.arrayContaining([expect.objectContaining({ id: 't-demo', title: '恢复后发送' })]))
    } else {
      expect(state()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo', selectedLocalDraftId: null })
      const key = draftKey(conn.id, 'local', workspace.project.id, 'codex', 't-demo', conn.fp)
      expect(state().sendPreviews[key]).toMatchObject({ id: sendId, text: '恢复后发送', awaitingFirstEcho: true })
    }
  } finally {
    await close()
  }
})

it.each([
  { matchingMessageId: true, reopenBeforeReply: false },
  { matchingMessageId: true, reopenBeforeReply: true },
  { matchingMessageId: false, reopenBeforeReply: false },
])('Claude 首发回包丢失后返回并续发（ID 匹配 $matchingMessageId，提前重开 $reopenBeforeReply）', async ({ matchingMessageId, reopenBeforeReply }) => {
  const { gateway, state, workspace: source, advance, close, selectedAccessMode, selectedPlanReturn } = await setup()
  const workspace = { ...source, project: { ...source.project, trusted: true } }
  const actual = gateway.rpc.bind(gateway)
  const firstDispatches: unknown[] = []
  let firstAccess: string | undefined
  const followUps: unknown[] = []
  let releaseReply!: () => void
  const heldReply = new Promise<void>((resolve) => { releaseReply = resolve })
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, raw] = args
    const value = raw as { operationId?: string; msg?: { method: string; params: Record<string, unknown> } } | undefined
    if (method === 'mobile.agents') return { ...await actual(...args) as object, operationReceipts: true } as never
    if (method === 'mobile.operation.get') return { state: 'unknown' } as never
    if (method === 'server.req' && (raw as { method?: string }).method === 'codex.open') {
      return { ...await actual(...args) as object, mobileAccessModes: true } as never
    }
    if (method === 'projects.list') return (await actual(...args) as object[]).map((project) => ({ ...project, trusted: true })) as never
    if (value?.msg?.method === 'thread/start' && value.operationId) {
      return { reply: { result: { thread: { id: 'c-demo' } } } } as never
    }
    if (value?.msg?.method === 'turn/start') {
      if (!value.operationId) {
        followUps.push(value.msg.params.input)
        return actual(...args)
      }
      firstDispatches.push(value.operationId)
      firstAccess = (raw as { accessMode?: string }).accessMode
      const forwarded = matchingMessageId ? value : { ...value, msg: { ...value.msg, params: {
        ...value.msg.params, clientUserMessageId: '11111111-1111-4111-8111-111111111111',
      } } }
      await actual(args[0], 'codex.send', forwarded)
      await heldReply
      throw Object.assign(new Error('发送结果待核对'), { code: 'operation_unknown' })
    }
    return actual(...args)
  })
  try {
    await advance(state().loadAgentSettings('refresh'))
    await expect(advance(state().openLocalDraft('claude', workspace))).resolves.toBe(true)
    const id = state().selectedLocalDraftId!
    // 草稿选计划模式后，首发沿用该模式，并把原档位带到新会话供退出时恢复。
    state().setAccessMode('auto')
    state().setAccessMode('plan')
    state().setAccessMode('plan')
    await vi.advanceTimersByTimeAsync(100)
    expect(state().localDrafts[id]).toMatchObject({ access: 'plan', planReturn: 'auto' })
    expect(restoreLocalDrafts(JSON.stringify(state().localDrafts), state().connections)[id]).toMatchObject({ access: 'plan', planReturn: 'auto' })
    await expect(advance(state().send('首条消息'))).resolves.toBe(true)
    expect(firstDispatches).toHaveLength(1)
    expect(firstAccess).toBe('plan')
    expect(state().localDrafts[id]?.pending?.threadId).toBe('c-demo')
    expect(state().goBack()).toBe(true)
    if (reopenBeforeReply) expect(state().openSavedLocalDraft(id, workspace)).toBe(true)
    await vi.advanceTimersByTimeAsync(1500)
    releaseReply()
    await vi.advanceTimersByTimeAsync(500)
    if (!reopenBeforeReply) {
      expect(state().localDrafts[id]?.pending?.error).toBe('发送结果待核对')
      await expect(advance(state().openLocalDraft('claude', workspace))).resolves.toBe(true)
      expect(state().selectedLocalDraftId).not.toBe(id)
      expect(state().draftText).toBe('')
      expect(state().openSavedLocalDraft(id, workspace)).toBe(true)
      await vi.advanceTimersByTimeAsync(1200)
    }
    if (!matchingMessageId) {
      expect(state().selectedLocalDraftId).toBe(id)
      expect(state().localDrafts[id]?.pending?.error).toBe('发送结果待核对')
      await expect(advance(state().continueLocalDraftConversation())).resolves.toBe(true)
      expect(state().localDrafts[id]?.pending?.text).toBe('首条消息')
    } else {
      expect(state().localDrafts[id]).toBeUndefined()
    }
    expect(state()).toMatchObject({ page: 'chat', selectedThreadId: 'c-demo', selectedLocalDraftId: null })
    expect([selectedAccessMode(state()), selectedPlanReturn(state())]).toEqual(['plan', 'auto'])
    await expect(advance(state().send('请接着对话'))).resolves.toBe(true)
    expect(firstDispatches).toHaveLength(1)
    expect(followUps).toMatchObject([[{ type: 'text', text: '请接着对话' }]])
  } finally {
    releaseReply()
    await close()
  }
})

it('Claude 审批先于正文到达时，打开缓存和补读历史都保留请求，收到处理回执后撤下', async () => {
  const { useApp, state, advance, close } = await setup()
  const { saveCachedHistory } = await import('./offlineHistory')
  const address = { targetId: 'local', agent: 'claude', threadId: 'c-demo' } as const
  const { targetId, agent, threadId } = address
  const thread = () => state().sessions['claude:local']?.state.threads[threadId]
  const emit = (seq: number, msg: unknown) => state().handleGatewayEvent({
    name: 'codex.recv', payload: { targetId, agent, seq, msg },
  })
  try {
    await expect(advance(state().ensureOpen(targetId, agent))).resolves.toBe(true)
    await expect(advance(saveCachedHistory(conn, address, {
      id: threadId, status: 'idle', activeTurnId: null, pendingApprovals: [],
      items: [{ id: 'cached', kind: 'user', text: '历史正文' }],
    }, state().agentSettings?.agents.local?.claude?.runtimeId))).resolves.toBe(true)
    const requestId = 'qn-claude-approval-1'
    emit(10001, { id: requestId, method: 'item/commandExecution/requestApproval',
      params: { threadId, turnId: 'active', command: 'git status' } })
    expect(thread()?.items).toEqual([])
    expect(thread()?.pendingApprovals).toHaveLength(1)
    let cached: ReturnType<typeof thread>
    const unsubscribe = useApp.subscribe(() => {
      if (state().cachedConversation?.threadId === threadId) cached ??= thread()
    })
    await expect(advance(state().openThread(threadId, agent, undefined, { targetId }))).resolves.toBe(true)
    unsubscribe()
    expect(cached?.items[0]?.id).toBe('cached')
    expect(cached?.pendingApprovals).toMatchObject([{ requestId }])
    expect(cached?.activeTurnId).toBe('active')
    expect(state().cachedConversation).toBeNull()
    expect(thread()?.pendingApprovals).toMatchObject([{ requestId }])
    emit(10002, { method: 'serverRequest/resolved', params: { threadId, requestId } })
    expect(thread()?.pendingApprovals).toEqual([])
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
