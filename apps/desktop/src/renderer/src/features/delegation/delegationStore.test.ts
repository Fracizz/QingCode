import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useAgentTerminals } from '../terminal/agentTerminals'
import { useTerminalDock } from '../terminal/dockState'
import { openWorkerThread } from './delegationStore'

const task = (patch: Partial<DelegatedTask> = {}): DelegatedTask => ({
  id: 't1', agent: 'claude', cwd: '/repo', status: 'running', turns: 1, createdAt: 1, updatedAt: 1,
  originTargetId: 'local', workerTargetId: 'ssh-93', prompt: 'do it', ...patch,
})

describe('打开终端执行方', () => {
  const codex = useCodex.getState()
  const targets = useTargets.getState()
  const dock = useTerminalDock.getState()
  const terminals = useAgentTerminals.getState()

  afterEach(() => {
    useCodex.setState(codex, true)
    useTargets.setState(targets, true)
    useTerminalDock.setState(dock, true)
    useAgentTerminals.setState(terminals, true)
    vi.restoreAllMocks()
  })

  function mockStores() {
    const focus = vi.fn()
    const openNew = vi.fn()
    useTerminalDock.setState({ focus, openNew })
    useTargets.setState({ selectedId: 'ssh-93', select: vi.fn() } as never)
    useCodex.setState({ currentTargetId: 'ssh-93', currentCwd: '/repo', setContext: vi.fn(), openThread: vi.fn() } as never)
    return { focus, openNew, openThread: useCodex.getState().openThread as ReturnType<typeof vi.fn> }
  }

  it('带 termId 时接回执行目标上的这个终端，不打开对话页', () => {
    const { focus, openThread } = mockStores()
    openWorkerThread(task({ termId: 'term-9', threadId: 'sid' }))
    expect(focus).toHaveBeenCalledWith(expect.objectContaining({
      targetId: 'ssh-93', cwd: '/repo', termId: 'term-9', session: { agent: 'claude', id: 'sid' },
    }))
    expect(openThread).not.toHaveBeenCalled()
  })

  it('优先切到已续接的标签，不依赖派发记录里原来的终端 id', () => {
    const { focus, openNew } = mockStores()
    useAgentTerminals.setState({ links: { 'ssh-93': { 'claude:sid': { cwd: '/repo', termId: 'resumed' } } } })
    openWorkerThread(task({ termId: 'term-9', threadId: 'sid', status: 'completed' }))
    openWorkerThread(task({ threadId: 'sid', status: 'completed' }))
    expect(focus).toHaveBeenCalledTimes(2)
    for (const [request] of focus.mock.calls) expect(request.termId).toBe('resumed')
    expect(openNew).not.toHaveBeenCalled()
  })

  it('终端已退出：任务结束后按原会话在终端续接，进行中只提示', () => {
    const { focus, openNew, openThread } = mockStores()
    openWorkerThread(task({ termId: 'term-9', threadId: 'sid', status: 'completed' }))
    focus.mock.calls[0]![0].onMissing()
    expect(openNew).toHaveBeenCalledWith({ targetId: 'ssh-93', cwd: '/repo', agent: { kind: 'claude', from: 'sid' } })
    openNew.mockClear()
    openWorkerThread(task({ threadId: 'sid', status: 'waiting' }))
    focus.mock.calls[1]![0].onMissing()
    expect(openNew).not.toHaveBeenCalled()
    expect(openThread).not.toHaveBeenCalled()
  })
})
