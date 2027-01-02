import { Clock } from 'lucide-react'
import { useId, type ReactNode } from 'react'
import { t } from '@qn/codex-client'
import { PopoverAnchor, PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/primitives'
import { hours, minutes, TimeOptions } from '../../components/TimeOptions'

const timePattern = '(?:[01][0-9]|2[0-3]):[0-5][0-9]'
export const scheduleTimeFormat = new RegExp(`^${timePattern}$`)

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
