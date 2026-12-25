import { SCHEDULE_INTERVAL_HOURS, scheduleDayMinutes, type ScheduleCadence } from '@qn/protocol'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

export function parseCadence(value: unknown): ScheduleCadence | null {
  if (!value || typeof value !== 'object') return null
  const { frequency, time, timeZone, weekday, intervalHours, date } = value as Partial<ScheduleCadence>
  if (frequency !== 'daily' && frequency !== 'weekdays' && frequency !== 'weekly' && frequency !== 'once') return null
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return null
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 100) return null
  if (frequency === 'weekly' && (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6)) return null
  if (intervalHours !== undefined && !SCHEDULE_INTERVAL_HOURS.some((hours) => hours === intervalHours)) return null
  if (frequency === 'once' && (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date || intervalHours !== undefined)) return null
  try {
    new Intl.DateTimeFormat('en', { timeZone })
    return { frequency, time, timeZone, ...(frequency === 'weekly' ? { weekday } : {}),
      ...(frequency === 'once' ? { date } : {}), ...(intervalHours ? { intervalHours } : {}) }
  } catch {
    return null
  }
}

function wallClock(timeZone: string): (at: number) => number {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  return (at) => {
    const parts = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]))
    const date = new Date(0)
    date.setUTCFullYear(parts.year!, parts.month! - 1, parts.day!)
    date.setUTCHours(parts.hour!, parts.minute!)
    return date.valueOf()
  }
}

function firstMatchingInstant(desired: number, wallTime: (at: number) => number): number {
  // DST 回拨时同一个墙钟时间只取第一次，春季跳过的时间没有匹配项。
  const offsets = new Set([desired - DAY, desired, desired + DAY].map((sample) => wallTime(sample) - sample))
  return Math.min(...[...offsets].map((offset) => desired - offset).filter((candidate) => wallTime(candidate) === desired))
}

export function onceScheduleAt(cadence: ScheduleCadence): number | null {
  if (cadence.frequency !== 'once' || !cadence.date) return null
  const desired = Date.parse(`${cadence.date}T${cadence.time}:00Z`)
  if (!Number.isFinite(desired)) return null
  const at = firstMatchingInstant(desired, wallClock(cadence.timeZone))
  return Number.isFinite(at) ? at : null
}

export function nextScheduleAt(cadence: ScheduleCadence, after: number): number {
  if (cadence.frequency === 'once') {
    const at = onceScheduleAt(cadence)
    if (at !== null && at > after) return at
    throw new Error('无法计算单次定时任务的运行时间')
  }
  const wallTime = wallClock(cadence.timeZone)
  const firstDay = Math.floor(wallTime(after) / DAY) * DAY
  const times = scheduleDayMinutes(cadence)
  for (let day = firstDay; day <= firstDay + 21 * DAY; day += DAY) {
    const weekday = new Date(day).getUTCDay()
    if (cadence.frequency === 'weekdays' && (weekday === 0 || weekday === 6)) continue
    if (cadence.frequency === 'weekly' && weekday !== cadence.weekday) continue
    for (const time of times) {
      const desired = day + time * MINUTE
      const first = firstMatchingInstant(desired, wallTime)
      if (Number.isFinite(first) && first > after) return first
    }
  }
  throw new Error('无法计算定时任务的下次运行时间')
}
