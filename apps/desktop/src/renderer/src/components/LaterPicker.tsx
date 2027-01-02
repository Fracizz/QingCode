import { laterOptions, localLaterTime, t } from '@qn/codex-client'
import { useState } from 'react'
import { DateTimePicker, localDateTime } from './DateTimePicker'

const nextHour = () => new Date().setMinutes(60, 0, 0)

export function LaterPicker({ at, onSave }: { at?: number; onSave: (time: number | null) => Promise<void> }) {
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
    {laterOptions().map((option) => <button key={option.label} type="button" className={button} disabled={busy}
      onClick={() => void save(option.at)}>{option.label}</button>)}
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
