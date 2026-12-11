import { describe, expect, it } from 'vitest'
import { isTerminalDelegationStatus, parseDelegationBridgeAction, parseDelegationTask, sameDelegationTaskState, withoutAgentToolGuide } from './delegation'

describe('派发协议', () => {
  const start = { operation: 'start', target: 't'.repeat(128), agent: 'codex', cwd: '/repo', prompt: 'p'.repeat(32000) }
  it('按契约保留字段和长度边界，丢弃主控传入的访问档位', () => {
    expect(parseDelegationBridgeAction({ ...start, access: 'fullAccess' })).toEqual(start)
    for (const patch of [
      { prompt: start.prompt + 'p' }, { target: start.target + 't' }, { agent: 'other' },
      { cwd: 'relative' }, { cwd: '/repo\0other' }, { prompt: '  ' },
    ]) expect(parseDelegationBridgeAction({ ...start, ...patch })).toBeUndefined()
    expect(parseDelegationBridgeAction({ ...start, agent: 'pi', cwd: 'C:\\repos\\app' })).toMatchObject({ agent: 'pi' })
    expect(parseDelegationBridgeAction({ operation: 'send', id: 'i'.repeat(128), prompt: start.prompt })).toBeDefined()
    expect(parseDelegationBridgeAction({ operation: 'stop', id: 'i'.repeat(129) })).toBeUndefined()
    expect(parseDelegationBridgeAction({ operation: 'read' })).toBeUndefined()
    expect(parseDelegationBridgeAction({ operation: 'wait', id: 'task' })).toBeUndefined()
  })

  it('校验 worktree 的基准和 diff 的任务 id，清理只由桌面触发', () => {
    expect(parseDelegationBridgeAction({ ...start, worktree: {} })).toEqual({ ...start, worktree: {} })
    const base = 'b'.repeat(250)
    expect(parseDelegationBridgeAction({ ...start, worktree: { base, path: '/injected' } }))
      .toEqual({ ...start, worktree: { base } })
    for (const worktree of [null, [], true, { base: base + 'b' }, { base: '-HEAD' }, { base: 'a\0b' }, { base: '' }]) {
      expect(parseDelegationBridgeAction({ ...start, worktree })).toBeUndefined()
    }
    expect(parseDelegationBridgeAction({ operation: 'diff', id: 'task' })).toEqual({ operation: 'diff', id: 'task' })
    expect(parseDelegationBridgeAction({ operation: 'diff', id: 'x'.repeat(129) })).toBeUndefined()
    expect(parseDelegationBridgeAction({ operation: 'cleanup', id: 'task' })).toBeUndefined()
  })

  it('保留早期任务与清理后的记录，按业务内容判定变化', () => {
    const task = { id: 'task', agent: 'pi', cwd: '/repo', turns: 1, status: 'completed', createdAt: 1, updatedAt: 2 }
    const old = parseDelegationTask(task)!
    expect(old).toMatchObject(task)
    const worktree = { path: '/worktrees/task', branch: 'qn/task', base: 'a'.repeat(40) }
    const next = parseDelegationTask({ ...task, worktree, changes: 0 })!
    expect(next).toMatchObject({ worktree, changes: 0 })
    expect(sameDelegationTaskState(next, { ...next, worktree: { ...worktree }, updatedAt: 3, threadId: 'thread' })).toBe(true)
    expect(sameDelegationTaskState(next, { ...next, changes: 1 })).toBe(false)
    const cleaned = parseDelegationTask({ ...next, worktree: { ...worktree, path: '' } })!
    expect(cleaned.worktree).toEqual({ ...worktree, path: '' })
    expect(sameDelegationTaskState(next, cleaned)).toBe(false)
    expect(parseDelegationTask({ ...task, changes: -1 })).toBeUndefined()
    expect(parseDelegationTask({ ...next, worktree: { ...worktree, path: 'relative' } })).toBeUndefined()
  })

  it('终态与说明块过滤独立于项目工具', () => {
    expect(['completed', 'failed', 'interrupted'].every((s) =>
      isTerminalDelegationStatus(s as 'completed' | 'failed' | 'interrupted'))).toBe(true)
    expect(isTerminalDelegationStatus('waiting')).toBe(false)
    const projectGuide = '<qingcode-project-tool>\ncommand\n</qingcode-project-tool>'
    expect(withoutAgentToolGuide('正文\n<qingcode-agent-tool>\ncommand\n</qingcode-agent-tool>\n' + projectGuide))
      .toBe('正文\n' + projectGuide)
  })
})
