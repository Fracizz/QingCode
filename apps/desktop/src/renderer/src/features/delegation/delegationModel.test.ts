import { describe, expect, it } from 'vitest'
import type { DelegatedTask } from '../../../../shared/backendApi'
import {
  canCleanup, clampMaxRunning, DEFAULT_DELEGATION_SETTINGS, setCoordinator, setWorker, setWorkerAccess, setWorkerAgent,
  shouldWake, sortTasks, wakeKey, wakeText, workerAccess, workerOf, WAKE_RESULT_LIMIT,
} from './delegationModel'

const task = (patch: Partial<DelegatedTask> = {}): DelegatedTask => ({
  id: 't1', agent: 'codex', cwd: '/work', status: 'running', turns: 1, createdAt: 1, updatedAt: 1,
  originTargetId: 'local', originThreadId: 'th-1', originAgent: 'claude', workerTargetId: 'ssh-93', prompt: 'do it',
  ...patch,
})

describe('设置编辑', () => {
  it('主控勾选与取消不重复', () => {
    const on = setCoordinator(setCoordinator(DEFAULT_DELEGATION_SETTINGS, 'local', true), 'local', true)
    expect(on.coordinators).toEqual(['local'])
    expect(setCoordinator(on, 'local', false).coordinators).toEqual([])
  })

  it('新执行方默认只开放 Codex，档位按默认档位', () => {
    const settings = setWorker(DEFAULT_DELEGATION_SETTINGS, 'ssh-93', true)
    const worker = workerOf(settings, 'ssh-93')!
    expect(worker.agents).toEqual(['codex'])
    expect(workerAccess(worker, 'codex')).toBe('default')
    expect(workerAccess(worker, 'claude')).toBe('plan')
  })

  it('Agent 列表保持固定顺序，档位按 Agent 保存', () => {
    let settings = setWorker(DEFAULT_DELEGATION_SETTINGS, 'ssh-93', true)
    settings = setWorkerAgent(settings, 'ssh-93', 'pi', true)
    settings = setWorkerAgent(settings, 'ssh-93', 'claude', true)
    expect(workerOf(settings, 'ssh-93')!.agents).toEqual(['codex', 'claude', 'pi'])
    settings = setWorkerAccess(settings, 'ssh-93', 'claude', 'auto')
    expect(workerAccess(workerOf(settings, 'ssh-93')!, 'claude')).toBe('auto')
    expect(workerAccess(workerOf(settings, 'ssh-93')!, 'codex')).toBe('default')
    expect(workerOf(setWorker(settings, 'ssh-93', false), 'ssh-93')).toBeUndefined()
  })

  it('不支持的档位回到默认', () => {
    expect(workerAccess({ targetId: 'x', agents: ['codex'], access: { codex: 'plan' } }, 'codex')).toBe('default')
  })

  it('并发上限限制在 1–8', () => {
    expect(clampMaxRunning(0)).toBe(1)
    expect(clampMaxRunning(20)).toBe(8)
    expect(clampMaxRunning(Number.NaN)).toBe(4)
  })
})

describe('唤醒主控', () => {
  it('进入终态时唤醒一次，已唤醒的轮次不再唤醒', () => {
    const done = task({ status: 'completed' })
    expect(shouldWake(task(), done, new Set())).toBe(true)
    expect(shouldWake(undefined, done, new Set())).toBe(true)
    expect(shouldWake(task(), done, new Set([wakeKey(done)]))).toBe(false)
    expect(shouldWake(done, done, new Set())).toBe(false)
  })

  it('追问后新一轮结束再次唤醒', () => {
    const first = task({ status: 'completed' })
    const second = task({ status: 'completed', turns: 2 })
    expect(shouldWake(first, second, new Set([wakeKey(first)]))).toBe(true)
  })

  it('没有主控会话或未结束时不唤醒', () => {
    expect(shouldWake(task(), task({ status: 'completed', originThreadId: undefined }), new Set())).toBe(false)
    expect(shouldWake(undefined, task({ status: 'waiting' }), new Set())).toBe(false)
  })

  it('唤醒消息截断结果并提示 read', () => {
    const text = wakeText(task({ status: 'completed', result: 'x'.repeat(WAKE_RESULT_LIMIT + 50) }), '93')
    expect(text).toContain('Task t1 on 93 (codex) finished with status: completed.')
    expect(text).toContain('x'.repeat(WAKE_RESULT_LIMIT) + '…')
    expect(text).not.toContain('x'.repeat(WAKE_RESULT_LIMIT + 1))
    expect(text).toContain('`read t1`')
  })
})

it('进行中的任务排在前面，其余按更新时间倒序', () => {
  const list = sortTasks([
    task({ id: 'a', status: 'completed', updatedAt: 5 }),
    task({ id: 'b', status: 'running', updatedAt: 1 }),
    task({ id: 'c', status: 'failed', updatedAt: 9 }),
  ])
  expect(list.map((item) => item.id)).toEqual(['b', 'c', 'a'])
})

describe('独立工作区任务', () => {
  const worktree = { path: '/state/worktrees/t1', branch: 'qn/t1', base: 'abc' }

  it('唤醒消息带分支、改动数和 diff 提示', () => {
    const text = wakeText(task({ status: 'completed', worktree, changes: 3 }), '93')
    expect(text).toContain('Worktree branch: qn/t1, changed files: 3.')
    expect(text).toContain('`diff t1 --out <file>`')
  })

  it('只有终态且工作区还在时可清理', () => {
    expect(canCleanup(task({ status: 'completed', worktree }))).toBe(true)
    expect(canCleanup(task({ status: 'running', worktree }))).toBe(false)
    expect(canCleanup(task({ status: 'completed', worktree: { ...worktree, path: '' } }))).toBe(false)
    expect(canCleanup(task({ status: 'completed' }))).toBe(false)
  })
})
