import { getLocale, t } from '@qn/codex-client'
import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { create } from 'zustand'
import { orderUpdateSources, type AppUpdate, type UpdateProgress, type UpdateSource } from '../../../../../../../packages/protocol/src/appUpdates'
import { ErrorNote, Modal } from '../../components/ui'

const useUpdateDialog = create<{ manual: number }>(() => ({ manual: 0 }))

export function checkForAppUpdates() {
  useUpdateDialog.setState(({ manual }) => ({ manual: manual + 1 }))
}

type Phase = 'checking' | 'downloading' | 'installing'

export function AppUpdateDialog({ ready }: { ready: boolean }) {
  const manual = useUpdateDialog((state) => state.manual)
  const [open, setOpen] = useState(false)
  const [update, setUpdate] = useState<AppUpdate | null>(null)
  const [downloaded, setDownloaded] = useState<string>()
  const [phase, setPhase] = useState<Phase>()
  const downloading = useRef(false)
  const [progress, setProgress] = useState<UpdateProgress>()
  const [error, setError] = useState<string>()
  const [locale, setLocale] = useState(getLocale)

  useEffect(() => {
    const bridge = window.qn?.updates
    if (!ready || !bridge) return
    let active = true
    if (manual) {
      setOpen(true)
      if (downloading.current) return
      setError(undefined)
      setUpdate(null)
      setPhase('checking')
    }
    void bridge.check(Boolean(manual)).then((latest) => {
      if (!active) return
      setUpdate(latest)
      if (latest) setOpen(true)
    }).catch(() => {
      if (active && manual) setError(t('检查更新失败，请稍后重试。'))
    }).finally(() => {
      if (active && manual) setPhase(undefined)
    })
    return () => { active = false }
  }, [manual, ready])

  const download = async (source: UpdateSource) => {
    if (!update || phase) return
    downloading.current = true
    setProgress(undefined)
    setError(undefined)
    setPhase('downloading')
    try {
      if (!(await window.qn?.updates?.download(update.version, source, setProgress))) throw new Error()
      setDownloaded(update.version)
    } catch {
      setError(t('下载或校验更新失败，请重试。'))
    } finally {
      downloading.current = false
      setPhase(undefined)
    }
  }

  const install = async () => {
    if (!update || phase) return
    setError(undefined)
    setPhase('installing')
    try {
      if (!(await window.qn?.updates?.install(update.version))) throw new Error()
    } catch {
      setError(t('无法启动安装程序，请重试。'))
      setDownloaded(undefined)
      setPhase(undefined)
    }
  }

  if (!open) return null
  const installing = phase === 'installing'
  const installerReady = update && downloaded === update.version
  const notes = update?.notes[locale] ?? update?.notes[locale === 'zh' ? 'en' : 'zh']
  const percent = progress?.total ? Math.floor(progress.received * 100 / progress.total) : undefined

  return (
    <Modal
      title={update ? t('QingCode Next {version} 可更新', { version: update.version }) : t('软件更新')}
      onClose={installing ? undefined : () => setOpen(false)}
      footer={(update || error) && (
        <div className="space-y-2">
          <ErrorNote message={error ?? null} />
          {phase === 'downloading' && <div role="status">
            <p>{percent === undefined ? t('正在下载并验证更新…') : t('下载进度 {percent}%', { percent })}</p>
            <progress className="w-full accent-qn-accent" max={100} value={percent} aria-label={t('下载进度')} />
          </div>}
          {phase === 'installing' && <p role="status">{t('正在启动安装程序…')}</p>}
          {update && <div className="flex flex-wrap justify-end gap-2">
            {!installing && <button type="button" className="qn-button-subtle" onClick={() => setOpen(false)}>
              {phase === 'downloading' ? t('后台下载') : t('稍后')}
            </button>}
            {installerReady ? (
              <button type="button" className="qn-button" disabled={Boolean(phase)} onClick={() => void install()}>
                {t('安装并重启')}
              </button>
            ) : orderUpdateSources(update.assets, getLocale()).map(({ source }) => (
              <button key={source} type="button" className="qn-button" disabled={Boolean(phase)} onClick={() => void download(source)}>
                {t('从 {source} 下载', { source })}
              </button>
            ))}
          </div>}
        </div>
      )}
    >
      {update && (
        <div className="space-y-3">
          {update.notes.zh && update.notes.en && (
            <div className="flex gap-2">
              {/* i18n-ignore: 语言名称用本语言显示。 */}
              <button type="button" className="qn-button-subtle aria-pressed:bg-qn-hover" aria-pressed={locale === 'zh'} onClick={() => setLocale('zh')}>中文</button>
              <button type="button" className="qn-button-subtle aria-pressed:bg-qn-hover" aria-pressed={locale === 'en'} onClick={() => setLocale('en')}>English</button>
            </div>
          )}
          <div className="qn-markdown break-words text-qn-text">
            {notes ? <ReactMarkdown skipHtml disallowedElements={['a', 'img']} unwrapDisallowed>{notes}</ReactMarkdown>
              : t('此版本未提供升级说明。')}
          </div>
        </div>
      )}
      {phase === 'checking' && <p role="status">{t('正在检查更新…')}</p>}
      {!update && !phase && !error && <p>{t('当前已是最新版本。')}</p>}
    </Modal>
  )
}
