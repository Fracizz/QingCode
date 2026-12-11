import { describe, expect, it } from 'vitest'
import { isGitObjectId, isTerminalDelegationStatus, parseDelegationBridgeAction, parseDelegationTask, sameDelegationTaskState, withoutAgentToolGuide } from './delegation'

describe('派发协议', () => {
  const start = { operation: 'start', target: 't'.repeat(128), agent: 'codex', cwd: '/repo', prompt: 'p'.repeat(32000) }
  it('按契约保留字段和长度边界，丢弃主控传入的访问档位', () => {
    expect(parseDelegationBridgeAction({ ...start, access: 'fullAccess' })).toEqual(start)
    for (const patch of [
      { prompt: start.prompt + 'p' }, { target: start.target + 't' }, { agent: 'other' },
      { cwd: 'relative' }, { cwd: '/repo\0other' }, { prompt: '  ' },
    ]) expect(parseDelegationBridgeAction({ ...start, ...patch })).toBeUndefined()
    expect(parseDelegationBridgeAction({ ...start, agent: 'pi', cwd: 'C:\\repos\\app' })).toMatchObject({ agent: 'pi' })
    expect(parseDelegationBridgeAction({ ...start, model: ' gpt-5.2 ', effort: 'high', serviceTier: 'fast' })).toMatchObject({ model: 'gpt-5.2', effort: 'high', serviceTier: 'fast' })
    for (const patch of [{ model: '' }, { model: 'm'.repeat(201) }, { effort: 'a\nb' }, { model: 1 }]) {
      expect(parseDelegationBridgeAction({ ...start, ...patch })).toBeUndefined()
    }
    expect(parseDelegationBridgeAction({ operation: 'send', id: 'i'.repeat(128), prompt: start.prompt })).toBeDefined()
    expect(parseDelegationBridgeAction({ operation: 'stop', id: 'i'.repeat(129) })).toBeUndefined()
    expect(parseDelegationBridgeAction({ operation: 'read' })).toBeUndefined()
    expect(parseDelegationBridgeAction({ operation: 'wait', id: 'task' })).toBeUndefined()
  })

  it('可选短任务名：去掉首尾空白，超长或含控制字符时拒绝', () => {
    expect(parseDelegationBridgeAction({ ...start, title: '  新增导出接口 ' })).toEqual({ ...start, title: '新增导出接口' })
    expect(parseDelegationBridgeAction({ ...start, title: 't'.repeat(80), worktree: {} })).toMatchObject({ title: 't'.repeat(80), worktree: {} })
    for (const title of ['t'.repeat(81), '   ', 'a\nb', 3]) expect(parseDelegationBridgeAction({ ...start, title })).toBeUndefined()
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

  it('校验 Claude 终端 id，添加、替换和清除均视为状态变化', () => {
    const task = { id: 'task', agent: 'claude', cwd: '/repo', turns: 1, status: 'completed', createdAt: 1, updatedAt: 2 }
    const live = parseDelegationTask({ ...task, termId: 't-123' })!
    const exited = parseDelegationTask({ ...task, updatedAt: 3 })!
    expect(live.termId).toBe('t-123')
    expect(sameDelegationTaskState(live, exited)).toBe(false)
    expect(exited).not.toHaveProperty('termId')
    expect(sameDelegationTaskState(live, { ...live, termId: 't-456' })).toBe(false)
    expect(parseDelegationTask({ ...task, termId: 'x'.repeat(64) })?.termId).toBe('x'.repeat(64))
    for (const termId of [null, '', 't 123', 't/123', 'x'.repeat(65)]) {
      expect(parseDelegationTask({ ...task, termId })).toBeUndefined()
    }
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

describe('第三期协议字段', () => {
  const task = { id: 'task', agent: 'codex', cwd: '/repo', turns: 1, status: 'waiting', createdAt: 1, updatedAt: 2 }
  it('stage 与 activity 纳入解析和变化判定，非法值整条丢弃', () => {
    const next = parseDelegationTask({ ...task, status: 'starting', stage: 'worktree', activity: 'a'.repeat(200) })!
    expect(next).toMatchObject({ stage: 'worktree', activity: 'a'.repeat(200) })
    expect(sameDelegationTaskState(next, { ...next, updatedAt: 9 })).toBe(true)
    expect(sameDelegationTaskState(next, { ...next, stage: 'agent' })).toBe(false)
    expect(sameDelegationTaskState(next, { ...next, activity: 'b' })).toBe(false)
    expect(sameDelegationTaskState(next, { ...next, activity: undefined })).toBe(false)
    for (const patch of [{ stage: 'other' }, { activity: 'a'.repeat(201) }, { activity: 3 }]) {
      expect(parseDelegationTask({ ...task, ...patch })).toBeUndefined()
    }
    expect(parseDelegationTask({ ...task, stage: 'base' })).toMatchObject({ stage: 'base' })
  })

  it('pendingApproval 保留请求 id 类型，限制摘要长度，纳入变化判定', () => {
    const pendingApproval = { requestId: 7, kind: 'patch' as const, summary: 's'.repeat(500) }
    const parsed = parseDelegationTask({ ...task, pendingApproval })!
    expect(parsed.pendingApproval).toEqual(pendingApproval)
    expect(parseDelegationTask({ ...task, pendingApproval: { ...pendingApproval, requestId: 'r' } })!.pendingApproval?.requestId).toBe('r')
    expect(sameDelegationTaskState(parsed, { ...parsed, pendingApproval: { ...pendingApproval } })).toBe(true)
    expect(sameDelegationTaskState(parsed, { ...parsed, pendingApproval: { ...pendingApproval, requestId: 8 } })).toBe(false)
    expect(sameDelegationTaskState(parsed, { ...parsed, pendingApproval: undefined })).toBe(false)
    for (const bad of [
      { ...pendingApproval, summary: 's'.repeat(501) }, { ...pendingApproval, kind: 'question' }, { ...pendingApproval, requestId: null },
      { ...pendingApproval, requestId: '' }, 'text', [],
    ]) expect(parseDelegationTask({ ...task, pendingApproval: bad })).toBeUndefined()
  })

  it('approve 桥接操作只接受 accept 或 decline', () => {
    const approve = { operation: 'approve', id: 'task', requestId: 'r1', decision: 'accept' }
    expect(parseDelegationBridgeAction(approve)).toEqual(approve)
    expect(parseDelegationBridgeAction({ ...approve, decision: 'decline', extra: 1 })).toEqual({ ...approve, decision: 'decline' })
    for (const patch of [{ decision: 'acceptForSession' }, { decision: undefined }, { requestId: undefined }, { requestId: 'r'.repeat(257) }, { requestId: 5 }, { id: '' }]) {
      expect(parseDelegationBridgeAction({ ...approve, ...patch })).toBeUndefined()
    }
  })

  it('提交号校验只接受 40 或 64 位小写十六进制', () => {
    expect(isGitObjectId('a'.repeat(40))).toBe(true)
    expect(isGitObjectId('0'.repeat(64))).toBe(true)
    for (const bad of ['a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), '', 5, undefined]) expect(isGitObjectId(bad)).toBe(false)
  })
})

describe('Claude 终端执行方', () => {
  const base = { id: 't1', agent: 'claude', cwd: '/repo', status: 'running', turns: 0, createdAt: 1, updatedAt: 2 }
  it('termId 按终端 id 规则保留，非法值整条丢弃，并参与状态比较', () => {
    const task = parseDelegationTask({ ...base, termId: 'qn-term_1' })!
    expect(task.termId).toBe('qn-term_1')
    expect(parseDelegationTask({ ...base, termId: 'bad id' })).toBeUndefined()
    expect(parseDelegationTask(base)).not.toHaveProperty('termId')
    expect(sameDelegationTaskState(task, { ...task, termId: undefined })).toBe(false)
  })
})
