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

type Phase = 'checking' | 'downloading' | 'installing'
type StagedUpdate = { id: string; version: string }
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
  const [staged, setStaged] = useState<StagedUpdate>()
  const [phase, setPhase] = useState<Phase>()
  const activeOperation = useRef(false)
  const [progress, setProgress] = useState<UpdateProgress>()
  const [error, setError] = useState<string>()
  const [locale, setLocale] = useState(getLocale)

  useEffect(() => {
    if (getWindowNativePort()) void (startupCheck ??= checkAtStartup()).catch(() => undefined)
  }, [])

  useEffect(() => {
    if (!ready || !getWindowNativePort()) return
    let active = true
    if (manual) {
      setOpen(true)
      if (activeOperation.current) return
      setPhase('checking')
      setError(undefined)
      setUpdate(null)
    }
    const request = manual ? checkUpdates() : (startupCheck ??= checkAtStartup())
    void request.then((latest) => {
      if (!active) return
      setUpdate(latest)
      if (latest && !manual) setOpen(true)
    }).catch(() => {
      if (active && manual) setError(t('检查更新失败，请稍后重试。'))
    }).finally(() => {
      if (active && manual) setPhase(undefined)
    })
    return () => { active = false }
  }, [manual, ready])

  useEffect(() => {
    if (phase !== 'downloading') return
    let active = true
    const poll = () => {
      void callDevice<UpdateProgress>('updates.progress', {}, 1_000)
        .then((value) => { if (active) setProgress(value) }).catch(() => undefined)
    }
    const timer = window.setInterval(poll, 350)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [phase])

  const download = async ({ url, size, sha256 }: UpdateAsset) => {
    if (!update || activeOperation.current) return
    activeOperation.current = true
    setPhase('downloading')
    setProgress(undefined)
    setError(undefined)
    try {
      const { id } = await callDevice<{ id?: string }>(
        'updates.releaseDownload', { version: update.version, url, size, sha256 }, 300_000,
      )
      if (!id) throw new Error(t('当前已是最新版本。'))
      setStaged({ version: update.version, id })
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
      if (err instanceof NativeRequestError && err.code === 'update_expired') setStaged(undefined)
      setError(friendlyError(err, t('无法安装所选 APK')))
    } finally {
      activeOperation.current = false
      setPhase(undefined)
    }
  }

  if (!open) return null
  const notes = update?.notes[locale] ?? update?.notes[locale === 'zh' ? 'en' : 'zh']
  const percent = progress?.total ? Math.floor(progress.received * 100 / progress.total) : undefined

  return (
    <Dialog title={update ? t('QingCode Next {version} 可更新', { version: update.version }) : t('软件更新')}
      className="qn-app-update" onClose={() => setOpen(false)}>
      <div className="qn-app-update-body qn-scroll space-y-3">
        {update && <>
          {update.notes.zh && update.notes.en && (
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
        {!update && !phase && !error && <p>{t('当前已是最新版本。')}</p>}
      </div>
      {(update || error) && (
        <div className="shrink-0 space-y-2 border-t border-qn-border pt-3">
          {error && <Note tone="error" message={error} />}
          {phase === 'downloading' && <div role="status">
            <p>{percent === undefined ? t('正在下载并验证更新…') : t('下载进度 {percent}%', { percent })}</p>
            <progress className="w-full accent-qn-accent" max={100} value={percent} aria-label={t('下载进度')} />
          </div>}
          <div className="flex flex-wrap justify-end gap-2">
            {phase === 'downloading' && <Button variant="ghost" onClick={() => setOpen(false)}>{t('后台下载')}</Button>}
            {update && (staged?.version === update.version ? (
              <Button variant="primary" disabled={Boolean(phase)} onClick={() => void install()}>
                {phase === 'installing' ? t('正在检查安装包…') : t('安装 {version}', { version: update.version })}
              </Button>
            ) : orderUpdateSources(update.assets, getLocale()).map((asset) => (
              <Button key={asset.source} variant="primary" disabled={Boolean(phase)} onClick={() => void download(asset)}>
                {t('从 {source} 下载', { source: asset.source })}
              </Button>
            )))}
          </div>
        </div>
      )}
    </Dialog>
  )
}
