import type { ScheduleRun, ScheduleSummary } from '@qn/protocol'
import { describe, expect, it, vi } from 'vitest'
import { attentionCount, isProjectTask, matchesStatus, needsAttention } from './scheduleApi'

vi.mock('../../lib/backend', () => ({ call: vi.fn(), BackendCallError: Error }))

const run = (status: ScheduleRun['status']): ScheduleRun =>
  ({ id: status, agent: 'codex', scheduledAt: 1, startedAt: 1, finishedAt: null, status })
const task = (patch: Partial<ScheduleSummary> = {}): ScheduleSummary => ({
  id: 'a', cwd: '/work', name: '任务', prompt: 'p', agent: 'codex',
  cadence: { frequency: 'daily', time: '09:00', timeZone: 'UTC' },
  enabled: true, nextRunAt: 1, rateLimitedUntil: null, requiresManualResume: false, ...patch,
})

describe('定时任务需处理判定', () => {
  it('等待处理、最近失败和需手动恢复的限额任务计入角标', () => {
    expect(needsAttention(task({ activeRun: run('waiting') }))).toBe(true)
    expect(needsAttention(task({ activeRun: run('running'), lastRun: run('failed') }))).toBe(false)
    expect(needsAttention(task({ lastRun: run('failed') }))).toBe(true)
    expect(needsAttention(task({ lastRun: run('rateLimited'), requiresManualResume: true }))).toBe(true)
    // 有重置时间的限额会自动恢复，同 Agent 未触发限额的任务也不算。
    expect(needsAttention(task({ lastRun: run('rateLimited') }))).toBe(false)
    expect(needsAttention(task({ lastRun: run('succeeded'), requiresManualResume: true }))).toBe(false)
    expect(attentionCount({
      a: { tasks: [task({ lastRun: run('failed') }), task()] },
      b: { tasks: [task({ activeRun: run('waiting') })] },
      c: { tasks: null },
    })).toBe(2)
  })

  it('查看过的失败不再计入角标，再次失败和等待处理仍计入', () => {
    const failed = task({ lastRun: run('failed') })
    expect(attentionCount({ a: { tasks: [failed] } }, { a: ['failed'] })).toBe(0)
    expect(attentionCount({ b: { tasks: [failed] } }, { a: ['failed'] })).toBe(1)
    expect(attentionCount({ a: { tasks: [task({ lastRun: { ...run('failed'), id: 'next' } })] } }, { a: ['failed'] })).toBe(1)
    expect(attentionCount({ a: { tasks: [task({ activeRun: run('waiting') })] } }, { a: ['waiting'] })).toBe(1)
  })

  it('状态筛选与项目路径匹配', () => {
    expect(matchesStatus(task({ enabled: false }), 'paused')).toBe(true)
    expect(matchesStatus(task(), 'paused')).toBe(false)
    expect(matchesStatus(task(), 'enabled')).toBe(true)
    expect(matchesStatus(task(), 'attention')).toBe(false)
    expect(isProjectTask({ cwd: String.raw`D:\code\app` }, { path: '/D:/code/app' })).toBe(true)
    expect(isProjectTask({ cwd: String.raw`d:\Code\App` }, { path: String.raw`D:\code\app` })).toBe(true)
    expect(isProjectTask({ cwd: '/srv/app' }, { path: '/srv/app2' })).toBe(false)
  })
})
