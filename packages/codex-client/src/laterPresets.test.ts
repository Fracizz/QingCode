import { expect, it } from 'vitest'
import { DEFAULT_LATER_PRESETS, laterOptions, laterPresetsField, MAX_LATER_PRESETS, resolveLaterPreset, sanitizeLaterPresets, type LaterPreset } from './laterPresets'

// 2026-12-28 是周一。
const monday = new Date(2026, 11, 28, 10, 15, 30).getTime()

it('星期几取今天之后最近的一天，当天同名顺延一周', () => {
  const at = (day: 'monday' | 'tuesday' | 'sunday') => resolveLaterPreset({ kind: 'at', day, time: '09:00' }, monday)
  expect(at('monday')).toBe(new Date(2027, 0, 4, 9).getTime())
  expect(at('tuesday')).toBe(new Date(2026, 11, 29, 9).getTime())
  expect(at('sunday')).toBe(new Date(2027, 0, 3, 9).getTime())
  // 周日当天，周一是明天。
  const sunday = new Date(2027, 0, 3, 23).getTime()
  expect(resolveLaterPreset({ kind: 'at', day: 'monday', time: '09:00' }, sunday)).toBe(new Date(2027, 0, 4, 9).getTime())
})

it('菜单按时间排列，略去今天已过的时刻和同一分钟的重复项，并补充具体时间', () => {
  const presets: LaterPreset[] = [
    { kind: 'after', minutes: 90 }, { kind: 'after', minutes: 1440 }, { kind: 'after', minutes: 2880 },
    { kind: 'at', day: 'today', time: '09:00' }, { kind: 'at', day: 'today', time: '11:45' }, { kind: 'at', day: 'today', time: '12:00' },
    { kind: 'at', day: 'friday', time: '08:00' },
  ]
  expect(laterOptions(monday, presets).map(({ label, hint }) => [label, hint])).toEqual([
    ['今天 11:45', ''], ['今天 12:00', ''], ['1 天后', '12/29 10:15'], ['2 天后', '12/30 10:15'], ['周五 08:00', '1/1'],
  ])
  expect(laterOptions(monday).map(({ label }) => label)).toEqual(['1 小时后', '今晚 20:00', '明天 09:00'])
  expect(laterOptions(monday, [])).toEqual([])
})

it('读取时丢弃无效、重复和超出数量的选项，默认列表不写入设置', () => {
  expect(sanitizeLaterPresets(undefined)).toBeUndefined()
  expect(sanitizeLaterPresets([
    { kind: 'at', day: 'tomorrow', time: '09:00' }, { kind: 'after', minutes: 60, extra: 1 }, { kind: 'after', minutes: 60 },
    { kind: 'after', minutes: 1.5 }, { kind: 'after', minutes: 43201 }, { kind: 'at', day: 'someday', time: '09:00' }, null,
  ])).toEqual([{ kind: 'after', minutes: 60 }, { kind: 'at', day: 'tomorrow', time: '09:00' }])
  expect(sanitizeLaterPresets(Array.from({ length: 20 }, (_, index) => ({ kind: 'after', minutes: index + 1 })))).toHaveLength(MAX_LATER_PRESETS)
  expect(laterPresetsField([...DEFAULT_LATER_PRESETS].reverse())).toEqual({})
  expect(laterPresetsField([])).toEqual({ laterPresets: [] })
})
