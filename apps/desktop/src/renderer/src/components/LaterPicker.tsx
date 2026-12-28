import { laterOptions, localLaterTime, t } from '@qn/codex-client'
import { useState } from 'react'

export function LaterPicker({ at, onSave }: { at?: number; onSave: (time: number | null) => Promise<void> }) {
  const [value, setValue] = useState('')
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
    <form className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); if (custom) void save(custom) }}>
      <label className="min-w-0 flex-1 text-qn-muted">{t('自定义本地时间')}
        <input className="qn-input mt-1 w-full" placeholder="YYYY-MM-DD HH:mm" value={value} disabled={busy}
          onChange={(event) => setValue(event.target.value)} />
      </label>
      <button type="submit" className="qn-button" disabled={busy || !custom}>{t('确定')}</button>
    </form>
    {value && !custom && <p className="text-qn-muted">{t('请选择未来的时间')}</p>}
    {error && <p role="alert" className="text-qn-muted">{t('保存失败，请检查连接和待处理事项')}</p>}
  </div>
}
