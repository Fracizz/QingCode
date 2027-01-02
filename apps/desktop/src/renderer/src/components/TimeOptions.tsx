import { RadioGroup } from 'radix-ui'
import { useId, useLayoutEffect, useRef } from 'react'

export const hours = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0'))
export const minutes = Array.from({ length: 60 }, (_, minute) => String(minute).padStart(2, '0'))

/** 可滚动的小时或分钟单选列表，桌面和手机共用。 */
export function TimeOptions({ label, values, value, onChange }: {
  label: string; values: string[]; value: string; onChange: (value: string) => void
}) {
  const labelId = useId()
  const list = useRef<HTMLDivElement>(null)
  const selected = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const node = list.current
    if (!node) return
    // 定位后才知道列表的可用高度，等尺寸确定后再让已选项居中。只滚动列表，不带动外层弹窗。
    const observer = new ResizeObserver(() => {
      if (!selected.current) return
      const view = node.getBoundingClientRect()
      const item = selected.current.getBoundingClientRect()
      if (item.top >= view.top && item.bottom <= view.bottom) return
      node.scrollTop += (item.top + item.bottom - view.top - view.bottom) / 2
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [value])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1">
      <span id={labelId} className="px-2 text-center qn-picker-label">{label}</span>
      <RadioGroup.Root ref={list} aria-labelledby={labelId} orientation="vertical" value={value} onValueChange={onChange}
        className="qn-scroll min-h-0 space-y-0.5 overflow-y-auto overscroll-contain p-0.5">
        {values.map((option) => (
          <RadioGroup.Item key={option} ref={option === value ? selected : undefined} value={option}
            className="qn-picker-cell w-full">
            {option}
          </RadioGroup.Item>
        ))}
      </RadioGroup.Root>
    </div>
  )
}
