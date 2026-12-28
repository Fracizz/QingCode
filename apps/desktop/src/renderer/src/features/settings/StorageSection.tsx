import { useEffect, useState } from 'react'
import { Archive, Download, FileText, HardDrive, RefreshCw } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { StoragePolicy, StorageSnapshot } from '../../../../shared/storage'
import { ErrorNote, Spinner } from '../../components/ui'
import { formatBytes } from '../../lib/attachments'
import { SettingRow } from './fields'

const fields = [
  { key: 'logDays', title: t('诊断日志保留天数'), min: 1, max: 180 },
  { key: 'downloadDays', title: t('下载与更新包保留天数'), min: 1, max: 30 },
  { key: 'limitMiB', title: t('下载缓存上限'), min: 64, max: 16384 },
] as const

export function StorageSection() {
  const [data, setData] = useState<StorageSnapshot>()
  const [draft, setDraft] = useState<StoragePolicy>()
  const [busy, setBusy] = useState(true)
  const [confirm, setConfirm] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const api = window.qn?.storage

  async function run(action: 'inspect' | 'save' | 'clean') {
    setBusy(true)
    setConfirm(false)
    setError('')
    setMessage('')
    try {
      if (!api) throw new Error()
      const result = action === 'save' && draft ? await api.save(draft)
        : action === 'clean' ? await api.clean() : await api.inspect()
      setData(result)
      if (action === 'save') setDraft(undefined)
      if (result.failed) setError(t('部分文件暂时无法清理，请稍后重试。'))
      if (action !== 'inspect') setMessage(action === 'save' && !result.freed
        ? t('已保存清理设置') : t('已释放 {size}', { size: formatBytes(result.freed) }))
    } catch {
      setError(t('无法完成存储操作，请检查目录权限和可用空间。'))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { void run('inspect') }, [])
  if (!data) return busy ? <Spinner /> : <ErrorNote message={error} onRetry={() => void run('inspect')} />
  const policy = draft ?? data.policy
  const valid = fields.every(({ key, min, max }) => Number.isInteger(policy[key]) && policy[key] >= min && policy[key] <= max)
  const dirty = fields.some(({ key }) => policy[key] !== data.policy[key])
  const groups = [
    { icon: FileText, label: t('诊断日志'), ...data.groups.logs },
    { icon: Download, label: t('下载与更新包'), ...data.groups.downloads },
    { icon: Archive, label: t('临时文件'), ...data.groups.scratch },
  ]
  const total = groups.reduce((sum, item) => sum + item.bytes, 0)
  const removable = groups.reduce((sum, item) => sum + item.removable, 0)
  return (
    <div className="space-y-4">
      <div className="rounded-xl bg-qn-inset p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <HardDrive size={18} className="text-qn-muted" aria-hidden />
            <span>{t('本机日志与缓存')}</span>
            <strong className="text-ui-lg tabular-nums">{formatBytes(total)}</strong>
          </div>
          <button type="button" className="qn-button-subtle flex items-center gap-1.5" disabled={busy}
            onClick={() => void run('inspect')}>
            <RefreshCw size={14} aria-hidden />{t('刷新')}
          </button>
        </div>
        <dl className="my-3 divide-y divide-qn-border">
          {groups.map(({ label, icon: Icon, bytes }) => (
            <div key={label} className="flex items-center justify-between gap-3 py-2.5">
              <dt className="flex items-center gap-2 text-qn-muted"><Icon size={14} aria-hidden />{label}</dt>
              <dd className="tabular-nums">{formatBytes(bytes)}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui-sm text-qn-muted">{t('可清理 {size}', { size: formatBytes(removable) })}</span>
          {confirm ? (
            <div className="flex gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirm(false)}>{t('取消')}</button>
              <button type="button" className="qn-button" onClick={() => void run('clean')}>{t('确认清理缓存')}</button>
            </div>
          ) : (
            <button type="button" className="qn-button-subtle" disabled={busy || !removable}
              onClick={() => setConfirm(true)}>{t('立即清理')}</button>
          )}
        </div>
        <p className="mt-2 text-ui-sm leading-5 text-qn-muted">{confirm
          ? t('将删除全部闲置下载包和归档日志，并回收过期临时文件。之后可能需要重新下载。')
          : t('保留正在使用的文件、对话、项目、离线预置包和导入报表。')}</p>
      </div>
      <div>
        <h3 className="font-medium">{t('自动清理')}</h3>
        <p className="mt-1 text-ui-sm leading-5 text-qn-muted">
          {t('启动时及每天检查。下载缓存超出上限时，先删除最旧的包。异常中断的临时文件保留 24 小时。')}
        </p>
        {fields.map(({ key, title, min, max }) => (
          <SettingRow key={key} title={title} controlClassName="sm:w-auto">
            <span className="mr-3 text-ui-sm text-qn-muted">{min} – {max}</span>
            <input className="qn-input w-24 text-right tabular-nums" inputMode="numeric" value={policy[key] || ''}
              aria-label={title} aria-invalid={policy[key] < min || policy[key] > max} disabled={busy}
              onChange={({ target }) => {
                if (/^\d{0,5}$/.test(target.value)) setDraft({ ...policy, [key]: Number(target.value) })
              }} />
            <span className="ml-2 w-8 text-ui-sm text-qn-muted">{key === 'limitMiB' ? 'MiB' : t('天')}</span>
          </SettingRow>
        ))}
        <p className="text-ui-sm leading-5 text-qn-muted">{t('运行日志合计最多 50 MiB。保存后立即按新上限清理。')}</p>
        <div className="mt-3 flex flex-wrap items-center justify-end gap-3">
          <span role="status" className="text-ui-sm text-qn-muted">{message}</span>
          <button type="button" className="qn-button" disabled={!dirty || !valid || busy}
            onClick={() => void run('save')}>{t('保存并应用')}</button>
        </div>
      </div>
      <ErrorNote message={error} />
    </div>
  )
}
