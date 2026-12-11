import { afterEach, describe, expect, it } from 'vitest'
import { cardApproval, mobileDelegationCards, parseDelegationTask, receiveDelegation, runsInTerminal, taskTitle, useDelegations, workerProject, type MobileDelegationTask } from './delegations'

const task = (patch: Partial<MobileDelegationTask> = {}): MobileDelegationTask => ({
  id: 't1', agent: 'claude', cwd: '/repo', status: 'running', updatedAt: 1, workerTargetId: 'ssh1', prompt: '修复登录\n细节', ...patch,
})

describe('手机派发卡片', () => {
  afterEach(() => useDelegations.setState({ tasks: {} }))

  it('只取界面字段，丢弃格式不对的条目', () => {
    const raw = { ...task(), termId: 'term-1', result: 'x'.repeat(10), pendingApproval: { requestId: 7, kind: 'command', summary: '$ ls' } }
    expect(parseDelegationTask(raw)).toEqual({ ...task(), termId: 'term-1', pendingApproval: { requestId: 7, kind: 'command', summary: '$ ls' } })
    expect(parseDelegationTask({ ...task(), status: 'unknown' })).toBeNull()
    expect(parseDelegationTask({ ...task(), pendingApproval: { requestId: 7, kind: 'other', summary: '' } })).not.toHaveProperty('pendingApproval')
  })

  it('只列进行中的终端执行方，等你处理的排前面', () => {
    const cards = mobileDelegationCards([
      task({ id: 'run', updatedAt: 5 }),
      task({ id: 'wait', status: 'waiting', updatedAt: 1 }),
      task({ id: 'done', status: 'completed' }),
      task({ id: 'codex', agent: 'codex' }),
      task({ id: 'hidden', dismissed: 3 }),
    ])
    expect(cards.map((item) => item.id)).toEqual(['wait', 'run'])
    expect(runsInTerminal(task({ agent: 'codex', termId: 'term-1' }))).toBe(true)
  })

  it('审批只在等待中的终端执行方卡片上答复', () => {
    const approval = { requestId: 'r1', kind: 'patch' as const, summary: 'a.ts' }
    expect(cardApproval(task({ status: 'waiting', pendingApproval: approval }))).toEqual(approval)
    expect(cardApproval(task({ agent: 'codex', status: 'waiting', pendingApproval: approval }))).toBeNull()
  })

  it('执行目录正好是手机上的项目时才能打开终端，Windows 路径忽略大小写与分隔符', () => {
    const projects = [{ id: 'p1', targetId: 'ssh1', name: 'App', path: 'D:\\Code\\App\\', lastOpenedAt: 1 }]
    expect(workerProject(task({ cwd: 'd:/code/app' }), projects)?.id).toBe('p1')
    expect(workerProject(task({ cwd: '/state/worktrees/t1' }), projects)).toBeNull()
    expect(workerProject(task({ cwd: 'd:/code/app', workerTargetId: 'other' }), projects)).toBeNull()
    expect(taskTitle(task())).toBe('修复登录')
  })

  it('推送按 id 替换，较旧的更新不覆盖', () => {
    receiveDelegation('d1', { task: task({ status: 'waiting', updatedAt: 5 }) })
    receiveDelegation('d1', { task: task({ status: 'running', updatedAt: 3 }) })
    expect(useDelegations.getState().tasks.d1).toEqual([task({ status: 'waiting', updatedAt: 5 })])
  })
})
