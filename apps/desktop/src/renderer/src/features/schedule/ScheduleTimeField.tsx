import { Clock } from 'lucide-react'
import { RadioGroup } from 'radix-ui'
import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import { PopoverAnchor, PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/primitives'

const timePattern = '(?:[01][0-9]|2[0-3]):[0-5][0-9]'
export const scheduleTimeFormat = new RegExp(`^${timePattern}$`)

const hours = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0'))
const minutes = Array.from({ length: 60 }, (_, minute) => String(minute).padStart(2, '0'))

/** 定时任务表单项的名称，必填项带星号。 */
export function FieldName({ required, children }: { required?: boolean; children: ReactNode }) {
  return <span className="block text-ui-sm text-qn-muted">{children}{required && <span aria-hidden="true"> *</span>}</span>
}

export function ScheduleTimeField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const id = useId()
  const [hour = '', minute = ''] = value.split(':')
  const pickerLabel = t('选择运行时间')

  return (
    <div className="min-w-0 space-y-1">
      <label htmlFor={id} className="block"><FieldName required>{t('运行时间')}</FieldName></label>
      <PopoverRoot>
        <PopoverAnchor asChild>
          <div className="qn-input flex items-center gap-2">
            <input id={id} className="w-0 flex-1 bg-transparent p-0 tabular-nums focus-visible:outline-none placeholder:text-qn-dim"
              type="text" value={value} placeholder="HH:MM" pattern={timePattern} maxLength={5} required
              onChange={(event) => onChange(event.target.value)} />
            <PopoverTrigger asChild>
              <button type="button" aria-label={pickerLabel}
                className="-my-1 -mr-1 grid size-7 shrink-0 place-items-center rounded-md text-qn-muted hover:bg-qn-hover data-[state=open]:bg-qn-active">
                <Clock size={14} aria-hidden="true" />
              </button>
            </PopoverTrigger>
          </div>
        </PopoverAnchor>
        <PopoverContent aria-label={pickerLabel} align="end" hideWhenDetached
          className="flex max-h-[min(264px,var(--radix-popover-content-available-height))] w-[var(--radix-popover-trigger-width)] min-w-32 gap-2 overflow-hidden p-2">
          <TimeOptions label={t('小时')} values={hours} value={hour}
            onChange={(next) => onChange(`${next}:${minutes.includes(minute) ? minute : '00'}`)} />
          <TimeOptions label={t('分钟')} values={minutes} value={minute}
            onChange={(next) => onChange(`${hours.includes(hour) ? hour : '00'}:${next}`)} />
        </PopoverContent>
      </PopoverRoot>
    </div>
  )
}

function TimeOptions({ label, values, value, onChange }: {
  label: string; values: string[]; value: string; onChange: (value: string) => void
}) {
  const labelId = useId()
  const list = useRef<HTMLDivElement>(null)
  const selected = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (!list.current || !selected.current) return
    // 浮层定位后才知道列表的可用高度，等尺寸确定后再让已选项进入可视区。
    const observer = new ResizeObserver(() => selected.current?.scrollIntoView({ block: 'nearest' }))
    observer.observe(list.current)
    return () => observer.disconnect()
  }, [value])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1">
      <span id={labelId} className="px-2 text-center text-ui-sm text-qn-muted">{label}</span>
      <RadioGroup.Root ref={list} aria-labelledby={labelId} orientation="vertical" value={value} onValueChange={onChange}
        className="qn-scroll min-h-0 space-y-0.5 overflow-y-auto overscroll-contain p-0.5">
        {values.map((option) => (
          <RadioGroup.Item key={option} ref={option === value ? selected : undefined} value={option}
            className="block h-7 w-full rounded-md text-center tabular-nums -outline-offset-2 hover:bg-qn-hover data-[state=checked]:bg-qn-active data-[state=checked]:font-semibold forced-colors:data-[state=checked]:underline">
            {option}
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
    </div>
  )
}
