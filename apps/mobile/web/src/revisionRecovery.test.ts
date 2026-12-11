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
    if (reverted && msg.method === 'thread/turns/list' && msg.params?.threadId === 't-demo') {
      return { reply: { id: msg.id, result: { data: [], nextCursor: null } } } as never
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
    const revision = state().sendRevision('u-t-demo', '回退后的修改', [])
    await vi.advanceTimersByTimeAsync(35)
    expect(releaseRevert).toBeTypeOf('function')
    expect(state().goBack()).toBe(true)
    releaseRevert!()
    expect(await advance(revision)).toBe(false)
    expect(queue('codex', 't-demo')).toMatchObject([{ text: '回退后的修改', error: '历史已回退，修改后的消息已放入队列' }])
    expect(state().sessions['codex:local']?.state.threads['t-demo']?.items).toEqual([])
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
    const beforeAppend = rpc.mock.calls.length
    expect(await advance(state().sendRevision('u-c-demo', '修改首轮消息', [image], 'append'))).toBe(true)
    expect(rpc.mock.calls.slice(beforeAppend)).not.toContainEqual([conn, 'codex.send', expect.objectContaining({
      msg: expect.objectContaining({ method: 'thread/revert' }),
    })])
    expect(port.lastTurnParams?.input).toContainEqual(image)
    await vi.advanceTimersByTimeAsync(1500)
    const revisedView = state().sessions[session.key]!.state.threads['c-demo']!
    const second = revisedView.items.find((item) => item.kind === 'user' && item.text.includes('修改首轮消息'))!
    expect(revisedView.items[0]?.id).toBe('u-c-demo')
    rejectClaude = true
    expect(await advance(state().sendRevision(second.id, '原对话的修改', []))).toBe(false)
    expect(state().selectedThreadId).toBe('c-demo')
    expect(state().sessions['claude:local']?.state.threads['c-demo']?.items.map(({ id }) => id)).toEqual(['u-c-demo', 'a-c-demo'])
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
