import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP, type MockNativePort } from './mock'
import { selectedAccessMode, useApp } from './store'
import { EventStreamController } from './transport'

it('回退后切走或发送失败时把修改留在原对话队列', async () => {
  const gateway = createGateway()
  const port = (gateway as unknown as { native: { port: MockNativePort } }).native.port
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
    rejectClaude = true
    expect(await advance(state().sendRevision('u-c-demo', '原对话的修改', []))).toBe(false)
    expect(state().selectedThreadId).toBe('c-demo')
    expect(state().sessions['claude:local']?.state.threads['c-demo']?.items).toEqual([])
    expect(rpc.mock.calls).toContainEqual([conn, 'mobile.turn.start', expect.objectContaining({
      agent: 'claude', accessMode: 'fullAccess',
      msg: expect.objectContaining({ method: 'turn/start', params: expect.objectContaining({ threadId: 'c-demo' }) }),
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
