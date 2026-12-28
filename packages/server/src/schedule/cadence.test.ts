import { describe, expect, it } from 'vitest'
import { nextScheduleAt, onceScheduleAt, parseCadence } from './cadence'

const next = (rule: unknown, after: string) => new Date(nextScheduleAt(parseCadence(rule)!, Date.parse(after))).toISOString()

describe('定时规则', () => {
  it('墙钟时刻由任务时区决定，周末与已触发的时刻跳过', () => {
    expect(next({ frequency: 'weekdays', time: '09:00', timeZone: 'Asia/Shanghai' }, '2026-11-27T01:00:00Z'))
      .toBe('2026-11-30T01:00:00.000Z')
    expect(next({ frequency: 'weekly', time: '18:15', timeZone: 'Asia/Kathmandu', weekday: 6 }, '2026-11-27T00:00:00Z'))
      .toBe('2026-11-28T12:30:00.000Z')
  })

  it('夏令时缺失的时刻跳过，重复的时刻只触发一次', () => {
    const rule = { frequency: 'daily', time: '02:30', timeZone: 'America/Los_Angeles' }
    expect(next(rule, '2026-03-08T00:00:00Z')).toBe('2026-03-09T09:30:00.000Z')
    expect(next({ ...rule, time: '01:30' }, '2026-11-01T07:00:00Z')).toBe('2026-11-01T08:30:00.000Z')
    expect(next({ ...rule, time: '01:30' }, '2026-11-01T08:30:00Z')).toBe('2026-11-02T09:30:00.000Z')
  })

  it('按间隔在当天重复，末次与次日首次至少相隔一个间隔', () => {
    const runs = (rule: object, count: number) => {
      const cadence = parseCadence({ frequency: 'daily', timeZone: 'UTC', intervalHours: 5, ...rule })!
      let after = Date.parse('2026-11-27T00:00:00Z') - 1
      return Array.from({ length: count }, () => new Date(after = nextScheduleAt(cadence, after)).toISOString().slice(8, 16))
    }
    expect(runs({ time: '09:00' }, 4)).toEqual(['27T09:00', '27T14:00', '27T19:00', '28T09:00'])
    // 23:00 距次日 03:00 只有四小时，不排。
    expect(runs({ time: '03:00' }, 5)).toEqual(['27T03:00', '27T08:00', '27T13:00', '27T18:00', '28T03:00'])
    // 11 月 27 日是周五，周末整天跳过。
    expect(runs({ time: '12:30', frequency: 'weekdays', intervalHours: 8 }, 3)).toEqual(['27T12:30', '27T20:30', '30T12:30'])
  })

  it('拒绝无效时间、时区、星期和间隔', () => {
    const rule = { frequency: 'weekly', time: '09:00', timeZone: 'UTC', weekday: 2 }
    for (const patch of [{ time: '24:00' }, { timeZone: 'invalid' }, { weekday: 7 }, { intervalHours: 4 }, { intervalHours: 5.5 }]) {
      expect(parseCadence({ ...rule, ...patch })).toBeNull()
    }
  })

  it('单次发送按指定时区处理半小时时区、重复时刻和不存在的时间', () => {
    const rule = { frequency: 'once', date: '2026-11-01', time: '01:30', timeZone: 'America/Los_Angeles' }
    expect(onceScheduleAt(parseCadence(rule)!)).toBe(Date.parse('2026-11-01T08:30:00Z'))
    expect(onceScheduleAt(parseCadence({ ...rule, timeZone: 'Asia/Kathmandu' })!)).toBe(Date.parse('2026-10-31T19:45:00Z'))
    expect(onceScheduleAt(parseCadence({ ...rule, date: '2026-03-08', time: '02:30' })!)).toBeNull()
    expect(parseCadence({ ...rule, date: '2026-02-29' })).toBeNull()
    expect(() => nextScheduleAt(parseCadence(rule)!, Date.parse('2026-11-01T08:31:00Z'))).toThrow()
  })
})
