import { beforeEach, describe, expect, it, vi } from 'vitest'
import { addOptimisticUser, DRAFT_THREAD_ID, loadThread, pendingSteerItem, STREAM_FLUSH_MS, threadDisplayStatus, type UserInput } from '@qn/codex-client'
import type { SshTarget } from '../../../shared/backendApi'
import { flushReadingPositions, hasReadingPosition, rememberReadingPosition } from '../lib/chatReadingPositions'
import { defaultAppSettings } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { sessionKey } from '../lib/agents'
import { BackendCallError } from '../lib/backend'
import { applyThreadPrefs } from '../lib/threadPrefs'
import { toThreadSummaries } from '../lib/threads'
import { composerDraftKey, currentChatKey, currentSideApprovals, currentThreadApprovals, currentThreads, pendingDraftFor, pendingSendKey, threadListFor, useCodex } from './codex'
import { newSideChat, threadListKey } from './codexState'
import { useDock } from './dock'
import { useModels } from './models'
import { useTargets } from './targets'
import { useThreadPrefs } from './threadPrefs'
import { AGENT_CAPABILITIES } from '@qn/codex-client'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
;(AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true

const { callMock, listeners } = vi.hoisted(() => ({
  callMock: vi.fn(),
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
}))

vi.mock('../lib/backend', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    call: callMock,
    on: (name: string, cb: (payload: unknown) => void) => {
      const bucket = listeners.get(name) ?? new Set<(payload: unknown) => void>()
      bucket.add(cb)
      listeners.set(name, bucket)
      return () => bucket.delete(cb)
    },
  }
})

type CallParams = {
  method?: string
  agent?: string
  targetId?: string
  params?: { agent?: string }
  msg?: { id?: number; method?: string; params?: { cursor?: string | null; limit?: number; cwd?: string; archived?: boolean; threadId?: string; ephemeral?: boolean; excludeTurns?: boolean } }
}

const emitRecv = (msg: unknown, agent = 'codex', targetId = 'local'): void => {
  for (const cb of [...(listeners.get('codex.recv') ?? [])]) {
    cb({ targetId, agent, seq: null, msg })
  }
}

/** 假 backend：codex.send 用事件回 JSON-RPC 响应，其余方法直接给结果。 */
async function fakeCall(method: string, params?: CallParams): Promise<unknown> {
  if (method === 'server.req') {
    if (params?.method === 'codex.probe') return { available: true }
    if (params?.method === 'codex.open') return { initialize: {}, lastSeq: 0, ...(params.params?.agent === 'claude' ? { capabilities: { chat: true } } : {}) }
    if (params?.method === 'codex.attach') return { lastSeq: 0, truncated: false }
    return {}
  }
  if (method === 'codex.send') {
    const msg = params?.msg
    const agent = params?.agent ?? 'codex'
    queueMicrotask(() => {
      const result =
        msg?.method === 'thread/fork' && msg.params?.excludeTurns
          ? { thread: { id: 't1', ephemeral: msg.params.ephemeral === true, forkedFromId: msg.params.threadId, status: { type: 'idle' }, turns: [] } }
          : msg?.method === 'thread/start'
          ? { thread: { id: 't1', ephemeral: msg.params?.ephemeral === true, status: { type: 'idle' }, turns: [] } }
          : msg?.method === 'turn/start'
            ? { turn: { id: 'turn1', status: 'inProgress', items: [] } }
            : { data: [] }
      emitRecv({ id: msg?.id, result }, agent, params?.targetId)
    })
    return {}
  }
  return {}
}

const viewItems = (threadId: string, agent: 'codex' | 'claude' | 'pi' = 'codex') =>
  useCodex.getState().sessions[sessionKey('local', agent)]?.state.threads[threadId]?.items ?? []

beforeEach(() => {
  listeners.clear()
  callMock.mockReset()
  callMock.mockImplementation(fakeCall)
  useThreadPrefs.setState({ byTarget: {} })
  useCodex.setState({
    sessions: {},
    sideChats: {},
    pendingSends: {},
    draftSkipTranslation: undefined,
    agents: {},
    currentTargetId: 'local',
    currentCwd: null,
    currentThreadId: null,
    currentAgent: 'codex',
    draftAgentExplicit: false,
    openingThread: null,
    threadLists: {},
    sending: false,
    error: null,
    notice: null,
  })
})

describe('first message without translation', () => {
  const turns = () => callMock.mock.calls.filter(([method, params]) => method === 'codex.send' && params.msg.method === 'turn/start')
    .map(([, params]) => params.msg.params)
  const skips = () => callMock.mock.calls.filter(([method, params]) => method === 'server.req' && params.method === 'translation.skip')
    .map(([, params]) => params.params)

  it('applies to the first message of that draft only', async () => {
    const { send, setDraftSkipTranslation } = useCodex.getState()
    setDraftSkipTranslation(true)
    expect(await send('原文')).toBe(true)
    expect(turns()[0]).toMatchObject({ threadId: 't1', qingcodeSkipTranslation: true })
    expect(skips()).toEqual([])
    useCodex.setState({ sessions: {}, currentThreadId: null })
    expect(await send('下一个新对话')).toBe(true)
    expect(turns()[1]).not.toHaveProperty('qingcodeSkipTranslation')
  })

  it('does not follow the user to another agent', async () => {
    useCodex.getState().setDraftSkipTranslation(true)
    useCodex.setState({ currentAgent: 'pi' })
    expect(await useCodex.getState().send('翻译这条')).toBe(true)
    expect(turns()[0]).not.toHaveProperty('qingcodeSkipTranslation')
  })

  it('keeps a side chat choice separate from the main draft and applies it once', async () => {
    useCodex.setState({ currentThreadId: 'parent' })
    await useCodex.getState().ensureOpen('local', 'codex')
    useCodex.getState().openSideChat()
    const key = currentChatKey(useCodex.getState())
    useCodex.getState().setDraftSkipTranslation(true, key)
    expect(useCodex.getState().draftSkipTranslation).toBeUndefined()
    expect(await useCodex.getState().sendSide('原文', 'queue')).toBe(true)
    expect(turns()[0]).toMatchObject({ threadId: 't1', qingcodeSkipTranslation: true })
    expect(useCodex.getState().sideChats[key]?.draftSkipTranslation).toBeUndefined()
    emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed', items: [] } } })
    expect(await useCodex.getState().sendSide('下一条', 'queue')).toBe(true)
    expect(turns()[1]).not.toHaveProperty('qingcodeSkipTranslation')
  })

  it('moves the choice to the new thread when the first turn fails', async () => {
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      if (method !== 'codex.send' || params?.msg?.method !== 'turn/start') return fakeCall(method, params)
      queueMicrotask(() => emitRecv({ id: params.msg!.id, error: { code: -32000, message: 'rejected' } }))
      return {}
    })
    useCodex.getState().setDraftSkipTranslation(true)
    expect(await useCodex.getState().send('原文')).toBe(false)
    expect(turns()[0]).toHaveProperty('qingcodeSkipTranslation', true)
    expect(skips()).toEqual([{ agent: 'codex', threadId: 't1', skip: true }])
  })
})

describe('发送修订', () => {
  const chat = { targetId: 'local', agent: 'codex', threadId: 'revision-source' } as const
  const input: UserInput[] = [{ type: 'text', text: '修订内容', text_elements: [] }, { type: 'localImage', path: '/project/image.png' }]
  const makeTurn = (id: string, itemId: string, text: string) => ({
    id, status: 'completed', items: [{ id: itemId, type: 'userMessage', content: [{ type: 'text', text, text_elements: [] }] }],
  })
  const prior = makeTurn('prior-turn', 'prior-message', '保留的历史')
  const original = makeTurn('original-turn', 'original-message', '原来的消息')
  const later = makeTurn('later-turn', 'later-message', '原对话后续消息')
  const thread = (id: string, turns: ReturnType<typeof makeTurn>[], status = 'idle') => ({ id, cwd: '/project', status: { type: status }, turns })
  const sent = () => callMock.mock.calls.filter(([method]) => method === 'codex.send').map(([, params]) => params.msg)
  /** 模拟 app-server：revert 后返回指定的历史页，turn/start 按 turnResult 应答。 */
  const fakeRevert = (
    turnResult: unknown,
    page: { data: typeof prior[]; nextCursor: string | null } = { data: [prior], nextCursor: null },
  ) => callMock.mockImplementation((method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method !== 'codex.send' || !msg) return fakeCall(method, params)
    switch (msg.method) {
      case 'thread/revert': emitRecv({ id: msg.id, result: { thread: thread(chat.threadId, []), turnsBackwardsCursor: 'c', itemsBackwardsCursor: null } }); break
      case 'thread/read': emitRecv({ id: msg.id, result: { thread: thread(chat.threadId, []) } }); break
      case 'thread/turns/list': emitRecv({ id: msg.id, result: page }); break
      case 'turn/start': emitRecv({ id: msg.id, ...(turnResult as object) }); break
      default: return fakeCall(method, params)
    }
    return Promise.resolve({})
  })

  beforeEach(async () => {
    useCodex.setState({ currentCwd: '/project', currentThreadId: chat.threadId })
    await useCodex.getState().ensureOpen(chat.targetId, chat.agent)
    emitRecv({ method: 'thread/started', params: { thread: thread(chat.threadId, [prior, original, later]) } })
  })

  it('在原会话里删除该消息及之后的历史，再发送修改后的内容', async () => {
    fakeRevert({ result: { turn: { id: 'revised-turn', status: 'inProgress', items: [] } } })

    expect(await useCodex.getState().sendRevision(chat, 'original-message', input)).toBe(true)
    expect(sent().find((msg) => msg.method === 'thread/revert')?.params).toEqual({ threadId: chat.threadId, beforeTurnId: 'original-turn' })
    expect(sent().some((msg) => msg.method === 'thread/fork' || msg.method === 'thread/start')).toBe(false)
    expect(sent().filter((msg) => msg.method === 'turn/start')).toMatchObject([{ params: { threadId: chat.threadId, input } }])
    expect(useCodex.getState().currentThreadId).toBe(chat.threadId)
    expect(viewItems(chat.threadId).map((item) => item.kind === 'user' && item.text)).toEqual(['保留的历史', '修订内容'])
  })

  it('回退后的近期页只包含上一轮时，仍保留已加载的更早消息', async () => {
    fakeRevert({ result: { turn: { id: 'new', status: 'inProgress', items: [] } } }, { data: [original], nextCursor: 'prior' })
    expect(await useCodex.getState().sendRevision(chat, 'later-message', input)).toBe(true)
    expect(viewItems(chat.threadId).map((item) => item.kind === 'user' && item.text)).toEqual(['保留的历史', '原来的消息', '修订内容'])
  })

  it('Codex 同轮追加的消息即使从旧编辑框提交也不回退整轮', async () => {
    const extra = makeTurn(original.id, 'extra', '追加引导')
    emitRecv({ method: 'thread/started', params: { thread: thread(chat.threadId, [extra]) } })
    const before = viewItems(chat.threadId)
    expect(before.at(-1)?.id).toBe('extra')
    expect(await useCodex.getState().sendRevision(chat, 'extra', input)).toBe(false)
    expect(sent().some((msg) => msg.method === 'thread/revert' || msg.method === 'turn/start')).toBe(false)
    expect(viewItems(chat.threadId)).toEqual(before)
  })

  it('启动已确认但原消息还未回显就停止时，按实际轮次回退并重发', async () => {
    fakeRevert({ result: { turn: { id: 'stopped-early', status: 'interrupted', items: [] } } })
    expect(await useCodex.getState().send('原消息未回显', chat)).toBe(true)
    const pending = viewItems(chat.threadId).at(-1)!
    expect(pending).toMatchObject({ kind: 'user', pending: true, accepted: true, text: '原消息未回显' })

    fakeRevert({ result: { turn: { id: 'revision', status: 'inProgress', items: [] } } })
    expect(await useCodex.getState().sendRevision(chat, pending.id, input)).toBe(true)
    expect(sent().find((msg) => msg.method === 'thread/revert')?.params)
      .toEqual({ threadId: chat.threadId, beforeTurnId: 'stopped-early' })
    expect(viewItems(chat.threadId).map((item) => item.kind === 'user' && item.text)).toEqual(['保留的历史', '修订内容'])
  })

  it.each([
    ['旧端未保存', false, true, ['修订内容']],
    ['旧端已保存', false, false, ['首条消息']],
    ['新版目标已保存', true, true, ['修订内容']],
  ] as const)('Claude 编辑中断的首轮，%s', async (_name, restart, accepted, texts) => {
    const claude = { targetId: 'local', agent: 'claude', threadId: 'claude-first' } as const
    useCodex.setState({ currentAgent: 'claude', currentThreadId: claude.threadId })
    await useCodex.getState().ensureOpen(claude.targetId, claude.agent)
    const emit = (msg: unknown) => emitRecv(msg, 'claude')
    const first = { ...makeTurn('first-turn', 'first-message', '首条消息'), status: 'interrupted' }
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      if (method !== 'codex.send' || !msg) return fakeCall(method, params)
      const empty = thread(claude.threadId, [])
      switch (msg.method) {
        case 'thread/revert': emit({ id: msg.id, ...(accepted ? { result: { thread: empty } }
          : { error: { code: -32602, message: 'Claude 暂不支持从首轮原地重新发送' } }) }); break
        case 'thread/read': emit({ id: msg.id, result: { thread: empty } }); break
        case 'thread/turns/list': emit({ id: msg.id, result: { data: [], nextCursor: null } }); break
        case 'turn/start': emit({ id: msg.id, result: { turn: { id: 'revised-turn', status: 'inProgress', items: [] } } }); break
        default: return fakeCall(method, params)
      }
      return Promise.resolve({})
    })
    emit({ method: 'thread/started', params: { thread: { ...thread(claude.threadId, [first]), claudeFirstTurnReset: restart } } })
    emit({ method: 'turn/completed', params: { threadId: claude.threadId, turn: first } })

    expect(await useCodex.getState().sendRevision(claude, 'first-message', input, { mode: restart ? 'restart' : 'replace' })).toBe(accepted)
    expect(sent().some((msg) => msg.method === 'turn/start')).toBe(accepted)
    const items = viewItems(claude.threadId, 'claude')
    expect(items.map((item) => item.kind === 'user' && item.text)).toEqual(texts)
    expect(sent().some((msg) => msg.method === 'thread/read')).toBe(false)
    expect(useCodex.getState().error).toBe(accepted ? null : 'Claude 暂不支持从首轮原地重新发送')
  })

  it('临时侧聊的中断消息无法回退时不发送，并保留输入框草稿与暂停队列', async () => {
    const parent = { ...chat, threadId: 'revision-parent' }
    useCodex.setState({ currentThreadId: parent.threadId })
    const sideKey = currentChatKey(useCodex.getState())
    const side = { ...newSideChat(parent, '/project'), threadId: chat.threadId, open: true, draft: '侧聊草稿' }
    const queued = { id: 1, text: '排队消息', input, overrides: {}, error: '上一轮未完成，队列已暂停' }
    useCodex.setState({ sideChats: { [sideKey]: side }, pendingSends: { [pendingSendKey(chat)]: [queued] } })
    emitRecv({ method: 'turn/completed', params: { threadId: chat.threadId, turn: { ...later, status: 'interrupted' } } })

    expect(await useCodex.getState().sendRevision(chat, 'later-message', input, { mode: 'unavailable', sideKey })).toBe(false)
    expect(useCodex.getState().sideChats[sideKey]?.error).toContain('无法回退')
    expect(sent().some((msg) => msg.method === 'thread/revert' || msg.method === 'thread/start')).toBe(false)
    expect(sent().some((msg) => msg.method === 'turn/start')).toBe(false)
    expect(viewItems(chat.threadId).find((item) => item.id === 'later-message')).toBeDefined()
    expect(useCodex.getState().sideChats[sideKey]?.draft).toBe('侧聊草稿')
    expect(useCodex.getState().pendingSends[pendingSendKey(chat)]).toEqual([queued])
  })

  it('回退后发送失败时把修改留在待发队列，并移除发送中的气泡', async () => {
    fakeRevert({ error: { code: -32603, message: '发送失败' } })

    expect(await useCodex.getState().sendRevision(chat, 'original-message', input)).toBe(false)
    expect(useCodex.getState().error).toEqual(expect.stringContaining('历史已回退'))
    expect(viewItems(chat.threadId).map((item) => item.id)).toEqual(['prior-message'])
    expect(Object.values(useCodex.getState().pendingSends).flat()).toMatchObject([{
      text: '修订内容', input, error: '历史已回退，修改后的消息已放入队列',
    }])
  })

  it('轮次运行中不回退历史', async () => {
    emitRecv({ method: 'thread/started', params: { thread: thread(chat.threadId, [prior, original, later], 'active') } })
    expect(await useCodex.getState().sendRevision(chat, 'original-message', input)).toBe(false)
    expect(sent().some((msg) => msg.method === 'thread/revert')).toBe(false)
  })
})

describe('归档会话', () => {
  type HistoryThread = {
    id: string
    cwd: string
    updatedAt: number
    status?: { type: 'active' | 'idle' }
  }

  const oldThread = (id: string): HistoryThread => ({ id, cwd: '/work', updatedAt: Date.now() / 1000 - 2 * 86400 })

  // 模拟目标机：Codex 原生归档，Claude 由 server 的 archiveStore 归档，两者都走 thread/archive。
  function mockHistory(codex: HistoryThread[], claude: HistoryThread[], archived: HistoryThread[] = []) {
    const lists: Record<string, { active: HistoryThread[]; archived: HistoryThread[] }> = {
      codex: { active: codex, archived },
      claude: { active: claude, archived: [] },
    }
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      const agent = params?.agent ?? 'codex'
      const list = lists[agent] ?? { active: [], archived: [] }
      let result: unknown
      if (msg?.method === 'thread/list') {
        result = { data: msg.params?.archived ? list.archived : list.active }
      } else if (msg?.method === 'thread/unarchive' || msg?.method === 'thread/archive') {
        const [from, to] = msg.method === 'thread/unarchive' ? [list.archived, list.active] : [list.active, list.archived]
        const index = from.findIndex(({ id }) => id === msg.params?.threadId)
        if (index >= 0) to.push(...from.splice(index, 1))
        result = {}
      } else {
        return fakeCall(method, params)
      }
      queueMicrotask(() => emitRecv({ id: msg.id, result }, agent, params?.targetId))
      return {}
    })
  }

  it('同一列表可恢复 Codex 与 Claude 的目标机归档', async () => {
    const store = useCodex.getState
    mockHistory([], [oldThread('claude-old'), oldThread('claude-active')], [oldThread('codex-old')])
    useCodex.setState({ currentThreadId: 'claude-old', currentAgent: 'claude' })
    await expect(store().archiveThread('claude-old', 'claude')).resolves.toBe(true)
    expect(store().currentThreadId).toBeNull()

    const { threads, error } = await store().listArchivedThreads('local')
    expect(error).toBeNull()
    expect(threads.map(({ id }) => id).sort()).toEqual(['claude-old', 'codex-old'])
    for (const thread of threads) await store().restoreThread('local', thread)

    expect((await store().listArchivedThreads('local')).threads).toEqual([])
    expect(callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'thread/unarchive')
      .map(([, { agent, msg }]) => [agent, msg.params.threadId]).sort()).toEqual([['claude', 'claude-old'], ['codex', 'codex-old']])
    const prefs = useThreadPrefs.getState().byTarget.local
    expect(prefs?.restoredAt).toMatchObject({ 'codex:codex-old': expect.any(Number), 'claude:claude-old': expect.any(Number) })
    expect(applyThreadPrefs(threads, prefs)).toHaveLength(2)
  })

  it('从指定目标和项目读取三种 Agent 的归档，批量恢复时单项失败不影响其余对话', async () => {
    const store = useCodex.getState
    const targetId = 'remote'
    const cwd = '/work'
    const agents = ['codex', 'claude', 'pi'] as const
    const restored = new Set<string>()
    const thread = oldThread('shared')
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      const agent = params?.agent ?? 'codex'
      if (msg?.method === 'thread/list') {
        const data = msg.params?.cwd === cwd && restored.has(agent) !== !!msg.params.archived ? [thread] : []
        emitRecv({ id: msg.id, result: { data } }, agent, params?.targetId)
      } else if (msg?.method === 'thread/unarchive') {
        if (agent === 'claude') {
          emitRecv({ id: msg.id, error: { code: -32000, message: '目标机恢复失败' } }, agent, params?.targetId)
        } else {
          restored.add(agent)
          emitRecv({ method: 'thread/unarchived', params: { threadId: thread.id } }, agent, params?.targetId)
          emitRecv({ id: msg.id, result: { thread } }, agent, params?.targetId)
        }
      } else {
        return fakeCall(method, params)
      }
      return Promise.resolve({})
    })
    const { threads, error } = await store().listArchivedThreads(targetId, { cwd })
    expect(error).toBeNull()
    expect(threads.map(({ agent }) => agent).sort()).toEqual([...agents].sort())
    expect(await store().restoreProjectThreads(targetId, cwd, threads)).toEqual(new Map([['claude:shared', '目标机恢复失败']]))
    await vi.waitFor(() => {
      expect(threadListFor(store(), targetId, cwd)?.loading).toBe(false)
      expect(threadListFor(store(), targetId, cwd)?.threads.map(({ agent }) => agent).sort()).toEqual(['codex', 'pi'])
    })
    const requests = callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'thread/list')
    expect(requests.map(([, params]) => [params.targetId, params.msg.params.cwd])).toEqual(
      Array.from({ length: 6 }, () => [targetId, cwd]),
    )
    expect(useThreadPrefs.getState().byTarget[targetId]?.restoredAt).toEqual({
      'codex:shared': expect.any(Number), 'pi:shared': expect.any(Number),
    })
  })

  it('等待各 Agent 的首批归档，只在后续页返回前显示顺序已确定的对话', async () => {
    const store = useCodex.getState
    await Promise.all((['codex', 'claude', 'pi'] as const).map((agent) => store().ensureOpen('local', agent)))
    let settleClaude!: () => void
    let settlePage!: () => void
    const claudePage = new Promise<void>((resolve) => { settleClaude = resolve })
    const laterPage = new Promise<void>((resolve) => { settlePage = resolve })
    const firstPages = {
      claude: [{ ...oldThread('claude-newest'), updatedAt: 600 }, { ...oldThread('claude-oldest'), updatedAt: 100 }],
      codex: [{ ...oldThread('codex-first'), updatedAt: 500 }],
      pi: [{ ...oldThread('pi-first'), updatedAt: 300 }],
    }
    const sentPages = vi.fn()
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      const agent = (params?.agent ?? 'codex') as keyof typeof firstPages
      if (msg?.method !== 'thread/list' || !msg.params?.archived) return fakeCall(method, params)
      if (agent === 'claude') await claudePage
      if (msg.params.cursor) await laterPage
      const data = msg.params.cursor ? [{ ...oldThread('codex-next'), updatedAt: 400 }] : firstPages[agent]
      const nextCursor = agent === 'codex' && !msg.params.cursor ? 'older' : null
      sentPages(agent, msg.params.cursor)
      emitRecv({ id: msg.id, result: { data, nextCursor } }, agent, params?.targetId)
      return {}
    })
    const onProgress = vi.fn()
    const loading = store().listArchivedThreads('local', { onProgress })
    try {
      await vi.waitFor(() => {
        expect(sentPages).toHaveBeenCalledWith('pi', undefined)
        expect(sentPages).toHaveBeenCalledWith('codex', undefined)
      })
      expect(onProgress).not.toHaveBeenCalled()
      settleClaude()
      await vi.waitFor(() => expect(onProgress).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: 'claude-newest' }), expect.objectContaining({ id: 'codex-first' }),
      ]))
    } finally {
      settlePage()
      settleClaude()
      await loading
    }
    const result = await loading
    expect(result.error).toBeNull()
    expect(result.threads.map(({ id }) => id)).toEqual(['claude-newest', 'codex-first', 'codex-next', 'pi-first', 'claude-oldest'])
  })

  it('确认后可单独归档其他目标上运行中的对话', async () => {
    const store = useCodex.getState
    const options = { targetId: 'local', allowRunning: true }
    const threadId = 'running'
    useCodex.setState({ currentThreadId: threadId })
    await store().ensureOpen(options.targetId, 'codex')
    emitRecv({ method: 'turn/started', params: { threadId, turn: { id: 'live', status: 'inProgress', items: [] } } })

    await expect(store().archiveThread(threadId, 'codex', { ...options, allowRunning: false })).resolves.toBe(false)
    useCodex.setState({ currentTargetId: 'other', currentThreadId: threadId })
    await expect(store().archiveThread(threadId, 'codex', options)).resolves.toBe(true)

    const requests = callMock.mock.calls.filter(([, params]) => ['thread/archive', 'thread/delete'].includes(params?.msg?.method))
    expect(requests.map(([, params]) => [params.targetId, params.msg.method, params.msg.params])).toEqual([
      ['local', 'thread/archive', { threadId }],
    ])
    expect(store().currentThreadId).toBe(threadId)
  })

  it('归档后补齐旧页时，新建且仍在运行的对话留在前面', async () => {
    const store = useCodex.getState
    const scope = { targetId: 'local', cwd: '/work' }
    const row = (id: string, updatedAt: number) => ({ ...oldThread(id), updatedAt })
    const running = { ...row('new-running', 500), status: { type: 'active' as const } }
    const archived = row('archived', 400)
    const older = row('older', 300)
    const olderPage = row('older-page', 200)
    const threads = toThreadSummaries([archived, older, running])
    useCodex.setState({
      currentCwd: scope.cwd, currentThreadId: running.id,
      threadLists: { [threadListKey(scope)]: { ...scope, threads, loading: false, error: null } },
    })
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      if (msg?.method !== 'thread/list' || params?.agent !== 'codex') return fakeCall(method, params)
      const result = msg.params?.cursor
        ? { data: [olderPage] }
        : { data: [running, older], nextCursor: 'older' }
      emitRecv({ id: msg.id, result }, params.agent, params.targetId)
      return {}
    })

    await expect(store().archiveThread(archived.id, 'codex')).resolves.toBe(true)
    await store().refreshThreads(scope)

    expect(threadListFor(store(), scope.targetId, scope.cwd)?.threads.map(({ id, activity }) => [id, activity])).toEqual([
      [running.id, 'running'], [older.id, undefined], [olderPage.id, undefined],
    ])
  })

  it('后台静默刷新已加载的列表时不切换 loading，内容不变不发新状态', async () => {
    const store = useCodex.getState
    const scope = { targetId: 'local', cwd: '/quiet' }
    const kept = oldThread('kept')
    useCodex.setState({
      currentCwd: scope.cwd,
      threadLists: { [threadListKey(scope)]: { ...scope, threads: toThreadSummaries([kept]), loading: false, error: null } },
    })
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      if (msg?.method !== 'thread/list' || params?.agent !== 'codex') return fakeCall(method, params)
      emitRecv({ id: msg.id, result: { data: [kept] } }, params.agent, params.targetId)
      return {}
    })
    await store().refreshThreads(scope)
    const list = threadListFor(store(), scope.targetId, scope.cwd)
    const loading: boolean[] = []
    const unsubscribe = useCodex.subscribe((next, previous) => {
      if (next.threadLists !== previous.threadLists) loading.push(threadListFor(next, scope.targetId, scope.cwd)?.loading ?? false)
    })
    await store().refreshThreads(scope, { quiet: true })
    unsubscribe()
    expect(loading).toEqual([])
    expect(threadListFor(store(), scope.targetId, scope.cwd)).toBe(list)

    // 非静默刷新照常显示加载中
    const visible: boolean[] = []
    const stop = useCodex.subscribe((next, previous) => {
      if (next.threadLists !== previous.threadLists) visible.push(threadListFor(next, scope.targetId, scope.cwd)?.loading ?? false)
    })
    await store().refreshThreads(scope)
    stop()
    expect(visible[0]).toBe(true)
    expect(visible.at(-1)).toBe(false)
  })

  it('归档前发出的列表请求晚到时，不把已归档的对话加回侧栏', async () => {
    const store = useCodex.getState
    const scope = { targetId: 'local', cwd: '/work' }
    const fresh = oldThread('fresh')
    const kept = oldThread('kept')
    useCodex.setState({
      currentCwd: scope.cwd,
      threadLists: { [threadListKey(scope)]: { ...scope, threads: toThreadSummaries([fresh, kept]), loading: false, error: null } },
    })
    // 模拟新建对话后触发的列表刷新：请求已发出，回包仍带着随后被归档的会话。
    let releaseList: (() => void) | null = null
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      if (msg?.method !== 'thread/list' || params?.agent !== 'codex') return fakeCall(method, params)
      releaseList = () => emitRecv({ id: msg.id, result: { data: [fresh, kept] } }, params.agent, params.targetId)
      return {}
    })
    const refreshing = store().refreshThreads(scope)
    await vi.waitFor(() => expect(releaseList).not.toBeNull())

    await expect(store().archiveThread(fresh.id, 'codex')).resolves.toBe(true)
    releaseList!()
    await refreshing

    expect(threadListFor(store(), scope.targetId, scope.cwd)?.threads.map(({ id }) => id)).toEqual([kept.id])
  })

  it.each([
    { agent: 'codex', flag: 'waitingOnApproval' },
    { agent: 'codex', flag: 'waitingOnUserInput' },
    { agent: 'claude', flag: 'waitingOnUserInput' },
  ] as const)('确认后可归档 $flag 的 $agent 对话并从目标机恢复', async ({ agent, flag }) => {
    const store = useCodex.getState
    const threadId = 'awaiting-user'
    const thread = oldThread(threadId)
    mockHistory(agent === 'codex' ? [thread] : [], agent === 'claude' ? [thread] : [])
    await store().ensureOpen('local', agent)
    emitRecv({ method: 'thread/status/changed', params: {
      threadId, status: { type: 'active', activeFlags: [flag] },
    } }, agent)

    await expect(store().archiveThread(threadId, agent, { targetId: 'local', allowRunning: false })).resolves.toBe(false)
    await expect(store().archiveThread(threadId, agent, { targetId: 'local', allowRunning: true })).resolves.toBe(true)
    const { threads } = await store().listArchivedThreads('local')
    expect(threads.map(({ id, agent }) => ({ id, agent }))).toEqual([{ id: threadId, agent }])
    await store().restoreThread('local', threads[0]!)
    expect((await store().listArchivedThreads('local')).threads).toEqual([])
  })

  it('空闲对话有未送达的引导时不能直接归档', async () => {
    const store = useCodex.getState
    const chat = { targetId: 'local', agent: 'claude', threadId: 'awaiting-steer' } as const
    await store().ensureOpen(chat.targetId, chat.agent)
    const key = sessionKey(chat.targetId, chat.agent)
    const session = store().sessions[key]!
    const pending = pendingSteerItem(chat.agent, 'steer', [{ type: 'text', text: '补充说明', text_elements: [] }])
    useCodex.setState({ sessions: { ...store().sessions, [key]: {
      ...session, state: addOptimisticUser(session.state, chat.threadId, pending),
    } } })

    await expect(store().archiveThread(chat.threadId, chat.agent, { targetId: chat.targetId, allowRunning: false })).resolves.toBe(false)
    expect(viewItems(chat.threadId, chat.agent)).toEqual([pending])
    expect(callMock.mock.calls.some(([, params]) => params?.msg?.method === 'thread/archive')).toBe(false)
  })

  it('批量归档始终操作项目所在目标，单项失败后继续并合并列表刷新', async () => {
    const targetId = 'remote'
    const cwd = '/work'
    const key = JSON.stringify([targetId, cwd])
    const localKey = JSON.stringify(['local', cwd])
    const threads = [
      ...toThreadSummaries([oldThread('shared'), oldThread('blocked'), { ...oldThread('running'), status: { type: 'active' } }]),
      ...toThreadSummaries([oldThread('shared')], 'claude'),
    ]
    const refreshThreads = vi.fn(async () => undefined)
    const originalRefresh = useCodex.getState().refreshThreads
    const list = { targetId, cwd, threads, loading: false, error: null }
    useCodex.setState({
      currentTargetId: 'local', currentCwd: cwd, currentThreadId: 'shared', refreshThreads,
      threadLists: { [key]: list, [localKey]: { ...list, targetId: 'local' } },
    })
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      if (msg?.method !== 'thread/archive' || msg.params?.threadId !== 'blocked') return fakeCall(method, params)
      queueMicrotask(() => emitRecv({ id: msg.id, error: { code: -32000, message: '远端归档失败' } }, params?.agent, params?.targetId))
      return Promise.resolve({})
    })

    try {
      const failures = await useCodex.getState().archiveProjectThreads(targetId, cwd, threads)
      expect(failures).toEqual(new Map([
        ['codex:blocked', '远端归档失败'],
        ['codex:running', '请先停止对话并处理审批或排队消息'],
      ]))
      expect(callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'thread/archive')
        .map(([, params]) => [params.targetId, params.agent, params.msg.params.threadId])).toEqual([
        [targetId, 'codex', 'shared'], [targetId, 'codex', 'blocked'], [targetId, 'claude', 'shared'],
      ])
      expect(useCodex.getState().currentThreadId).toBe('shared')
      expect(threadListFor(useCodex.getState(), 'local', cwd)?.threads).toEqual(threads)
      expect(threadListFor(useCodex.getState(), targetId, cwd)?.threads.map(({ id }) => id)).toEqual(['blocked', 'running'])
      expect(refreshThreads.mock.calls).toEqual([[{ targetId, cwd }]])
    } finally {
      useCodex.setState({ refreshThreads: originalRefresh })
    }
  })

  it('自动归档在设置保存后检查本机，跳过当前、置顶和仍在运行的会话', async () => {
    const settingsBefore = useSettings.getState()
    const targetsBefore = useTargets.getState()
    useThreadPrefs.getState().setPinned('local', 'codex:pinned', true)
    mockHistory([
      oldThread('old'), oldThread('open'), oldThread('pinned'),
      { ...oldThread('running'), status: { type: 'active' } },
    ], [oldThread('claude-old')])
    useCodex.setState({ currentThreadId: 'open' })
    useSettings.setState({ loaded: true, saving: false, settings: defaultAppSettings() })
    useTargets.setState({ states: { local: { id: 'local', state: 'ready' }, remote: { id: 'remote', state: 'ready' } } })
    const stop = useCodex.getState().init()
    try {
      const settings = defaultAppSettings()
      settings.general.autoArchiveDays = 1
      useSettings.setState({ settings, saving: true })
      // 初始化时会拉取目标机的共享未读列表，此外不应有其他调用。
      expect(callMock.mock.calls.filter(([, params]) => params?.method !== 'thread.unread.list')).toEqual([])
      useSettings.setState({ saving: false })
      await vi.waitFor(() => {
        // Claude 也写到目标机，不再只记本地隐藏。
        expect(useThreadPrefs.getState().byTarget.local?.hidden['claude:claude-old']).toBeUndefined()
        const calls = callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'thread/archive')
        expect(calls.map(([, { targetId, agent, msg }]) => [targetId, agent, msg.params.threadId]).sort())
          .toEqual([['local', 'claude', 'claude-old'], ['local', 'codex', 'old']])
      })
      expect(useCodex.getState().currentThreadId).toBe('open')
    } finally {
      stop()
      useSettings.setState(settingsBefore)
      useTargets.setState(targetsBefore)
    }
  })
})

it('确认后在侧栏会话所在目标永久删除待审批的 Codex 对话', async () => {
  const store = useCodex.getState
  const chat = { targetId: 'remote', agent: 'codex', threadId: 'shared-id' } as const
  const key = pendingSendKey(chat)
  const pendingSends = { [key]: [{ id: 1, text: '待发送', input: [], overrides: {} }] }
  await store().ensureOpen(chat.targetId, chat.agent)
  emitRecv({ method: 'thread/status/changed', params: {
    threadId: chat.threadId, status: { type: 'active', activeFlags: ['waitingOnApproval'] },
  } }, chat.agent, chat.targetId)
  useCodex.setState({ currentThreadId: chat.threadId, pendingSends })
  const deletes = () => callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'thread/delete')

  await expect(store().deleteThread(chat.threadId, chat.agent, { ...chat, allowRunning: false })).resolves.toBe(false)
  await expect(store().deleteThread(chat.threadId, chat.agent, { ...chat, allowRunning: true })).resolves.toBe(false)
  expect(store().notice).toContain('请先处理待发送的消息')
  expect(store().pendingSends).toEqual(pendingSends)
  expect(deletes()).toHaveLength(0)

  useCodex.setState({ pendingSends: {} })
  const closed = Promise.withResolvers<void>()
  const closeTerminal = vi.fn(() => closed.promise)
  const removal = store().deleteThread(chat.threadId, chat.agent, { ...chat, allowRunning: true, closeTerminal })
  expect(closeTerminal).toHaveBeenCalledOnce()
  expect(deletes()).toHaveLength(0)
  closed.resolve()
  await expect(removal).resolves.toBe(true)
  expect(deletes()).toEqual([['codex.send', expect.objectContaining({
    targetId: 'remote', msg: expect.objectContaining({ method: 'thread/delete', params: { threadId: chat.threadId } }),
  })]])
  expect(store().currentThreadId).toBe(chat.threadId)
})

it('从未打开过的 Claude 会话读取活动轮次，等待停止后再永久删除', async () => {
  const store = useCodex.getState
  const chat = { targetId: 'remote', agent: 'claude', threadId: 'live-claude' } as const
  const turn = { id: 'active-turn', status: 'inProgress', items: [] }
  const methods: string[] = []
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    const msg = params?.msg
    if (msg?.method === 'thread/read') {
      methods.push(msg.method)
      emitRecv({ id: msg.id, result: { thread: { id: chat.threadId, status: { type: 'active' }, turns: [turn] } } }, chat.agent, chat.targetId)
      return {}
    }
    if (msg?.method === 'turn/interrupt' || msg?.method === 'thread/delete') methods.push(msg.method)
    return fakeCall(method, params)
  })

  const removal = store().deleteThread(chat.threadId, chat.agent, { ...chat, allowRunning: true })
  await vi.waitFor(() => expect(methods).toEqual(['thread/read', 'turn/interrupt']))
  expect(callMock.mock.calls.find(([, params]) => params?.msg?.method === 'turn/interrupt')?.[1])
    .toMatchObject({ targetId: chat.targetId, agent: chat.agent, msg: { params: { threadId: chat.threadId, turnId: turn.id } } })
  emitRecv({ method: 'turn/completed', params: { threadId: chat.threadId, turn: { ...turn, status: 'interrupted' } } }, chat.agent, chat.targetId)
  await expect(removal).resolves.toBe(true)
  expect(methods).toEqual(['thread/read', 'turn/interrupt', 'thread/delete'])
})

it.each([
  { agent: 'codex', hasEnded: false },
  { agent: 'claude', hasEnded: true },
  { agent: 'pi', hasEnded: true },
  { agent: 'pi', hasEnded: false },
] as const)('从未打开的运行中对话创建分支（$agent，已有已结束轮次：$hasEnded）', async ({ agent, hasEnded }) => {
  const store = useCodex.getState
  const threadId = 'source'
  const cwd = '/work'
  const activeStatus = { type: 'active', activeFlags: [] }
  const source = { id: threadId, cwd, status: activeStatus, turns: [] }
  const threads = toThreadSummaries([source], agent)
  useCodex.setState({ currentCwd: cwd, threadLists: {
    [JSON.stringify(['local', cwd])]: { targetId: 'local', cwd, threads, error: null, loading: false },
  } })
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method !== 'codex.send' || !msg) return fakeCall(method, params)
    const reply = (result: unknown) => emitRecv({ id: msg.id, result }, params?.agent, params?.targetId)
    switch (msg.method) {
      case 'thread/read': reply({ thread: source }); break
      case 'thread/turns/list': reply({ data: [
        { id: 'live', status: 'inProgress', items: [] },
        ...(hasEnded ? [{ id: 'last-ended', status: 'completed', items: [] }] : []),
      ], nextCursor: null }); break
      case 'thread/fork': reply({ thread: { id: 'branch', cwd, status: { type: 'idle' }, turns: [] } }); break
      default: return fakeCall(method, params)
    }
    return {}
  })

  const canBranch = agent === 'codex' || hasEnded
  await expect(store().forkThread(threadId, agent)).resolves.toBe(canBranch)
  const requests = callMock.mock.calls.flatMap(([, params]) => params?.msg ? [params.msg] : [])
  expect(requests.find(({ method }) => method === 'thread/fork')?.params).toEqual(
    agent === 'codex' ? { threadId } : hasEnded ? { threadId, lastTurnId: 'last-ended' } : undefined,
  )
  expect(requests.some(({ method }) => method === 'thread/read')).toBe(agent !== 'codex')
  expect(requests.some(({ method }) => method === 'turn/interrupt')).toBe(false)
  expect(store().currentThreadId).toBe(canBranch ? 'branch' : null)
  if (!canBranch) expect(store().notice).toBe('请等待首轮对话结束后再创建分支')
})

it('本机和各远端的新会话独立选择默认 Agent', async () => {
  const previous = useSettings.getState().settings
  const settings = defaultAppSettings()
  settings.defaultAgents = { local: 'claude', remote: 'pi', disabled: 'pi' }
  settings.agents.disabled = { pi: { enabled: false }, codex: { enabled: false } }
  settings.agents.allDisabled = { pi: { enabled: false }, codex: { enabled: false }, claude: { enabled: false } }
  useSettings.setState({ settings })
  const chat = useCodex.getState
  try {
    chat().setContext('local', '/local')
    expect(chat().currentAgent).toBe('claude')
    chat().setDraftAgent('codex')
    expect(chat().currentAgent).toBe('codex')
    chat().startDraft()
    expect(chat().currentAgent).toBe('claude')
    chat().setContext('remote', '/remote')
    expect(chat().currentAgent).toBe('pi')
    chat().setContext('another-remote', '/remote')
    expect(chat().currentAgent).toBe('codex')
    chat().setContext('disabled', '/remote')
    expect(chat().currentAgent).toBe('claude')
    chat().setContext('allDisabled', '/remote')
    await expect(chat().send('你好')).resolves.toBe(false)
    expect(chat().error).toContain('停用')
    expect(callMock).not.toHaveBeenCalled()
  } finally {
    useSettings.setState({ settings: previous })
  }
})

it.each([
  { unavailable: false, expected: 'claude' },
  { unavailable: true, expected: 'codex' },
])('探测只在手动选择的 Agent 已确认不可用时回落 ($unavailable)', async ({ unavailable, expected }) => {
  const previous = useSettings.getState().settings
  const settings = defaultAppSettings()
  settings.defaultAgents = { local: 'codex' }
  useSettings.setState({ settings })
  const store = useCodex.getState
  let finishProbe!: () => void
  const opened = new Promise<void>((resolve) => { finishProbe = resolve })
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    if (method === 'server.req' && params?.method === 'codex.open' && params.params?.agent === 'claude') {
      await opened
      if (unavailable) throw new Error('claude not found')
    }
    return fakeCall(method, params)
  })
  try {
    store().setContext('local', null)
    const probe = store().probeAgents('local')
    store().setDraftAgent('claude')
    expect(store().currentAgent).toBe('claude')
    finishProbe()
    await probe
    expect(store().currentAgent).toBe(expected)
    store().startDraft()
    expect(store().currentAgent).toBe('codex')
  } finally {
    useSettings.setState({ settings: previous })
  }
})

it('恢复的项目在当前连接就绪后加载会话', () => {
  const stop = useCodex.getState().init()
  const refresh = vi.spyOn(useCodex.getState(), 'refreshThreads').mockResolvedValue()
  try {
    useCodex.getState().setContext('local', '/restored')
    for (const cb of listeners.get('target.state') ?? []) cb({ id: 'remote', state: 'ready' })
    expect(refresh).not.toHaveBeenCalled()
    for (const cb of listeners.get('target.state') ?? []) cb({ id: 'local', state: 'ready' })
    expect(refresh).toHaveBeenCalledTimes(1)
  } finally {
    refresh.mockRestore()
    stop()
  }
})

it('目标就绪与重连只探测 Codex，实际打开时预取 Codex 模型', async () => {
  const stop = useCodex.getState().init()
  const targetId = 'remote'
  let version = 1
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method !== 'codex.send' || msg?.method !== 'model/list') return fakeCall(method, params)
    const agent = params?.agent ?? 'codex'
    const model = `${agent}-model-v${version}`
    queueMicrotask(() => emitRecv({ id: msg.id, result: { data: [{ model }] } }, agent, params?.targetId))
    return {}
  })
  const changeTargetState = (state: 'ready' | 'connecting') => {
    for (const cb of listeners.get('target.state') ?? []) cb({ id: targetId, state })
  }
  const modelNames = () => (['codex', 'claude', 'pi'] as const).map((agent) =>
    useModels.getState().lists[sessionKey(targetId, agent)]?.models[0]?.model)
  try {
    changeTargetState('ready')
    await vi.waitFor(() => expect(modelNames()).toEqual([undefined, 'claude-model-v1', 'pi-model-v1']))
    expect(callMock.mock.calls.some(([, params]) => params?.method === 'codex.open' && params.params?.agent === 'codex')).toBe(false)
    await expect(useCodex.getState().ensureOpen(targetId)).resolves.toBe(true)
    await vi.waitFor(() => expect(modelNames()[0]).toBe('codex-model-v1'))
    changeTargetState('connecting')
    expect(modelNames()).toEqual([undefined, undefined, undefined])
    version = 2
    changeTargetState('ready')
    await vi.waitFor(() => expect(modelNames()).toEqual([undefined, 'claude-model-v2', 'pi-model-v2']))
    expect(callMock.mock.calls.filter(([, params]) => params?.method === 'codex.open' && params.params?.agent === 'codex')).toHaveLength(1)
  } finally {
    stop()
  }
})

it('同范围会话列表复用在途请求，不同目标和目录仍各自加载', async () => {
  const replies: { targetId: string; cwd?: string; respond: (threadId: string) => void }[] = []
  callMock.mockImplementation((method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method === 'codex.send' && msg?.method === 'thread/list') {
      const targetId = params?.targetId ?? 'local'
      const agent = params?.agent ?? 'codex'
      const cwd = msg.params?.cwd
      const respond = (threadId: string) => emitRecv({
        id: msg.id, result: { data: threadId ? [{ id: threadId, cwd }] : [] },
      }, agent, targetId)
      if (agent === 'codex') replies.push({ targetId, cwd, respond })
      else queueMicrotask(() => respond(''))
      return Promise.resolve({})
    }
    return fakeCall(method, params)
  })

  const store = useCodex.getState
  store().setContext('local', '/a')
  const oldA = store().refreshThreads()
  await vi.waitFor(() => expect(replies).toHaveLength(1))

  store().setContext('local', '/b')
  const b = store().refreshThreads()
  const remoteB = store().refreshThreads({ targetId: 'remote', cwd: '/b' })
  const newA = store().refreshThreads({ targetId: 'local', cwd: '/a' })
  expect(newA).toBe(oldA)
  await vi.waitFor(() => expect(replies).toHaveLength(3))

  replies.findLast((reply) => reply.cwd === '/a')?.respond('new-a')
  replies.find((reply) => reply.targetId === 'remote')?.respond('remote-b')
  replies.find((reply) => reply.targetId === 'local' && reply.cwd === '/b')?.respond('local-b')
  await Promise.all([b, remoteB, newA, oldA])

  expect(threadListFor(store(), 'local', '/a')?.threads.map(({ id }) => id)).toEqual(['new-a'])
  expect(threadListFor(store(), 'remote', '/b')?.threads.map(({ id }) => id)).toEqual(['remote-b'])
  expect(currentThreads(store()).map(({ id }) => id)).toEqual(['local-b'])
})

it('更新 Server 后立即重查原项目，旧连接的在途列表和排队项目不占用新连接', async () => {
  const store = useCodex.getState
  const stop = store().init()
  const replies: Array<(id: string) => void> = []
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    const msg = params?.msg
    if (msg?.method !== 'thread/list' || params?.agent !== 'codex') return fakeCall(method, params)
    replies.push((id) => emitRecv({ id: msg.id, result: { data: [{ id, cwd: msg.params?.cwd }] } }))
    return {}
  })
  try {
    store().setContext('local', '/a')
    const old = ['/a', '/b', '/c'].map((cwd) => store().refreshThreads({ targetId: 'local', cwd }))
    await vi.waitFor(() => expect(replies).toHaveLength(2))
    for (const cb of listeners.get('target.state') ?? []) cb({ id: 'local', state: 'deploying' })
    for (const cb of listeners.get('server.evt') ?? []) cb({ targetId: 'local', name: 'server.restarted' })
    for (const cb of listeners.get('target.state') ?? []) cb({ id: 'local', state: 'ready' })
    await vi.waitFor(() => expect(replies).toHaveLength(3))
    expect(threadListFor(store(), 'local', '/c')?.loading).toBe(false)
    const current = store().refreshThreads()
    replies[2]!('new')
    await current
    replies[0]!('old-a')
    replies[1]!('old-b')
    await Promise.all(old)
    expect(replies).toHaveLength(3)
    expect(currentThreads(store()).map(({ id }) => id)).toEqual(['new'])
  } finally {
    stop()
  }
})

it('两个项目占满并发时，先加载等待过程中切到的项目', async () => {
  const store = useCodex.getState
  const starts: string[] = []
  const replies: Array<() => void> = []
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    const msg = params?.msg
    if (msg?.method !== 'thread/list' || params?.agent !== 'codex') return fakeCall(method, params)
    starts.push(msg.params?.cwd ?? '')
    const reply = () => emitRecv({ id: msg.id, result: { data: [] } })
    if (starts.length <= 2) replies.push(reply)
    else queueMicrotask(reply)
    return {}
  })
  const lists = ['/a', '/b', '/c', '/d'].map((cwd) => store().refreshThreads({ targetId: 'local', cwd }))
  await vi.waitFor(() => expect(starts).toEqual(['/a', '/b']))
  store().setContext('local', '/d', true)
  replies[0]!()
  await lists[3]
  replies[1]!()
  await Promise.all(lists)
  expect(starts).toEqual(['/a', '/b', '/d', '/c'])
})

it('两个项目的 Claude 请求未返回时，后面的项目已可打开 Codex 和 pi 对话', async () => {
  const store = useCodex.getState
  const blocked: Array<() => void> = []
  let hold = true
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    const msg = params?.msg
    if (msg?.method !== 'thread/list') return fakeCall(method, params)
    const cwd = msg.params!.cwd!
    const agent = params!.agent!
    const reply = () => emitRecv({ id: msg.id, result: { data: [{ id: agent + cwd, cwd }] } }, agent)
    if (agent === 'claude' && hold) blocked.push(reply)
    else queueMicrotask(reply)
    return {}
  })
  const lists = ['/a', '/b', '/c', '/d'].map((cwd) => store().refreshThreads({ targetId: 'local', cwd }))
  store().setContext('local', '/d', true)
  const listed = () => currentThreads(store()).map((row) => row.id).sort()
  try {
    await vi.waitFor(() => expect(listed()).toEqual(['codex/d', 'pi/d']))
    expect(blocked).toHaveLength(2)
  } finally {
    hold = false
    for (const reply of blocked) reply()
    await Promise.all(lists)
  }
  expect(listed()).toEqual(['claude/d', 'codex/d', 'pi/d'])
})

it('跨项目切换复用 15 秒内的列表，手动刷新和超时后重新读取', async () => {
  const store = useCodex.getState
  const calls = () => callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'thread/list')
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
  try {
    for (const cwd of ['/a', '/b']) await store().refreshThreads({ targetId: 'local', cwd })
    expect(calls()).toHaveLength(6)
    for (const cwd of ['/a', '/b', '/a']) store().setContext('local', cwd, true)
    await store().refreshThreads(undefined, { navigation: true })
    expect(calls()).toHaveLength(6)
    await store().refreshThreads()
    expect(calls()).toHaveLength(9)
    now.mockReturnValue(16_001)
    await store().refreshThreads(undefined, { navigation: true })
    expect(calls()).toHaveLength(12)
  } finally {
    now.mockRestore()
  }
})

it('Claude 和 pi 尚未就绪时先展示 Codex 的首批会话', async () => {
  const scope = { targetId: 'local', cwd: '/work' }
  let release!: () => void
  const slow = new Promise<void>((resolve) => { release = resolve })
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    if (params?.method === 'codex.open' && params.params?.agent !== 'codex') await slow
    const msg = params?.msg
    if (method === 'codex.send' && params?.agent === 'codex' && msg?.method === 'thread/list') {
      emitRecv({ id: msg.id, result: { data: [{ id: 'first', cwd: scope.cwd }] } })
      return {}
    }
    return fakeCall(method, params)
  })
  const store = useCodex.getState
  const listing = store().refreshThreads(scope)
  try {
    await vi.waitFor(() => expect(threadListFor(store(), scope.targetId, scope.cwd)).toMatchObject({
      loading: true, threads: [{ id: 'first', agent: 'codex' }],
    }))
    expect(callMock.mock.calls.filter(([, params]) => params?.method === 'codex.probe')).toHaveLength(1)
  } finally {
    release()
    await listing
  }
  expect(threadListFor(store(), scope.targetId, scope.cwd)).toMatchObject({ loading: false, error: null })
})

it('Codex 升级期间暂时不可用，装回后自动复查、补读列表并切回 Codex 草稿', async () => {
  const scope = { targetId: 'local', cwd: '/work' }
  let available = false
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    if (params?.method === 'codex.probe') return { available }
    const msg = params?.msg
    if (method === 'codex.send' && params?.agent === 'codex' && msg?.method === 'thread/list') {
      queueMicrotask(() => emitRecv({ id: msg.id, result: { data: [{ id: 'restored', cwd: scope.cwd }] } }))
      return {}
    }
    return fakeCall(method, params)
  })
  useTargets.setState({ states: { local: { state: 'ready' } } } as never)
  const store = useCodex.getState
  store().setContext(scope.targetId, scope.cwd)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await store().refreshThreads(scope)
    expect(store().agents.local?.codex.state).toBe('unavailable')
    expect(store().currentAgent).not.toBe('codex')
    expect(threadListFor(store(), scope.targetId, scope.cwd)?.threads).toEqual([])

    available = true
    await vi.advanceTimersByTimeAsync(5_000)
    vi.useRealTimers()
    await vi.waitFor(() => expect(threadListFor(store(), scope.targetId, scope.cwd)?.threads.map(({ id }) => id)).toEqual(['restored']))
    expect(store().agents.local?.codex.state).toBe('ready')
    expect(store().currentAgent).toBe('codex')
  } finally {
    vi.useRealTimers()
  }
})

it('Codex 装了但启动失败时，自动选择稳定落到 Claude，恢复后再选回 Codex', async () => {
  const scope = { targetId: 'local', cwd: '/work' }
  let broken = true
  const picked: string[] = []
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    if (params?.method === 'codex.open' && params.params?.agent === 'codex' && broken) {
      // 重试启动期间用户也可能点新建对话。
      picked.push(useCodex.getState().defaultAgentFor(scope.targetId))
      throw new Error('initialize failed')
    }
    return fakeCall(method, params)
  })
  useTargets.setState({ states: { local: { state: 'ready' } } } as never)
  const store = useCodex.getState
  expect(await store().ensureOpen(scope.targetId, 'codex')).toBe(false)
  await store().probeAgents(scope.targetId)
  expect(store().agents.local).toMatchObject({ codex: { state: 'error' }, claude: { state: 'ready' } })
  picked.length = 0

  await store().refreshThreads(scope)
  await store().probeAgents(scope.targetId, true)
  expect(picked.length).toBeGreaterThanOrEqual(2)
  expect(new Set(picked)).toEqual(new Set(['claude']))
  expect(store().defaultAgentFor(scope.targetId)).toBe('claude')

  broken = false
  await store().probeAgents(scope.targetId, true)
  expect(store().agents.local?.codex.state).toBe('ready')
  expect(store().defaultAgentFor(scope.targetId)).toBe('codex')
})

it.each(['codex', 'claude', 'pi'] as const)('%s 列表补页超时后保留缓存和已读页，重试成功后更新列表', async (agent) => {
  const store = useCodex.getState
  const scope = { targetId: 'local', cwd: '/work' }
  const row = (id: string, updatedAt: number) => ({ id, cwd: scope.cwd, updatedAt })
  const cached = toThreadSummaries([row('cached', 100)], agent)
  const list = () => threadListFor(store(), scope.targetId, scope.cwd)
  useCodex.setState({ threadLists: { [threadListKey(scope)]: { ...scope, threads: cached, loading: false, error: null } } })
  await store().ensureOpen(scope.targetId, agent)
  let timedOut = true
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method !== 'codex.send' || msg?.method !== 'thread/list' || params?.agent !== agent) return fakeCall(method, params)
    const reply = !timedOut ? { result: { data: [row('current', 400)] } }
      : !msg.params?.cursor ? { result: { data: [row('first', 300)], nextCursor: 'second' } }
      : msg.params.cursor === 'second' ? { result: { data: [row('second', 200)], nextCursor: 'third' } }
      : { error: { code: -32000, message: 'Codex request timed out: thread/list' } }
    emitRecv({ id: msg.id, ...reply }, agent, scope.targetId)
    return {}
  })

  await store().refreshThreads(scope)
  expect(list()?.threads.map(({ id }) => id)).toEqual(['first', 'second', 'cached'])
  expect(list()?.error).toContain('加载对话列表超时')
  timedOut = false
  await store().refreshThreads(scope)
  expect(list()?.threads.map(({ id }) => id)).toEqual(['current'])
  expect(list()?.error).toBeNull()
})

describe('审批会话隔离', () => {
  const approval = (id: string, threadId: string) => ({
    id, method: 'item/commandExecution/requestApproval', params: { threadId, command: 'echo test' },
  })
  const resolved = (id: string) => ({ method: 'serverRequest/resolved', params: { requestId: id } })

  it('草稿、缺少缓存的会话和切换过程不显示其他会话的审批', async () => {
    const store = useCodex.getState
    await store().ensureOpen('local', 'codex')
    emitRecv(approval('a-request', 'a'))

    expect(currentThreadApprovals(store())).toEqual([])
    useCodex.setState({ currentThreadId: 'unloaded' })
    expect(currentThreadApprovals(store())).toEqual([])
    useCodex.setState({ currentThreadId: 'a' })
    expect(currentThreadApprovals(store())).toMatchObject([{ requestId: 'a-request', threadId: 'a' }])

    const before = callMock.mock.calls.length
    const address = { targetId: 'local', agent: 'codex', threadId: 'a' } as const
    useCodex.setState({ openingThread: { ...address, threadId: 'b' } })
    expect(currentThreadApprovals(store())).toEqual([])
    await store().respondApproval(address, 'a-request', 'decline')
    useCodex.setState({ currentThreadId: 'b', openingThread: null })
    await store().respondApproval(address, 'a-request', 'decline')
    expect(callMock.mock.calls).toHaveLength(before)
    expect(store().error).toBeNull()

    useCodex.setState({ currentThreadId: 'a' })
    expect(currentThreadApprovals(store())).toMatchObject([{ requestId: 'a-request' }])
    await store().respondApproval(address, 'a-request', 'decline')
    expect(callMock).toHaveBeenLastCalledWith('codex.send', {
      targetId: 'local', agent: 'codex', msg: { id: 'a-request', result: { decision: 'decline' } },
    })
    expect(currentThreadApprovals(store())).toMatchObject([{ requestId: 'a-request' }])
    emitRecv(resolved('a-request'))
    expect(currentThreadApprovals(store())).toEqual([])
  })

  it('发送被拒绝时保留审批并可重试，确认前防止重复提交', async () => {
    const store = useCodex.getState
    const address = { targetId: 'local', agent: 'codex', threadId: 'a' } as const
    await store().ensureOpen('local', 'codex')
    useCodex.setState({ currentThreadId: 'a' })
    emitRecv(approval('a-request', 'a'))
    const submissions = () => store().sessions[sessionKey('local', 'codex')]?.approvalSubmissions
    let rejectDelivery!: (error: Error) => void
    const delivery = new Promise<unknown>((_, reject) => { rejectDelivery = reject })
    callMock.mockImplementation((method: string, params?: CallParams) => {
      if (method === 'codex.send' && params?.msg && !params.msg.method) return delivery
      return fakeCall(method, params)
    })

    const submit = store().respondApproval(address, 'a-request', 'decline')
    expect(submissions()?.has('a-request')).toBe(true)
    await expect(store().respondApproval(address, 'a-request', 'decline')).resolves.toBe(false)
    expect(callMock.mock.calls.filter(([method, params]) => method === 'codex.send' && !params.msg.method)).toHaveLength(1)
    rejectDelivery(new Error('模拟发送失败'))
    await expect(submit).resolves.toBe(false)
    expect(store().error).toContain('模拟发送失败')
    expect(submissions()).toBeUndefined()
    expect(currentThreadApprovals(store())).toMatchObject([{ requestId: 'a-request' }])

    callMock.mockImplementation(fakeCall)
    await expect(store().respondApproval(address, 'a-request', 'decline')).resolves.toBe(true)
    expect(store().error).toBeNull()
    expect(submissions()?.has('a-request')).toBe(true)
    expect(currentThreadApprovals(store())).toMatchObject([{ requestId: 'a-request' }])
    emitRecv(resolved('a-request'))
    expect(submissions()).toBeUndefined()
    expect(currentThreadApprovals(store())).toEqual([])
  })

  it('相同会话和审批 ID 在不同目标或 Agent 间独立', async () => {
    const store = useCodex.getState
    for (const [target, agent] of [['local', 'codex'], ['remote', 'codex'], ['local', 'claude']] as const) {
      await store().ensureOpen(target, agent)
      emitRecv(approval('same-request', 'same-thread'), agent, target)
    }
    useCodex.setState({ currentThreadId: 'same-thread', currentTargetId: 'remote' })
    const local = { targetId: 'local', agent: 'codex', threadId: 'same-thread' } as const
    const remote = { ...local, targetId: 'remote' }
    const before = callMock.mock.calls.length
    await store().respondApproval(local, 'same-request', 'decline')
    expect(callMock.mock.calls).toHaveLength(before)
    await store().respondApproval(remote, 'same-request', 'decline')
    expect(callMock).toHaveBeenLastCalledWith('codex.send', {
      targetId: 'remote', agent: 'codex', msg: { id: 'same-request', result: { decision: 'decline' } },
    })
    emitRecv(resolved('same-request'), 'codex', 'remote')
    expect(currentThreadApprovals(store())).toEqual([])
    useCodex.setState({ currentTargetId: 'local' })
    expect(currentThreadApprovals(store())).toMatchObject([{ requestId: 'same-request' }])
    useCodex.setState({ currentAgent: 'claude' })
    expect(currentThreadApprovals(store())).toMatchObject([{ requestId: 'same-request' }])
  })

  it('侧聊只显示自己的审批，收起后保留待处理请求', async () => {
    const store = useCodex.getState
    useCodex.setState({ currentThreadId: 'parent' })
    await store().ensureOpen('local', 'codex')
    store().openSideChat()
    const key = currentChatKey(store())
    useCodex.setState({ sideChats: { [key]: { ...store().sideChats[key]!, threadId: 'side' } } })
    emitRecv(approval('main-request', 'parent'))
    emitRecv(approval('side-request', 'side'))

    expect(currentThreadApprovals(store())).toMatchObject([{ requestId: 'main-request' }])
    expect(currentSideApprovals(store())).toMatchObject([{ requestId: 'side-request' }])
    const side = { targetId: 'local', agent: 'codex', threadId: 'side' } as const
    store().closeSideChat()
    const before = callMock.mock.calls.length
    await store().respondApproval(side, 'side-request', 'decline')
    expect(callMock.mock.calls).toHaveLength(before)
    expect(currentSideApprovals(store())).toEqual([])

    store().openSideChat()
    expect(currentSideApprovals(store())).toMatchObject([{ requestId: 'side-request' }])
    await store().respondApproval(side, 'side-request', 'decline')
    expect(callMock).toHaveBeenLastCalledWith('codex.send', {
      targetId: 'local', agent: 'codex', msg: { id: 'side-request', result: { decision: 'decline' } },
    })
    emitRecv(resolved('side-request'))
    expect(currentSideApprovals(store())).toEqual([])
    expect(currentThreadApprovals(store())).toMatchObject([{ requestId: 'main-request' }])
  })
})

describe('输入框草稿标识', () => {
  const key = () => composerDraftKey(useCodex.getState())

  it('再次打开同一项目的新对话时复用草稿，区分每次导航', () => {
    const first = key()
    const revision = useCodex.getState().composerDraftRevision
    useCodex.getState().startDraft('codex')
    expect(key()).toBe(first)
    expect(useCodex.getState().composerDraftRevision).toBeGreaterThan(revision)
  })

  it('切换 Agent 时保留输入草稿，只重置权限选择', () => {
    const first = key()
    const accessRevision = useCodex.getState().access.draftRevision
    useCodex.getState().setDraftAgent('claude')
    expect(useCodex.getState().currentAgent).toBe('claude')
    expect(useCodex.getState().access.draftRevision).toBeGreaterThan(accessRevision)
    expect(key()).toBe(first)
    useCodex.getState().setDraftAgent('codex')
    expect(key()).toBe(first)
  })

  it('切回已打开的会话时恢复其草稿标识', () => {
    useCodex.setState({ currentThreadId: 'first' })
    const first = key()
    useCodex.setState({ currentThreadId: 'second' })
    expect(key()).not.toBe(first)
    useCodex.getState().startDraft('codex')
    expect(key()).not.toBe(first)
    useCodex.setState({ currentThreadId: 'first' })
    expect(key()).toBe(first)
  })
})

describe('输入框 Agent 错误', () => {
  const store = useCodex.getState

  it('远端缺少 Codex 时，切到 Claude 会清除 Codex 的发送错误并保留草稿', async () => {
    let finishClaude!: () => void
    const claude = new Promise((resolve) => {
      finishClaude = () => resolve({ initialize: {}, lastSeq: 0, capabilities: { chat: true } })
    })
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      if (method === 'server.req' && params?.method === 'codex.open') {
        if (params.params?.agent === 'claude') return claude
        throw new Error(`${params.params?.agent} not found`)
      }
      return fakeCall(method, params)
    })
    store().setContext('remote', '/project')
    const draftKey = composerDraftKey(store())
    const probing = store().probeAgents('remote')
    const sending = store().send('你好')

    await expect(sending).resolves.toBe(false)
    expect(store().error).toContain('远端未找到 codex')
    finishClaude()
    await probing

    expect(store().currentAgent).toBe('claude')
    expect(store().error).toBeNull()
    expect(composerDraftKey(store())).toBe(draftKey)
    await expect(store().send('你好')).resolves.toBe(true)
    expect(callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'turn/start')
      .map(([, params]) => [params.targetId, params.agent])).toEqual([['remote', 'claude']])
    await store().refreshThreads()
  })

  it('切到另一个目标的 Claude 草稿后忽略旧 Codex 发送的迟到错误', async () => {
    let failCodex!: () => void
    const opening = new Promise<never>((_, reject) => {
      failCodex = () => reject(new Error('codex not found'))
    })
    callMock.mockImplementation((method: string, params?: CallParams) =>
      method === 'server.req' && params?.method === 'codex.open' ? opening : fakeCall(method, params))
    useCodex.setState({ agents: {
      local: { codex: { state: 'unavailable' }, claude: { state: 'ready' }, pi: { state: 'unavailable' } },
    } })
    store().setContext('remote', '/old')
    const sending = store().send('你好')
    store().setContext('local', '/new')
    expect(store().currentAgent).toBe('claude')
    failCodex()

    await expect(sending).resolves.toBe(false)
    expect(store().sessions[sessionKey('remote', 'codex')]?.openError).toContain('远端未找到 codex')
    expect(store().error).toBeNull()
  })

  const failCodexOpen = () => callMock.mockImplementation(async (method: string, params?: CallParams) => {
    if (method === 'server.req' && params?.method === 'codex.open' && params.params?.agent === 'codex') {
      throw new Error('codex not found')
    }
    return fakeCall(method, params)
  })

  it('打开 Codex 会话失败时，报错不写进仍在显示的其他对话', async () => {
    failCodexOpen()
    store().setContext('remote', '/project')
    useCodex.setState({ currentAgent: 'claude', currentThreadId: 'claude-thread' })

    await store().openThread('codex-thread', 'codex')

    expect(store().currentThreadId).toBe('claude-thread')
    expect(store().error).toBeNull()
    expect(store().notice).toContain('远端未找到 codex')
  })

  it('侧栏操作非当前会话失败时改用提示，当前会话失败仍写入输入框', async () => {
    failCodexOpen()
    store().setContext('remote', '/project')
    useCodex.setState({ currentAgent: 'claude', currentThreadId: 'claude-thread' })

    await expect(store().renameThread('codex-thread', 'codex', '新名')).resolves.toBe(false)
    expect(store().error).toBeNull()
    expect(store().notice).toContain('远端未找到 codex')

    useCodex.setState({ currentAgent: 'codex', currentThreadId: 'codex-thread', notice: null })
    await expect(store().renameThread('codex-thread', 'codex', '新名')).resolves.toBe(false)
    expect(store().error).toContain('远端未找到 codex')
  })
})

it('连接后预取 pi 模型，首条消息才创建会话并使用所选模型', async () => {
  const originalModels = useModels.getState()
  const key = sessionKey('local', 'pi')
  const model = { id: 'provider/model', model: 'provider/model', displayName: '测试模型' }
  callMock.mockImplementation((method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method === 'codex.send' && msg?.method === 'model/list' && msg.id !== undefined) {
      queueMicrotask(() => emitRecv({ id: msg.id, result: { data: [model] } }, 'pi'))
      return Promise.resolve({})
    }
    return fakeCall(method, params)
  })
  const store = useCodex.getState
  useModels.setState({ lists: {} })
  const requests = () => callMock.mock.calls.flatMap(([method, params]) => method === 'codex.send' ? [params.msg] : [])
  try {
    expect(await store().ensureOpen('local', 'pi')).toBe(true)
    await vi.waitFor(() => expect(useModels.getState().lists[key]?.models).toHaveLength(1))
    store().startDraft('pi')
    expect(store().currentThreadId).toBeNull()
    expect(requests().some((msg) => msg.method === 'thread/start' || msg.method === 'turn/start')).toBe(false)

    useModels.getState().setPrefs('pi', { model: model.model })
    expect(await store().send('首条消息')).toBe(true)
    expect(requests().filter((msg) => msg.method === 'thread/start')).toHaveLength(1)
    expect(requests()).toContainEqual(expect.objectContaining({
      method: 'turn/start',
      params: expect.objectContaining({ threadId: 't1', model: model.model }),
    }))
  } finally {
    useModels.setState(originalModels)
  }
})

it('新会话沿用最近确认发送的配置，排队按入队时的配置发送', async () => {
  const originalModels = useModels.getState()
  const chat = useCodex.getState
  const threadId = 'model-source'
  const model = (id: string) => ({ model: id, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] })
  let turnCount = 0
  let rejectSend = false
  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method === 'codex.send' && msg?.method === 'model/list') {
      emitRecv({ id: msg.id, result: { data: [model('a'), model('b')] } })
      return {}
    }
    if (method === 'codex.send' && msg?.method === 'turn/start') {
      emitRecv(rejectSend
        ? { id: msg.id, error: { code: -32603, message: '发送失败' } }
        : { id: msg.id, result: { turn: { id: `model-turn-${++turnCount}`, status: 'inProgress', items: [] } } })
      return {}
    }
    return fakeCall(method, params)
  })
  const finishTurn = () => emitRecv({ method: 'turn/completed', params: {
    threadId, turn: { id: `model-turn-${turnCount}`, status: 'completed', items: [] },
  } })
  const setPrefs = (model: string, effort: string, id: string | null = threadId) => {
    useModels.getState().setPrefs('codex', { model, effort }, { targetId: 'local', threadId: id })
  }
  const defaults = () => useModels.getState().prefs.codex

  try {
    useModels.setState({ prefs: {}, draftPrefs: {}, threadPrefs: {}, lists: {} })
    await chat().ensureOpen('local', 'codex')
    await vi.waitFor(() => expect(useModels.getState().lists['codex:local']?.models).toHaveLength(2))
    emitRecv({ method: 'thread/started', params: { thread: { id: threadId, status: { type: 'idle' }, turns: [] } } })
    useCodex.setState({ currentThreadId: threadId })
    setPrefs('a', 'high')
    setPrefs('b', 'low', 'another-thread')
    expect(defaults()).toBeUndefined()
    await expect(chat().send('继续旧对话')).resolves.toBe(true)
    expect(defaults()).toMatchObject({ model: 'a', effort: 'high' })

    setPrefs('b', 'low')
    await expect(chat().send('排队')).resolves.toBe(true)
    expect(defaults()).toMatchObject({ model: 'a', effort: 'high' })
    setPrefs('a', 'low')
    finishTurn()
    await vi.waitFor(() => expect(defaults()).toMatchObject({ model: 'b', effort: 'low' }))
    finishTurn()

    rejectSend = true
    await expect(chat().send('失败的发送')).resolves.toBe(false)
    expect(defaults()).toMatchObject({ model: 'b', effort: 'low' })
    rejectSend = false
    chat().startDraft('codex')
    setPrefs('a', 'high', null)
    chat().startDraft('codex')
    // 冷启动时首发也要等到模型目录就绪，才能验证已保存的选择是否可用。
    useModels.getState().invalidate('local', 'codex')
    await expect(chat().send('新对话')).resolves.toBe(true)
    const sends = callMock.mock.calls.filter(([method, params]) => method === 'codex.send' && params?.msg?.method === 'turn/start')
    expect(sends.map(([, params]) => params.msg.params)).toMatchObject([
      { threadId, model: 'a', effort: 'high' },
      { threadId, model: 'b', effort: 'low' },
      { threadId, model: 'a', effort: 'low' },
      { threadId: 't1', model: 'b', effort: 'low' },
    ])
  } finally {
    useModels.setState(originalModels)
  }
})

it('桌面打开只加载最近页，向前加载时保留当前选中的会话', async () => {
  const cursors: (string | null | undefined)[] = []
  const limits: number[] = []
  callMock.mockImplementation((method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method !== 'codex.send' || !msg) return fakeCall(method, params)
    if (msg.method === 'thread/resume') {
      queueMicrotask(() => emitRecv({ id: msg.id, result: { thread: { id: 'history', status: { type: 'idle' }, turns: [] } } }))
    } else if (msg.method === 'thread/turns/list') {
      const cursor = msg.params?.cursor
      cursors.push(cursor)
      limits.push(msg.params!.limit!)
      const id = cursor ? 'older' : 'recent'
      const turn = { id, status: 'completed', items: [{ id, type: 'agentMessage', text: id }] }
      queueMicrotask(() => emitRecv({ id: msg.id, result: { data: [turn], nextCursor: cursor ? null : 'previous' } }))
    } else {
      return fakeCall(method, params)
    }
    return Promise.resolve({})
  })
  const store = useCodex.getState
  await store().openThread('history')
  expect(store().currentThreadId).toBe('history')
  expect(cursors).toEqual([null])
  expect(viewItems('history').map(({ id }) => id)).toEqual(['recent'])
  const captureScroll = vi.fn()
  await store().loadEarlierHistory(captureScroll)
  expect(captureScroll).toHaveBeenCalledOnce()
  expect(cursors).toEqual([null, 'previous'])
  expect(limits).toEqual([8, 32])
  expect(store().currentThreadId).toBe('history')
  expect(viewItems('history').map(({ id }) => id)).toEqual(['older', 'recent'])
})

it('侧边分支加载自己的更早历史，切走时丢弃迟到的页', async () => {
  await useCodex.getState().ensureOpen('local', 'codex')
  const sessionId = sessionKey('local', 'codex')
  const parent = { targetId: 'local', agent: 'codex', threadId: 'parent' } as const
  useCodex.setState({ currentThreadId: parent.threadId })
  const ownerKey = currentChatKey(useCodex.getState())
  useCodex.setState((state) => {
    const session = state.sessions[sessionId]!
    return {
      sideChats: { [ownerKey]: { ...newSideChat(parent, null), open: true, forked: true, threadId: 'branch' } },
      sessions: { ...state.sessions, [sessionId]: { ...session, state: { threads: {
        [parent.threadId]: { id: parent.threadId, status: 'idle', activeTurnId: null, items: [], pendingApprovals: [] },
        branch: { id: 'branch', status: 'idle', activeTurnId: null, items: [], pendingApprovals: [], historyCursor: { turns: 'older' } },
      } } } },
    }
  })
  const replies: Array<() => void> = []
  const cursors: Array<string | null | undefined> = []
  callMock.mockImplementation((method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method !== 'codex.send' || msg?.method !== 'thread/turns/list') return fakeCall(method, params)
    expect(msg.params?.threadId).toBe('branch')
    cursors.push(msg.params?.cursor)
    replies.push(() => emitRecv({ id: msg.id, result: {
      data: [{ id: 'old-turn', status: 'completed', items: [{ id: 'old-item', type: 'agentMessage', text: '旧消息' }] }],
      nextCursor: 'older-again',
    } }))
    return Promise.resolve({})
  })

  const capture = vi.fn()
  const first = useCodex.getState().loadEarlierHistory(capture, ownerKey)
  replies.shift()?.()
  await first
  expect(capture).toHaveBeenCalledOnce()
  expect(viewItems('branch').map(({ id }) => id)).toEqual(['old-item'])
  expect(viewItems(parent.threadId)).toEqual([])

  const second = useCodex.getState().loadEarlierHistory(capture, ownerKey)
  useCodex.setState({ currentThreadId: 'other' })
  replies.shift()?.()
  await second
  expect(cursors).toEqual(['older', 'older-again'])
  expect(capture).toHaveBeenCalledOnce()
})

describe('发送时的乐观用户消息', () => {
  it('不等待 codex.open 回包就先显示气泡', async () => {
    const gate: { resolve?: (value: unknown) => void } = {}
    const open = new Promise<unknown>((resolve) => {
      gate.resolve = resolve
    })
    callMock.mockImplementation((method: string, params?: CallParams) =>
      method === 'server.req' && params?.method === 'codex.open' ? open : fakeCall(method, params),
    )

    const sending = useCodex.getState().send('你好')
    // 此刻 codex.open 还挂在网络上，气泡必须已经在草稿线程里。
    expect(viewItems(DRAFT_THREAD_ID)).toMatchObject([{ kind: 'user', text: '你好', pending: true }])
    expect(useCodex.getState().sending).toBe(true)
    expect(useCodex.getState().sendingMessage?.key).toBe(pendingSendKey({ targetId: 'local', agent: 'codex', threadId: DRAFT_THREAD_ID }))
    // 会话 id 还没返回，侧栏先显示占位行。
    expect(pendingDraftFor(useCodex.getState(), 'local', null)).toEqual({ targetId: 'local', cwd: null, agent: 'codex', title: '你好' })
    expect(pendingDraftFor(useCodex.getState(), 'local', '/other')).toBeNull()

    gate.resolve?.({ initialize: {}, lastSeq: 0 })
    await expect(sending).resolves.toBe(true)
    expect(pendingDraftFor(useCodex.getState(), 'local', null)).toBeNull()
    expect(viewItems('t1')).toMatchObject([{ kind: 'user', text: '你好' }])
    expect(useCodex.getState().sendingMessage).toBeNull()
  })

  it('服务端回显到达后替换占位，不会留下重复气泡', async () => {
    await expect(useCodex.getState().send('你好')).resolves.toBe(true)
    expect(viewItems('t1')).toHaveLength(1)
    emitRecv({
      method: 'item/completed',
      params: {
        threadId: 't1',
        item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '你好' }] },
      },
    })
    expect(viewItems('t1').map((item) => item.id)).toEqual(['u1'])
  })

  it.each(['codex', 'claude', 'pi'] as const)('%s 发送带图消息时使用占位 ID，实时回显与完成快照只显示一条', async (agent) => {
    useCodex.setState({ currentAgent: agent })
    const url = 'data:image/png;base64,AAAA'
    const input: UserInput[] = [{ type: 'text', text: '看图', text_elements: [] }, { type: 'image', url }]
    await expect(useCodex.getState().send('看图', { input })).resolves.toBe(true)
    const calls = callMock.mock.calls.filter(([method, params]) => method === 'codex.send' && params?.msg?.method === 'turn/start')
    expect(calls).toHaveLength(1)
    const clientId = calls[0]?.[1].msg.params.clientUserMessageId
    expect(clientId).toEqual(expect.any(String))
    expect(viewItems('t1', agent)[0]?.id).toBe(clientId)

    const user = { type: 'userMessage', clientId, content: input }
    emitRecv({ method: 'item/completed', params: {
      threadId: 't1', turnId: 'turn1', item: { ...user, id: 'live-user' }, completedAtMs: 1760000000000,
    } }, agent)
    emitRecv({ method: 'item/agentMessage/delta', params: { threadId: 't1', turnId: 'turn1', itemId: 'reply', delta: '看到了' } }, agent)
    emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: {
      id: 'turn1', status: 'completed', items: [{ ...user, id: 'snapshot-user' }],
    } } }, agent)
    expect(viewItems('t1', agent)).toMatchObject([
      { id: clientId, kind: 'user', text: '看图', images: [url], sentAt: 1760000000000 },
      { id: 'reply', kind: 'agent', text: '看到了' },
    ])
  })

  it('请求子代理时只发送一轮，并把委派请求放在这一轮的正文中', async () => {
    await expect(useCodex.getState().send('核对文档', { delegate: true })).resolves.toBe(true)
    const turns = callMock.mock.calls
      .filter(([method, params]) => method === 'codex.send' && params?.msg?.method === 'turn/start')
    expect(turns).toHaveLength(1)
    expect(turns[0]?.[1].msg.params.input).toEqual([
      { type: 'text', text: expect.stringMatching(/^核对文档\n\n请.*子代理/), text_elements: [] },
    ])
  })

  it('发送失败时保留带失败状态的气泡、复位 sending 并返回 false', async () => {
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      if (method === 'codex.send' && params?.msg?.method === 'turn/start') throw new Error('turn 失败')
      return fakeCall(method, params)
    })
    await expect(useCodex.getState().send('你好')).resolves.toBe(false)
    expect(useCodex.getState().sending).toBe(false)
    expect(useCodex.getState().sendingMessage).toBeNull()
    expect(viewItems('t1').filter((item) => item.kind === 'user')).toMatchObject([
      { kind: 'user', text: '你好', pending: true, sendError: 'failed' },
    ])
  })
})

describe.each(['codex', 'claude', 'pi'] as const)('%s 侧边对话', (agent) => {
  function mockSavedTurnForPersistentSideChat() {
    if (agent === 'codex') return
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      if (params?.msg?.method === 'thread/turns/list' && params.msg.params?.threadId === 'parent') {
        emitRecv({ id: params.msg.id, result: { data: [{ id: 'saved', status: 'completed' }], nextCursor: null } }, agent)
        return {}
      }
      return fakeCall(method, params)
    })
  }

  it('侧聊首条消息携带图片与引用，并在发送成功后清空自己的草稿', async () => {
    mockSavedTurnForPersistentSideChat()
    const store = useCodex.getState
    useCodex.setState({ currentThreadId: 'parent', currentAgent: agent })
    store().openSideChat('上下文')
    const key = currentChatKey(store())
    const { draftId } = store().sideChats[key]!
    const dataUrl = 'data:image/png;base64,AAAA'
    const draft = '查看 [diagram.png]'
    store().updateSideDraft(key, draftId, () => ({
      draft, attachments: [{ id: 'image', kind: 'image', name: 'diagram.png', size: 3, dataUrl }],
    }))
    await expect(store().sendSide(draft, 'queue')).resolves.toBe(true)
    expect(callMock.mock.calls.find(([, params]) => params?.msg?.method === 'turn/start')?.[1].msg.params).toMatchObject({
      threadId: 't1', input: expect.arrayContaining([
        { type: 'text', text: expect.stringContaining('> 上下文'), text_elements: [] },
        { type: 'image', url: dataUrl },
      ]),
    })
    expect(store().currentThreadId).toBe('parent')
    expect(store().sideChats[key]).toMatchObject({ draft: '', attachments: [], annotations: [] })
  })

  it('首次发送时在等待 Agent 启动之前显示消息，启动失败时保留气泡', async () => {
    let failOpen!: (error: Error) => void
    const opening = new Promise<never>((_, reject) => { failOpen = reject })
    callMock.mockImplementation((method: string, params?: CallParams) =>
      params?.method === 'codex.open' ? opening : fakeCall(method, params))
    const store = useCodex.getState
    useCodex.setState({ currentThreadId: 'parent', currentCwd: '/project', currentAgent: agent, sideChats: {} })
    store().openSideChat()
    store().setSideDraft('首条追问')
    const side = () => store().sideChats[currentChatKey(store())]
    const sending = store().sendSide('首条追问', 'queue')
    expect(side()).toMatchObject({ threadId: null, draft: '', initialSend: { text: '首条追问', pending: true } })
    failOpen(new Error('无法启动 Agent'))
    await sending
    expect(side()).toMatchObject({
      threadId: null, draft: '首条追问', busy: false, initialSend: { text: '首条追问', sendError: 'failed' },
    })
  })

  it('首次发送才开会话，切换主会话后能找回侧聊并独立结束', async () => {
    mockSavedTurnForPersistentSideChat()
    useCodex.setState({ currentThreadId: 'parent', currentCwd: '/project', currentAgent: agent, sideChats: {} })
    const store = useCodex.getState
    store().openSideChat('一段引用')
    const owner = JSON.stringify(['local', '/project', agent, 'parent'])
    expect(callMock).not.toHaveBeenCalled()
    expect(store().sideChats[owner]).toMatchObject({ draft: '', annotations: [{ quote: '一段引用' }] })
    await store().sendSide('', 'queue')
    expect(store().currentThreadId).toBe('parent')
    expect(store().sideChats[owner]).toMatchObject({ threadId: 't1', draft: '', annotations: [] })
    const creation = agent === 'codex'
      ? { method: 'thread/fork', params: { threadId: 'parent', ephemeral: true, excludeTurns: true, developerInstructions: expect.stringContaining('侧聊') } }
      : { method: 'thread/fork', params: { threadId: 'parent', lastTurnId: 'saved', excludeTurns: true } }
    expect(callMock.mock.calls.map(([, params]) => params)).toContainEqual(expect.objectContaining({
      agent, msg: expect.objectContaining(creation),
    }))
    store().setSideDraft('追问')
    store().closeSideChat()
    useCodex.setState({ currentThreadId: 'other' })
    store().openSideChat()
    expect(Object.values(store().sideChats).find(chat => chat.open)?.threadId).toBeNull()
    useCodex.setState({ currentThreadId: 'parent' })
    store().openSideChat()
    expect(store().sideChats[owner]).toMatchObject({ threadId: 't1', draft: '追问' })
    emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed', items: [] } } }, agent)
    await store().sendSide('追问', 'queue')
    expect(callMock.mock.calls.filter(([, params]) => params?.msg?.method === creation.method)).toHaveLength(1)
    expect(callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'turn/start')).toHaveLength(2)
    emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed', items: [] } } }, agent)
    await store().endSideChat()
    expect(!!store().sessions[sessionKey('local', agent)]?.state.threads.t1).toBe(agent !== 'codex')
    expect(store().sideChats[owner]).toBeUndefined()
    expect(Object.keys(store().sideChats)).toHaveLength(1)
  })

  it('确认结束后先中断侧聊并停止排队发送', async () => {
    mockSavedTurnForPersistentSideChat()
    useCodex.setState({ currentThreadId: 'parent', currentAgent: agent })
    const store = useCodex.getState
    const requests = (method: string) => callMock.mock.calls.flatMap(([, params]) =>
      params?.msg?.method === method ? [params] : [])
    store().openSideChat()
    await store().sendSide('运行中的消息', 'queue')
    await store().sendSide('排队消息', 'queue')
    const queueKey = pendingSendKey({ targetId: 'local', agent, threadId: 't1' })
    expect(store().pendingSends[queueKey]).toHaveLength(1)

    await store().endSideChat()
    expect(requests('turn/interrupt')).toHaveLength(0)
    const ending = store().endSideChat(true)
    await store().endSideChat(true)
    expect(requests('turn/interrupt')).toEqual([expect.objectContaining({
      agent, msg: expect.objectContaining({ params: { threadId: 't1', turnId: 'turn1' } }),
    })])
    expect(requests('thread/unsubscribe')).toHaveLength(0)
    // 即使该轮恰好自然结束，也不能开始发送队列里的下一条。
    emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed', items: [] } } }, agent)
    await ending

    expect(requests('thread/unsubscribe')).toEqual(agent !== 'codex' ? [] : [expect.objectContaining({
      agent, msg: expect.objectContaining({ params: { threadId: 't1' } }),
    })])
    expect(requests('turn/start')).toHaveLength(1)
    expect(store().pendingSends[queueKey]).toBeUndefined()
    expect(store().sideChats).toEqual({})
    expect(store().currentThreadId).toBe('parent')
  })

  it.each(['completed', 'interrupted'] as const)('关闭分支后显示空闲并保留 %s 轮次结果', async (outcome) => {
    const store = useCodex.getState
    const threadId = 'branch'
    const key = sessionKey('local', agent)
    useCodex.setState({ currentThreadId: 'parent', currentAgent: agent })
    await store().ensureOpen('local', agent)
    store().openSideChat()
    const sideKey = currentChatKey(store())
    useCodex.setState({ sideChats: { [sideKey]: { ...store().sideChats[sideKey]!, threadId, forked: true } } })

    const turn = {
      id: 'branch-turn', status: outcome, rootTurnId: null, itemsView: 'full' as const,
      error: null, startedAt: null, completedAt: null, durationMs: null,
      items: [{
        type: 'agentMessage' as const, id: 'reply', text: '分支回复',
        phase: null, memoryCitation: null, moderation: null, delivery: null, questions: null,
      }],
    }
    const finish = () => emitRecv({ method: 'turn/completed', params: { threadId, turn } }, agent)
    emitRecv({ method: 'turn/started', params: { threadId, turn: { id: turn.id, status: 'inProgress', items: [] } } }, agent)
    if (outcome === 'completed') finish()
    useThreadPrefs.getState().setUnread('local', `${agent}:${threadId}`, true)
    callMock.mockClear()

    const closing = store().endSideChat(true)
    if (outcome === 'interrupted') {
      expect(callMock.mock.calls).toContainEqual(['codex.send', expect.objectContaining({
        agent, msg: expect.objectContaining({ method: 'turn/interrupt', params: { threadId, turnId: turn.id } }),
      })])
      finish()
    }
    await closing

    const threads = () => store().sessions[key]!.state.threads
    expect(store().sideChats[sideKey]).toBeUndefined()
    expect(store().currentThreadId).toBe('parent')
    expect(threads()[threadId]).toMatchObject({ activity: outcome, turns: [{ outcome }], items: [{ text: '分支回复' }] })
    expect(threadDisplayStatus(threads(), threadId)).toBe('idle')
    expect(useThreadPrefs.getState().byTarget.local?.unread[`${agent}:${threadId}`]).toBeUndefined()
    expect(callMock.mock.calls).toContainEqual(['server.req', {
      targetId: 'local', method: 'thread.unread.set', params: { agent, threadId, unread: false },
    }])
    expect(callMock.mock.calls.some(([, params]) => ['thread/archive', 'thread/unsubscribe'].includes(params?.msg?.method))).toBe(false)

    const history = loadThread({ threads: threads() }, { id: threadId, status: { type: 'idle' }, turns: [turn] })
    expect(threadDisplayStatus(history.threads, threadId)).toBe('idle')
    emitRecv({ method: 'turn/started', params: { threadId, turn: { id: 'next', status: 'inProgress', items: [] } } }, agent)
    expect(threadDisplayStatus(threads(), threadId)).toBe('running')
    emitRecv({ method: 'turn/completed', params: { threadId, turn: { id: 'next', status: 'completed', items: [] } } }, agent)
    expect(threadDisplayStatus(threads(), threadId)).toBe('completed')
  })
})

it('结束侧聊失败时保留面板、草稿和排队消息，允许重试', async () => {
  useCodex.setState({ currentThreadId: 'parent' })
  const store = useCodex.getState
  store().openSideChat('引用')
  await store().sendSide('运行中的消息', 'queue')
  await store().sendSide('排队消息', 'queue')
  store().setSideDraft('草稿')
  callMock.mockImplementation((method: string, params?: CallParams) => {
    if (params?.msg?.method === 'thread/unsubscribe') {
      emitRecv({ id: params.msg.id, error: { code: -32603, message: '暂时无法结束' } })
      return Promise.resolve({})
    }
    return fakeCall(method, params)
  })

  const ending = store().endSideChat(true)
  emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'interrupted', items: [] } } })
  await ending
  expect(store().sideChats[currentChatKey(store())]).toMatchObject({ open: true, busy: false, draft: '草稿', error: '暂时无法结束' })
  const queueKey = pendingSendKey({ targetId: 'local', agent: 'codex', threadId: 't1' })
  expect(store().pendingSends[queueKey]).toMatchObject([{ text: '排队消息', error: '结束侧聊失败，队列已暂停' }])

  callMock.mockImplementation(fakeCall)
  await store().endSideChat(true)
  expect(store().sideChats).toEqual({})
  expect(store().pendingSends[queueKey]).toBeUndefined()
})

it.each([true, false])('Codex 普通侧聊只发送自己的任务，追问复用侧聊（已有结束轮次 %s）', async (saved) => {
  const store = useCodex.getState
  useCodex.setState({ currentThreadId: 'parent', currentAgent: 'codex' })
  await store().ensureOpen('local', 'codex')
  const items = [{ id: 'q', type: 'userMessage', content: [{ type: 'text', text: '构建页为什么为空？', text_elements: [] }] }]
  emitRecv({ method: 'turn/started', params: { threadId: 'parent', turn: { id: 'first', status: 'inProgress', items } } })
  if (saved) {
    emitRecv({ method: 'turn/completed', params: { threadId: 'parent', turn: { id: 'first', status: 'completed', items } } })
  }
  store().toggleSideChat()
  expect(store().sideChats[currentChatKey(store())]?.annotations).toEqual([])
  await expect(store().sendSide('发布记录支持重试', 'queue')).resolves.toBe(true)
  emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed', items: [] } } })
  store().toggleSideChat()
  store().toggleSideChat()
  await expect(store().sendSide('只做这个', 'queue')).resolves.toBe(true)
  const requests = callMock.mock.calls.map(([, params]) => params?.msg).filter(Boolean)
  const created = requests.filter(msg => msg.method === 'thread/fork' || msg.method === 'thread/start')
  expect(created).toMatchObject([{
    method: saved ? 'thread/fork' : 'thread/start',
    params: {
      ...(saved ? { threadId: 'parent', lastTurnId: 'first' } : {}),
      ephemeral: true, developerInstructions: expect.stringContaining('只处理'),
    },
  }])
  expect(requests.filter(msg => msg.method === 'turn/start').map(msg => msg.params)).toMatchObject([
    { threadId: 't1', input: [{ type: 'text', text: '发布记录支持重试' }] },
    { threadId: 't1', input: [{ type: 'text', text: '只做这个' }] },
  ])
})

it.each(['claude', 'pi'] as const)('%s 首轮未结束时侧聊退回临时会话，没有引用时补上主聊摘录', async (agent) => {
  useCodex.setState({ currentThreadId: 'parent', currentAgent: agent })
  const store = useCodex.getState
  await store().ensureOpen('local', agent)
  emitRecv({ method: 'turn/started', params: { threadId: 'parent', turn: { id: 'first', status: 'inProgress', items: [
    { id: 'q', type: 'userMessage', content: [{ type: 'text', text: '主聊在问的', text_elements: [] }] },
  ] } } }, agent)
  const requests = () => callMock.mock.calls.map(([, params]) => params?.msg).filter(Boolean)

  store().openSideChat()
  await expect(store().sendSide('追问', 'queue')).resolves.toBe(true)
  expect(requests().some((msg) => msg.method === 'thread/fork')).toBe(false)
  expect(requests().find((msg) => msg.method === 'thread/start')?.params).toMatchObject({ ephemeral: true })
  expect(requests().find((msg) => msg.method === 'turn/start')?.params.input)
    .toMatchObject([{ type: 'text', text: '> 本轮问题：主聊在问的\n\n追问' }])
  const key = currentChatKey(store())
  expect(store().sideChats[key]).toMatchObject({ threadId: 't1', inheritedContext: false, error: null, draft: '' })
  expect(store().sideChats[key]?.forked).toBeUndefined()
  expect(useThreadPrefs.getState().byTarget.local?.sideBranches).toBeUndefined()

  // 临时会话结束后取消订阅，不留在会话列表。
  emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed', items: [] } } }, agent)
  await store().endSideChat()
  expect(requests().filter((msg) => msg.method === 'thread/unsubscribe').map((msg) => msg.params)).toEqual([{ threadId: 't1' }])
  expect(store().sideChats[key]).toBeUndefined()
})

it('pi 首轮未结束时划词侧聊沿用用户的引用，不再补摘录', async () => {
  useCodex.setState({ currentThreadId: 'parent', currentAgent: 'pi' })
  const store = useCodex.getState
  store().openSideChat('片段')
  await expect(store().sendSide('追问', 'queue')).resolves.toBe(true)
  const turn = callMock.mock.calls.map(([, params]) => params?.msg).find((msg) => msg?.method === 'turn/start')
  expect(turn?.params.input).toMatchObject([{ type: 'text', text: '> 片段\n\n追问' }])
  expect(Object.values(store().sideChats)[0]).toMatchObject({ threadId: 't1', annotations: [], inheritedContext: false })
})

it('Pi 侧聊从目标读取最近结束的轮次并创建持久分支', async () => {
  const turn = (id: string, question: string, answer: string, status = 'completed') => ({
    id, status, items: [
      { id: `${id}-user`, type: 'userMessage', content: [{ type: 'text', text: question, text_elements: [] }] },
      { id: `${id}-reply`, type: 'agentMessage', text: answer },
    ],
  })
  callMock.mockImplementation((method: string, params?: CallParams) => {
    if (params?.msg?.method === 'thread/turns/list' && params.msg.params?.threadId === 'parent') {
      emitRecv({ id: params.msg.id, result: { data: [
        turn('active', '正在问的问题', '未写完的回复', 'inProgress'),
        turn('second', '方案怎么选', '用第二种方案'),
        turn('first', '有什么限制', '机器只有一块盘'),
        turn('old', '更早的问题', '更早的回复'),
      ], nextCursor: null } }, 'pi')
      return Promise.resolve({})
    }
    return fakeCall(method, params)
  })
  const store = useCodex.getState
  useCodex.setState({ currentThreadId: 'parent', currentAgent: 'pi' })
  store().openSideChat()
  expect(callMock).not.toHaveBeenCalled()

  await expect(store().sendSide('为什么？', 'queue')).resolves.toBe(true)
  const requests = callMock.mock.calls.map(([, params]) => params?.msg)
  expect(requests.find((msg) => msg?.method === 'thread/fork')?.params).toEqual({
    threadId: 'parent', lastTurnId: 'second', excludeTurns: true,
  })
  expect(requests.find((msg) => msg?.method === 'turn/start')?.params).toMatchObject({
    threadId: 't1', input: [{ type: 'text', text: '为什么？' }],
  })
  expect(requests.some((msg) => ['thread/resume', 'thread/start', 'turn/interrupt'].includes(msg?.method))).toBe(false)
  expect(store().sideChats[currentChatKey(store())]).toMatchObject({ threadId: 't1', forked: true, inheritedContext: true })
  expect(store().currentThreadId).toBe('parent')
})

it('删除 pi 侧聊引用之后发送，不自动重新加回主聊内容', async () => {
  useCodex.setState({ currentThreadId: 'parent', currentAgent: 'pi' })
  const store = useCodex.getState
  await store().ensureOpen('local', 'pi')
  emitRecv({ method: 'turn/completed', params: { threadId: 'parent', turn: { id: 'saved', status: 'completed', items: [] } } }, 'pi')
  store().openSideChat('主聊摘录')
  const key = currentChatKey(store())
  store().removeSideAnnotation(store().sideChats[key]!.annotations[0]!.id)

  await expect(store().sendSide('新问题', 'queue')).resolves.toBe(true)
  expect(callMock.mock.calls.some(([, params]) => params?.msg?.method === 'thread/turns/list')).toBe(false)
  expect(callMock.mock.calls.find(([, params]) => params?.msg?.method === 'turn/start')?.[1].msg.params.input)
    .toMatchObject([{ type: 'text', text: '新问题' }])
})

it.each([false, true])('Claude 通过持久分支继承已结束的轮次，找不到保存的边界时保留草稿（%s）', async (missingBoundary) => {
  callMock.mockImplementation((method: string, params?: CallParams) => {
    if (params?.method === 'codex.open') {
      return Promise.resolve({ initialize: {}, lastSeq: 0, capabilities: { chat: true, ephemeralFork: true } })
    }
    if (missingBoundary && params?.msg?.method === 'thread/fork') {
      emitRecv({ id: params.msg.id, error: { code: -32602, message: '在 Claude 历史中找不到所选轮次' } }, 'claude')
      return Promise.resolve({})
    }
    return fakeCall(method, params)
  })
  const store = useCodex.getState
  useCodex.setState({ currentThreadId: 'parent', currentCwd: '/work', currentAgent: 'claude' })
  await store().ensureOpen('local', 'claude')
  emitRecv({ method: 'turn/completed', params: { threadId: 'parent', turn: { id: 'finished', status: 'completed', items: [] } } }, 'claude')
  emitRecv({ method: 'turn/started', params: { threadId: 'parent', turn: { id: 'in-flight', status: 'inProgress', items: [] } } }, 'claude')
  store().openSideChat('圈选的原文')
  store().setSideDraft('追问原因')

  await expect(store().sendSide('追问原因', 'queue')).resolves.toBe(!missingBoundary)
  const requests = callMock.mock.calls.map(([, params]) => params?.msg)
  expect(requests.find((msg) => msg?.method === 'thread/fork')?.params)
    .toEqual({ threadId: 'parent', lastTurnId: 'finished', excludeTurns: true })
  expect(requests.some((msg) => msg?.method === 'thread/start' || msg?.method === 'turn/interrupt')).toBe(false)
  const side = store().sideChats[currentChatKey(store())]
  if (missingBoundary) {
    expect(side).toMatchObject({ threadId: null, draft: '追问原因', annotations: [{ quote: '圈选的原文' }], error: '在 Claude 历史中找不到所选轮次' })
    expect(requests.some((msg) => msg?.method === 'turn/start')).toBe(false)
  } else {
    expect(side).toMatchObject({ threadId: 't1', forked: true, inheritedContext: true })
    expect(useThreadPrefs.getState().byTarget.local?.forkedFrom?.['claude:t1']).toBe('parent')
  }
  expect(store().sessions[sessionKey('local', 'claude')]?.state.threads.parent?.activeTurnId).toBe('in-flight')
})

describe.each(['claude', 'pi'] as const)('%s 持久分支侧聊的本机记录', (agent) => {
  const branchKey = `${agent}:parent`
  const sideBranches = () => useThreadPrefs.getState().byTarget.local?.sideBranches
  const requests = (method: string) => callMock.mock.calls.flatMap(([, params]) =>
    params?.msg?.method === method ? [params.msg.params] : [])

  beforeEach(() => {
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      if (method !== 'codex.send' || !msg) return fakeCall(method, params)
      const threadId = msg.params?.threadId
      if (msg.method === 'thread/turns/list') {
        const data = threadId === 'parent' ? [{ id: 'saved', status: 'completed', items: [] }] : []
        queueMicrotask(() => emitRecv({ id: msg.id, result: { data, nextCursor: null } }, agent))
      } else if ((msg.method === 'thread/resume' || msg.method === 'thread/read') && threadId === 't1') {
        queueMicrotask(() => emitRecv({ id: msg.id, result: { thread: { id: 't1', status: { type: 'idle' }, turns: [] } } }, agent))
      } else {
        return fakeCall(method, params)
      }
      return Promise.resolve({})
    })
    useCodex.setState({ currentThreadId: 'parent', currentAgent: agent })
  })

  async function createBranch() {
    const store = useCodex.getState
    store().openSideChat()
    await expect(store().sendSide('侧问题', 'queue')).resolves.toBe(true)
    emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed', items: [] } } }, agent)
    expect(sideBranches()?.[branchKey]).toEqual(['t1'])
  }

  it('重启后打开侧聊接回同一分支，保留并关闭后清除记录', async () => {
    const store = useCodex.getState
    await createBranch()
    // 模拟重启：内存里的侧聊和分支视图都已丢失，只剩本机记录。
    const key = sessionKey('local', agent)
    useCodex.setState((state) => {
      const session = state.sessions[key]!
      const { t1: _, ...threads } = session.state.threads
      return { sideChats: {}, sessions: { ...state.sessions, [key]: { ...session, state: { ...session.state, threads } } } }
    })
    callMock.mockClear()

    store().toggleSideChat()
    const owner = currentChatKey(store())
    expect(store().sideChats[owner]).toMatchObject({ threadId: 't1', forked: true, open: true, restoring: true, annotations: [] })
    await vi.waitFor(() => expect(store().sideChats[owner]?.restoring).toBeUndefined())
    expect(store().sideChats[owner]).toMatchObject({ threadId: 't1', expired: false, busy: false, error: null })
    expect(requests('thread/resume')).toContainEqual(expect.objectContaining({ threadId: 't1', qingcodeHistoryPageSize: 8 }))
    expect(requests('thread/fork')).toEqual([])

    await store().endSideChat(true)
    expect(store().sideChats[owner]).toBeUndefined()
    expect(sideBranches()?.[branchKey]).toBeUndefined()
    expect(requests('thread/delete')).toEqual([])
    expect(requests('thread/archive')).toEqual([])

    // 记录清除后再打开侧聊，回到首发时创建新分支。
    store().toggleSideChat()
    expect(store().sideChats[owner]).toMatchObject({ threadId: null, open: true })
  })

  it('重启后接回全部分支，只读取当前显示的那个，切换时再读取', async () => {
    const store = useCodex.getState
    useThreadPrefs.getState().addSideBranch('local', branchKey, 't1')
    useThreadPrefs.getState().addSideBranch('local', branchKey, 't2')
    store().openSideChat()
    const keys = Object.keys(store().sideChats)
    expect(keys.map((key) => store().sideChats[key]!.threadId)).toEqual(['t1', 't2'])
    await vi.waitFor(() => expect(store().sideChats[keys[0]!]?.restoring).toBeUndefined())
    expect(requests('thread/resume')).toEqual([expect.objectContaining({ threadId: 't1' })])
    expect(store().sideChats[keys[1]!]).toMatchObject({ open: false, restoring: true })
    store().selectSideChat(keys[1]!)
    await vi.waitFor(() => expect(store().sideChats[keys[1]!]?.restoring).toBeUndefined())
    expect(store().sideChats[keys[1]!]?.open).toBe(true)
    expect(requests('thread/resume')).toContainEqual(expect.objectContaining({ threadId: 't2' }))
  })

  it('关闭时选择移除分支，按 Agent 能力删除或归档', async () => {
    const store = useCodex.getState
    await createBranch()
    callMock.mockClear()

    await store().endSideChat(true, 'remove')
    expect(store().sideChats).toEqual({})
    expect(sideBranches()?.[branchKey]).toBeUndefined()
    expect(requests(agent === 'claude' ? 'thread/delete' : 'thread/archive')).toEqual([{ threadId: 't1' }])
    expect(requests(agent === 'claude' ? 'thread/archive' : 'thread/delete')).toEqual([])
    expect(store().currentThreadId).toBe('parent')
  })

  it('在主区打开分支：切换主聊并卸下侧聊，未发送的草稿须先处理', async () => {
    const store = useCodex.getState
    await createBranch()
    const owner = currentChatKey(store())
    store().setSideDraft('还没发')
    await expect(store().promoteSideChat()).resolves.toBe(false)
    expect(store().currentThreadId).toBe('parent')

    store().setSideDraft('')
    // 排队消息与主聊共用同一队列键，切到主区后保留。
    const queueKey = pendingSendKey({ targetId: 'local', agent, threadId: 't1' })
    useCodex.setState({ pendingSends: { [queueKey]: [{ id: 99, text: '排队', input: [], overrides: {}, error: '暂停' }] } })
    await expect(store().promoteSideChat()).resolves.toBe(true)
    expect(store().currentThreadId).toBe('t1')
    expect(store().currentAgent).toBe(agent)
    expect(store().sideChats[owner]).toBeUndefined()
    expect(sideBranches()?.[branchKey]).toBeUndefined()
    expect(store().pendingSends[queueKey]).toMatchObject([{ id: 99, text: '排队' }])
    expect(store().sessions[sessionKey('local', agent)]?.state.threads.t1).toBeDefined()
    expect(requests('thread/resume')).toContainEqual(expect.objectContaining({ threadId: 't1' }))
  })

  it('主聊被移除后不再接回分支', async () => {
    const store = useCodex.getState
    await createBranch()
    useCodex.setState({ sideChats: {} })
    useThreadPrefs.getState().dropSideBranches('local', agent, 'parent')
    expect(sideBranches()?.[branchKey]).toBeUndefined()
    store().toggleSideChat()
    expect(store().sideChats[currentChatKey(store())]).toMatchObject({ threadId: null })
  })
})

it('Codex 临时侧聊不能在主区打开', async () => {
  const store = useCodex.getState
  useCodex.setState({ currentThreadId: 'parent' })
  store().openSideChat('摘录')
  await store().sendSide('问题', 'queue')
  callMock.mockClear()
  await expect(store().promoteSideChat()).resolves.toBe(false)
  expect(store().currentThreadId).toBe('parent')
  expect(Object.values(store().sideChats)[0]).toMatchObject({ threadId: 't1' })
  expect(callMock).not.toHaveBeenCalled()
})

describe('Codex 侧聊首轮沿用主聊模型配置', () => {
  const model = (id: string, isDefault = false) => ({
    model: id, isDefault,
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
    serviceTiers: [{ id: 'priority', name: 'Fast' }],
  })
  const turnStart = () => callMock.mock.calls.map(([, params]) => params?.msg)
    .find((msg) => msg?.method === 'turn/start')?.params

  it.each([true, false])('thread/fork 不继承模型时首轮显式带上模型、强度与速度（列表已加载 %s）', async (loaded) => {
    const originalModels = useModels.getState()
    let respondModels: (() => void) | undefined
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      if (method === 'codex.send' && msg?.method === 'model/list') {
        // 列表晚于分支创建返回，侧聊须等它就绪再发首轮。
        respondModels = () => emitRecv({ id: msg.id, result: { data: [model('default-model', true), model('main-model')] } })
        return Promise.resolve({})
      }
      return fakeCall(method, params)
    })
    try {
      const store = useCodex.getState
      useModels.setState({ lists: {} })
      if (loaded) {
        await store().ensureOpen('local', 'codex')
        await vi.waitFor(() => expect(respondModels).toBeDefined())
        respondModels!()
        await vi.waitFor(() => expect(useModels.getState().lists[sessionKey('local', 'codex')]?.models).toHaveLength(2))
      }
      useModels.getState().rememberThreadPrefs('local', 'codex', 'parent', { model: 'main-model', effort: 'high', serviceTier: 'priority' })
      useCodex.setState({ currentThreadId: 'parent' })
      store().openSideChat('摘录')

      const sending = store().sendSide('问题', 'queue')
      if (!loaded) {
        await vi.waitFor(() => expect(respondModels).toBeDefined())
        await vi.waitFor(() => expect(callMock.mock.calls.some(([, params]) => params?.msg?.method === 'thread/fork')).toBe(true))
        expect(turnStart()).toBeUndefined()
        respondModels!()
      }
      await expect(sending).resolves.toBe(true)
      expect(turnStart()).toMatchObject({ threadId: 't1', model: 'main-model', effort: 'high', serviceTier: 'priority' })
    } finally {
      useModels.setState(originalModels)
    }
  })
})

it('服务端关闭临时会话后保留摘录，重新开始时继续使用同一主会话', async () => {
  const store = useCodex.getState
  useCodex.setState({ currentThreadId: 'parent' })
  store().openSideChat('一段摘录')
  await store().sendSide('', 'queue')
  emitRecv({ method: 'thread/closed', params: { threadId: 't1' } })
  expect(Object.values(store().sideChats)[0]?.expired).toBe(true)
  await store().restartSideChat()
  expect(Object.values(store().sideChats)[0]).toMatchObject({ threadId: null, expired: false, draft: '> 一段摘录' })
  expect(store().currentThreadId).toBe('parent')
})

it('Codex 主对话没有已保存历史时保留侧聊草稿和引用', async () => {
  callMock.mockImplementation((method: string, params?: CallParams) => {
    if (method === 'codex.send' && params?.msg?.method === 'thread/fork') {
      emitRecv({ id: params.msg.id, error: { code: -32600, message: 'no rollout found for thread id parent' } })
      return Promise.resolve({})
    }
    return fakeCall(method, params)
  })
  useCodex.setState({ currentThreadId: 'parent' })
  const store = useCodex.getState
  store().openSideChat('一段摘录')
  store().setSideDraft('首条追问')
  await expect(store().sendSide('首条追问', 'queue')).resolves.toBe(false)
  expect(store().sideChats[currentChatKey(store())]).toMatchObject({
    threadId: null, draft: '首条追问', annotations: [{ quote: '一段摘录' }],
    initialSend: { sendError: 'failed' },
  })
  expect(callMock.mock.calls.some(([, params]) => ['thread/start', 'turn/start'].includes(params?.msg?.method ?? ''))).toBe(false)
})

it('侧聊发送时拼入编辑后的引用，保留提交期间新加的引用', async () => {
  useCodex.setState({ currentThreadId: 'parent' })
  const store = useCodex.getState
  const side = () => store().sideChats[currentChatKey(store())]!
  let turnRequestId: number | undefined
  callMock.mockImplementation((method: string, params?: CallParams) => {
    if (method === 'codex.send' && params?.msg?.method === 'turn/start') {
      turnRequestId = params.msg.id
      return Promise.resolve({})
    }
    return fakeCall(method, params)
  })
  store().openSideChat('原引用')
  store().addSideAnnotation('移除这条', '')
  const [original, removed] = side().annotations
  store().editSideAnnotation(original!.id, { quote: '修改后\n第二行' })
  store().removeSideAnnotation(removed!.id)
  store().setSideDraft('追问')

  const sending = store().sendSide('追问', 'queue')
  await vi.waitFor(() => expect(turnRequestId).toBeDefined())
  const request = callMock.mock.calls.find(([, params]) => params?.msg?.id === turnRequestId && params.msg.method === 'turn/start')
  expect(request?.[1].msg.params.input).toEqual([
    expect.objectContaining({ type: 'text', text: '> 修改后\n> 第二行\n\n追问' }),
  ])
  store().openSideChat('下次发送的引用')
  emitRecv({ id: turnRequestId, result: { turn: { id: 'turn1', status: 'inProgress', items: [] } } })
  await sending
  expect(side()).toMatchObject({ draft: '', annotations: [{ quote: '下次发送的引用' }] })
})

it('重开临时侧聊后按原顺序保留队列，用户确认后才发送', async () => {
  const store = useCodex.getState
  useCodex.setState({ currentThreadId: 'parent' })
  store().openSideChat()
  await store().sendSide('正在进行的消息', 'queue')
  await store().sendSide('排队一', 'queue')
  await store().sendSide('排队二', 'queue')
  emitRecv({ method: 'thread/closed', params: { threadId: 't1' } })
  const oldAddress = { targetId: 'local', agent: 'codex', threadId: 't1' } as const
  expect(store().pendingSends[pendingSendKey(oldAddress)]?.map((item) => item.text)).toEqual(['排队一', '排队二'])
  store().retryPendingSend(oldAddress)
  await store().endSideChat()
  expect(Object.values(store().sideChats)[0]?.expired).toBe(true)

  callMock.mockImplementation(async (method: string, params?: CallParams) => {
    if (params?.msg?.method === 'thread/fork') {
      expect(params.msg.params).toEqual({ threadId: 'parent', ephemeral: true, excludeTurns: true, developerInstructions: expect.stringContaining('侧聊') })
      emitRecv({ id: params.msg.id, result: { thread: { id: 't2', ephemeral: true, status: { type: 'idle' }, turns: [] } } })
      return {}
    }
    return fakeCall(method, params)
  })
  await store().restartSideChat()
  expect(Object.values(store().sideChats)[0]).toMatchObject({ threadId: 't2', expired: false })
  expect(store().pendingSends[pendingSendKey(oldAddress)]).toBeUndefined()
  const address = { ...oldAddress, threadId: 't2' }
  const queue = () => store().pendingSends[pendingSendKey(address)]
  expect(queue()).toMatchObject([{ text: '排队一', error: expect.stringContaining('继续发送') }, { text: '排队二' }])
  const turnRequests = () => callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'turn/start')
  expect(turnRequests()).toHaveLength(1)
  store().retryPendingSend(address)
  await vi.waitFor(() => expect(queue()).toMatchObject([{ text: '排队二' }]))
  expect(turnRequests()).toHaveLength(2)
  expect(turnRequests()[1]?.[1].msg.params).toMatchObject({ threadId: 't2', input: [{ text: '排队一' }] })
})

it('运行中的侧聊保护主会话，结束后先释放侧聊再删除主会话', async () => {
  const store = useCodex.getState
  useCodex.setState({ currentThreadId: 'parent' })
  store().openSideChat()
  await store().sendSide('侧聊消息', 'queue')
  const requests = () => callMock.mock.calls.map(([, params]) => params?.msg?.method)
  await expect(store().deleteThread('parent', 'codex')).resolves.toBe(false)
  await expect(store().archiveThread('parent', 'codex')).resolves.toBe(false)
  expect(store().notice).toContain('请先停止侧聊')
  expect(requests()).not.toContain('thread/delete')
  expect(requests()).not.toContain('thread/archive')
  expect(store().currentThreadId).toBe('parent')

  emitRecv({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn1', status: 'completed', items: [] } } })
  await expect(store().deleteThread('parent', 'codex')).resolves.toBe(true)
  expect(requests().filter((method) => method === 'thread/unsubscribe' || method === 'thread/delete'))
    .toEqual(['thread/unsubscribe', 'thread/delete'])
  expect(store().sideChats).toEqual({})
  expect(store().currentThreadId).toBeNull()
})

it('从全部会话打开侧聊时沿用主会话的工作目录', async () => {
  callMock.mockImplementation((method: string, params?: CallParams) => {
    const msg = params?.msg
    if (method === 'codex.send' && msg?.method === 'thread/list' && params?.agent === 'codex') {
      queueMicrotask(() => emitRecv({ id: msg.id, result: { data: [{ id: 'parent', cwd: '/work/project' }] } }))
      return Promise.resolve({})
    }
    return fakeCall(method, params)
  })
  useCodex.setState({
    currentThreadId: 'parent', currentCwd: null,
  })
  await useCodex.getState().refreshThreads()
  useCodex.getState().openSideChat('摘录')
  expect(Object.values(useCodex.getState().sideChats)[0]?.cwd).toBe('/work/project')
})

describe('打开历史会话', () => {
  const history = (id: string, text = id) => ({
    thread: {
      id, status: { type: 'idle' },
      turns: [{ id: 'turn', status: 'completed', items: [{ id: 'reply', type: 'agentMessage', text }] }],
    },
  })

  function coldThread(agent: 'codex' | 'claude' | 'pi' = 'codex', supported = true) {
    const store = useCodex.getState
    const scope = { targetId: 'local', cwd: '/one' }
    const threads = toThreadSummaries([{ id: 'cold', name: 'Saved', preview: 'List excerpt', status: { type: agent === 'codex' ? 'notLoaded' : 'idle' } }], agent)
    store().setContext(scope.targetId, scope.cwd)
    useCodex.setState({ currentThreadId: 'previous', threadLists: {
      [threadListKey(scope)]: { ...scope, threads, loading: false, error: null },
    } })
    const replies = new Map<string, (result: unknown) => void>()
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      if (params?.method === 'codex.open') return { lastSeq: 0, capabilities: { chat: true, historyPreview: supported ? AGENT_CAPABILITIES[agent].historyPreview : undefined } }
      if (msg?.params?.threadId !== 'cold' || !msg.method) return fakeCall(method, params)
      replies.set(msg.method, result => emitRecv({ id: msg.id, result }, agent))
      return {}
    })
    const opening = store().openThread('cold', agent)
    const preview = () => replies.get('qingcode/history/preview')!({ data: [{
      id: 'last', status: 'completed', items: [
        { id: 'cmd', type: 'commandExecution', command: 'pwd' },
        { id: 'temp', type: 'agentMessage', text: 'preview' },
      ],
    }] })
    return { store, opening, replies, preview }
  }

  it.each(['claude', 'codex', 'pi'] as const)('shows saved messages while cold %s resumes without changing live state', async agent => {
    const { store, opening, replies, preview } = coldThread(agent)
    expect(store()).toMatchObject({ currentThreadId: 'cold', currentAgent: agent, openingThread: { excerpt: 'List excerpt' } })
    expect(replies.size).toBe(0)
    await vi.waitFor(() => expect(replies.size).toBe(2))
    expect(callMock.mock.calls.find(([, p]) => p?.msg?.method === 'qingcode/history/preview')?.[1].msg.params)
      .toEqual({ threadId: 'cold' })
    preview()
    await vi.waitFor(() => expect(store().openingThread?.preview?.items).toMatchObject([{ id: 'temp', text: 'preview' }]))
    expect(store().currentThreadId).toBe('cold')
    expect(viewItems('cold', agent)).toEqual([])
    await expect(store().send('wait')).resolves.toBe(false)
    emitRecv({ method: 'item/completed', params: { threadId: 'cold', turnId: 'live',
      item: { type: 'agentMessage', id: 'new', text: 'live' } } }, agent)
    replies.get('thread/resume')!(history('cold'))
    await opening
    expect(store().openingThread).toBeNull()
    expect(viewItems('cold', agent).map(item => item.id)).toEqual(['reply', 'new'])
  })

  it('opens normally without a preview request on older targets', async () => {
    const { store, opening, replies } = coldThread('codex', false)
    expect(store().currentThreadId).toBe('cold')
    await vi.waitFor(() => expect([...replies.keys()]).toEqual(['thread/resume']))
    replies.get('thread/resume')!(history('cold'))
    await opening
    expect(store().currentThreadId).toBe('cold')
    expect(viewItems('cold').map(item => item.id)).toEqual(['reply'])
  })

  it('finishes resume immediately and ignores a slower preview', async () => {
    const { store, opening, replies, preview } = coldThread()
    await vi.waitFor(() => expect(replies.size).toBe(2))
    replies.get('thread/resume')!(history('cold'))
    await opening
    preview()
    await Promise.resolve()
    expect(store().openingThread).toBeNull()
    expect(viewItems('cold').map(item => item.id)).toEqual(['reply'])
  })

  it('ignores a late preview when the user switches away', async () => {
    const { store, opening, replies, preview } = coldThread()
    await vi.waitFor(() => expect(replies.size).toBe(2))
    store().setContext('local', '/two')
    preview()
    replies.get('thread/resume')!(history('cold'))
    await opening
    expect(store().currentThreadId).toBeNull()
    expect(store().openingThread).toBeNull()
    expect(viewItems('cold')).toEqual([])
  })

  it('returns to the last confirmed conversation if both resume and read fail after preview', async () => {
    const { store, opening, replies, preview } = coldThread()
    await vi.waitFor(() => expect(replies.size).toBe(2))
    preview()
    await vi.waitFor(() => expect(store().openingThread?.preview).toBeDefined())
    replies.get('thread/resume')!(history('wrong'))
    await vi.waitFor(() => expect(replies.has('thread/read')).toBe(true))
    replies.get('thread/read')!(history('wrong'))
    await opening
    expect(store().currentThreadId).toBe('previous')
    expect(store().openingThread).toBeNull()
    expect(viewItems('cold')).toEqual([])
  })

  it('打开导入主机上的历史时自动连接，三个 Agent 共用连接和部署', async () => {
    const remote: SshTarget = { kind: 'ssh', id: 'legacy-remote', name: '开发主机', host: 'dev', port: 22,
      username: 'user', auth: { kind: 'password' }, hasSavedSecret: true }
    const original = useTargets.getState()
    const setState = (state: 'idle' | 'deploying' | 'ready') => useTargets.setState({ states: { [remote.id]: { id: remote.id, state } } })
    let finishConnect!: () => void
    const connect = new Promise<void>((resolve) => { finishConnect = resolve })
    let ready = false
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      if (method === 'target.connect') {
        setState('deploying')
        return connect
      }
      if (method === 'server.req' && params?.method === 'codex.open' && !ready) {
        throw Object.assign(new Error(`目标 ${remote.id} 未连接`), { code: 'not_connected' })
      }
      const msg = params?.msg
      if (method === 'codex.send' && msg?.method === 'thread/resume') {
        queueMicrotask(() => emitRecv({ id: msg.id, result: history('saved') }, params?.agent, remote.id))
        return {}
      }
      return fakeCall(method, params)
    })
    const store = useCodex.getState
    try {
      useTargets.setState({ targets: [remote] })
      setState('idle')
      store().setContext(remote.id, '/project')
      const openHistory = store().openThread('saved', 'codex')
      const openAgents = Promise.all([store().ensureOpen(remote.id, 'claude'), store().ensureOpen(remote.id, 'pi')])
      await vi.waitFor(() => expect(useTargets.getState().states[remote.id]?.state).toBe('deploying'))
      expect(store().openingThread?.threadId).toBe('saved')
      expect(callMock.mock.calls.filter(([method]) => method === 'target.connect')).toEqual([['target.connect', { id: remote.id }]])
      expect(callMock.mock.calls.some(([, params]) => params?.msg?.method === 'thread/resume')).toBe(false)

      ready = true
      setState('ready')
      finishConnect()
      await expect(openAgents).resolves.toEqual([true, true])
      await openHistory
      expect(store()).toMatchObject({ currentThreadId: 'saved', openingThread: null, notice: null })
      expect(store().sessions[sessionKey(remote.id, 'codex')]?.state.threads.saved?.items).toMatchObject([{ text: 'saved' }])
    } finally {
      setState('ready')
      finishConnect()
      useTargets.setState(original)
    }
  })

  it('缺少 SSH 密码时提示连接主机，且不发起无凭据连接', async () => {
    const remote: SshTarget = { kind: 'ssh', id: 'legacy-password', name: '开发主机', host: 'dev', port: 22,
      username: 'user', auth: { kind: 'password' } }
    const original = useTargets.getState()
    callMock.mockRejectedValue(Object.assign(new Error(`目标 ${remote.id} 未连接`), { code: 'not_connected' }))
    try {
      useTargets.setState({ targets: [remote], states: {} })
      await expect(useCodex.getState().ensureOpen(remote.id)).resolves.toBe(false)
      expect(callMock.mock.calls.filter(([method]) => method === 'target.connect')).toEqual([])
      expect(useCodex.getState().sessions[sessionKey(remote.id, 'codex')]?.openError).toBe('项目主机未连接')
    } finally {
      useTargets.setState(original)
    }
  })

  it.each(['codex', 'claude', 'pi'] as const)('切回 %s 会话时先显示缓存，历史确认后再派发队列', async (agent) => {
    let hold = false
    let reply: (() => void) | undefined
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      const id = msg?.params?.threadId
      if (method !== 'codex.send' || msg?.method !== 'thread/resume' || !id) return fakeCall(method, params)
      if (hold && id === 'cached') {
        reply = () => emitRecv({ id: msg.id, result: history(id, '最新历史') }, agent)
      } else {
        queueMicrotask(() => emitRecv({ id: msg.id, result: history(id) }, agent))
      }
      return Promise.resolve({})
    })
    const store = useCodex.getState
    await store().openThread('cached', agent)
    const previousView = useDock.getState().view
    try {
      useDock.getState().setView('preview')
      await store().openThread('previous', agent)
      expect(store().currentThreadId).toBe('previous')
      expect(useDock.getState().view).toBe('preview')
    } finally {
      useDock.setState({ view: previousView })
    }
    const chat = { targetId: 'local', agent, threadId: 'cached' }
    useCodex.setState({ pendingSends: { [pendingSendKey(chat)]: [{
      id: 500, text: '排队消息', input: [{ type: 'text', text: '排队消息', text_elements: [] }], overrides: {},
    }] } })
    hold = true
    const opening = store().openThread('cached', agent)
    expect(store()).toMatchObject({ currentThreadId: 'cached', openingThread: chat })
    expect(viewItems('cached', agent)).toMatchObject([{ text: 'cached' }])
    await expect(store().send('恢复期间不能发送')).resolves.toBe(false)
    store().retryPendingSend(chat)
    await vi.waitFor(() => expect(reply).toBeDefined())
    const sends = () => callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'turn/start')
    expect(sends()).toHaveLength(0)
    reply!()
    await opening
    expect(store()).toMatchObject({ currentThreadId: 'cached', openingThread: null })
    expect(viewItems('cached', agent)[0]).toMatchObject({ text: '最新历史' })
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
  })

  it.each(['codex', 'claude', 'pi'] as const)('跨项目切回 %s 时接回同一在途请求，保留请求期间的增量', async (agent) => {
    const store = useCodex.getState
    const replies: Array<() => void> = []
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      const id = msg?.params?.threadId
      if (msg?.method !== 'thread/resume' || !id) return fakeCall(method, params)
      const reply = () => emitRecv({ id: msg.id, result: history(id) }, agent)
      if (id === 'first') replies.push(reply)
      else queueMicrotask(reply)
      return {}
    })
    store().setContext('local', '/one')
    const first = store().openThread('first', agent)
    await vi.waitFor(() => expect(replies).toHaveLength(1))
    store().setContext('local', '/two')
    await store().openThread('second', agent)
    emitRecv({ method: 'item/completed', params: { threadId: 'first', turnId: 'live',
      item: { type: 'agentMessage', id: 'new', text: '新消息' } } }, agent)
    store().setContext('local', '/one')
    const back = store().openThread('first', agent)
    await Promise.resolve()
    await Promise.resolve()
    expect(replies).toHaveLength(1)
    replies[0]!()
    await Promise.all([first, back])
    expect(store()).toMatchObject({ currentThreadId: 'first', currentAgent: agent, openingThread: null })
    expect(viewItems('first', agent).map(({ id }) => id)).toEqual(['reply', 'new'])
  })

  it.each(['codex', 'claude', 'pi'] as const)('%s 首开、切回各用一次请求取得最近历史，向上仍可翻页', async (agent) => {
    const requests: unknown[] = []
    const store = useCodex.getState
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      const threadId = msg?.params?.threadId
      if (!threadId || !['thread/resume', 'thread/turns/list'].includes(msg.method ?? '')) return fakeCall(method, params)
      requests.push(msg.params)
      const reply = (id: string) => ({
        id, status: 'completed', items: [{ id, type: 'agentMessage', text: id }],
        // Claude 没有清单时还会在后台翻查更早的轮次摘要，本例只测正文首页和上翻。
        ...(agent === 'claude' ? { plan: { explanation: null, plan: [{ step: '同步', status: 'completed' }] } } : {}),
      })
      emitRecv({ id: msg.id, result: msg.method === 'thread/resume' ? {
        thread: { id: threadId, turns: [], status: { type: 'idle' } }, turnsBackwardsCursor: 'latest',
        qingcodeHistoryPage: { result: { data: [reply('recent')], nextCursor: 'earlier' } },
      } : { data: [reply('older')], nextCursor: null } }, agent)
      return {}
    })
    store().setContext('local', '/one')
    await store().openThread('saved', agent)
    expect(viewItems('saved', agent).map(({ id }) => id)).toEqual(['recent'])
    store().setContext('local', '/two')
    store().setContext('local', '/one')
    await store().openThread('saved', agent)
    await store().loadEarlierHistory(() => {})
    expect(requests).toEqual([
      { threadId: 'saved', excludeTurns: true, qingcodeHistoryPageSize: 8 },
      { threadId: 'saved', excludeTurns: true, qingcodeHistoryPageSize: 4 },
      { threadId: 'saved', cursor: 'earlier', limit: 32, sortDirection: 'desc', itemsView: 'full' },
    ])
    expect(viewItems('saved', agent).map(({ id }) => id)).toEqual(['older', 'recent'])
  })

  it('快速切回写入冲突的会话时复用在途的只读请求，不重复恢复或取得写入权', async () => {
    const store = useCodex.getState
    const methods: string[] = []
    let reply: (() => void) | undefined
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      if (msg?.params?.threadId !== 'busy' || !msg.method) return fakeCall(method, params)
      methods.push(msg.method)
      if (msg.method === 'thread/resume') {
        emitRecv({ id: msg.id, error: { code: -32600, message: 'thread busy already has an active writer' } })
      } else if (msg.method === 'thread/read') {
        reply = () => emitRecv({ id: msg.id, result: history('busy', '只读内容') })
      }
      return {}
    })
    store().setContext('local', '/one')
    const first = store().openThread('busy')
    await vi.waitFor(() => expect(reply).toBeDefined())
    store().setContext('local', '/two')
    store().setContext('local', '/one')
    const back = store().openThread('busy')
    await new Promise((resolve) => setTimeout(resolve, 0))
    reply!()
    await Promise.all([first, back])
    expect(methods).toEqual(['thread/resume', 'thread/read'])
    expect(viewItems('busy')).toMatchObject([{ text: '只读内容' }])
    expect(store().sessions[sessionKey('local', 'codex')]?.threadsAwaitingResume.has('busy')).toBe(true)
    expect(store().notice).toContain('另一个 Codex 进程占用')
  })

  it('切换项目时草稿清理和导航只通知一次，未改动的会话表保留原引用', async () => {
    const store = useCodex.getState
    await store().ensureOpen('local')
    const sessions = store().sessions
    const changed = vi.fn()
    const stop = useCodex.subscribe(changed)
    try {
      store().setContext('local', '/another')
      expect(changed).toHaveBeenCalledOnce()
      expect(store().sessions).toBe(sessions)
    } finally {
      stop()
    }
  })

  it.each(['codex', 'claude', 'pi'] as const)('手动切换 %s 主聊时在显示缓存前清除旧阅读位置', async (agent) => {
    const store = useCodex.getState
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      if (msg?.method !== 'thread/resume') return fakeCall(method, params)
      emitRecv({ id: msg.id, result: history(msg.params!.threadId!) }, agent)
      return {}
    })
    store().setContext('local', '/one')
    const key = pendingSendKey({ targetId: 'local', agent, threadId: 'long' })
    try {
      rememberReadingPosition(key, { key: 'old', offset: -5 })
      await store().openThread('long', agent)
      expect(hasReadingPosition(key)).toBe(false)
      rememberReadingPosition(key, { key: 'old', offset: -20 })
      await store().openThread('other', agent)
      expect(store().currentThreadId).toBe('other')
      const returning = store().openThread('long', agent)
      expect(store().currentThreadId).toBe('long')
      expect(hasReadingPosition(key)).toBe(false)
      await returning
    } finally {
      rememberReadingPosition(key)
      flushReadingPositions()
    }
  })

  it.each(['codex', 'claude', 'pi'] as const)('重启续读时 %s 首屏读完整页，跨项目切回只核对最近四轮并保留旧消息', async (agent) => {
    const store = useCodex.getState
    const limits: number[] = []
    const turns = Array.from({ length: 32 }, (_, index) => ({
      id: String(index), status: 'completed', items: [{ id: 'reply-' + index, type: 'agentMessage', text: String(index) }],
    }))
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      if (msg?.method === 'thread/resume') {
        const id = msg.params!.threadId!
        emitRecv({ id: msg.id, result: id === 'long' ? { thread: { id, turns: [], status: { type: 'idle' } } } : history(id) }, agent)
      } else if (msg?.method === 'thread/turns/list') {
        const limit = msg.params!.limit!
        limits.push(limit)
        emitRecv({ id: msg.id, result: { data: turns.slice(-limit).reverse(), nextCursor: limit < turns.length ? 'earlier' : null } }, agent)
      } else return fakeCall(method, params)
      return {}
    })
    store().setContext('local', '/one')
    const key = pendingSendKey({ targetId: 'local', agent, threadId: 'long' })
    rememberReadingPosition(key, { key: 'reply-1', offset: 5 })
    try {
      await store().openThread('long', agent, { restoreReadingPosition: true })
    } finally {
      rememberReadingPosition(key)
      flushReadingPositions()
    }
    store().setContext('local', '/two')
    await store().openThread('other', agent)
    turns.at(-1)!.items[0]!.text = '更新'
    store().setContext('local', '/one')
    const returning = store().openThread('long', agent)
    expect(store().currentThreadId).toBe('long')
    expect(viewItems('long', agent).at(-1)).toMatchObject({ text: '31' })
    await returning
    expect(limits).toEqual([32, 4])
    expect(viewItems('long', agent)).toHaveLength(32)
    expect(viewItems('long', agent).at(-1)).toMatchObject({ text: '更新' })
    expect(store().sessions[sessionKey('local', agent)]?.state.threads.long?.historyCursor).toBeNull()
  })

  it('新建后首次切回即可预览实时消息，仍等待恢复确认', async () => {
    const store = useCodex.getState
    store().setContext('local', '/one')
    await store().send('第一条')
    store().setContext('local', '/two')
    store().setContext('local', '/one')
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      if (params?.msg?.method !== 'thread/resume') return fakeCall(method, params)
      emitRecv({ id: params.msg.id, result: history('t1') })
      return {}
    })
    const opening = store().openThread('t1')
    expect(store()).toMatchObject({ currentThreadId: 't1', openingThread: { threadId: 't1' } })
    expect(viewItems('t1')).toContainEqual(expect.objectContaining({ kind: 'user', text: '第一条' }))
    await opening
    expect(store().openingThread).toBeNull()
  })

  it('缓存的历史已丢失时恢复原对话并显示现有错误入口', async () => {
    let missing = false
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      const id = msg?.params?.threadId
      if (method !== 'codex.send' || !id || !['thread/resume', 'thread/read'].includes(msg?.method ?? '')) return fakeCall(method, params)
      queueMicrotask(() => emitRecv(missing && id === 'cached'
        ? { id: msg?.id, error: { code: -32600, message: 'thread not loaded: cached' } }
        : { id: msg?.id, result: history(id) }))
      return Promise.resolve({})
    })
    const store = useCodex.getState
    await store().openThread('cached')
    await store().openThread('previous')
    missing = true
    const opening = store().openThread('cached')
    expect(store().currentThreadId).toBe('cached')
    await opening
    expect(store()).toMatchObject({ currentThreadId: 'previous', openingThread: null, missingThread: { threadId: 'cached' } })
    const retry = store().openThread('cached')
    expect(store().currentThreadId).toBe('previous')
    await retry
  })

  it('缓存会话的写入冲突只加载历史，并暂停已有队列', async () => {
    let occupied = false
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      const id = msg?.params?.threadId
      if (method !== 'codex.send' || !id || !['thread/resume', 'thread/read'].includes(msg?.method ?? '')) return fakeCall(method, params)
      queueMicrotask(() => emitRecv(occupied && msg?.method === 'thread/resume'
        ? { id: msg.id, error: { code: -32600, message: 'thread cached already has an active writer' } }
        : { id: msg?.id, result: history(id, occupied ? '只读历史' : id) }))
      return Promise.resolve({})
    })
    const store = useCodex.getState
    const chat = { targetId: 'local', agent: 'codex', threadId: 'cached' } as const
    await store().openThread(chat.threadId)
    await store().openThread('previous')
    const pendingKey = pendingSendKey(chat)
    useCodex.setState({ pendingSends: { [pendingKey]: [{
      id: 501, text: '排队消息', input: [{ type: 'text', text: '排队消息', text_elements: [] }], overrides: {},
    }] } })
    occupied = true
    await store().openThread(chat.threadId)
    expect(store()).toMatchObject({ currentThreadId: chat.threadId, openingThread: null })
    expect(viewItems(chat.threadId)).toMatchObject([{ text: '只读历史' }])
    expect(store().sessions[sessionKey('local', 'codex')]?.threadsAwaitingResume.has(chat.threadId)).toBe(true)
    expect(store().pendingSends[pendingKey]?.[0]?.error).toContain('另一个 Codex 进程占用')
    expect(callMock.mock.calls.some(([, params]) => params?.msg?.method === 'turn/start')).toBe(false)
  })

  it.each([true, false])('重连后等重新打开再显示历史，切换请求以最后一次为准，列表点击=%s', async listed => {
    let hold = false
    let reply: (() => void) | undefined
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      const id = msg?.params?.threadId
      if (method !== 'codex.send' || msg?.method !== 'thread/resume' || !id) return fakeCall(method, params)
      const respond = () => emitRecv({ id: msg.id, result: history(id) })
      if (hold && id === 'cached') reply = respond
      else queueMicrotask(respond)
      return Promise.resolve({})
    })
    const store = useCodex.getState
    const key = sessionKey('local', 'codex')
    await store().openThread('cached')
    await store().openThread('previous')
    const session = store().sessions[key]!
    const scope = { targetId: 'local', cwd: store().currentCwd }
    if (listed) useCodex.setState({ threadLists: { [threadListKey(scope)]: {
      ...scope, threads: toThreadSummaries([{ id: 'cached', name: 'Saved' }]), loading: false, error: null,
    } } })
    useCodex.setState({ sessions: { [key]: { ...session, opened: false } } })
    hold = true
    const stale = store().openThread('cached')
    expect(store().currentThreadId).toBe(listed ? 'cached' : 'previous')
    if (listed) expect(store().openingThread?.hideStale).toBe(true)
    await vi.waitFor(() => expect(reply).toBeDefined())
    await store().openThread('latest')
    reply!()
    await stale
    expect(store()).toMatchObject({ currentThreadId: 'latest', openingThread: null })
  })

  it.each([false, true])('升级中断主聊恢复时仅在原导航仍有效的情况下重读，用户已离开=%s', async (leave) => {
    const store = useCodex.getState
    const original = useTargets.getState()
    const stop = store().init()
    const replies: Array<(text: string) => void> = []
    const change = (state: 'ready' | 'deploying') => {
      const event = { id: 'local', state }
      useTargets.setState({ states: { local: event } })
      for (const cb of listeners.get('target.state') ?? []) cb(event)
    }
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      const msg = params?.msg
      if (msg?.method !== 'thread/resume') return fakeCall(method, params)
      replies.push((text) => emitRecv({ id: msg.id, result: history('saved', text) }))
      return {}
    })
    try {
      store().setContext('local', '/one')
      change('ready')
      const opening = store().openThread('saved')
      await vi.waitFor(() => expect(replies).toHaveLength(1))
      change('deploying')
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (leave) store().setContext('local', '/two')
      for (const cb of listeners.get('server.evt') ?? []) cb({ targetId: 'local', name: 'server.restarted' })
      change('ready')
      if (!leave) {
        await vi.waitFor(() => expect(replies).toHaveLength(2))
        replies[1]!('新版')
      }
      await opening
      replies[0]!('旧版')
      await Promise.resolve()
      expect(replies).toHaveLength(leave ? 1 : 2)
      expect(store()).toMatchObject({ currentThreadId: leave ? null : 'saved', openingThread: null, notice: null })
      expect(viewItems('saved')).toMatchObject(leave ? [] : [{ text: '新版' }])
      expect(callMock.mock.calls.some(([method, params]) => method === 'target.connect' || params?.msg?.method === 'turn/start')).toBe(false)
    } finally {
      stop()
      useTargets.setState(original)
    }
  })

  it.each(['thread not loaded: missing', '未找到 Claude 对话', '未找到 pi 对话'])('从缓存预览切到无法加载的对话时，回到上一个已确认的对话（%s）', async (message) => {
    let hold = false
    let reply: (() => void) | undefined
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      const id = msg?.params?.threadId
      if (method !== 'codex.send' || !id || !['thread/resume', 'thread/read'].includes(msg?.method ?? '')) return fakeCall(method, params)
      if (id === 'missing') {
        queueMicrotask(() => emitRecv({ id: msg?.id, error: { code: -32600, message } }))
      } else {
        const respond = () => emitRecv({ id: msg?.id, result: history(id) })
        if (hold && id === 'cached') reply = respond
        else queueMicrotask(respond)
      }
      return Promise.resolve({})
    })
    const store = useCodex.getState
    await store().openThread('cached')
    await store().openThread('previous')
    hold = true
    const stale = store().openThread('cached')
    expect(store().currentThreadId).toBe('cached')
    await vi.waitFor(() => expect(reply).toBeDefined())
    await store().openThread('missing')
    expect(store()).toMatchObject({ currentThreadId: 'previous', openingThread: null, missingThread: { threadId: 'missing' } })
    reply!()
    await stale
    expect(store().currentThreadId).toBe('previous')
  })

  it.each(['writable', 'occupied', 'missing'] as const)('缓存校验中收到轮次完成再切走，按恢复结果 %s 处理旧队列', async (outcome) => {
    let hold = false
    let reply: (() => void) | undefined
    callMock.mockImplementation((method: string, params?: CallParams) => {
      const msg = params?.msg
      const id = msg?.params?.threadId
      if (method !== 'codex.send' || !id || !['thread/resume', 'thread/read'].includes(msg?.method ?? '')) return fakeCall(method, params)
      const respond = () => {
        const error = hold && id === 'cached' && (outcome === 'missing' ? 'thread not loaded: cached'
          : outcome === 'occupied' && msg?.method === 'thread/resume' ? 'thread cached already has an active writer' : null)
        emitRecv(error ? { id: msg?.id, error: { code: -32600, message: error } } : { id: msg?.id, result: history(id) })
      }
      if (hold && id === 'cached' && msg?.method === 'thread/resume') reply = respond
      else queueMicrotask(respond)
      return Promise.resolve({})
    })
    const store = useCodex.getState
    const chat = { targetId: 'local', agent: 'codex', threadId: 'cached' } as const
    const pendingKey = pendingSendKey(chat)
    await store().openThread(chat.threadId)
    await store().openThread('previous')
    emitRecv({ method: 'turn/started', params: { threadId: chat.threadId, turn: { id: 'live', status: 'inProgress', items: [] } } })
    useCodex.setState({ pendingSends: { [pendingKey]: [{
      id: 502, text: '排队消息', input: [{ type: 'text', text: '排队消息', text_elements: [] }], overrides: {},
    }] } })
    hold = true
    const opening = store().openThread(chat.threadId)
    await vi.waitFor(() => expect(reply).toBeDefined())
    emitRecv({ method: 'turn/completed', params: { threadId: chat.threadId, turn: { id: 'live', status: 'completed', items: [] } } })
    await store().openThread('latest')
    const sends = () => callMock.mock.calls.filter(([, params]) => params?.msg?.method === 'turn/start')
    expect(sends()).toHaveLength(0)
    reply!()
    await opening
    expect(store()).toMatchObject({ currentThreadId: 'latest', openingThread: null, missingThread: null })
    if (outcome === 'writable') {
      await vi.waitFor(() => expect(sends()).toHaveLength(1))
    } else {
      expect(sends()).toHaveLength(0)
      expect(store().pendingSends[pendingKey]?.[0]?.error).toContain(outcome === 'occupied' ? '另一个 Codex 进程占用' : '找不到这条对话的历史')
    }
  })

  it('历史还在传输时不超时，其他目标的传输不续时', async () => {
    vi.useFakeTimers()
    const stop = useCodex.getState().init()
    try {
      callMock.mockImplementation((method: string, params?: CallParams) =>
        method === 'codex.send' && params?.msg?.method === 'thread/resume' ? Promise.resolve({}) : fakeCall(method, params),
      )
      const receiving = (targetId: string) => { for (const cb of [...(listeners.get('target.receiving') ?? [])]) cb({ targetId }) }
      const opening = useCodex.getState().openThread('old')
      await vi.advanceTimersByTimeAsync(0)
      for (let i = 0; i < 60; i++) {
        await vi.advanceTimersByTimeAsync(1000)
        receiving('local')
      }
      expect(useCodex.getState().openingThread?.threadId).toBe('old')
      for (let i = 0; i < 30; i++) {
        await vi.advanceTimersByTimeAsync(1000)
        receiving('other')
      }
      await opening
      expect(useCodex.getState().openingThread).toBeNull()
    } finally {
      stop()
      vi.useRealTimers()
    }
  })

  it('回包丢失时超时报错并释放打开状态，可再次点击', async () => {
    vi.useFakeTimers()
    try {
      // 旧版 server 丢弃超长 thread/resume 回包：永远不回。
      callMock.mockImplementation((method: string, params?: CallParams) =>
        method === 'codex.send' && params?.msg?.method === 'thread/resume' ? Promise.resolve({}) : fakeCall(method, params),
      )
      const opening = useCodex.getState().openThread('old')
      await vi.advanceTimersByTimeAsync(0)
      expect(useCodex.getState().openingThread?.threadId).toBe('old')

      await vi.advanceTimersByTimeAsync(30_000)
      await opening
      expect(useCodex.getState().openingThread).toBeNull()
      expect(useCodex.getState().notice).toContain('打开对话超时')
      expect(useCodex.getState().error).toBeNull()
      expect(useCodex.getState().currentThreadId).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('流式增量合并', () => {
  it('增量先缓冲再合并写入，其他通知到达前先冲刷，顺序不变', async () => {
    await useCodex.getState().ensureOpen('local')
    vi.useFakeTimers()
    try {
      const delta = (text: string) => emitRecv({
        method: 'item/agentMessage/delta',
        params: { threadId: 'th', turnId: 'tu', itemId: 'a1', delta: text },
      })
      delta('你')
      delta('好')
      expect(viewItems('th')).toEqual([])
      vi.advanceTimersByTime(STREAM_FLUSH_MS)
      expect(viewItems('th')).toMatchObject([{ kind: 'agent', text: '你好', streaming: true }])

      delta('！')
      emitRecv({ method: 'turn/completed', params: { threadId: 'th', turn: { id: 'tu', status: 'completed', items: [] } } })
      expect(viewItems('th')).toMatchObject([{ kind: 'agent', text: '你好！' }])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('慢连接下的结构化发送', () => {
  it('仅补交 backend 明确未转发的请求，重连后复用消息 ID', async () => {
    useCodex.setState({ currentThreadId: 'unsent' })
    const attempts: string[] = []
    callMock.mockImplementation(async (method: string, params?: CallParams) => {
      if (params?.msg?.method === 'turn/start') {
        attempts.push((params.msg.params as { clientUserMessageId: string }).clientUserMessageId)
        if (attempts.length === 1) throw new BackendCallError('not_connected', '目标未连接')
      }
      return fakeCall(method, params)
    })
    expect(await useCodex.getState().send('尚未发出')).toBe(true)
    expect(attempts[0]).toBeTruthy()
    expect(attempts).toEqual([attempts[0], attempts[0]])
  })

  it.each(['codex', 'claude', 'pi'] as const)('%s 回包丢失时，匹配的正式事件结束发送，超时不会反转结果', async agent => {
    vi.useFakeTimers()
    try {
      const threadId = 'delivery'
      useCodex.setState({ currentAgent: agent, currentThreadId: threadId })
      callMock.mockImplementation(async (method: string, params?: CallParams) => {
        if (params?.msg?.method !== 'turn/start') return fakeCall(method, params)
        const { clientUserMessageId: clientId, input } = params.msg.params as Record<string, unknown>
        const items = [{ type: 'userMessage', id: 'server', clientId, content: input }]
        setTimeout(() => emitRecv({ method: 'turn/started', params: { threadId, turn: { id: 'turn', items, status: 'inProgress' } } }, agent), 100)
        setTimeout(() => emitRecv({ method: 'turn/completed', params: { threadId, turn: { id: 'turn', items, status: 'completed' } } }, agent), 500)
        return {}
      })
      const result = useCodex.getState().send('请求回包丢失')
      await vi.advanceTimersByTimeAsync(150)
      expect(useCodex.getState().sending).toBe(agent === 'pi')
      await vi.advanceTimersByTimeAsync(400)
      expect(useCodex.getState().sending).toBe(false)
      expect(await result).toBe(true)
      await vi.advanceTimersByTimeAsync(31_000)
      expect(useCodex.getState().error).toBeNull()
      expect(viewItems(threadId, agent)).toMatchObject([{ kind: 'user', text: '请求回包丢失' }])
      expect(callMock.mock.calls.filter(([, args]) => args?.msg?.method === 'turn/start')).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })

  it.each([false, true])('侧聊停止等待后保留草稿，迟到回执只清原稿（继续编辑 %s）', async edit => {
    vi.useFakeTimers()
    try {
      const store = useCodex.getState
      const parent = { targetId: 'local', agent: 'claude' as const, threadId: 'parent' }
      const chat = { ...parent, threadId: 'child' }
      useCodex.setState({ currentAgent: parent.agent, currentThreadId: parent.threadId })
      const key = currentChatKey(store())
      const side = { ...newSideChat(parent, '/project'), threadId: chat.threadId, open: true, draft: '追问' }
      useCodex.setState({ sideChats: { [key]: side } })
      let acknowledge!: () => void
      callMock.mockImplementation(async (method: string, params?: CallParams) => {
        if (params?.msg?.method !== 'turn/start') return fakeCall(method, params)
        acknowledge = () => emitRecv({ id: params.msg?.id, result: { turn: { id: 'child-turn', status: 'inProgress', items: [] } } }, 'claude')
        return {}
      })
      const sending = store().sendSide('追问', 'queue')
      await vi.advanceTimersByTimeAsync(4100)
      expect(store().slowSends?.[pendingSendKey(parent)]).toBeUndefined()
      store().slowSends![pendingSendKey(chat)]!.stop()
      expect(await sending).toBe(false)
      expect(store().sideChats[key]?.draft).toBe('追问')
      if (edit) store().setSideDraft('新草稿')
      acknowledge()
      await vi.advanceTimersByTimeAsync(1)
      expect(store().sideChats[key]?.draft).toBe(edit ? '新草稿' : '')
      expect(store().sideChats[key]?.error).toBeNull()
      expect(callMock.mock.calls.some(([, args]) => args?.msg?.method === 'turn/interrupt')).toBe(false)
    } finally { vi.useRealTimers() }
  })
})
