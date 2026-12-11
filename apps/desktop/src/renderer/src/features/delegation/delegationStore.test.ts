import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DelegatedTask } from '../../../../shared/backendApi'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { useTerminalDock } from '../terminal/dockState'
import { openWorkerThread } from './delegationStore'

const task = (patch: Partial<DelegatedTask> = {}): DelegatedTask => ({
  id: 't1', agent: 'claude', cwd: '/repo', status: 'running', turns: 1, createdAt: 1, updatedAt: 1,
  originTargetId: 'local', workerTargetId: 'ssh-93', prompt: 'do it', ...patch,
})

describe('打开终端执行方', () => {
  afterEach(() => vi.restoreAllMocks())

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
    expect(focus).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'ssh-93', cwd: '/repo', termId: 'term-9' }))
    expect(openThread).not.toHaveBeenCalled()
  })

  it('终端已退出：任务结束后按原会话在终端续接，进行中只提示', () => {
    const { focus, openNew, openThread } = mockStores()
    openWorkerThread(task({ termId: 'term-9', threadId: 'sid', status: 'completed' }))
    focus.mock.calls[0]![0].onMissing()
    expect(openNew).toHaveBeenCalledWith({ targetId: 'ssh-93', cwd: '/repo', agent: { kind: 'claude', from: 'sid' } })
    openNew.mockClear()
    openWorkerThread(task({ threadId: 'sid', status: 'waiting' }))
    expect(openNew).not.toHaveBeenCalled()
    expect(openThread).not.toHaveBeenCalled()
  })
})
