import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { modelPrefsOf, useApp } from './store'
import { EventStreamController } from './transport'

it.each(['codex', 'claude'] as const)('从列表中未打开的 %s 对话创建分支，继承所选行的项目、历史和模型', async (agent) => {
  const gateway = createGateway()
  const invoke = gateway.rpc.bind(gateway)
  const rpc = vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    const [, method, params] = args
    const result = await invoke(...args)
    if (method === 'mobile.agents') return { ...result as object, claudeDefaultView: 'sdk' }
    if (method === 'server.req' && (params as { method: string }).method === 'codex.open') {
      return { ...result as object, capabilities: { chat: true } }
    }
    return result
  })
  const conn = { id: 'fork-desktop', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0 }
  const state = useApp.getState
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => state().handleGatewayEvent(event),
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const advance = async <T>(task: Promise<T>) => {
    await vi.advanceTimersByTimeAsync(300)
    return task
  }
  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    await advance(state().activate(conn.id))
    controller.start()
    await vi.advanceTimersByTimeAsync(20)
    await advance(state().selectTarget('local'))
    await advance(state().selectProject('p-long'))
    await expect(advance(state().openThread('t-long', 'codex'))).resolves.toBe(true)
    const project = state().projects.find((item) => item.id === 'p-local')!
    const id = agent === 'codex' ? 't-demo' : 'c-demo'
    const thread = { id, agent, projectId: project.id, targetId: project.targetId, cwd: project.path,
      title: '分支来源', preview: '', updatedAt: 1, activity: 'running' as const }
    const prefs = { model: agent === 'codex' ? 'gpt-5.5-mini' : 'sonnet', effort: 'high', serviceTier: null }
    state().rememberThreadPrefs('local', agent, id, prefs)
    await expect(advance(state().forkConversation({ project, thread }))).resolves.toBe(true)
    expect(rpc.mock.calls).toContainEqual([conn, 'codex.send', expect.objectContaining({
      agent, msg: expect.objectContaining({ method: 'thread/fork', params: {
        threadId: id, excludeTurns: true, ...(agent === 'claude' ? { lastTurnId: 'turn-history-c-demo' } : {}),
      } }),
    })])
    const branch = state().selectedThreadId!
    expect(branch).not.toBe(id)
    expect(state()).toMatchObject({ page: 'chat', selectedProjectId: project.id, selectedAgent: agent })
    expect(state().sessions[agent + ':local']?.state.threads[branch]?.items).toContainEqual(expect.objectContaining({ kind: 'user', text: '你好' }))
    expect(modelPrefsOf(state(), 'local', agent, branch).model).toBe(prefs.model)
  } finally {
    controller.stop()
    await advance(state().removeConnection(conn.id))
    vi.useRealTimers()
    setGateway(null)
  }
})
