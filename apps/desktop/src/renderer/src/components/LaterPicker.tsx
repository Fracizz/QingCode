import { laterOptions, localLaterTime, resolveLaterPreset, t, type LaterPreset } from '@qn/codex-client'
import { useState } from 'react'
import { DateTimePicker, localDateTime } from './DateTimePicker'

const nextHour = () => new Date().setMinutes(60, 0, 0)

export function LaterPicker({ at, presets, onSave }: {
  at?: number
  /** 设置中的时间选项，缺省用默认选项。 */
  presets?: readonly LaterPreset[]
  onSave: (time: number | null) => Promise<void>
}) {
  const [value, setValue] = useState(() => localDateTime(at && at > Date.now() ? at : nextHour()))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const custom = localLaterTime(value)
  const save = async (time: number | null) => {
    if (busy) return
    setBusy(true)
    try { await onSave(time) } catch { setError(true) } finally { setBusy(false) }
  }
  const button = 'qn-button-subtle qn-button-lg text-left'
  return <div className="qn-later-picker flex flex-col gap-1">
    {at && <button type="button" className={button} disabled={busy} onClick={() => void save(null)}>
      {t('取消稍后处理')} · {new Date(at).toLocaleString()}
    </button>}
    {laterOptions(Date.now(), presets).map((option) => <button key={option.label} type="button"
      className={`${button} flex items-center justify-between gap-3`} disabled={busy}
      // 「一段时间后」从点下时算起，弹窗停留的时间不计入。
      onClick={() => void save(option.preset.kind === 'after' ? resolveLaterPreset(option.preset) ?? option.at : option.at)}>
      <span>{option.label}</span>
      {option.hint && <span className="shrink-0 text-qn-muted tabular-nums">{option.hint}</span>}
    </button>)}
    <div className="mt-2 flex flex-col gap-2">
      <div className="flex flex-wrap justify-between gap-x-2">
        <span className="text-qn-muted">{t('自定义本地时间')}</span>
        <span className="tabular-nums">{value}</span>
      </div>
      <DateTimePicker value={value} disabled={busy} onChange={setValue} />
      <button type="button" className="qn-button" disabled={busy || !custom}
        onClick={() => { if (custom) void save(custom) }}>{t('确定')}</button>
    </div>
    {!custom && <p className="text-qn-muted">{t('请选择未来的时间')}</p>}
    {error && <p role="alert" className="text-qn-muted">{t('保存失败，请检查连接和待处理事项')}</p>}
  </div>
}
