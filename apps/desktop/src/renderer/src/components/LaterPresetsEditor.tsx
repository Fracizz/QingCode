import {
  DEFAULT_LATER_PRESETS, isDefaultLaterPresets, LATER_DAYS, laterDayLabel, laterPresetId, laterPresetLabel,
  MAX_LATER_MINUTES, MAX_LATER_PRESETS, resolveLaterPreset, sanitizeLaterPresets, t, type LaterDay, type LaterPreset,
} from '@qn/codex-client'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { useRef, useState } from 'react'
import { hours, minutes as minuteValues, TimeOptions } from './TimeOptions'

const units = [
  { minutes: 1, label: t('分钟后') },
  { minutes: 60, label: t('小时后') },
  { minutes: 1440, label: t('天后') },
]

/** 编辑「稍后处理」的时间选项，桌面设置和手机弹层共用。每次保存提交整份列表。 */
export function LaterPresetsEditor({ presets, onChange }: {
  presets: readonly LaterPreset[]
  onChange: (presets: LaterPreset[]) => void
}) {
  // null 为未编辑，'' 为新增，其余为正在修改的选项。
  const [editing, setEditing] = useState<string | null>(null)
  const add = useRef<HTMLButtonElement>(null)
  const current = presets.find((preset) => laterPresetId(preset) === editing)
  const save = (next: readonly LaterPreset[]) => onChange(sanitizeLaterPresets(next) ?? [])
  const close = () => {
    setEditing(null)
    // 表单卸载后焦点会丢失，回到「添加」。
    requestAnimationFrame(() => add.current?.focus())
  }

  if (editing !== null) {
    return <div className="qn-later-presets">
      <LaterPresetForm key={editing} initial={current}
        used={presets.filter((preset) => preset !== current).map(laterPresetId)}
        onCancel={close}
        onSave={(next) => {
          save(current ? presets.map((preset) => preset === current ? next : preset) : [...presets, next])
          close()
        }} />
    </div>
  }

  return <div className="qn-later-presets flex flex-col gap-2">
    {presets.length > 0
      ? <ul className="divide-y divide-qn-border rounded-lg bg-qn-inset px-2">
        {presets.map((preset) => {
          const name = laterPresetLabel(preset)
          return <li key={laterPresetId(preset)} className="flex items-center gap-2 py-1.5 pl-2">
            <span className="min-w-0 flex-1 truncate tabular-nums">{name}</span>
            {resolveLaterPreset(preset) === undefined && <span className="shrink-0 text-qn-muted">{t('今天已过')}</span>}
            <button type="button" className="qn-button-subtle qn-button-quiet qn-button-sm shrink-0" aria-label={t('编辑时间选项 {name}', { name })}
              onClick={() => setEditing(laterPresetId(preset))}><Pencil size={14} aria-hidden /></button>
            <button type="button" className="qn-button-subtle qn-button-quiet qn-button-sm shrink-0" aria-label={t('删除时间选项 {name}', { name })}
              onClick={() => {
                save(presets.filter((item) => item !== preset))
                add.current?.focus()
              }}><Trash2 size={14} aria-hidden /></button>
          </li>
        })}
      </ul>
      : <p className="text-qn-muted">{t('没有时间选项，菜单中只能自定义时间。')}</p>}
    <div className="flex flex-wrap items-center gap-2">
      {/* 达到上限时不用 disabled，避免删除后要先失去焦点再恢复。 */}
      <button ref={add} type="button" className="qn-button-subtle flex items-center gap-1.5" aria-disabled={presets.length >= MAX_LATER_PRESETS}
        onClick={() => { if (presets.length < MAX_LATER_PRESETS) setEditing('') }}>
        <Plus size={14} aria-hidden />{t('添加时间选项')}
      </button>
      {!isDefaultLaterPresets(presets) && <button type="button" className="qn-button-subtle qn-button-quiet"
        onClick={() => {
          save(DEFAULT_LATER_PRESETS)
          add.current?.focus()
        }}>{t('恢复默认选项')}</button>}
      {presets.length >= MAX_LATER_PRESETS && <span className="text-qn-muted">{t('最多 {count} 个选项', { count: MAX_LATER_PRESETS })}</span>}
    </div>
  </div>
}

function LaterPresetForm({ initial, used, onSave, onCancel }: {
  initial?: LaterPreset
  used: readonly string[]
  onSave: (preset: LaterPreset) => void
  onCancel: () => void
}) {
  const [kind, setKind] = useState<LaterPreset['kind']>(initial?.kind ?? 'after')
  const duration = initial?.kind === 'after' ? initial.minutes : 30
  const [unit, setUnit] = useState(() => [...units].reverse().find((item) => duration % item.minutes === 0)!.minutes)
  const [amount, setAmount] = useState(String(duration / unit))
  const [day, setDay] = useState<LaterDay>(initial?.kind === 'at' ? initial.day : 'tomorrow')
  const [time, setTime] = useState(initial?.kind === 'at' ? initial.time : '09:00')
  const [hour = '', minute = ''] = time.split(':')
  const max = MAX_LATER_MINUTES / unit
  const count = /^\d+$/.test(amount.trim()) ? Number(amount) : 0
  const valid = kind === 'at' || (count >= 1 && count <= max)
  const preset: LaterPreset = kind === 'after' ? { kind, minutes: count * unit } : { kind, day, time }
  const duplicate = valid && used.includes(laterPresetId(preset))

  return <form className="flex flex-col gap-3" aria-label={initial ? t('编辑时间选项') : t('添加时间选项')}
    onSubmit={(event) => {
      event.preventDefault()
      if (valid && !duplicate) onSave(preset)
    }}
    onKeyDown={(event) => {
      // 只退出表单，不关闭外层设置页或弹层。
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }}>
    <div role="group" aria-label={t('时间类型')} className="grid max-w-60 grid-cols-2 gap-1">
      {([['after', t('一段时间后')], ['at', t('固定时刻')]] as const).map(([value, label]) =>
        <button key={value} type="button" autoFocus={value === kind} aria-pressed={kind === value} className="qn-picker-cell"
          onClick={() => setKind(value)}>{label}</button>)}
    </div>
    {kind === 'after'
      ? <div className="flex items-center gap-2">
        <input className="qn-input w-20" inputMode="numeric" aria-label={t('时长')} aria-invalid={!valid} value={amount}
          onChange={(event) => setAmount(event.target.value)} />
        <div role="group" aria-label={t('时长单位')} className="grid w-48 grid-cols-3 gap-1">
          {units.map((item) => <button key={item.minutes} type="button" aria-pressed={unit === item.minutes} className="qn-picker-cell"
            onClick={() => setUnit(item.minutes)}>{item.label}</button>)}
        </div>
      </div>
      : <>
        <div role="group" aria-label={t('选择日期')} className="grid max-w-96 grid-cols-5 gap-1">
          {LATER_DAYS.map((item) => <button key={item} type="button" className="qn-picker-cell" aria-pressed={day === item}
            onClick={() => setDay(item)}>{laterDayLabel(item, true)}</button>)}
        </div>
        <div className="flex h-44 w-full max-w-60 gap-1">
          <TimeOptions label={t('小时')} values={hours} value={hour} onChange={(next) => setTime(`${next}:${minute}`)} />
          <TimeOptions label={t('分钟')} values={minuteValues} value={minute} onChange={(next) => setTime(`${hour}:${next}`)} />
        </div>
      </>}
    <p role="status" className="text-qn-muted">
      {!valid ? t('请输入 1 到 {max} 的整数', { max }) : duplicate ? t('已有相同的时间选项') : t('菜单中显示为「{name}」', { name: laterPresetLabel(preset) })}
    </p>
    <div className="flex gap-2">
      <button type="submit" className="qn-button qn-button-primary" disabled={!valid || duplicate}>{t('保存')}</button>
      <button type="button" className="qn-button-subtle" onClick={onCancel}>{t('取消')}</button>
    </div>
  </form>
}
