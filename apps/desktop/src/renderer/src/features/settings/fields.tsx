import { useEffect, useId, useState, type ReactNode } from 'react'
import { Slider as RadixSlider, Switch as RadixSwitch } from 'radix-ui'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { Target } from '../../../../shared/backendApi'
import { Collapse } from '../../components/Collapse'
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
    <div className="qn-setting-row flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <div className="min-w-0 flex-1">
        <div className="text-ui-md font-medium text-qn-text">{title}</div>
        {description && <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{description}</p>}
      </div>
      {/* 控件统一靠右，宽度不足一列的分段、开关和按钮也与下拉框右缘对齐。 */}
      <div className={cn('flex w-full shrink-0 items-center sm:w-[17rem] sm:justify-end', controlClassName)}>{children}</div>
    </div>
  )
}

/** 分区内的小组：标题加若干设置行。 */
export function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-6 first:mt-0">
      <h3 className="mb-1 text-ui-lg font-semibold">{title}</h3>
      {children}
    </section>
  )
}

/** 默认收起的小组或设置行，summary 说明当前值。forceOpen 供搜索时直接显示命中的设置。 */
export function SettingsDisclosure({ title, description, summary, forceOpen = false, heading = false, children }: {
  title: string
  /** 展开后显示的说明。 */
  description?: string
  summary: string
  forceOpen?: boolean
  /** 作为小组标题，与 SettingsGroup 同级。 */
  heading?: boolean
  children: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const open = forceOpen || expanded
  const Title = heading ? 'h3' : 'div'
  return (
    <section className={heading ? 'mt-6 first:mt-0' : 'qn-setting-row py-3'}>
      <div className="flex items-center justify-between gap-6">
        <div className="min-w-0 flex-1">
          <Title className={cn('text-qn-text', heading ? 'text-ui-lg font-semibold' : 'text-ui-md font-medium')}>{title}</Title>
          <p className="mt-1 text-ui-sm leading-5 text-qn-muted">{open && description ? description : summary}</p>
        </div>
        {!forceOpen && (
          <button type="button" className="qn-button-subtle flex shrink-0 items-center gap-1.5" aria-expanded={open} aria-controls={id}
            aria-label={`${open ? t('收起') : t('展开')} · ${title}`} onClick={() => setExpanded(!expanded)}>
            {open ? t('收起') : t('展开')}
            {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          </button>
        )}
      </div>
      <Collapse id={id} open={open}>
        <div className={heading ? 'mt-1' : 'mt-3'}>{children}</div>
      </Collapse>
    </section>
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
  id,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  disabled?: boolean
  id?: string
}) {
  return (
    <RadixSwitch.Root
      id={id}
      checked={checked}
      disabled={disabled}
      aria-label={label}
      onCheckedChange={onChange}
      className="qn-settings-switch inline-flex h-5 w-9 shrink-0 items-center rounded-full"
    >
      <RadixSwitch.Thumb className="block size-3.5 rounded-full data-[state=checked]:translate-x-4 motion-safe:transition-transform" />
    </RadixSwitch.Root>
  )
}

/** 百分比滑块：拖动时只通知 onPreview，松开或按键后才用 onChange 提交，避免每一步都写设置。 */
export function PercentSlider({ value, max, step, label, onPreview, onChange }: {
  value: number
  max: number
  step: number
  label: string
  onPreview: (value: number) => void
  onChange: (value: number) => void
}) {
  const [draft, setDraft] = useState<number | null>(null)
  const shown = draft ?? value
  return (
    <div className="flex w-full items-center gap-3">
      <RadixSlider.Root
        className="qn-settings-slider relative flex h-7 min-w-0 flex-1 touch-none items-center"
        value={[shown]}
        min={0}
        max={max}
        step={step}
        onValueChange={([next = value]) => {
          setDraft(next)
          onPreview(next)
        }}
        onValueCommit={([next = value]) => {
          setDraft(null)
          onChange(next)
        }}
      >
        <RadixSlider.Track className="qn-settings-slider-track relative h-1 flex-1 rounded-full">
          <RadixSlider.Range className="absolute h-full rounded-full bg-qn-accent" />
        </RadixSlider.Track>
        <RadixSlider.Thumb className="qn-settings-slider-thumb block size-4 rounded-full outline-none" aria-label={label} aria-valuetext={`${shown}%`} />
      </RadixSlider.Root>
      <span className="w-9 shrink-0 text-right text-ui-sm text-qn-muted tabular-nums" aria-hidden>{shown}%</span>
    </div>
  )
}

/** 没有单独标题的启停项：文字在左、开关靠右，点文字也能切换。多项选择仍用 Checkbox。 */
export function SwitchField({
  label,
  badge,
  action,
  ...props
}: {
  label: string
  checked: boolean
  onChange: (value: boolean) => void
  disabled?: boolean
  /** 紧跟文字的状态徽标。 */
  badge?: ReactNode
  /** 排在开关左侧的相关操作。 */
  action?: ReactNode
}) {
  const id = useId()
  return (
    <div className="flex min-h-7 items-center gap-3">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <label htmlFor={id} className={cn('text-ui', props.disabled ? 'text-qn-muted' : 'text-qn-text')}>{label}</label>
        {badge}
      </div>
      {action}
      <Switch id={id} label={label} {...props} />
    </div>
  )
}

/** Agent、插件和用量分区共用的目标机选择：默认跟随当前目标，选项带连接状态点。 */
export function useSettingsTarget(initialTargetId?: string): { targets: Target[]; target: Target | undefined; select: (id: string) => void } {
  const targets = useTargets((state) => state.targets)
  const selected = useTargets((state) => state.selectedId)
  const [selection, setSelection] = useState(initialTargetId ?? selected)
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
