import { asyncQuestionReply, chatQuestions, parseAsyncQuestions, STEER_ECHO_GRACE_MS } from '@qn/codex-client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentKind } from '../../../shared/backendApi'
import { sessionKey } from '../lib/agents'
import { pendingSendKey, useCodex } from './codex'
import { useModels } from './models'
import { useThreadPrefs } from './threadPrefs'

type RpcRequest = { id: string; method: string; params: Record<string, unknown> }

const backend = vi.hoisted(() => ({
  listeners: new Set<(payload: unknown) => void>(),
  send: vi.fn<(agent: AgentKind, msg: RpcRequest) => void>(),
}))

vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  call: async (method: string, params: { agent: AgentKind; msg: RpcRequest }) => {
    if (method === 'codex.send') backend.send(params.agent, params.msg)
    return { lastSeq: 0, capabilities: { chat: true, threadRecovery: true } }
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

function receive(agent: AgentKind, msg: unknown) {
  for (const listener of backend.listeners) listener({ agent, targetId, seq: null, msg })
}

function notifyTurn(method: 'turn/started' | 'turn/completed', id: string, status: string, agent: AgentKind = 'codex') {
  receive(agent, { method, params: { threadId, turn: { id, status, items: [] } } })
}

const calls = () => backend.send.mock.calls.filter(([, msg]) => msg.method !== 'model/list')
const methods = () => calls().map(([, msg]) => msg.method)

describe('聊天发送方式', () => {
  beforeEach(async () => {
    for (const session of Object.values(useCodex.getState().sessions)) {
      session.rpc.dispose()
      session.transport.dispose()
    }
    backend.send.mockReset()
    backend.send.mockImplementation((agent, { id, method }) => {
      const result = method === 'turn/start' ? { turn: { id, status: 'inProgress', items: [] } } : {}
      receive(agent, { id, result })
    })
    useCodex.setState({
      sessions: {}, pendingSends: {}, sending: false,
      currentTargetId: null, currentThreadId: null, error: null, notice: null,
    })
    await useCodex.getState().ensureOpen(targetId, 'codex')
    notifyTurn('turn/started', 'active', 'inProgress')
  })

  it.each(['retry', 'fork'] as const)('recovers the exact quiet turn once (%s)', async mode => {
    useCodex.setState({ currentTargetId: targetId, currentThreadId: threadId, currentAgent: 'codex' })
    receive('codex', { method: 'item/completed', params: { threadId, turnId: 'active', item: {
      type: 'userMessage', id: 'ask', content: [{ type: 'text', text: 'original' }],
    } } })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000)
    const respond = backend.send.getMockImplementation()!
    backend.send.mockImplementation((agent, msg) => {
      if (msg.method === 'qingcode/thread/recover') {
        notifyTurn('turn/completed', 'active', 'interrupted')
        receive(agent, { id: msg.id, result: { threadId, reconnected: mode === 'retry' } })
      } else if (msg.method === 'thread/fork') {
        receive(agent, { id: msg.id, result: { thread: { id: 'branch', status: { type: 'idle' }, turns: [] } } })
      } else respond(agent, msg)
    })
    try {
      const retry = () => useCodex.getState().retryQuietTurn(chat, 'active', mode)
      const result = retry()
      expect(await retry()).toBe(false)
      expect(await result, useCodex.getState().error ?? '').toBe(true)
      expect(methods().filter(m => m === 'qingcode/thread/recover')).toHaveLength(1)
      expect(calls().filter(([, m]) => m.method === 'turn/start').map(([, m]) => m.params)).toMatchObject([
        { threadId: mode === 'retry' ? threadId : 'branch', input: [{ text: 'original' }] },
      ])
    } finally {
      clock.mockRestore()
    }
  })

  it('草稿预设的模型不可用时拦截首条发送，不创建对话', async () => {
    const { send } = useCodex.getState()
    const models = useModels.getState()
    useCodex.setState({ currentTargetId: targetId, currentAgent: 'codex', currentThreadId: null })
    models.applyDraftPreset({ id: 'missing', name: '旧模型', agent: 'codex', model: 'unavailable-model', effort: null, accessMode: 'default' }, targetId)
    try {
      expect(await send('检查预设')).toBe(false)
      expect(useCodex.getState().error).toContain('此目标没有预设中的模型或推理强度')
      expect(methods()).not.toContain('thread/start')
    } finally {
      models.clearDraftPrefs()
      useModels.setState({ lists: models.lists })
    }
  })

  it('默认入队，按顺序等待每一轮完成，并允许移除未发消息', async () => {
    const { send, removePendingSend } = useCodex.getState()
    expect(await send('第一个', chat)).toBe(true)
    expect(await send('移除', chat)).toBe(true)
    expect(await send('最后一个', chat)).toBe(true)
    removePendingSend(chat, pending()[1]!.id)
    expect(methods()).toEqual([])
    notifyTurn('turn/completed', 'active', 'completed')
    await vi.waitFor(() => expect(pending().map((item) => item.text)).toEqual(['最后一个']))
    expect(methods()).toEqual(['turn/start'])
    notifyTurn('turn/completed', calls()[0]![1].id, 'completed')
    await vi.waitFor(() => expect(pending()).toEqual([]))
    expect(calls().map(([, msg]) => msg.params.input)).toEqual([
      [{ type: 'text', text: '第一个', text_elements: [] }],
      [{ type: 'text', text: '最后一个', text_elements: [] }],
    ])
  })

  it('Codex 引导附带当前 turn ID，不抢占已有队列', async () => {
    const { send } = useCodex.getState()
    await send('等候', chat)
    expect(await send('补充要求', { ...chat, mode: 'steer' })).toBe(true)
    expect(methods()).toEqual(['turn/steer'])
    expect(calls()[0]?.[1].params.expectedTurnId).toBe('active')
    expect(pending().map((item) => item.text)).toEqual(['等候'])
  })

  it.each(['running', 'idle'])('Codex 受理异步回答后立即收起提问，不等回显，未送达时退回（%s）', async (status) => {
    const [question] = parseAsyncQuestions('question', [{ title: '范围？', options: ['电脑'] }])
    receive('codex', { method: 'item/completed', params: { threadId, turnId: 'active', item: {
      type: 'agentMessage', id: 'question', text: '范围？', questions: [{ title: '范围？', options: ['电脑'] }],
    } } })
    if (status === 'idle') notifyTurn('turn/completed', 'active', 'completed')
    const panel = () => chatQuestions([],
      useCodex.getState().sessions[sessionKey(targetId, 'codex')]!.state.threads[threadId]!.items, pending())
    await vi.waitFor(() => expect(panel().groups).toHaveLength(1))
    let acknowledge!: () => void
    const respond = backend.send.getMockImplementation()!
    backend.send.mockImplementation((agent, msg) => { acknowledge = () => respond(agent, msg) })
    const sending = useCodex.getState().send(asyncQuestionReply([question!], { [question!.id]: ['电脑'] }), { ...chat, mode: 'steer' })
    await vi.waitFor(() => expect(methods()).toEqual([status === 'idle' ? 'turn/start' : 'turn/steer']))
    expect(panel().groups).toMatchObject([{ submitting: true }])
    acknowledge()
    expect(await sending).toBe(true)
    expect(panel()).toMatchObject({ groups: [], settling: [{ itemId: 'question' }] })
    if (status === 'idle') return
    vi.useFakeTimers()
    try {
      notifyTurn('turn/completed', 'active', 'interrupted')
      await vi.advanceTimersByTimeAsync(STEER_ECHO_GRACE_MS + 50)
      expect(panel().groups).toMatchObject([{ submitting: false, retained: { answers: { [question!.id]: '电脑' } } }])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['claude', 'pi'] as const)('%s 的输入框和排队消息都能引导', async (agent) => {
    const { send, ensureOpen, steerPendingSend } = useCodex.getState()
    const address = { ...chat, agent }
    await ensureOpen(targetId, agent)
    notifyTurn('turn/started', 'other-active', 'inProgress', agent)
    expect(await send('/project-check 补充要求', { ...address, mode: 'steer' })).toBe(true)
    expect(await send('/project-check 排队后引导', address)).toBe(true)
    const queue = () => useCodex.getState().pendingSends[pendingSendKey(address)] ?? []
    expect(await steerPendingSend(address, queue()[0]!.id)).toBe(true)
    expect(queue()).toEqual([])
    expect(calls()).toEqual(['/project-check 补充要求', '/project-check 排队后引导'].map((text) => [agent, expect.objectContaining({
      method: 'turn/steer', params: expect.objectContaining({
        expectedTurnId: 'other-active', clientUserMessageId: expect.any(String),
        input: [{ type: 'text', text, text_elements: [] }],
      }),
    })]))
  })

  it('立即发送等待当前一轮结束，优先送出修正，原队列保留', async () => {
    const { send } = useCodex.getState()
    await send('等候', chat)
    const immediate = send('优先发送', { ...chat, mode: 'immediate' })
    const items = () => useCodex.getState().sessions[sessionKey(targetId, 'codex')]?.state.threads[threadId]?.items
    expect(useCodex.getState().sendingMessage).toMatchObject({
      key: pendingSendKey(chat),
      preview: { kind: 'user', text: '优先发送', pending: true, sendMode: 'insert' },
    })
    await vi.waitFor(() => expect(methods()).toEqual(['turn/interrupt']))
    receive('codex', {
      method: 'item/agentMessage/delta',
      params: { threadId, turnId: 'active', itemId: 'old-reply', delta: '旧轮次的回复' },
    })
    // 增量会合并延后写入，等冲刷后再断言。
    await vi.waitFor(() => expect(items()).toMatchObject([{ kind: 'agent', text: '旧轮次的回复' }]))
    notifyTurn('turn/completed', 'active', 'interrupted')
    expect(await immediate).toBe(true)
    expect(calls()[1]![1].params).toHaveProperty('qingcodeInsert', true)
    expect(items()).toMatchObject([{ kind: 'agent', text: '旧轮次的回复' }, { kind: 'user', text: '优先发送' }])
    expect(useCodex.getState().sendingMessage).toBeNull()
    expect(methods()).toEqual(['turn/interrupt', 'turn/start'])
    expect(pending().map((item) => item.text)).toEqual(['等候'])
    notifyTurn('turn/completed', calls().find(([, request]) => request.method === 'turn/start')![1].id, 'completed')
    await vi.waitFor(() => expect(pending()).toEqual([]))
    expect(methods()).toEqual(['turn/interrupt', 'turn/start', 'turn/start'])
    expect(calls()[2]![1].params).not.toHaveProperty('qingcodeInsert')
  })

  it.each(['codex', 'claude', 'pi'] as const)('keeps %s queue ownership until receipt and exposes the exact bubble ID', async agent => {
    const { ensureOpen, send } = useCodex.getState()
    const address = { ...chat, agent }
    await ensureOpen(targetId, agent)
    if (agent !== 'codex') notifyTurn('turn/started', 'active', 'inProgress', agent)
    await send('Same text', address)
    await send('Same text', address)
    const respond = backend.send.getMockImplementation()!
    backend.send.mockImplementationOnce(() => {})
    notifyTurn('turn/completed', 'active', 'completed', agent)
    await vi.waitFor(() => expect(methods()).toEqual(['turn/start']))
    const request = calls()[0]![1]
    const list = () => useCodex.getState().pendingSends[pendingSendKey(address)]!
    const clientId = request.params.clientUserMessageId
    expect(clientId).toBeTruthy()
    expect(list()[0]).toMatchObject({ sending: true, bubbleId: clientId })
    expect(list()[1]?.bubbleId).toBeUndefined()
    expect(useCodex.getState().sessions[sessionKey(targetId, agent)]!.state.threads[threadId]!.items.at(-1))
      .toMatchObject({ kind: 'user', pending: true, id: clientId })
    respond(agent, request)
    await vi.waitFor(() => expect(list()).toHaveLength(1))
    expect(methods()).toEqual(['turn/start'])
  })

  it('retries only the selected failed translation as original and leaves later messages unchanged', async () => {
    const { send, retryPendingSend } = useCodex.getState()
    await send('原文', chat)
    await send('下一条', chat)
    backend.send.mockImplementationOnce((agent, { id }) => receive(agent, {
      id, error: { code: -32000, message: '翻译失败，未发送。翻译服务请求失败 (HTTP 402)', data: { code: 'translation_failed' } },
    }))
    notifyTurn('turn/completed', 'active', 'completed')
    await vi.waitFor(() => expect(pending()[0]?.error).toContain('402'))
    retryPendingSend(chat, pending()[1]!.id)
    await Promise.resolve()
    expect(methods()).toEqual(['turn/start'])
    retryPendingSend(chat, pending()[0]!.id)
    await vi.waitFor(() => expect(pending()).toHaveLength(1))
    expect(calls()[1]![1].params).toMatchObject({ qingcodeSkipTranslation: true, input: [{ text: '原文' }] })
    notifyTurn('turn/completed', calls()[1]![1].id, 'completed')
    await vi.waitFor(() => expect(pending()).toHaveLength(0))
    expect(calls()[2]![1].params).not.toHaveProperty('qingcodeSkipTranslation')
  })

  it('失败后暂停队列，显式继续才派发', async () => {
    await useCodex.getState().send('等候', chat)
    notifyTurn('turn/completed', 'active', 'failed')
    expect(methods()).toEqual([])
    expect(pending()[0]?.error).toContain('队列已暂停')
    useCodex.getState().retryPendingSend(chat)
    await vi.waitFor(() => expect(pending()).toEqual([]))
    expect(methods()).toEqual(['turn/start'])
  })

  it.each(['codex', 'claude', 'pi'] as const)('%s 中断后直接发送新消息，该轮完成后队列自动恢复', async (agent) => {
    const { send, ensureOpen } = useCodex.getState()
    const address = { ...chat, agent }
    const queue = () => useCodex.getState().pendingSends[pendingSendKey(address)] ?? []
    await ensureOpen(targetId, agent)
    notifyTurn('turn/started', 'to-stop', 'inProgress', agent)
    expect(await send('等候', address)).toBe(true)
    notifyTurn('turn/completed', 'to-stop', 'interrupted', agent)
    expect(queue()[0]?.error).toContain('队列已暂停')

    expect(await send('中断后直接发送', address)).toBe(true)
    expect(calls()).toEqual([[agent, expect.objectContaining({ method: 'turn/start', params: expect.objectContaining({
      input: [{ type: 'text', text: '中断后直接发送', text_elements: [] }],
    }) })]])
    notifyTurn('turn/completed', calls()[0]![1].id, 'completed', agent)
    await vi.waitFor(() => expect(queue()).toEqual([]))
    expect(calls().map(([, msg]) => msg.params.input)).toEqual([
      [{ type: 'text', text: '中断后直接发送', text_elements: [] }],
      [{ type: 'text', text: '等候', text_elements: [] }],
    ])
  })

  it('会话被其他 Codex 占用时可查看历史，释放后重新发送原会话', async () => {
    useCodex.setState({ currentTargetId: targetId })
    let occupied = true
    const thread = { id: threadId, status: { type: 'idle' }, turns: [] }
    backend.send.mockImplementation((agent, { id, method }) => {
      if (method === 'thread/resume' && occupied) {
        receive(agent, { id, error: { code: -32600, message: `thread ${threadId} already has an active writer` } })
      } else {
        const result = method === 'turn/start' ? { turn: { id, status: 'inProgress', items: [] } }
          : method === 'thread/turns/list' ? { data: [], nextCursor: null } : { thread }
        receive(agent, { id, result })
      }
    })

    const { openThread, send } = useCodex.getState()
    await openThread(threadId, 'codex')
    expect(useCodex.getState().currentThreadId).toBe(threadId)
    expect(useCodex.getState().notice).toContain('可查看历史')
    expect(await send('继续', { agent: 'codex' })).toBe(false)
    expect(useCodex.getState().error).toContain('另一个 Codex 进程占用')
    expect(methods()).toEqual(['thread/resume', 'thread/read', 'thread/turns/list', 'thread/resume'])

    occupied = false
    expect(await send('继续', { agent: 'codex' })).toBe(true)
    expect(methods()).toEqual([
      'thread/resume', 'thread/read', 'thread/turns/list', 'thread/resume', 'thread/resume', 'thread/turns/list', 'turn/start',
    ])
    expect(backend.send.mock.lastCall?.[1].params).toMatchObject({
      threadId,
      input: [{ type: 'text', text: '继续', text_elements: [] }],
    })
  })

  it('重新打开首条消息尚未保存的 Codex 对话后，可以向原 ID 发送', async () => {
    useCodex.setState({ currentTargetId: targetId })
    const original = 'fresh'
    backend.send.mockImplementation((agent, { id, method }) => {
      if (method === 'thread/resume') {
        receive(agent, { id, error: { code: -32600, message: `no rollout found for thread id ${original}` } })
      } else if (method === 'thread/turns/list') {
        receive(agent, { id, error: { code: -32600,
          message: `thread ${original} is not materialized yet; thread/turns/list is unavailable before first user message`,
        } })
      } else {
        const result = method === 'turn/start' ? { turn: { id, status: 'inProgress', items: [] } }
          : { thread: { id: original, status: { type: 'idle' }, turns: [] } }
        receive(agent, { id, result })
      }
    })
    const { openThread, send } = useCodex.getState()
    await openThread(original, 'codex')
    expect(useCodex.getState()).toMatchObject({ currentThreadId: original, notice: null })
    expect(await send('首条消息', { agent: 'codex' })).toBe(true)
    expect(methods()).toEqual(['thread/resume', 'thread/read', 'thread/turns/list', 'turn/start'])
    expect(backend.send.mock.lastCall?.[1].params.threadId).toBe(original)
  })

  const missingHistory = (archive: 'ok' | 'missing') => {
    backend.send.mockImplementation((agent, { id, method }) => {
      if (method === 'thread/archive' && archive === 'ok') return receive(agent, { id, result: {} })
      const message = method === 'thread/turns/list' || method === 'thread/read' ? 'thread not loaded: missing'
        : 'no rollout found for thread id missing'
      receive(agent, { id, error: { code: -32600, message } })
    })
  }
  const missingKey = 'codex:missing'

  it('Codex 已经找不到对话时保留当前对话，在主区横幅提供下一步', async () => {
    useCodex.setState({ currentTargetId: targetId, currentThreadId: threadId, missingThread: null })
    missingHistory('missing')
    await useCodex.getState().openThread('missing', 'codex')
    expect(useCodex.getState()).toMatchObject({
      currentThreadId: threadId, openingThread: null, notice: null,
      missingThread: { targetId, agent: 'codex', threadId: 'missing', title: null },
    })
    expect(methods()).not.toContain('thread/start')
    useCodex.getState().startDraft()
    expect(useCodex.getState().missingThread).toBeNull()
  })

  it('归档找不到历史的对话：目标机能归档时走目标机', async () => {
    useCodex.setState({ currentTargetId: targetId, currentThreadId: null, missingThread: null })
    missingHistory('ok')
    await useCodex.getState().openThread('missing', 'codex')
    await useCodex.getState().archiveMissingThread()
    expect(methods()).toContain('thread/archive')
    expect(useCodex.getState()).toMatchObject({ missingThread: null, notice: null })
    expect(useThreadPrefs.getState().byTarget[targetId]?.hidden[missingKey]).toBeUndefined()
  })

  it('归档找不到历史的对话：目标机也找不到时改为本机归档', async () => {
    useCodex.setState({ currentTargetId: targetId, currentThreadId: null, missingThread: null })
    missingHistory('missing')
    await useCodex.getState().openThread('missing', 'codex')
    await useCodex.getState().archiveMissingThread()
    expect(useCodex.getState()).toMatchObject({ missingThread: null, notice: '目标机上找不到这条对话，已在本机归档' })
    expect(useThreadPrefs.getState().byTarget[targetId]?.hidden[missingKey]).toBe(true)
    useThreadPrefs.getState().clearHidden(targetId, missingKey)
  })

  const steer = (text: string) => useCodex.getState().send(text, { ...chat, mode: 'steer' })
  const view = () => useCodex.getState().sessions[sessionKey(targetId, 'codex')]?.state.threads[threadId]
  const userTexts = () => view()?.items.flatMap((item) => item.kind === 'user' ? [item.text] : [])

  /** turn/steer 回 error，其余请求照常成功；before 在回错误前执行。 */
  function failSteer(code: number, before?: () => void) {
    backend.send.mockImplementation((agent, { id, method }) => {
      if (method === 'turn/steer') {
        before?.()
        receive(agent, { id, error: { code, message: '引导失败原因' } })
      } else {
        receive(agent, { id, result: method === 'turn/start' ? { turn: { id, status: 'inProgress', items: [] } } : {} })
      }
    })
  }

  it('引导时轮次刚结束，按普通消息发送', async () => {
    notifyTurn('turn/completed', 'active', 'completed')
    expect(await steer('接着做')).toBe(true)
    expect(methods()).toEqual(['turn/start'])
    expect(userTexts()).toEqual(['接着做'])
    expect(useCodex.getState().error).toBeNull()
  })

  it('斜杠命令不引导，转入排队，本轮结束后发送', async () => {
    expect(await steer('/goal 保留结论')).toBe(true)
    expect(methods()).toEqual([])
    expect(pending().map((item) => item.text)).toEqual(['/goal 保留结论'])
    notifyTurn('turn/completed', 'active', 'completed')
    await vi.waitFor(() => expect(pending()).toEqual([]))
    expect(methods()).toEqual(['turn/start'])
  })

  it('本轮正在压缩上下文时转入排队', async () => {
    receive('codex', {
      method: 'item/started',
      params: { threadId, turnId: 'active', item: { type: 'contextCompaction', id: 'compact-1' } },
    })
    expect(await steer('压缩时补充')).toBe(true)
    expect(methods()).toEqual([])
    expect(pending().map((item) => item.text)).toEqual(['压缩时补充'])
  })

  it.each(['steer', 'immediate', 'queue'] as const)('手动压缩启动期间 %s 方式的消息排队', async (mode) => {
    // 轮次事件还没到时会话仍显示空闲；真实流程里队列由压缩持有，这里只核对没有引导或打断。
    useCodex.setState({ compacting: { [pendingSendKey(chat)]: true } })
    expect(await useCodex.getState().send('稍后处理', { ...chat, mode })).toBe(true)
    expect(methods()).toEqual([])
    expect(pending().map((item) => item.text)).toEqual(['稍后处理'])
    expect(useCodex.getState().error).toBeNull()
    useCodex.setState({ compacting: {} })
  })

  it('Agent 拒绝引导且本轮仍在运行时转入排队', async () => {
    failSteer(-32600)
    expect(await steer('补充要求')).toBe(true)
    expect(methods()).toEqual(['turn/steer'])
    expect(pending().map((item) => item.text)).toEqual(['补充要求'])
    expect(userTexts()).toEqual([])
    expect(useCodex.getState().notice).toBe('当前无法引导，消息已排队')
    notifyTurn('turn/completed', 'active', 'completed')
    await vi.waitFor(() => expect(pending()).toEqual([]))
    expect(methods()).toEqual(['turn/steer', 'turn/start'])
  })

  it('拒绝回包到达前轮次已结束时直接发送，且只保留一条消息', async () => {
    failSteer(-32600, () => notifyTurn('turn/completed', 'active', 'completed'))
    expect(await steer('赶在结束时')).toBe(true)
    expect(methods()).toEqual(['turn/steer', 'turn/start'])
    expect(userTexts()).toEqual(['赶在结束时'])
    expect(pending()).toEqual([])
  })

  it('引导结果未确认时保留草稿，不自动重发', async () => {
    failSteer(-32000)
    expect(await steer('不确定')).toBe(false)
    expect(methods()).toEqual(['turn/steer'])
    expect(pending()).toEqual([])
    expect(view()?.items).toMatchObject([{ kind: 'user', text: '不确定', sendError: 'unconfirmed' }])
  })

  it('排队消息的引导被拒绝时原样留在队列，本轮结束后照常发送', async () => {
    failSteer(-32602)
    await useCodex.getState().send('排队消息', chat)
    expect(await useCodex.getState().steerPendingSend(chat, pending()[0]!.id)).toBe(false)
    expect(pending()[0]).toMatchObject({ text: '排队消息', sending: false })
    expect(pending()[0]?.error).toBeUndefined()
    expect(useCodex.getState().notice).toBe('当前无法引导，消息继续排队')
    notifyTurn('turn/completed', 'active', 'completed')
    await vi.waitFor(() => expect(pending()).toEqual([]))
    expect(methods()).toEqual(['turn/steer', 'turn/start'])
  })

  it('引导排队消息时本轮被停止，暂停队列等用户确认', async () => {
    failSteer(-32602, () => notifyTurn('turn/completed', 'active', 'interrupted'))
    await useCodex.getState().send('排队消息', chat)
    expect(await useCodex.getState().steerPendingSend(chat, pending()[0]!.id)).toBe(false)
    expect(pending()[0]?.error).toContain('队列已暂停')
    expect(methods()).toEqual(['turn/steer'])
  })

  it('打断失败时消息留在队首并暂停', async () => {
    backend.send.mockImplementation((agent, { id, method }) => {
      receive(agent, method === 'turn/interrupt' ? { id, error: { code: -32603, message: '无法中断' } } : { id, result: {} })
    })
    await useCodex.getState().send('原队列', chat)
    expect(await useCodex.getState().send('优先修正', { ...chat, mode: 'immediate' })).toBe(true)
    expect(methods()).toEqual(['turn/interrupt'])
    expect(pending().map((item) => item.text)).toEqual(['优先修正', '原队列'])
    expect(pending()[0]?.error).toBe('打断未成功，消息已保留在队列')
    expect(userTexts()).toEqual([])
    // 本轮随后正常结束也不自动发送，等用户点继续。
    notifyTurn('turn/completed', 'active', 'completed')
    await Promise.resolve()
    expect(methods()).toEqual(['turn/interrupt'])
  })

  it('中断请求到达前轮次已自然结束时照常发送', async () => {
    backend.send.mockImplementation((agent, { id, method }) => {
      if (method === 'turn/interrupt') {
        notifyTurn('turn/completed', 'active', 'completed')
        receive(agent, { id, error: { code: -32600, message: 'no active turn' } })
      } else receive(agent, { id, result: { turn: { id, status: 'inProgress', items: [] } } })
    })
    expect(await useCodex.getState().send('优先修正', { ...chat, mode: 'immediate' })).toBe(true)
    expect(methods()).toEqual(['turn/interrupt', 'turn/start'])
    expect(calls()[1]![1].params).not.toHaveProperty('qingcodeInsert')
    expect(pending()).toEqual([])
  })

  it('上一条在回包前已完成时，仍会派发下一条', async () => {
    const { send } = useCodex.getState()
    await send('第一条', chat)
    await send('第二条', chat)
    backend.send.mockImplementation((agent, { id }) => {
      notifyTurn('turn/started', id, 'inProgress', agent)
      notifyTurn('turn/completed', id, 'completed', agent)
      receive(agent, { id, result: { turn: { id, status: 'inProgress', items: [] } } })
    })
    notifyTurn('turn/completed', 'active', 'completed')
    await vi.waitFor(() => expect(pending()).toEqual([]))
    expect(methods()).toEqual(['turn/start', 'turn/start'])
  })

  it('排队消息在回包前执行失败时，将暂停状态留给下一条', async () => {
    const { send } = useCodex.getState()
    await send('第一条', chat)
    await send('第二条', chat)
    backend.send.mockImplementation((agent, { id }) => {
      notifyTurn('turn/started', id, 'inProgress', agent)
      notifyTurn('turn/completed', id, 'failed', agent)
      receive(agent, { id, result: { turn: { id, status: 'inProgress', items: [] } } })
    })
    notifyTurn('turn/completed', 'active', 'completed')
    await vi.waitFor(() => expect(pending().map((item) => item.text)).toEqual(['第二条']))
    expect(pending()[0]?.error).toContain('队列已暂停')
    expect(methods()).toEqual(['turn/start'])
  })
})
