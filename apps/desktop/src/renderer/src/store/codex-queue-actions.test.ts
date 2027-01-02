import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { appendImageNote, sessionStatus, type UserInput } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { mergeAppSettings } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { sessionKey } from '../lib/agents'
import { currentSideChat, currentSideKey, pendingSendKey, threadListFor, useCodex } from './codex'
import { threadListKey } from './codexState'
import { prefsFor, useModels } from './models'
import { useThreadPrefs } from './threadPrefs'

type RpcRequest = { id: string; method: string; params: Record<string, unknown> }

const backend = vi.hoisted(() => ({
  listeners: new Set<(payload: unknown) => void>(),
  send: vi.fn<(agent: AgentKind, msg: RpcRequest) => void>(),
}))

vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  call: async (method: string, params: { method?: string; agent: AgentKind; msg: RpcRequest }) => {
    if (method === 'server.req' && params.method === 'codex.open') return { lastSeq: 0, capabilities: { chat: true } }
    if (method === 'codex.send') backend.send(params.agent, params.msg)
    return { lastSeq: 0 }
  },
  on: (name: string, listener: (payload: unknown) => void) => {
    if (name === 'codex.recv') backend.listeners.add(listener)
    return () => backend.listeners.delete(listener)
  },
}))

const targetId = 'test-target'
const threadId = 'test-thread'
const chat = { targetId, threadId, agent: 'codex' } as const
const pending = () => useCodex.getState().pendingSends[pendingSendKey(chat)] ?? []
// 连接后预取模型、技能与会话列表独立于发送流程。
const calls = () => backend.send.mock.calls.map(([, msg]) => msg)
  .filter((msg) => msg.method !== 'thread/list' && msg.method !== 'model/list' && msg.method !== 'skills/list')
const methods = () => calls().map((msg) => msg.method)

function receive(agent: AgentKind, msg: unknown) {
  for (const listener of backend.listeners) listener({ agent, targetId, seq: null, msg })
}

function notifyTurn(method: 'turn/started' | 'turn/completed', id: string, status: string, agent: AgentKind = 'codex') {
  receive(agent, { method, params: { threadId, turn: { id, status, items: [] } } })
}

describe('排队消息操作', () => {
  beforeEach(async () => {
    for (const session of Object.values(useCodex.getState().sessions)) {
      session.rpc.dispose()
      session.transport.dispose()
    }
    backend.send.mockReset()
    backend.send.mockImplementation((agent, { id, method, params }) => {
      const result = method === 'turn/start' ? { turn: { id, status: 'inProgress', items: [] } }
        : method === 'thread/start' ? { thread: { id: 'new-thread', ephemeral: params.ephemeral === true, status: { type: 'idle' }, turns: [] } }
          : method === 'thread/fork' ? { thread: { id: 'forked-thread', ephemeral: params.ephemeral === true, status: { type: 'idle' }, turns: [] } }
            : method === 'thread/turns/list' ? { data: [], nextCursor: null }
            : {}
      receive(agent, { id, result })
    })
    useCodex.setState({
      sessions: {}, pendingSends: {}, sideChats: {}, sending: false,
      currentTargetId: targetId, currentThreadId: threadId, currentAgent: 'codex', error: null, notice: null,
    })
    useThreadPrefs.setState({ byTarget: {} })
    await useCodex.getState().ensureOpen(targetId, 'codex')
    notifyTurn('turn/started', 'active', 'inProgress')
  })

  it('把排队消息引导到当前一轮，并移出队列', async () => {
    const { send, steerPendingSend } = useCodex.getState()
    await send('第一条', chat)
    await send('补充', chat)
    expect(await steerPendingSend(chat, pending()[1]!.id)).toBe(true)
    expect(methods()).toEqual(['turn/steer'])
    expect(calls()[0]?.params).toMatchObject({ threadId, expectedTurnId: 'active' })
    expect(pending().map((item) => item.text)).toEqual(['第一条'])
  })

  it.each(['codex', 'claude', 'pi'] as const)('排序后按新顺序发送，暂停的队列换了队首仍保持暂停（%s）', async (agent) => {
    const chat = { targetId, threadId, agent }
    const pending = () => useCodex.getState().pendingSends[pendingSendKey(chat)] ?? []
    await useCodex.getState().ensureOpen(targetId, agent)
    notifyTurn('turn/started', 'active', 'inProgress', agent)
    backend.send.mockClear()
    const { send, movePendingSend, retryPendingSend } = useCodex.getState()
    for (const text of ['第一条', '第二条', '第三条']) await send(text, chat)
    movePendingSend(chat, pending()[2]!.id, pending()[0]!.id, 'before')
    expect(pending().map((item) => item.text)).toEqual(['第三条', '第一条', '第二条'])
    notifyTurn('turn/completed', 'active', 'interrupted', agent)
    const reason = pending()[0]!.error
    expect(reason).toBeTruthy()
    movePendingSend(chat, pending()[0]!.id, pending()[1]!.id, 'after')
    await Promise.resolve()
    expect(methods()).toEqual([])
    expect(pending().map((item) => [item.text, item.error])).toEqual([
      ['第一条', reason], ['第三条', undefined], ['第二条', undefined],
    ])
    retryPendingSend(chat)
    await vi.waitFor(() => expect(methods()).toEqual(['turn/start']))
    expect(calls()[0]?.params.input).toMatchObject([{ type: 'text', text: '第一条' }])
  })

  it('插入排队消息：打断当前一轮后立即发送，其余消息继续排队且不暂停', async () => {
    const reply = backend.send.getMockImplementation()
    backend.send.mockImplementation((agent, request) => {
      reply?.(agent, request)
      if (request.method === 'turn/interrupt') notifyTurn('turn/completed', 'active', 'interrupted')
    })
    const { send, interruptPendingSend } = useCodex.getState()
    await send('第一条', chat)
    await send('插队', chat)
    expect(await interruptPendingSend(chat, pending()[1]!.id)).toBe(true)
    expect(methods()).toEqual(['turn/interrupt', 'turn/start'])
    expect(calls()[1]?.params).toMatchObject({ qingcodeInsert: true, input: [{ type: 'text', text: '插队' }] })
    expect(pending().map((item) => [item.text, item.error])).toEqual([['第一条', undefined]])
  })

  it('插入时打断失败，消息放到队首并暂停', async () => {
    const reply = backend.send.getMockImplementation()
    backend.send.mockImplementation((agent, request) => {
      if (request.method === 'turn/interrupt') receive(agent, { id: request.id, error: { code: -32000, message: '打断失败原因' } })
      else reply?.(agent, request)
    })
    const { send, interruptPendingSend } = useCodex.getState()
    await send('第一条', chat)
    await send('插队', chat)
    expect(await interruptPendingSend(chat, pending()[1]!.id)).toBe(false)
    expect(methods()).toEqual(['turn/interrupt'])
    expect(pending().map((item) => item.text)).toEqual(['插队', '第一条'])
    expect(pending()[0]?.error).toBeTruthy()
  })

  it('编辑期间暂停自动发送，保存后替换正文并保留附件', async () => {
    const image = { type: 'image', url: 'data:image/png;base64,AA==' } as const
    const original = appendImageNote('原文 [image.png]', ['image.png'])
    const edited = appendImageNote('新文 [image.png]', ['image.png'])
    await useCodex.getState().send(original, { ...chat, input: [{ type: 'text', text: original, text_elements: [] }, image] })
    const id = pending()[0]!.id
    const release = useCodex.getState().holdPendingSend(chat, id)!
    expect(release).toBeTypeOf('function')
    notifyTurn('turn/completed', 'active', 'completed')
    await Promise.resolve()
    expect(methods()).toEqual([])
    expect(useCodex.getState().editPendingSend(chat, id, '新文 [image.png]')).toBe(true)
    expect(pending()[0]).toMatchObject({ text: edited, input: [{ type: 'text', text: edited }, image] })
    release()
    await vi.waitFor(() => expect(pending()).toEqual([]))
    expect(methods()).toEqual(['turn/start'])
    expect(calls()[0]?.params.input).toMatchObject([{ type: 'text', text: edited }, image])
  })

  it('新会话开始：在新会话发送并切换过去', async () => {
    await useCodex.getState().send('另起', chat)
    expect(await useCodex.getState().sendPendingInNewThread(chat, pending()[0]!.id, 'start')).toBe(true)
    expect(methods().slice(0, 2)).toEqual(['thread/start', 'turn/start'])
    expect(calls()[1]?.params.threadId).toBe('new-thread')
    expect(pending()).toEqual([])
    expect(useCodex.getState().currentThreadId).toBe('new-thread')
  })

  it.each(['start', 'continue', 'side-continue'] as const)('排队消息移到新会话（%s）沿用原会话的模型与推理强度', async (mode) => {
    const chosen = { model: 'gpt-own', effort: 'high', serviceTier: null }
    useModels.setState({ prefs: { codex: { model: 'gpt-default', effort: 'low', serviceTier: null } }, threadPrefs: {} })
    useModels.getState().rememberThreadPrefs(targetId, 'codex', threadId, chosen)
    useCodex.setState((state) => ({ sessions: Object.fromEntries(Object.entries(state.sessions).map(([key, session]) => {
      const view = session.state.threads[threadId]!
      const turns = [{ id: 'done', itemIds: [], outcome: 'completed' as const, startedAtMs: null, durationMs: null }]
      return [key, { ...session, state: { threads: { ...session.state.threads, [threadId]: { ...view, turns } } } }]
    })) }))
    await useCodex.getState().send('另起', chat)
    expect(await useCodex.getState().sendPendingInNewThread(chat, pending()[0]!.id, mode)).toBe(true)
    const created = mode === 'start' ? 'new-thread' : 'forked-thread'
    expect(prefsFor(useModels.getState(), targetId, 'codex', created)).toMatchObject(chosen)
  })

  it('侧边对话沿用原会话的模型与推理强度', async () => {
    useModels.setState({ prefs: { codex: { model: 'gpt-default', effort: 'low', serviceTier: null } }, threadPrefs: {} })
    useModels.getState().rememberThreadPrefs(targetId, 'codex', threadId, { model: 'gpt-own', effort: 'high', serviceTier: null })
    notifyTurn('turn/completed', 'active', 'completed')
    notifyTurn('turn/started', 'next', 'inProgress')
    useCodex.getState().openSideChat()
    await useCodex.getState().sendSide('追问', 'queue')
    expect(prefsFor(useModels.getState(), targetId, 'codex', 'forked-thread')).toMatchObject({ model: 'gpt-own', effort: 'high' })
    expect(calls().find((msg) => msg.method === 'thread/fork')?.params).toMatchObject({ lastTurnId: 'active', excludeTurns: true })
  })

  it.each(['codex', 'claude', 'pi'] as const)('%s 新会话以 Windows 本机路径返回时，侧栏立即显示其运行状态', async (agent) => {
    const reply = backend.send.getMockImplementation()
    // 这里验证的是 thread/start，Claude 只有显式启用 SDK 后才会使用这条路径。
    if (agent === 'claude') {
      const previous = useSettings.getState().settings
      onTestFinished(() => useSettings.setState({ settings: previous }))
      useSettings.setState({ settings: mergeAppSettings(previous, { agents: { [targetId]: { claude: { terminalView: 'sdk' } } } }) })
    }
    // 首轮落盘前，项目列表只返回旧会话。
    const cwd = `/D:/code/QingCode/${agent}`
    const nativeCwd = `D:\\code\\qingcode\\${agent}`
    const created = 'new-windows-thread'
    const old = { id: 'old', title: '旧对话', preview: '', cwd, updatedAt: 1, agent }
    const scope = { targetId, cwd }
    backend.send.mockImplementation((kind, request) => {
      if (request.method === 'thread/start') {
        receive(kind, { id: request.id, result: { thread: { id: created, cwd: nativeCwd, status: { type: 'idle' }, turns: [] } } })
      } else if (request.method === 'thread/list') {
        receive(kind, { id: request.id, result: { data: kind === agent ? [{ ...old, name: old.title }] : [] } })
      } else {
        reply?.(kind, request)
      }
    })
    useCodex.setState({
      currentThreadId: null, currentCwd: cwd,
      threadLists: {
        [threadListKey(scope)]: { ...scope, threads: [old], loading: false, error: null },
        [threadListKey({ targetId, cwd: '/q' })]: { targetId, cwd: '/q', threads: [], loading: false, error: null },
      },
    })
    await expect(useCodex.getState().send('第一句\n第二句', { targetId, agent })).resolves.toBe(true)
    const checkList = () => {
      const state = useCodex.getState()
      expect(state.currentThreadId).toBe(created)
      const rows = threadListFor(state, targetId, cwd)?.threads
      expect(rows?.map((thread) => [thread.id, thread.title])).toEqual([[created, '第一句'], ['old', '旧对话']])
      expect(threadListFor(state, targetId, '/q')?.threads).toEqual([])
      const view = state.sessions[sessionKey(targetId, agent)]?.state.threads[created]
      expect(sessionStatus(view, rows?.[0]?.activity)).toBe('running')
    }
    checkList()
    await useCodex.getState().refreshThreads(scope)
    checkList()
  })

  it('运行中发起压缩：排进队列按顺序执行，压缩结束后才发后面的消息', async () => {
    const { send, compactConversation } = useCodex.getState()
    await send('先发的', chat)
    expect(await compactConversation()).toBe(true)
    expect(await compactConversation()).toBe(false)
    await send('后发的', chat)
    expect(pending().map((item) => [item.text, !!item.compact])).toEqual([['先发的', false], ['/compact', true], ['后发的', false]])
    expect(methods()).toEqual([])

    notifyTurn('turn/completed', 'active', 'completed')
    await vi.waitFor(() => expect(methods()).toEqual(['turn/start']))
    // 假 backend 用请求 ID 作轮次 ID。事件可以先于 Promise 结算，必须与回包指向同一轮。
    const second = calls()[0]!.id
    notifyTurn('turn/started', second, 'inProgress')
    notifyTurn('turn/completed', second, 'completed')
    await vi.waitFor(() => expect(methods()).toEqual(['turn/start', 'thread/compact/start']))
    // 回执到了但压缩轮次还没开始：不抢发下一条。
    expect(pending().map((item) => item.text)).toEqual(['/compact', '后发的'])
    notifyTurn('turn/started', 'compaction', 'inProgress')
    await vi.waitFor(() => expect(pending().map((item) => item.text)).toEqual(['后发的']))
    expect(methods()).toHaveLength(2)
    notifyTurn('turn/completed', 'compaction', 'completed')
    await vi.waitFor(() => expect(methods()).toEqual(['turn/start', 'thread/compact/start', 'turn/start']))
  })

  it('新对话继续：在主区打开最近已结束轮次的分支，保留原侧聊草稿', async () => {
    notifyTurn('turn/completed', 'active', 'completed')
    notifyTurn('turn/started', 'second', 'inProgress')
    useCodex.getState().openSideChat()
    useCodex.getState().setSideDraft('侧聊草稿')
    await useCodex.getState().send('在主区继续', chat)

    expect(await useCodex.getState().sendPendingInNewThread(chat, pending()[0]!.id, 'continue')).toBe(true)
    expect(calls().find((msg) => msg.method === 'thread/fork')?.params).toEqual({ threadId, lastTurnId: 'active' })
    expect(calls().at(-1)).toMatchObject({ method: 'turn/start', params: { threadId: 'forked-thread' } })
    expect(useCodex.getState().currentThreadId).toBe('forked-thread')
    expect(Object.values(useCodex.getState().sideChats)).toMatchObject([{ draft: '侧聊草稿', parentThreadId: threadId }])
    expect(pending()).toEqual([])
  })

  it.each([
    ['claude', 'continue', 'forked-thread'],
    ['codex', 'side-continue', 'new-thread'],
  ] as const)('%s 首轮运行时可将排队消息移到另一个会话（%s）', async (agent, mode, destination) => {
    const source = { ...chat, agent }
    await useCodex.getState().ensureOpen(targetId, source.agent)
    useCodex.setState({ currentAgent: source.agent })
    receive(source.agent, { method: 'turn/started', params: { threadId, turn: { id: 'first', status: 'inProgress', items: [
      { id: 'main-question', type: 'userMessage', content: [{ type: 'text', text: '主聊原问题', text_elements: [] }] },
    ] } } })
    const image: UserInput = { type: 'image', url: 'data:image/png;base64,AA==' }
    await useCodex.getState().send('接着做', { ...source, input: [{ type: 'text', text: '接着做', text_elements: [] }, image] })
    const key = pendingSendKey(source)
    const id = useCodex.getState().pendingSends[key]![0]!.id

    await expect(useCodex.getState().sendPendingInNewThread(source, id, mode)).resolves.toBe(true)
    if (mode === 'continue') {
      expect(calls().find((msg) => msg.method === 'thread/fork')?.params).toEqual({ threadId })
    } else {
      expect(methods()).not.toContain('thread/fork')
      expect(calls().find((msg) => msg.method === 'thread/start')?.params).toMatchObject({
        developerInstructions: expect.stringContaining('侧聊'),
      })
      expect(calls().at(-1)?.params.input).toMatchObject([
        { type: 'text', text: '接着做' }, image,
      ])
    }
    expect(calls().at(-1)).toMatchObject({ method: 'turn/start', params: { threadId: destination } })
    const state = useCodex.getState()
    expect(state.pendingSends[key]).toBeUndefined()
    expect(state.sessions[sessionKey(targetId, source.agent)]?.state.threads[threadId]?.activeTurnId).toBe('first')
    expect(state.currentThreadId).toBe(mode === 'continue' ? 'forked-thread' : threadId)
    if (mode === 'side-continue') {
      expect(currentSideChat(state)).toMatchObject({ threadId: destination, open: true })
    }
  })

  it.each([
    ['claude', true], ['claude', false], ['pi', true], ['pi', false],
  ] as const)('%s 侧边栏继续有已结束的轮次时开分支，否则改开独立会话（%s）', async (agent, saved) => {
    const source = { ...chat, agent }
    const store = useCodex.getState
    await store().ensureOpen(targetId, source.agent)
    useCodex.setState({ currentAgent: source.agent })
    if (saved) receive(agent, { method: 'turn/completed', params: { threadId, turn: { id: 'saved', status: 'completed', items: [] } } })
    receive(agent, { method: 'turn/started', params: { threadId, turn: { id: 'live', status: 'inProgress', items: [
      { id: 'live-question', type: 'userMessage', content: [{ type: 'text', text: '主聊正在问', text_elements: [] }] },
    ] } } })

    const input: UserInput[] = [
      { type: 'text', text: '接着做', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,AA==' },
    ]
    await store().send('接着做', { ...source, input })
    const key = pendingSendKey(source)
    const id = store().pendingSends[key]![0]!.id
    await expect(store().sendPendingInNewThread(source, id, 'side-continue')).resolves.toBe(true)

    if (saved) {
      expect(calls().find((msg) => msg.method === 'thread/fork')?.params).toEqual({ threadId, lastTurnId: 'saved', excludeTurns: true })
      expect(calls().at(-1)).toMatchObject({ method: 'turn/start', params: { threadId: 'forked-thread', input } })
      expect(currentSideChat(store())).toMatchObject({ threadId: 'forked-thread', open: true })
      expect(store().pendingSends[key]).toBeUndefined()
    } else {
      expect(methods()).not.toContain('thread/fork')
      expect(calls().find((msg) => msg.method === 'thread/start')?.params).not.toHaveProperty('ephemeral')
      expect(calls().at(-1)).toMatchObject({ method: 'turn/start', params: { threadId: 'new-thread', input: [
        { type: 'text', text: '> 本轮问题：主聊正在问\n' }, ...input,
      ] } })
      expect(currentSideChat(store())).toMatchObject({ threadId: 'new-thread', open: true })
      expect(store().pendingSends[key]).toBeUndefined()
    }
    expect(store().currentThreadId).toBe(threadId)
    expect(store().sessions[sessionKey(targetId, agent)]?.state.threads[threadId]?.activeTurnId).toBe('live')
  })

  it.each(['continue', 'side-continue'] as const)('显示已中断的轮次没有结束记录时，省略分叉点重试并发出消息（%s）', async (mode) => {
    const reply = backend.send.getMockImplementation()
    backend.send.mockImplementation((agent, request) => {
      if (request.method === 'thread/fork' && request.params.lastTurnId) {
        receive(agent, { id: request.id, error: { code: -32600, message: `lastTurnId '${request.params.lastTurnId}' identifies an in-progress turn` } })
      } else reply?.(agent, request)
    })
    notifyTurn('turn/completed', 'active', 'interrupted')
    notifyTurn('turn/started', 'second', 'inProgress')
    await useCodex.getState().send('目前输出了什么报告', chat)
    expect(await useCodex.getState().sendPendingInNewThread(chat, pending()[0]!.id, mode)).toBe(true)
    const forks = calls().filter((msg) => msg.method === 'thread/fork').map((msg) => msg.params)
    expect(forks).toHaveLength(2)
    expect(forks[0]).toMatchObject({ threadId, lastTurnId: 'active' })
    const { lastTurnId: _, ...rest } = forks[0]!
    expect(forks[1]).toEqual(rest)
    expect(calls().at(-1)).toMatchObject({ method: 'turn/start', params: { threadId: 'forked-thread' } })
    expect(pending()).toEqual([])
    expect(useCodex.getState().error).toBeNull()
  })

  it('Codex 侧边栏继续：从最后一个已结束的轮次开分支，断开后接回同一会话', async () => {
    notifyTurn('turn/completed', 'active', 'completed')
    notifyTurn('turn/started', 'second', 'inProgress')
    const input: UserInput[] = [
      { type: 'text', text: '分支里做', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,AA==' },
    ]
    await useCodex.getState().send('分支里做', { ...chat, input })
    expect(await useCodex.getState().sendPendingInNewThread(chat, pending()[0]!.id, 'side-continue')).toBe(true)
    const fork = calls().find((msg) => msg.method === 'thread/fork')
    expect(fork?.params).toEqual({
      threadId, lastTurnId: 'active', excludeTurns: true, developerInstructions: expect.stringContaining('侧聊'),
    })
    expect(calls().at(-1)).toMatchObject({ method: 'turn/start', params: { threadId: 'forked-thread', input } })
    expect(calls().find((msg) => msg.method === 'thread/name/set')?.params).toEqual({ threadId: 'forked-thread', name: '分支里做' })
    expect(pending()).toEqual([])
    expect(useCodex.getState().currentThreadId).toBe(threadId)
    expect(currentSideChat(useCodex.getState())).toMatchObject({
      threadId: 'forked-thread', parentThreadId: threadId, open: true, busy: false, firstMessage: '分支里做',
    })

    useCodex.getState().closeSideChat()
    expect(currentSideChat(useCodex.getState())?.open).toBe(false)
    useCodex.getState().openSideChat()
    expect(currentSideChat(useCodex.getState())).toMatchObject({ threadId: 'forked-thread', open: true })

    receive('codex', { method: 'thread/closed', params: { threadId: 'forked-thread' } })
    expect(currentSideChat(useCodex.getState())?.expired).toBe(true)
    const reply = backend.send.getMockImplementation()
    backend.send.mockImplementation((agent, request) => {
      if (request.method === 'thread/resume') {
        receive(agent, { id: request.id, result: { thread: { id: 'forked-thread', status: { type: 'idle' }, turns: [] } } })
      } else reply?.(agent, request)
    })
    await useCodex.getState().restartSideChat()
    expect(calls().find((msg) => msg.method === 'thread/resume')?.params).toMatchObject({ threadId: 'forked-thread' })
    expect(currentSideChat(useCodex.getState())).toMatchObject({ threadId: 'forked-thread', expired: false, draft: '' })
    expect(useCodex.getState().currentThreadId).toBe(threadId)
  })

  it('已有侧聊时另开一个，保留原侧聊的草稿，可来回切换并逐个关闭', async () => {
    const store = useCodex.getState
    store().openSideChat()
    store().setSideDraft('侧聊草稿')
    const [first] = Object.keys(store().sideChats)
    await store().send('分支里做', chat)
    expect(await store().sendPendingInNewThread(chat, pending()[0]!.id, 'side-continue')).toBe(true)
    expect(pending()).toEqual([])
    const keys = Object.keys(store().sideChats)
    expect(keys).toHaveLength(2)
    expect(currentSideKey(store())).toBe(keys[1])
    expect(currentSideChat(store())).toMatchObject({ threadId: 'new-thread', open: true, firstMessage: '分支里做' })
    expect(store().sideChats[first!]).toMatchObject({ draft: '侧聊草稿', open: false, threadId: null })

    store().selectSideChat(first!)
    expect(currentSideChat(store())).toMatchObject({ draft: '侧聊草稿', open: true })
    expect(store().sideChats[keys[1]!]?.open).toBe(false)

    store().dismissSideChat()
    expect(Object.keys(store().sideChats)).toEqual([keys[1]])
    expect(currentSideChat(store())).toMatchObject({ threadId: 'new-thread', open: true })
  })

  it('创建失败时原侧聊继续显示，不留下空的侧聊', async () => {
    const store = useCodex.getState
    store().openSideChat()
    store().setSideDraft('侧聊草稿')
    backend.send.mockImplementation((agent, request) => {
      receive(agent, { id: request.id, error: { code: -32602, message: '创建失败' } })
    })
    await store().send('分支里做', chat)
    expect(await store().sendPendingInNewThread(chat, pending()[0]!.id, 'side-continue')).toBe(false)
    expect(pending()[0]).toMatchObject({ text: '分支里做', sending: false })
    expect(Object.values(store().sideChats)).toMatchObject([{ draft: '侧聊草稿', open: true }])
  })

  it('新建侧聊不设数量上限，已有空白侧聊时直接选中', () => {
    const store = useCodex.getState
    store().openSideChat()
    store().addSideChat()
    expect(Object.keys(store().sideChats)).toHaveLength(1)
    for (let index = 1; index <= 12; index += 1) {
      store().setSideDraft(`草稿 ${index}`)
      store().addSideChat()
    }
    expect(Object.keys(store().sideChats)).toHaveLength(13)
    expect(Object.values(store().sideChats).filter((side) => side.open)).toHaveLength(1)
    expect(currentSideChat(store())).toMatchObject({ draft: '', open: true })
  })

  it('adds quotes to the unsent side chat, and opens another once the current one has started', () => {
    const store = useCodex.getState
    store().addSideChat('第一段')
    store().setSideDraft('还没发')
    store().addSideChat('第二段')
    expect(Object.keys(store().sideChats)).toHaveLength(1)
    expect(currentSideChat(store())?.annotations.map(({ quote }) => quote)).toEqual(['第一段', '第二段'])
    const [first] = Object.keys(store().sideChats)
    useCodex.setState({ sideChats: { [first!]: { ...store().sideChats[first!]!, threadId: 'started' } } })
    store().addSideChat('第三段')
    expect(Object.keys(store().sideChats)).toHaveLength(2)
    expect(store().sideChats[first!]).toMatchObject({ draft: '还没发', open: false })
    expect(currentSideChat(store())).toMatchObject({ draft: '', open: true, annotations: [{ quote: '第三段' }] })
  })

  it('首轮尚无可分支的历史且创建会话失败时保留排队消息', async () => {
    backend.send.mockImplementation((agent, request) => {
      receive(agent, { id: request.id, error: { code: -32602, message: '目标尚未保存对话历史' } })
    })
    await useCodex.getState().send('接着做', chat)
    const id = pending()[0]!.id
    await expect(useCodex.getState().sendPendingInNewThread(chat, id, 'side-continue')).resolves.toBe(false)
    expect(methods()).toEqual(['thread/start'])
    expect(pending()[0]).toMatchObject({ id, sending: false, error: expect.stringContaining('目标尚未保存对话历史') })
    expect(currentSideChat(useCodex.getState())).toBeUndefined()
  })

  it('分支发送失败时在侧栏显示错误并保留原队列', async () => {
    notifyTurn('turn/completed', 'active', 'completed')
    notifyTurn('turn/started', 'second', 'inProgress')
    const reply = backend.send.getMockImplementation()
    backend.send.mockImplementation((agent, request) => {
      if (request.method === 'turn/start' && request.params.threadId === 'forked-thread') {
        receive(agent, { id: request.id, error: { code: -32603, message: '启动轮次失败' } })
      } else reply?.(agent, request)
    })
    await useCodex.getState().send('分支里做', chat)
    expect(await useCodex.getState().sendPendingInNewThread(chat, pending()[0]!.id, 'side-continue')).toBe(false)
    expect(pending()[0]).toMatchObject({ text: '分支里做', sending: false, error: expect.stringContaining('启动轮次失败') })
    expect(currentSideChat(useCodex.getState())).toMatchObject({
      threadId: 'forked-thread', open: true, busy: false, error: expect.stringContaining('启动轮次失败'),
    })
    expect(useCodex.getState().currentThreadId).toBe(threadId)
  })
})
