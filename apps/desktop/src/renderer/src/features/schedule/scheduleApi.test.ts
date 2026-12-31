import type { ScheduleRun, ScheduleSummary } from '@qn/protocol'
import { describe, expect, it, vi } from 'vitest'
import { attentionCount, cadenceText, describeTime, formatTime, isProjectTask, matchesStatus, needsAttention } from './scheduleApi'

vi.mock('../../lib/backend', () => ({ call: vi.fn(), BackendCallError: Error }))

const run = (status: ScheduleRun['status']): ScheduleRun =>
  ({ id: status, agent: 'codex', scheduledAt: 1, startedAt: 1, finishedAt: null, status })
const task = (patch: Partial<ScheduleSummary> = {}): ScheduleSummary => ({
  id: 'a', cwd: '/work', name: '任务', prompt: 'p', agent: 'codex',
  cadence: { frequency: 'daily', time: '09:00', timeZone: 'UTC' },
  enabled: true, nextRunAt: 1, rateLimitedUntil: null, requiresManualResume: false, ...patch,
})

describe('定时任务的时间文案', () => {
  it('临近日期按任务时区说成今天、明天或星期，更远的显示完整日期', () => {
    const now = Date.parse('2026-12-16T15:30:00Z')
    const at = (value: string, zone = 'UTC') => describeTime(Date.parse(value), zone, now)
    expect(at('2026-12-16T23:55:00Z')).toBe('今天 23:55')
    expect(at('2026-12-15T09:00:00Z')).toBe('昨天 09:00')
    expect(at('2026-12-17T00:00:00Z')).toBe('明天 00:00')
    // The same instant is already on the next day in UTC+08:00.
    expect(at('2026-12-16T16:30:00Z', 'Etc/GMT-8')).toBe('明天 00:30')
    expect(at('2026-12-21T09:00:00Z')).toBe('周一 09:00')
    const far = Date.parse('2026-12-24T09:00:00Z')
    expect(describeTime(far, 'UTC', now)).toBe(formatTime(far, 'UTC'))
    // 跟随界面语言而不是系统语言，英文系统上的中文界面也用中文日期。
    expect(formatTime(Date.parse('2026-12-16T22:29:00Z'), 'UTC')).toBe('2026/12/16 22:29')
  })

  it('周期写明星期与当天各次时刻，时区与本机不同时标出', () => {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(cadenceText({ frequency: 'weekly', weekday: 1, time: '10:30', timeZone })).toBe('每周一 10:30')
    expect(cadenceText({ frequency: 'daily', time: '06:30', intervalHours: 6, timeZone })).toBe('每天 06:30 / 12:30 / 18:30')
    expect(cadenceText({ frequency: 'weekdays', time: '09:00', timeZone: 'Pacific/Chatham' })).toBe('工作日 09:00 Pacific/Chatham')
  })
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

it('仅本次计划对应的成功记录归入已完成，重新安排再取消不沿用历史结果', () => {
  const lastRun = { ...run('succeeded'), scheduledAt: Date.parse('2026-12-25T16:05:00Z') }
  const once = task({ enabled: false, lastRun,
    cadence: { frequency: 'once', date: '2026-12-26', time: '00:05', timeZone: 'Etc/GMT-8' } })
  expect(matchesStatus(once, 'completed')).toBe(true)
  expect(matchesStatus(once, 'paused')).toBe(false)
  const cancelled = { ...once, cadence: { ...once.cadence!, time: '00:06' } }
  expect(matchesStatus(cancelled, 'completed')).toBe(false)
  expect(matchesStatus(cancelled, 'paused')).toBe(true)
  expect(matchesStatus({ ...once, enabled: true }, 'completed')).toBe(false)
  expect(matchesStatus({ ...once, activeRun: run('running') }, 'paused')).toBe(false)
  expect(matchesStatus({ ...once, lastRun: { ...lastRun, status: 'failed' } }, 'completed')).toBe(false)
  expect(matchesStatus(task({ enabled: false, lastRun }), 'paused')).toBe(true)
})
