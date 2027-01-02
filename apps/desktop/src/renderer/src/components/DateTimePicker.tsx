import { getLocale, t, usageChartWeekdays } from '@qn/codex-client'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { hours, minutes, TimeOptions } from './TimeOptions'

const pad = (value: number) => String(value).padStart(2, '0')

/** 设备本地时间，格式为 YYYY-MM-DD HH:mm，可交给 localLaterTime 解析。 */
export function localDateTime(time: number): string {
  const date = new Date(time)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// 日期只按日历推算，用 UTC 避开夏令时当天长度不是 24 小时的问题。
const addDays = (day: string, count: number) => {
  const date = new Date(`${day}T00:00Z`)
  date.setUTCDate(date.getUTCDate() + count)
  return date.toISOString().slice(0, 10)
}
const addMonths = (month: string, count: number) => {
  const date = new Date(`${month}-01T00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + count)
  return date.toISOString().slice(0, 7)
}
const format = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${day}T00:00Z`).toLocaleDateString(getLocale() === 'en' ? 'en-US' : 'zh-CN', { ...options, timeZone: 'UTC' })

const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }

/** 内嵌的月历和时间列表，桌面和手机共用。value 与 onChange 使用 localDateTime 的格式，早于今天的日期不可选。 */
export function DateTimePicker({ value, disabled, onChange }: {
  value: string; disabled?: boolean; onChange: (value: string) => void
}) {
  const [day = '', time = ''] = value.split(' ')
  const [hour = '', minute = ''] = time.split(':')
  const [month, setMonth] = useState(day.slice(0, 7))
  const grid = useRef<HTMLDivElement>(null)
  const moveFocus = useRef(false)
  const today = localDateTime(Date.now()).slice(0, 10)
  const first = `${month}-01`
  const days = Array.from({ length: Number(addDays(`${addMonths(month, 1)}-01`, -1).slice(8)) }, (_, index) => addDays(first, index))
  const tabStop = days.includes(day) && day >= today ? day : days.find((item) => item >= today)

  useLayoutEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    grid.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus()
  }, [day])

  const select = (next: string) => {
    setMonth(next.slice(0, 7))
    onChange(`${next} ${time}`)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, from: string) => {
    const step = steps[event.key]
    if (!step || event.ctrlKey || event.metaKey || event.altKey) return
    event.preventDefault()
    const next = addDays(from, step)
    if (next < today || next === day) return
    moveFocus.current = true
    select(next)
  }

  return <fieldset className="qn-date-time-picker" disabled={disabled}>
    <div className="min-w-0">
      <div className="flex items-center">
        <button type="button" className="qn-picker-cell qn-picker-nav" aria-label={t('上个月')}
          disabled={month <= today.slice(0, 7)} onClick={() => setMonth(addMonths(month, -1))}>
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="flex-1 text-center font-semibold" aria-live="polite">{format(first, { year: 'numeric', month: 'long' })}</span>
        <button type="button" className="qn-picker-cell qn-picker-nav" aria-label={t('下个月')}
          onClick={() => setMonth(addMonths(month, 1))}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="qn-picker-days qn-picker-label text-center" aria-hidden="true">
        {usageChartWeekdays().map((name) => <span key={name}>{name}</span>)}
      </div>
      <div ref={grid} role="group" aria-label={t('选择日期')} className="qn-picker-days qn-picker-month">
        {days.map((item, index) => <button key={item} type="button" className="qn-picker-cell"
          style={index ? undefined : { gridColumnStart: (new Date(`${item}T00:00Z`).getUTCDay() + 6) % 7 + 1 }}
          aria-label={format(item, { dateStyle: 'full' })} aria-pressed={item === day}
          aria-current={item === today ? 'date' : undefined} tabIndex={item === tabStop ? 0 : -1}
          disabled={item < today} onClick={() => select(item)} onKeyDown={(event) => onKeyDown(event, item)}>
          {index + 1}
        </button>)}
      </div>
    </div>
    <div className="qn-picker-times">
      <TimeOptions label={t('小时')} values={hours} value={hour} onChange={(next) => onChange(`${day} ${next}:${minute}`)} />
      <TimeOptions label={t('分钟')} values={minutes} value={minute} onChange={(next) => onChange(`${day} ${hour}:${next}`)} />
    </div>
  </fieldset>
}
