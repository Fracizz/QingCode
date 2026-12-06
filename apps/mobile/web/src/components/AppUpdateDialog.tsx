import { getLocale, t } from '@qn/codex-client'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import {
  findAppUpdate, orderUpdateSources, type AppUpdate, type UpdateAsset, type UpdateProgress,
} from '../../../../../packages/protocol/src/appUpdates'
import { callDevice } from '../client'
import { getWindowNativePort, NativeRequestError } from '../native'
import { friendlyError } from '../state'
import { toast } from '../toast'
import { Button, Dialog, Note } from './ui'

type Phase = 'checking' | 'starting' | 'installing'
type DownloadStatus = UpdateProgress & { version: string } & (
  { state: 'running' | 'current' } | { state: 'ready'; id: string } | { state: 'failed'; error: string }
)
const ReleaseNotes = lazy(() => import('react-markdown'))
const useUpdateDialog = create<{ manual: number }>(() => ({ manual: 0 }))
let startupCheck: Promise<AppUpdate | null> | undefined

export function checkForAppUpdates() {
  useUpdateDialog.setState(({ manual }) => ({ manual: manual + 1 }))
}

async function checkUpdates() {
  const { versionName } = await callDevice<{ versionName: string }>('updates.status')
  return findAppUpdate(versionName, 'android', async (url) =>
    JSON.parse(await callDevice<string>('updates.releaseMetadata', { url }, 15_000)),
  )
}

function checkAtStartup() {
  // 同一个 WebView 切换语言会重载页面，冷启动时才会创建新的浏览上下文。
  try {
    const key = 'qn.updateStartupChecked'
    if (sessionStorage.getItem(key)) return Promise.resolve(null)
    sessionStorage.setItem(key, '1')
  } catch {
    // 存储不可用时仍检查发布源。
  }
  return checkUpdates()
}

export function AppUpdateDialog({ ready }: { ready: boolean }) {
  const manual = useUpdateDialog((state) => state.manual)
  const [open, setOpen] = useState(false)
  const [update, setUpdate] = useState<AppUpdate | null>(null)
  const [downloadStatus, setDownloadStatus] = useState<DownloadStatus | null>(null)
  const [phase, setPhase] = useState<Phase>()
  const activeOperation = useRef(false)
  const lastDownloadState = useRef<DownloadStatus['state'] | undefined>(undefined)
  const [error, setError] = useState<string>()
  const [locale, setLocale] = useState(getLocale)
  const downloading = phase === 'starting' || downloadStatus?.state === 'running'
  const staged = downloadStatus?.state === 'ready' ? downloadStatus : null

  useEffect(() => {
    if (getWindowNativePort()) void (startupCheck ??= checkAtStartup()).catch(() => undefined)
  }, [])

  useEffect(() => {
    if (!ready || !getWindowNativePort()) return
    let active = true
    if (manual) {
      setOpen(true)
      if (activeOperation.current) return
      setError(undefined)
    }
    const request = manual
      ? callDevice<DownloadStatus | null>('updates.progress', {}, 2_000).catch(() => undefined).then((status) => {
        if (!active) return
        if (status !== undefined) setDownloadStatus(status)
        const existing = status === undefined ? downloadStatus : status
        // 已下载的 APK 可以在弱网下直接安装，无须等待发布源响应。
        if (existing?.state === 'running' || existing?.state === 'ready') return
        setPhase('checking')
        return checkUpdates()
      })
      : (startupCheck ??= checkAtStartup())
    void request.then((latest) => {
      if (!active || latest === undefined) return
      setUpdate(latest)
      if (latest && !manual) setOpen(true)
    }).catch(() => {
      if (active && manual) setError(t('检查更新失败，请稍后重试。'))
    }).finally(() => {
      if (active && manual) setPhase((current) => current === 'checking' ? undefined : current)
    })
    return () => { active = false }
  }, [manual, ready])

  useEffect(() => {
    if (!ready || !getWindowNativePort()) return
    let active = true
    let pending = false
    const poll = () => {
      if (pending || activeOperation.current) return
      pending = true
      void callDevice<DownloadStatus | null>('updates.progress', {}, 2_000)
        .then((value) => {
          if (active && !activeOperation.current) setDownloadStatus(value)
        }).catch(() => undefined).finally(() => { pending = false })
    }
    poll()
    const timer = downloading ? window.setInterval(poll, 500) : undefined
    window.addEventListener('qn-resume', poll)
    return () => {
      active = false
      window.clearInterval(timer)
      window.removeEventListener('qn-resume', poll)
    }
  }, [ready, downloading])

  useEffect(() => {
    if (!open && lastDownloadState.current === 'running' && staged) {
      toast(t('更新 {version} 已下载，可在「关于与更新」中安装。', { version: staged.version }))
    }
    if (!open && lastDownloadState.current === 'running' && downloadStatus?.state === 'failed') {
      toast(friendlyError({ message: downloadStatus.error }, t('下载或校验更新失败，请重试。')), { tone: 'error' })
    }
    lastDownloadState.current = downloadStatus?.state
  }, [downloadStatus, open, staged])

  const download = async ({ url, size, sha256 }: UpdateAsset) => {
    if (!update || downloading || activeOperation.current) return
    activeOperation.current = true
    setPhase('starting')
    setDownloadStatus(null)
    setError(undefined)
    try {
      const status = await callDevice<DownloadStatus>(
        'updates.releaseDownload', { version: update.version, url, size, sha256 },
      )
      setDownloadStatus(status)
    } catch (err) {
      setError(friendlyError(err, t('下载或校验更新失败，请重试。')))
    } finally {
      activeOperation.current = false
      setPhase(undefined)
    }
  }

  const install = async () => {
    if (!staged || activeOperation.current) return
    activeOperation.current = true
    setPhase('installing')
    setError(undefined)
    try {
      const result = await callDevice<{ started: boolean }>('updates.install', { id: staged.id }, 300_000)
      if (result.started) toast(t('在 Android 系统界面中确认安装。'))
    } catch (err) {
      if (err instanceof NativeRequestError && err.code === 'update_expired') setDownloadStatus(null)
      setError(friendlyError(err, t('无法安装所选 APK')))
    } finally {
      activeOperation.current = false
      setPhase(undefined)
    }
  }

  if (!open) return null
  const offer = downloadStatus?.state === 'current' && update?.version === downloadStatus.version ? null : update
  const version = staged?.version ?? (downloading ? downloadStatus?.version : undefined) ?? offer?.version
  const notes = offer?.notes[locale] ?? offer?.notes[locale === 'zh' ? 'en' : 'zh']
  const percent = downloadStatus?.total ? Math.floor(downloadStatus.received * 100 / downloadStatus.total) : undefined
  const downloadError = downloadStatus?.state === 'failed' ? downloadStatus.error : undefined
  const message = error ?? (downloadError ? friendlyError({ message: downloadError }, t('下载或校验更新失败，请重试。')) : undefined)

  return (
    <Dialog title={version ? t('QingCode Next {version} 可更新', { version }) : t('软件更新')}
      className="qn-app-update" onClose={() => setOpen(false)}>
      <div className="qn-app-update-body qn-scroll space-y-3">
        {offer && offer.version === version && <>
          {offer.notes.zh && offer.notes.en && (
            <div className="flex gap-2">
              {/* i18n-ignore: 语言名称用本语言显示。 */}
              <Button variant={locale === 'zh' ? 'primary' : 'ghost'} aria-pressed={locale === 'zh'} onClick={() => setLocale('zh')}>中文</Button>
              <Button variant={locale === 'en' ? 'primary' : 'ghost'} aria-pressed={locale === 'en'} onClick={() => setLocale('en')}>English</Button>
            </div>
          )}
          <div className="qn-markdown break-words text-qn-text">
            {notes ? <Suspense fallback={null}><ReleaseNotes skipHtml disallowedElements={['a', 'img']} unwrapDisallowed>{notes}</ReleaseNotes></Suspense>
              : t('此版本未提供升级说明。')}
          </div>
        </>}
        {phase === 'checking' && <p role="status">{t('正在检查更新…')}</p>}
        {!version && !phase && !message && <p>{t('当前已是最新版本。')}</p>}
      </div>
      {(version || message) && (
        <div className="shrink-0 space-y-2 border-t border-qn-border pt-3">
          {message && <Note tone="error" message={message} />}
          {downloading && <div role="status">
            <p>{percent === undefined ? t('正在下载并验证更新…') : t('下载进度 {percent}%', { percent })}</p>
            <progress className="w-full accent-qn-accent" max={100} value={percent} aria-label={t('下载进度')} />
          </div>}
          <div className="flex flex-wrap justify-end gap-2">
            {downloading && <Button variant="ghost" onClick={() => setOpen(false)}>{t('后台下载')}</Button>}
            {staged ? (
              <Button variant="primary" disabled={Boolean(phase)} onClick={() => void install()}>
                {phase === 'installing' ? t('正在检查安装包…') : t('安装 {version}', { version: staged.version })}
              </Button>
            ) : offer && orderUpdateSources(offer.assets, getLocale()).map((asset) => (
              <Button key={asset.source} variant="primary" disabled={Boolean(phase) || downloading} onClick={() => void download(asset)}>
                {t('从 {source} 下载', { source: asset.source })}
              </Button>
            ))}
          </div>
        </div>
      )}
    </Dialog>
  )
}
