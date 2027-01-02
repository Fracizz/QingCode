import { describe, expect, it } from 'vitest'
import { isActiveThread, sessionDisplayStatus, sessionStatus, threadHasActivity } from './threadStatus'

describe('sessionStatus', () => {
  const view = (pendingApprovals: unknown[]) => ({ status: 'running' as const, activity: 'running' as const, pendingApprovals })

  it('只剩 Agent 提问时显示待回答，而不是待审批', () => {
    expect(sessionStatus(view([{ questions: [{ id: 'q' }] }]))).toBe('input')
  })

  it('有任一真正的审批时仍显示待审批', () => {
    expect(sessionStatus(view([{ questions: [{ id: 'q' }] }, { kind: 'command' }]))).toBe('pending')
    expect(sessionStatus(view([{ questions: [] }]))).toBe('pending')
  })
})

describe('等待中', () => {
  const view = (activity: 'running' | 'completed' | 'pending' | 'input', ...types: string[]) => ({
    status: activity === 'completed' ? 'idle' as const : 'running' as const, activity, pendingApprovals: [],
    backgroundTasks: types.map((type) => ({ id: type, type, description: '' })),
  })

  it.each(['local_agent', 'local_workflow', 'mcp_task', 'claude_wakeup', ''])('本轮结束后仍有 %s 时显示等待中，归档等操作仍按活动对话确认', (type) => {
    expect(sessionDisplayStatus(view('completed', type), undefined, true)).toBe('waiting')
    expect(sessionDisplayStatus(view('completed', 'local_bash', type))).toBe('waiting')
    expect(isActiveThread('waiting')).toBe(true)
  })

  it('只剩后台命令时照常显示本轮结果，归档等操作仍先确认', () => {
    const commands = view('completed', 'local_bash', 'monitor_mcp')
    expect(sessionDisplayStatus(commands, undefined, true)).toBe('unread')
    expect(sessionDisplayStatus(commands)).toBe('completed')
    expect(sessionDisplayStatus({ ...commands, status: 'error', activity: 'failed' })).toBe('failed')
    expect(threadHasActivity('completed', commands)).toBe(true)
    expect(threadHasActivity('completed', view('completed'))).toBe(false)
  })

  it.each(['running', 'pending', 'input'] as const)('本轮处于 %s 时不受后台任务影响', (activity) => {
    expect(sessionDisplayStatus(view(activity, 'local_bash', 'local_agent'))).toBe(activity)
  })
})
