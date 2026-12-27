import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STEER_ECHO_GRACE_MS } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { getAccessSelection } from '../features/access/accessModel'
import { sessionKey } from '../lib/agents'
import { useSettings } from '../features/settings/settingsStore'
import { pendingSendKey, useCodex } from './codex'
import { AGENT_CAPABILITIES } from '@qn/codex-client'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
;(AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true

type RpcRequest = { id: string; method?: string; params: Record<string, unknown>; result?: unknown }

const backend = vi.hoisted(() => ({
  listeners: new Set<(payload: unknown) => void>(),
  send: vi.fn<(agent: AgentKind, msg: RpcRequest) => void>(),
  open: vi.fn<(params: unknown) => void>(),
}))

vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  call: async (method: string, params: { agent: AgentKind; msg: RpcRequest; method?: string }) => {
    if (method === 'codex.send') backend.send(params.agent, params.msg)
    if (method === 'server.req' && params.method === 'codex.open') {
      backend.open((params as { params?: unknown }).params)
      return { lastSeq: 0, capabilities: { chat: true, accessModes: true } }
    }
    return { lastSeq: 0 }
  },
  on: (name: string, listener: (payload: unknown) => void) => {
    if (name === 'codex.recv') backend.listeners.add(listener)
    return () => backend.listeners.delete(listener)
  },
}))

const targetId = 'test-target'
let serial = 0
let threadId = ''
const chat = (agent: AgentKind = 'claude') => ({ targetId, threadId, agent })
const pending = (agent: AgentKind = 'claude', id = threadId) =>
  useCodex.getState().pendingSends[pendingSendKey({ targetId, agent, threadId: id })] ?? []
const pendingSteers = () => view()?.items.filter((item) => item.kind === 'user' && item.pendingSteer) ?? []
const view = (id = threadId, agent: AgentKind = 'claude') =>
  useCodex.getState().sessions[sessionKey(targetId, agent)]?.state.threads[id]
const calls = () => backend.send.mock.calls.map(([, msg]) => msg)
  .filter((msg) => msg.method && msg.method !== 'thread/list' && msg.method !== 'model/list')
const methods = () => calls().map((msg) => msg.method)
const receive = (msg: unknown, agent: AgentKind = 'claude') => {
  for (const listener of backend.listeners) listener({ agent, targetId, seq: null, msg })
}
const notify = (method: string, params: Record<string, unknown>, agent: AgentKind = 'claude') =>
  receive({ method, params: { threadId, ...params } }, agent)
const turnNote = (method: 'turn/started' | 'turn/completed', id: string, status: string) =>
  notify(method, { turn: { id, status, items: [] } })
const userItem = (id: string, text = id) => ({ type: 'userMessage', id, clientId: id, content: [{ type: 'text', text }] })
const finished = (id: string, ...ids: string[]) => ({
  id, status: 'completed',
  items: ids.map((item) => item.startsWith('u') ? userItem(item) : { type: 'agentMessage', id: item, text: item }),
})

/** 默认回包；overrides 返回 undefined 时走默认。 */
function answer(overrides: (msg: RpcRequest) => { result?: unknown; error?: unknown } | undefined = () => undefined) {
  backend.send.mockImplementation((agent, msg) => {
    if (!msg.method) return
    const custom = overrides(msg)
    if (custom) return receive({ id: msg.id, ...custom }, agent)
    const result = msg.method === 'turn/start' ? { turn: { id: msg.id, status: 'inProgress', items: [] } }
      : msg.method === 'turn/steer' ? { turnId: msg.params.expectedTurnId }
        : msg.method === 'thread/list' ? { data: [], nextCursor: null }
          : {}
    receive({ id: msg.id, result }, agent)
  })
}

beforeEach(async () => {
  for (const session of Object.values(useCodex.getState().sessions)) {
    session.rpc.dispose()
    session.transport.dispose()
  }
  threadId = `thread-${++serial}`
  backend.send.mockReset()
  answer()
  useCodex.setState({
    sessions: {}, pendingSends: {}, sideChats: {}, sending: false, threadLists: {},
    currentTargetId: targetId, currentThreadId: threadId, currentAgent: 'claude', currentCwd: null, error: null, notice: null,
  })
  await useCodex.getState().ensureOpen(targetId, 'claude')
})

afterEach(() => { vi.useRealTimers() })

it('断线期间切到终端模式，重连后明确声明离开 SDK，之后不再重复声明', async () => {
  const key = sessionKey(targetId, 'claude')
  const { settings } = useSettings.getState()
  const reconnect = async () => {
    useCodex.setState(({ sessions }) => ({ sessions: { ...sessions, [key]: { ...sessions[key]!, opened: false } } }))
    backend.open.mockClear()
    await useCodex.getState().ensureOpen(targetId, 'claude')
    return backend.open.mock.lastCall![0]
  }
  try {
    expect(await reconnect()).toMatchObject({ claudeSdk: true })
    useSettings.setState({ settings: { ...settings, agents: { ...settings.agents, [targetId]: { claude: { enabled: true, terminalView: 'terminal' } } } } })
    expect(await reconnect()).toMatchObject({ claudeSdk: false })
    expect(await reconnect()).not.toHaveProperty('claudeSdk')
  } finally {
    useSettings.setState({ settings })
  }
})

describe('撤回的引导', () => {
  const steer = async () => {
    turnNote('turn/started', 'active', 'inProgress')
    vi.useFakeTimers()
    expect(await useCodex.getState().send('补充要求', { ...chat(), mode: 'steer' })).toBe(true)
    return calls()[0]!.params.clientUserMessageId as string
  }
  const settle = () => vi.advanceTimersByTimeAsync(STEER_ECHO_GRACE_MS + 10)

  it('停止后没有回显的引导放回队列并暂停，不自动重发', async () => {
    await steer()
    turnNote('turn/completed', 'active', 'interrupted')
    expect(pending()).toEqual([])
    await settle()
    expect(pending()).toMatchObject([{ text: '补充要求', error: expect.stringContaining('未送达') }])
    expect(useCodex.getState().notice).toContain('未送达')
    await settle()
    expect(methods()).toEqual(['turn/steer'])
    // 用户确认后才发送。
    useCodex.getState().retryPendingSend(chat())
    await vi.advanceTimersByTimeAsync(10)
    expect(methods()).toEqual(['turn/steer', 'turn/start'])
  })

  it('未送达的引导排在原有队列前面', async () => {
    await steer()
    await useCodex.getState().send('排队的', chat())
    turnNote('turn/completed', 'active', 'interrupted')
    await settle()
    expect(pending().map((item) => item.text)).toEqual(['补充要求', '排队的'])
    expect(pending().every((item) => item.error)).toBe(true)
  })

  it('本轮结束前已回显的引导不入队', async () => {
    const clientId = await steer()
    expect(pendingSteers()).toMatchObject([{ id: clientId, text: '补充要求' }])
    notify('item/completed', { turnId: 'active', item: userItem(clientId, '补充要求') })
    expect(pendingSteers()).toEqual([])
    turnNote('turn/completed', 'active', 'completed')
    await settle()
    expect(pending()).toEqual([])
  })

  it('进入下一轮处理的引导不算丢失', async () => {
    const clientId = await steer()
    turnNote('turn/completed', 'active', 'completed')
    turnNote('turn/started', 'next', 'inProgress')
    notify('item/completed', { turnId: 'next', item: userItem(clientId, '补充要求') })
    await settle()
    turnNote('turn/completed', 'next', 'completed')
    await settle()
    expect(pending()).toEqual([])
  })

  it('判定之后又收到回显时撤掉队列里的副本', async () => {
    const clientId = await steer()
    turnNote('turn/completed', 'active', 'interrupted')
    await settle()
    expect(pending()).toHaveLength(1)
    turnNote('turn/started', 'late', 'inProgress')
    notify('item/completed', { turnId: 'late', item: userItem(clientId, '补充要求') })
    expect(pending()).toEqual([])
  })

  it('从队列引导的消息被撤回后回到队列', async () => {
    turnNote('turn/started', 'active', 'inProgress')
    await useCodex.getState().send('先排队', chat())
    vi.useFakeTimers()
    expect(await useCodex.getState().steerPendingSend(chat(), pending()[0]!.id)).toBe(true)
    expect(pending()).toEqual([])
    expect(pendingSteers()).toMatchObject([{ text: '先排队' }])
    turnNote('turn/completed', 'active', 'interrupted')
    await settle()
    expect(pendingSteers()).toEqual([])
    expect(pending()).toMatchObject([{ text: '先排队', error: expect.stringContaining('未送达') }])
  })

  it('从队列引导后等待 Claude 确认，原队列等下一轮完成再发送', async () => {
    turnNote('turn/started', 'active', 'inProgress')
    const { send, steerPendingSend } = useCodex.getState()
    await send('排队', chat())
    await send('补充', chat())
    vi.useFakeTimers()
    expect(await steerPendingSend(chat(), pending()[1]!.id)).toBe(true)
    const clientId = calls()[0]!.params.clientUserMessageId as string
    expect(pendingSteers()).toMatchObject([{ id: clientId, text: '补充' }])

    await vi.advanceTimersByTimeAsync(STEER_ECHO_GRACE_MS - 10)
    turnNote('turn/completed', 'active', 'completed')
    await vi.advanceTimersByTimeAsync(20)
    expect(pendingSteers()).toHaveLength(1)
    expect(methods()).toEqual(['turn/steer'])

    turnNote('turn/started', 'next', 'inProgress')
    notify('item/completed', { turnId: 'next', item: { ...userItem(clientId, '补充'), steering: 'nextTurn' } })
    expect(pendingSteers()).toEqual([])
    expect(view()?.items).toMatchObject([{ id: clientId, steering: 'nextTurn' }])
    expect(methods()).toEqual(['turn/steer'])
    turnNote('turn/completed', 'next', 'completed')
    await vi.advanceTimersByTimeAsync(10)
    expect(methods()).toEqual(['turn/steer', 'turn/start'])
  })

  it('引导回显先于请求回执时直接显示正式消息', async () => {
    turnNote('turn/started', 'active', 'inProgress')
    answer((msg) => {
      if (msg.method !== 'turn/steer') return undefined
      notify('item/completed', { turnId: 'active', item: userItem(msg.params.clientUserMessageId as string, '补充') })
      return { result: { turnId: 'active' } }
    })
    const { send, steerPendingSend } = useCodex.getState()
    await send('补充', chat())
    expect(await steerPendingSend(chat(), pending()[0]!.id)).toBe(true)
    expect(pendingSteers()).toEqual([])
    expect(pending()).toEqual([])
    expect(view()?.items).toMatchObject([{ text: '补充' }])
  })
})

describe('计划模式', () => {
  const address = () => chat()
  const selection = () => getAccessSelection(useCodex.getState().access, address())
  const choose = (mode: 'auto' | 'plan') => useCodex.getState().setAccessMode(address(), useCodex.getState().access.draftRevision, mode)
  const exitItem = (id: string, status: string) =>
    ({ type: 'dynamicToolCall', id, tool: 'ExitPlanMode', arguments: { plan: '方案' }, status })
  const ask = (requestId: string, itemId: string) => {
    notify('item/started', { turnId: 'active', item: exitItem(itemId, 'inProgress') })
    receive({ id: requestId, method: 'item/commandExecution/requestApproval', params: {
      threadId, turnId: 'active', itemId, command: 'ExitPlanMode {}',
    } })
  }
  const replies = () => backend.send.mock.calls.filter(([, msg]) => !msg.method)

  beforeEach(() => {
    turnNote('turn/started', 'active', 'inProgress')
    choose('auto')
    choose('plan')
  })

  it('只在工具确认批准后切回原档位，拒绝时保持计划模式', async () => {
    ask('first', 'plan-1')
    expect(replies()).toEqual([])
    await useCodex.getState().respondApproval(address(), 'first', 'decline')
    notify('serverRequest/resolved', { requestId: 'first' })
    notify('item/completed', { turnId: 'active', item: exitItem('plan-1', 'failed') })
    expect(selection()).toBe('plan')
    ask('second', 'plan-2')
    await useCodex.getState().respondApproval(address(), 'second', 'accept')
    notify('serverRequest/resolved', { requestId: 'second' })
    expect(selection()).toBe('plan')
    notify('item/completed', { turnId: 'active', item: exitItem('plan-2', 'completed') })
    expect(selection()).toBe('auto')
    expect(replies()).toHaveLength(2)
    turnNote('turn/completed', 'active', 'completed')
    await useCodex.getState().send('开始实现', address())
    expect(calls().at(-1)?.params).toMatchObject({ claudePermissionMode: 'auto' })
  })

  it('计划模式随轮次发送', async () => {
    turnNote('turn/completed', 'active', 'completed')
    await useCodex.getState().send('先给方案', address())
    expect(calls().at(-1)?.params).toMatchObject({ claudePermissionMode: 'plan' })
  })

  it('另一端批准时同步切回；重放确认不覆盖新的选择', async () => {
    notify('item/completed', { turnId: 'active', item: exitItem('remote', 'failed') })
    expect(selection()).toBe('plan')
    notify('item/completed', { turnId: 'active', item: exitItem('remote-ok', 'completed') })
    expect(selection()).toBe('auto')
    choose('plan')
    ask('mine', 'plan-local')
    await useCodex.getState().respondApproval(address(), 'mine', 'accept')
    notify('item/completed', { turnId: 'active', item: exitItem('plan-local', 'completed') })
    expect(selection()).toBe('auto')
    choose('plan')
    notify('item/completed', { turnId: 'active', item: exitItem('plan-local', 'completed') })
    expect(selection()).toBe('plan')
  })

  it('批准计划发送失败后不切换档位', async () => {
    ask('failed', 'plan-failed')
    backend.send.mockImplementationOnce(() => { throw new Error('模拟发送失败') })
    await expect(useCodex.getState().respondApproval(address(), 'failed', 'accept')).resolves.toBe(false)
    expect(selection()).toBe('plan')
    expect(view()?.pendingApprovals).toMatchObject([{ requestId: 'failed' }])
  })
})

describe('原对话编辑重发', () => {
  const input = [{ type: 'text' as const, text: '改过的问题', text_elements: [] }]
  const first = finished('turn-1', 'u1', 'a1')
  const second = finished('turn-2', 'u2', 'a2')
  const third = finished('turn-3', 'u3', 'a3')
  const load = (agent: AgentKind = 'claude') => notify('thread/started', { thread: {
    id: threadId, status: { type: 'idle' }, turns: [first, second, third],
  } }, agent)
  const revise = (failTurn = false) => answer((msg) => {
    if (msg.method === 'thread/revert' || msg.method === 'thread/read') {
      return { result: { thread: { id: threadId, status: { type: 'idle' }, turns: msg.method === 'thread/read' ? [first] : [] } } }
    }
    if (msg.method === 'thread/turns/list') return { result: { data: [first], nextCursor: null } }
    if (msg.method === 'turn/start' && failTurn) return { error: { code: -32603, message: '发送出错' } }
    return undefined
  })

  it.each(['claude', 'pi'] as const)('%s 回退选中轮次并在原对话重发', async (agent) => {
    if (agent === 'pi') {
      await useCodex.getState().ensureOpen(targetId, agent)
      useCodex.setState({ currentAgent: agent })
    }
    load(agent)
    revise()
    expect(await useCodex.getState().sendRevision(chat(agent), 'u2', input)).toBe(true)
    expect(methods()).not.toContain('thread/fork')
    expect(methods()).not.toContain('thread/start')
    expect(calls()[0]?.params).toEqual({ threadId, beforeTurnId: 'turn-2' })
    expect(calls().at(-1)?.params).toMatchObject({ threadId, input })
    expect(useCodex.getState().currentThreadId).toBe(threadId)
    expect(view(threadId, agent)?.items.map((item) => (item.kind === 'user' ? item.text : item.id)))
      .toEqual(['u1', 'a1', '改过的问题'])
  })

  it('原地重发沿用会话的计划模式', async () => {
    load()
    revise()
    const state = useCodex.getState
    state().setAccessMode(chat(), state().access.draftRevision, 'plan')
    await state().sendRevision(chat(), 'u2', input)
    expect(calls().at(-1)?.params).toMatchObject({ threadId, claudePermissionMode: 'plan' })
  })

  it('回退成功但发送失败时，消息留在原队列', async () => {
    load()
    revise(true)
    expect(await useCodex.getState().sendRevision(chat(), 'u2', input)).toBe(false)
    expect(pending()).toMatchObject([{ text: '改过的问题', error: '历史已回退，修改后的消息已放入队列' }])
    expect(view()?.items.map((item) => item.id)).toEqual(['u1', 'a1'])
  })

  it('运行中及回复消息不能回退', async () => {
    load()
    turnNote('turn/started', 'active', 'inProgress')
    expect(await useCodex.getState().sendRevision(chat(), 'u2', input)).toBe(false)
    turnNote('turn/completed', 'active', 'completed')
    expect(await useCodex.getState().sendRevision(chat(), 'a2', input)).toBe(false)
    expect(methods()).toEqual([])
  })
})

describe('文件回滚、后台任务与计划清单', () => {
  const idle = () => notify('thread/started', { thread: { id: threadId, status: { type: 'idle' }, turns: [] } })

  it('回滚按调用方给的 dryRun 发送，运行中拒绝', async () => {
    idle()
    answer((msg) => msg.method === 'qingcode/files/rewind'
      ? { result: { canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 2 } } : undefined)
    await expect(useCodex.getState().rewindFiles(chat(), 'turn-1', true)).resolves.toMatchObject({ filesChanged: ['a.ts'] })
    expect(calls().map((msg) => msg.params.dryRun)).toEqual([true])
    await useCodex.getState().rewindFiles(chat(), 'turn-1', false)
    expect(calls().map((msg) => msg.params.dryRun)).toEqual([true, false])
    turnNote('turn/started', 'active', 'inProgress')
    await expect(useCodex.getState().rewindFiles(chat(), 'turn-1', true)).rejects.toThrow('请先停止当前轮次')
    await expect(useCodex.getState().rewindFiles(chat('codex'), 'turn-1', true)).rejects.toThrow('不支持回滚')
    expect(calls()).toHaveLength(2)
  })

  it('读取与停止后台任务；停止失败时提示并重读列表', async () => {
    idle()
    const task = { id: 'build', type: 'local_bash', description: '构建' }
    let fail = false
    answer((msg) => {
      if (msg.method === 'qingcode/backgroundTasks/list') return { result: { tasks: fail ? [] : [task] } }
      if (msg.method === 'qingcode/backgroundTasks/stop' && fail) return { error: { code: -32602, message: '该对话没有运行中的后台任务' } }
      return undefined
    })
    await useCodex.getState().refreshBackgroundTasks(chat())
    expect(view()?.backgroundTasks).toEqual([task])
    expect(await useCodex.getState().stopBackgroundTask(chat(), 'build')).toBe(true)
    fail = true
    expect(await useCodex.getState().stopBackgroundTask(chat(), 'build')).toBe(false)
    expect(useCodex.getState().error).toContain('后台任务')
    await vi.waitFor(() => expect(view()?.backgroundTasks).toEqual([]))
    await useCodex.getState().refreshBackgroundTasks(chat('codex'))
    expect(backend.send.mock.calls.some(([agent, msg]) => agent === 'codex' && msg.method?.startsWith('qingcode/'))).toBe(false)
  })

  it('打开会话时到更早的页里补读清单', async () => {
    const plan = { explanation: null, plan: [{ step: '读代码', status: 'inProgress' }] }
    answer((msg) => {
      if (msg.method === 'thread/resume') return { result: { thread: { id: threadId, status: { type: 'idle' }, turns: [] } } }
      if (msg.method !== 'thread/turns/list') return undefined
      return { result: msg.params.itemsView === 'notLoaded'
        ? { data: [{ id: 'old', status: 'completed', items: [], plan }], nextCursor: null }
        : { data: [finished('recent', 'u9')], nextCursor: 'older' } }
    })
    useCodex.setState({ currentThreadId: null })
    await useCodex.getState().openThread(threadId, 'claude')
    await vi.waitFor(() => expect(view()?.plan?.steps).toEqual([{ step: '读代码', status: 'inProgress' }]))
    // 只补清单，不把更早的消息装进界面。
    expect(view()?.items.map((item) => item.id)).toEqual(['u9'])
  })
})
