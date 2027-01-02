import { expect, it } from 'vitest'
import type { ThreadView } from '@qn/codex-client'
import type { ThreadSummary } from '../../lib/threads'
import { indexProjectActivity } from './projectActivity'

function row(id: string, activity: ThreadSummary['activity'] = 'idle'): ThreadSummary {
  return { id, agent: 'codex', activity, title: id, cwd: '/project', preview: '', updatedAt: 0 }
}

function view(id: string, status: ThreadView['status']): ThreadView {
  return { id, status, activeTurnId: null, items: [], pendingApprovals: [] }
}

it('多个项目收到正文增量时，不再读取整份历史列表', () => {
  let reads = 0
  const projects = Array.from({ length: 20 }, (_, project) => indexProjectActivity('host',
    Array.from({ length: 500 }, (_, index) => ({
      ...row(`${project}-${index}`),
      get activity() {
        reads++
        return 'idle' as const
      },
    }))))
  const id = '18-499'
  reads = 0
  for (let delta = 0; delta < 10; delta++) {
    const threads = { [id]: { ...view(id, 'running'), lastProgressAtMs: delta } }
    const live = { 'codex:host': { state: { threads } } }
    expect(projects.filter((project) => project.hasRunningChat(live))).toEqual([projects[18]])
  }
  expect(reads).toBeLessThanOrEqual(10)
})

it('项目状态按目标和 Agent 隔离，实时状态可以覆盖列表中的运行标记', () => {
  const idle = indexProjectActivity('host', [row('same')])
  const running = indexProjectActivity('host', [row('same', 'running')])
  const elsewhere = { state: { threads: { same: view('same', 'running') } } }
  expect(idle.hasRunningChat({ 'pi:host': elsewhere, 'codex:other': elsewhere })).toBe(false)
  expect(running.hasRunningChat({})).toBe(true)
  expect(running.hasRunningChat({ 'codex:host': { state: { threads: { same: view('same', 'idle') } } } })).toBe(false)
})

it('子代理先到时点亮未接入的父会话，只有后台任务时保留列表中的待审批状态', () => {
  const child = {
    ...view('child', 'running'),
    subagent: { parentThreadId: 'parent', name: '', role: '', model: '', task: '' },
  }
  const live = { 'codex:host': { state: { threads: { child } } } }
  const parent = indexProjectActivity('host', [row('parent')])
  const pending = indexProjectActivity('host', [row('parent', 'pending')])
  expect(parent.hasRunningChat(live)).toBe(true)
  expect(pending.hasRunningChat(live)).toBe(false)
  const withTask = (type: string) => ({ 'codex:host': { state: { threads: {
    parent: { ...view('parent', 'idle'), backgroundTasks: [{ id: 'task', type, description: '' }] },
  } } } })
  const tasks = withTask('local_agent')
  expect(parent.hasRunningChat(tasks)).toBe(true)
  expect(pending.hasRunningChat(tasks)).toBe(false)
  expect(parent.hasRunningChat(withTask('local_bash'))).toBe(false)
})
