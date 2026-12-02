import { expect, it } from 'vitest'
import { formatReplyTime, formatSentTime, localReplyDay } from './replyTime'

it('按设备本地日历区别当天、跨午夜和跨年', () => {
  const today = localReplyDay(new Date(2026, 0, 1, 0, 15).getTime())
  const midnight = new Date(2026, 0, 1, 0, 0)
  expect(formatReplyTime(midnight.getTime(), today)).toEqual({
    label: '00:00:00', full: '2026-01-01 00:00:00', dateTime: midnight.toISOString(),
  })
  expect(formatReplyTime(new Date(2025, 11, 31, 23, 59, 7).getTime(), today)?.label).toBe('2025-12-31 23:59:07')
  expect(formatReplyTime(Number.NaN, today)).toBeNull()
})

it('发送时间按本机时区显示时分秒，缺失或无效时不显示', () => {
  const sentAt = new Date(2026, 10, 30, 9, 10, 29)
  expect(formatSentTime(sentAt.getTime())).toEqual({ label: '09:10:29', dateTime: sentAt.toISOString() })
  expect(formatSentTime(undefined)).toBeNull()
  expect(formatSentTime(0)).toBeNull()
  expect(formatSentTime(Number.NaN)).toBeNull()
})
