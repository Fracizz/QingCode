import { expect, it } from 'vitest'
import { systemTimeZone, timeZoneOptions } from './timeZones'

it('系统时区排在最前，补上 UTC 与列表外的当前值，并按日期计算偏移', () => {
  const options = timeZoneOptions('Mars/Base', Date.UTC(2026, 6, 1))
  const find = (value: string) => options.filter((option) => option.value === value)
  expect(options[0]).toMatchObject({ value: systemTimeZone(), description: expect.stringContaining('系统时区') })
  expect(find(systemTimeZone())).toHaveLength(1)
  expect(find('UTC')).toHaveLength(1)
  expect(find('Mars/Base')).toEqual([{ value: 'Mars/Base', label: 'Mars/Base', description: '' }])
  expect(find('America/New_York')[0]!.description).toContain('UTC-04:00')
  expect(timeZoneOptions('', Date.UTC(2026, 0, 1)).find(({ value }) => value === 'America/New_York')!.description).toContain('UTC-05:00')
})
