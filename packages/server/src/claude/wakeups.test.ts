import { describe, expect, it } from 'vitest'
import { ClaudeWakeups, nextCronTime } from './wakeups'
import type { Json } from '../agentV2'

const MINUTE = 60_000
const now = new Date(2026, 0, 1, 12, 0).getTime()
const at = now + 40 * MINUTE
function run(jobs: ClaudeWakeups, name: string, input: Json, result: Json, extra: Json = {}, failed = false) {
  jobs.observe({ type: 'assistant', ...extra, message: { content: [{ type: 'tool_use', id: 'use', name, input }] } }, now)
  jobs.observe({ type: 'user', ...extra, message: { content: [{ type: 'tool_result', tool_use_id: 'use', is_error: failed }] },
    tool_use_result: result }, now)
}

describe('Claude 进程内唤醒', () => {
  it('只认可主会话成功的工具调用，不把显示文字或历史消息当作计划', () => {
    const jobs = new ClaudeWakeups()
    for (const extra of [{ parent_tool_use_id: 'child' }, { agent_id: 'sub' }, { isReplay: true }]) {
      run(jobs, 'ScheduleWakeup', {}, { scheduledFor: at }, extra)
    }
    run(jobs, 'ScheduleWakeup', { delaySeconds: 2400 }, { scheduledFor: at }, {}, true)
    run(jobs, 'CronCreate', { cron: '* * * * *' }, { id: 'durable', durable: true })
    jobs.observe({ type: 'user', message: { content: 'ScheduleWakeup 2400 seconds' } }, now)
    expect(jobs.size).toBe(0)
  })

  it('优先采用实际延迟，单次超期十分钟或触发后释放，动态计划可以替换和取消', () => {
    const jobs = new ClaudeWakeups()
    run(jobs, 'ScheduleWakeup', { delaySeconds: 3 }, { scheduledFor: at })
    jobs.advance(at + 10 * MINUTE - 1)
    expect(jobs.nextAt).toBe(at)
    expect(jobs.fired('sdk', at)).toBe(false)
    jobs.advance(at + 10 * MINUTE)
    expect(jobs.size).toBe(0)
    run(jobs, 'ScheduleWakeup', { delaySeconds: 5 }, {})
    expect(jobs.nextAt).toBe(now + MINUTE)
    run(jobs, 'ScheduleWakeup', {}, { scheduledFor: at })
    expect(jobs.size).toBe(1)
    expect(jobs.fired('loop_wakeup', at)).toBe(true)
    expect(jobs.size).toBe(0)
    run(jobs, 'ScheduleWakeup', {}, { scheduledFor: at })
    run(jobs, 'ScheduleWakeup', { stop: true }, { stopped: true })
    expect(jobs.size).toBe(0)
  })

  it('Cron 按 id 删除，重复触发更新时间不延长保活，服从更短的 SDK 时限', () => {
    const jobs = new ClaudeWakeups()
    const cron = '*/10 * * * *'
    run(jobs, 'CronCreate', { cron }, { id: 'repeat', recurring: true, nextFireAt: at })
    run(jobs, 'CronCreate', { cron, recurring: false }, { id: 'once' })
    expect(jobs.nextAt).toBe(now + 10 * MINUTE)
    expect(jobs.fired('schedule_wakeup', now + 10 * MINUTE)).toBe(true)
    expect(jobs.size).toBe(1)
    expect(jobs.fired('schedule_wakeup', at)).toBe(true)
    expect(jobs.nextAt).toBe(at + 10 * MINUTE)
    jobs.advance(at + 20 * MINUTE)
    expect(jobs.nextAt).toBe(at + 30 * MINUTE)
    run(jobs, 'CronCreate', { cron }, { id: 'short', maxAgeMs: 900_000 })
    jobs.advance(at)
    expect(jobs.size).toBe(1)
    jobs.advance(now + 7 * 24 * 60 * MINUTE)
    expect(jobs.size).toBe(0)
    run(jobs, 'CronCreate', { cron }, { id: 'a' })
    run(jobs, 'CronCreate', { cron }, { id: 'b' })
    run(jobs, 'CronDelete', { id: 'a' }, {}, {}, true)
    expect(jobs.size).toBe(2)
    run(jobs, 'CronDelete', { id: 'a' }, {})
    expect(jobs.size).toBe(1)
    jobs.reconcile([], now)
    expect(jobs.size).toBe(0)
  })

  it('缺少触发来源时用 Stop 清单移除单次循环，按首次偏移估算重复任务', () => {
    const jobs = new ClaudeWakeups()
    run(jobs, 'ScheduleWakeup', {}, { scheduledFor: at })
    run(jobs, 'CronCreate', { cron: '*/10 * * * *' }, { id: 'r', nextFireAt: now + 12 * MINUTE })
    expect(jobs.reconcile([{ id: 'r' }, { id: 'dynamic' }], now)).toBe(false)
    expect(jobs.reconcile([{ id: 'r' }], at)).toBe(true)
    expect(jobs.size).toBe(1)
    expect(jobs.nextAt).toBe(at + 2 * MINUTE)
  })

  it('按目标本地时间估算跨月、工作日、间隔和闰日', () => {
    expect(nextCronTime('1,15 10-12 * * 1-5', now)).toBe(now + MINUTE)
    expect(nextCronTime('*/5 * * * *', now)).toBe(now + 5 * MINUTE)
    expect(nextCronTime('30 15 29 2 *', now)).toBe(new Date(2028, 1, 29, 15, 30).getTime())
    expect(nextCronTime('0 0 31 2 *', now)).toBeUndefined()
    expect(nextCronTime('*/0 * * * *', now)).toBeUndefined()
  })
})
