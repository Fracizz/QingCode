import { useEffect, useState, type ReactNode } from 'react'
import { Switch as RadixSwitch } from 'radix-ui'
import { t } from '@qn/codex-client'
import type { Target } from '../../../../shared/backendApi'
import { Select } from '../../components/primitives'
import { StatusDot } from '../../components/StatusDot'
import { targetDisplayName } from '../../components/targetName'
import { cn } from '../../lib/cn'
import { targetDotClass } from '../../lib/targetStatus'
import { useTargets } from '../../store/targets'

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

/** 行标题已说明开关含义，开关本身不再重复文字，读屏用 aria-label 取行标题。 */
export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  disabled?: boolean
}) {
  return (
    <RadixSwitch.Root
      checked={checked}
      disabled={disabled}
      aria-label={label}
      onCheckedChange={onChange}
      className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-qn-outline bg-qn-field outline-none transition-colors focus-visible:ring-1 focus-visible:ring-qn-outline-hover disabled:opacity-55 data-[state=checked]:border-qn-outline-hover data-[state=checked]:bg-qn-accent"
    >
      <RadixSwitch.Thumb className="block h-3.5 w-3.5 translate-x-0.5 rounded-full bg-qn-muted transition-transform data-[state=checked]:translate-x-[1.125rem] data-[state=checked]:bg-white" />
    </RadixSwitch.Root>
  )
}

/** Agent、插件和用量分区共用的目标机选择：默认跟随当前目标，选项带连接状态点。 */
export function useSettingsTarget(): { targets: Target[]; target: Target | undefined; select: (id: string) => void } {
  const targets = useTargets((state) => state.targets)
  const selected = useTargets((state) => state.selectedId)
  const [selection, setSelection] = useState(selected)
  const target = targets.find((item) => item.id === selection) ?? targets.find((item) => item.id === selected) ?? targets[0]
  return { targets, target, select: setSelection }
}

export function TargetPicker({
  targets,
  value,
  onChange,
  children,
}: {
  targets: Target[]
  value: string | undefined
  onChange: (id: string) => void
  /** 与目标相关的操作按钮，排在选择框右侧。 */
  children?: ReactNode
}) {
  const states = useTargets((state) => state.states)
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-ui-sm text-qn-muted">{t('目标机')}</span>
      <Select
        aria-label={t('目标机')}
        className="w-72 max-w-full"
        value={value ?? ''}
        onValueChange={onChange}
        options={targets.map((item) => ({
          value: item.id,
          label: targetDisplayName(item),
          icon: <StatusDot className={targetDotClass[states[item.id]?.state ?? 'idle']} />,
        }))}
      />
      {children}
    </div>
  )
}
