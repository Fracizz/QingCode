import { useEffect, useState, type ReactNode } from 'react'
import { cn } from '../../lib/cn'

export function SectionHeading({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return (
    <header className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div>
        <h2 className="text-ui-lg font-semibold text-qn-text">{title}</h2>
        {description && <p className="mt-1 text-ui leading-5 text-qn-muted">{description}</p>}
      </div>
      {action}
    </header>
  )
}

export function SettingRow({
  title,
  description,
  children,
  controlClassName,
}: {
  title: string
  description?: ReactNode
  children: ReactNode
  controlClassName?: string
}) {
  return (
    <div className="flex flex-col gap-2 border-b border-qn-card-divider py-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="min-w-0 flex-1">
        <div className="text-ui-md font-medium text-qn-text">{title}</div>
        {description && <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{description}</p>}
      </div>
      <div className={cn('w-full shrink-0 sm:w-[17rem]', controlClassName)}>{children}</div>
    </div>
  )
}

/** 禁用原生 radio：分段按钮只在已支持的选项间单选。 */
export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  className,
  ariaLabel,
}: {
  value: T
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean; hint?: string }>
  onChange: (value: T) => void
  className?: string
  ariaLabel?: string
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn('qn-segment inline-grid auto-cols-fr grid-flow-col gap-1', className)}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          disabled={option.disabled}
          onClick={() => {
            if (!option.disabled) onChange(option.value)
          }}
          className="min-h-7 px-2.5 py-1 text-ui-sm"
        >
          {option.label}
          {option.hint && <span className="ml-1 text-ui-xs text-qn-dim">{option.hint}</span>}
        </button>
      ))}
    </div>
  )
}

/** 路径类输入在失焦或 Enter 时才提交，避免每敲一个字符都写一次磁盘。 */
export function DeferredInput({
  value,
  placeholder,
  ariaLabel,
  onCommit,
}: {
  value: string
  placeholder?: string
  ariaLabel: string
  onCommit: (value: string) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => setDraft(value), [value])
  return (
    <input
      className="qn-input"
      aria-label={ariaLabel}
      value={draft}
      placeholder={placeholder}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== value) onCommit(draft)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          event.currentTarget.blur()
        } else if (event.key === 'Escape') {
          event.preventDefault()
          setDraft(value)
        }
      }}
    />
  )
}

export function FieldLabel({ children }: { children: ReactNode }) {
  return <div className="mb-1.5 text-ui-sm text-qn-muted">{children}</div>
}

export function InfoBlock({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <div className="rounded-lg bg-qn-inset px-3 py-2.5 text-ui-sm leading-5 text-qn-muted">
      {title && <div className="mb-1 text-ui text-qn-text">{title}</div>}
      {children}
    </div>
  )
}
