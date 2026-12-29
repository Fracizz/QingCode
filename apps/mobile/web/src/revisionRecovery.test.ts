import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP, MockNativePort } from './mock'
import { selectedAccessMode, useApp } from './store'
import { EventStreamController } from './transport'
import { AGENT_CAPABILITIES } from '@qn/codex-client'
// Claude 已只在终端运行（chat=false）。本文件借 Claude 的能力组合覆盖 Codex、pi 仍在用的通用对话机制，这里临时恢复对话能力；Claude 的终端入口见 agentConversation.test.ts。
;(AGENT_CAPABILITIES.claude as { chat: boolean }).chat = true

it('手机修订处理中断首轮、发送失败和切走后的历史与队列', async () => {
  let port!: MockNativePort
  const gateway = createGateway((hub) => port = new MockNativePort(hub))
  port.setGlobalAccessMode('default')
  const conn = {
    id: 'revision-desktop', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const state = useApp.getState
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => state().handleGatewayEvent(event),
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const advance = async <T>(task: Promise<T>, ms = 100): Promise<T> => {
    await vi.advanceTimersByTimeAsync(ms)
    return task
  }
  const actualRpc = gateway.rpc.bind(gateway)
  let releaseRevert: (() => void) | undefined
  let reverted = false
  let rejectClaude = false
  let rejectFirst = false
  const turn = (id: string) => ({ id, status: 'completed', items: [
    { type: 'userMessage', id: 'u-' + id, text: id },
    { type: 'agentMessage', id: 'a-' + id, text: '回复' },
  ] })
  const target = turn('t-demo')
  target.items.push({ type: 'userMessage', id: 'extra', text: '轮内引导' })
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const payload = params as { agent?: string; msg?: { id: string; method: string; params?: { threadId?: string } } }
    const msg = payload?.msg
    if ((method !== 'codex.send' && method !== 'mobile.turn.start') || !msg) return actualRpc(...args)
    const thread = { id: 't-demo', cwd: '/p', status: { type: 'idle' }, turns: [] }
    if (msg.method === 'thread/revert' && msg.params?.threadId === 't-demo') {
      await new Promise<void>((resolve) => { releaseRevert = resolve })
      reverted = true
      return { reply: { id: msg.id, result: { thread } } } as never
    }
    if (reverted && msg.method === 'thread/read' && msg.params?.threadId === 't-demo') {
      return { reply: { id: msg.id, result: { thread } } } as never
    }
    if (msg.method === 'thread/turns/list' && msg.params?.threadId === 't-demo') {
      const result = reverted ? { data: [turn('prior')], nextCursor: 'older' }
        : { data: [target, turn('prior'), turn('older')], nextCursor: null }
      return { reply: { id: msg.id, result } } as never
    }
    if (payload.agent === 'claude' && msg.method === 'thread/revert' && rejectFirst) {
      return { reply: { id: msg.id, error: { code: -32602, message: 'Claude 暂不支持从首轮原地重新发送' } } } as never
    }
    if (rejectClaude && payload.agent === 'claude' && msg.method === 'turn/start') {
      return { reply: { id: msg.id, error: { code: -32603, message: '模拟发送被拒绝' } } } as never
    }
    return actualRpc(...args)
  })
  const queue = (agent: string, thread: string) => state().queuedSends[JSON.stringify([conn.id, 'local', agent, thread])]

  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    await advance(state().activate(conn.id))
    controller.start()
    await vi.advanceTimersByTimeAsync(20)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-local'), 250)
    expect(await advance(state().openThread('t-demo', 'codex'))).toBe(true)
    const codexView = () => state().sessions['codex:local']?.state.threads['t-demo']
    expect(codexView()?.items.at(-1)?.id).toBe('extra')
    const invalid = state().sendRevision('extra', '不能回退整轮', [])
    await vi.advanceTimersByTimeAsync(35)
    expect(releaseRevert).toBeUndefined()
    expect(await invalid).toBe(false)
    const revision = state().sendRevision('u-t-demo', '回退后的修改', [])
    await vi.advanceTimersByTimeAsync(35)
    expect(releaseRevert).toBeTypeOf('function')
    expect(state().goBack()).toBe(true)
    releaseRevert!()
    expect(await advance(revision)).toBe(false)
    expect(queue('codex', 't-demo')).toMatchObject([{ text: '回退后的修改', error: '历史已回退，修改后的消息已放入队列' }])
    expect(codexView()?.items.map(({ id }) => id)).toEqual(['u-older', 'a-older', 'u-prior', 'a-prior'])
    expect(codexView()?.historyCursor).toBeNull()
    expect(rpc.mock.calls).not.toContainEqual([conn, 'codex.send', expect.objectContaining({ msg: expect.objectContaining({ method: 'turn/start' }) })])

    expect(await advance(state().openThread('c-demo', 'claude'))).toBe(true)
    state().setAccessMode('fullAccess')
    expect(selectedAccessMode(state())).toBe('fullAccess')
    const session = state().sessions['claude:local']!
    const first = session.state.threads['c-demo']!
    useApp.setState({ sessions: { ...state().sessions, [session.key]: { ...session, state: { threads: {
      ...session.state.threads, 'c-demo': { ...first, status: 'error', activity: 'interrupted',
        turns: first.turns?.map((turn) => ({ ...turn, outcome: 'interrupted' })),
      },
    } } } } })
    const image = { type: 'image' as const, url: 'data:image/png;base64,cGljdHVyZQ==' }
    const beforeEdit = rpc.mock.calls.length
    expect(await advance(state().sendRevision('u-c-demo', '修改首轮消息', [image], 'savedFirst'))).toBe(false)
    expect(state().error).toContain('当前目标的 Claude SDK 无法回退')
    const stopped = state().sessions[session.key]!.state.threads['c-demo']!
    const show = (items: typeof stopped.items) => useApp.setState({ sessions: { ...state().sessions,
      [session.key]: { ...session, state: { threads: { ...session.state.threads, 'c-demo': { ...stopped, items } } } },
    } })
    show(stopped.items.slice(0, 1))
    rejectFirst = true
    expect(await advance(state().sendRevision('u-c-demo', '修改首轮消息', [image], 'replace'))).toBe(false)
    expect(state().error).toContain('Claude 暂不支持从首轮原地重新发送')
    expect(rpc.mock.calls.slice(beforeEdit).filter(([, method, params]) =>
      method === 'mobile.turn.start' || (params as { msg?: { method?: string } })?.msg?.method === 'turn/start')).toHaveLength(0)
    expect(queue('claude', 'c-demo') ?? []).toHaveLength(0)
    expect(state().sessions[session.key]!.state.threads['c-demo']!.items).toEqual(stopped.items.slice(0, 1))
    rejectFirst = false
    useApp.setState({ sessions: { ...state().sessions, [session.key]: { ...session, state: { threads: {
      ...session.state.threads, 'c-demo': { ...stopped, claudeFirstTurnReset: true },
    } } } } })
    expect(await advance(state().sendRevision('u-c-demo', '重发首轮', [image], 'restart'))).toBe(true)
    expect(state().selectedThreadId).toBe('c-demo')
    expect(port.lastTurnParams?.input).toContainEqual(image)
    await vi.advanceTimersByTimeAsync(1500)
    const kept = state().sessions[session.key]!.state.threads['c-demo']!.items
    expect(kept.filter((item) => item.kind === 'user')).toMatchObject([{ text: expect.stringContaining('重发首轮') }])
    expect(kept.some((item) => item.id === 'u-c-demo' || item.id === 'a-c-demo')).toBe(false)
    // 主动从输入框发起下一轮，验证有前序消息时的回退和发送失败恢复。
    expect(await advance(state().send('第二轮消息', [image]))).toBe(true)
    expect(port.lastTurnParams?.input).toContainEqual(image)
    await vi.advanceTimersByTimeAsync(1500)
    const revisedView = state().sessions[session.key]!.state.threads['c-demo']!
    const second = revisedView.items.find((item) => item.kind === 'user' && item.text.includes('第二轮消息'))!
    expect(revisedView.items[0]?.id).toBe(kept[0]?.id)
    rejectClaude = true
    expect(await advance(state().sendRevision(second.id, '原对话的修改', []))).toBe(false)
    expect(state().selectedThreadId).toBe('c-demo')
    expect(state().sessions['claude:local']?.state.threads['c-demo']?.items.map(({ id }) => id)).toEqual(kept.map(({ id }) => id))
    expect(rpc.mock.calls).toContainEqual([conn, 'mobile.turn.start', expect.objectContaining({
      agent: 'claude', accessMode: 'fullAccess',
      msg: expect.objectContaining({ method: 'turn/start', params: expect.objectContaining({ threadId: 'c-demo', input: [
        expect.objectContaining({ type: 'text', text: '原对话的修改' }),
      ] }) }),
    })])
    expect(rpc.mock.calls).not.toContainEqual([conn, 'codex.send', expect.objectContaining({
      agent: 'claude',
      msg: expect.objectContaining({ method: expect.stringMatching(/^thread\/(fork|start)$/) }),
    })])
    expect(queue('claude', 'c-demo')).toMatchObject([{ text: '原对话的修改', error: '历史已回退，修改后的消息已放入队列' }])
  } finally {
    controller.stop()
    await advance(state().removeConnection(conn.id))
    vi.useRealTimers()
    setGateway(null)
  }
})
