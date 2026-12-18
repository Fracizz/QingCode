import { getLocale, readUpdateChecks, scheduleUpdateChecks, t, type UpdateTrigger } from '@qn/codex-client'
import { Check, Download, RotateCw } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { orderUpdateSources, type AppUpdate, type UpdateSource } from '../../../../../../../packages/protocol/src/appUpdates'
import type { AppUpdateDownloadProgress, AppUpdateInstallStage } from '../../../../shared/appUpdates'
import { LoadingIcon } from '../../components/LoadingIcon'
import { ErrorNote, Modal, Spinner } from '../../components/ui'
import { formatBytes } from '../../lib/attachments'

export { checkForAppUpdates } from '@qn/codex-client'

type Phase = { kind: 'checking' }
  | { kind: 'downloading'; source: UpdateSource; progress: AppUpdateDownloadProgress }
  | { kind: 'installing'; stage: AppUpdateInstallStage }

export function AppUpdateDialog({ ready }: { ready: boolean }) {
  const [requestState, setRequest] = useState<{ trigger: UpdateTrigger }>()
  const trigger = requestState?.trigger
  const manual = trigger === 'manual'
  const [open, setOpen] = useState(false)
  const [update, setUpdate] = useState<AppUpdate | null>(null)
  const [downloaded, setDownloaded] = useState<string>()
  const [phase, setPhase] = useState<Phase>()
  const activeOperation = useRef(false)
  const downloadRun = useRef(0)
  const [error, setError] = useState<string>()
  const [locale, setLocale] = useState(getLocale)
  const installerReady = Boolean(update && downloaded === update.version)

  const requestCheck = useEffectEvent((trigger: UpdateTrigger) => {
    // 后台检查不能覆盖正在展示的版本、下载进度或已校验的安装包。
    if (trigger !== 'manual' && (open || phase || activeOperation.current || installerReady)) return
    setRequest({ trigger })
  })

  useEffect(() => {
    if (!ready || !window.qn?.updates || window.qn.platform !== 'win32') return
    return scheduleUpdateChecks(window, requestCheck)
  }, [ready])

  useEffect(() => {
    const bridge = window.qn?.updates
    if (!ready || !trigger || !bridge) return
    if (trigger !== 'manual' && !readUpdateChecks()[trigger]) return
    let active = true
    if (manual) {
      setOpen(true)
      // 从后台下载回来时直接接回进度或已校验的安装包。
      if (activeOperation.current || installerReady) return
      setError(undefined)
      setUpdate(null)
      setPhase({ kind: 'checking' })
    }
    void bridge.check().then((latest) => {
      if (!active) return
      if (trigger !== 'manual' && !readUpdateChecks()[trigger]) return
      setError(undefined)
      setUpdate(latest)
      if (latest) setOpen(true)
    }).catch(() => {
      if (active && manual) setError(t('检查更新失败，请稍后重试。'))
    }).finally(() => {
      if (active && manual) setPhase(undefined)
    })
    return () => { active = false }
  }, [requestState, ready])

  const download = async (source: UpdateSource) => {
    if (!update) return
    // 下载中允许改选另一来源，主进程会中断旧下载；其他操作进行时忽略。
    const switching = phase?.kind === 'downloading' && phase.progress.stage === 'downloading' && phase.source !== source
    if (!switching && (phase || activeOperation.current)) return
    const run = ++downloadRun.current
    const current = () => downloadRun.current === run
    activeOperation.current = true
    const report = (progress: AppUpdateDownloadProgress) => {
      if (current()) setPhase({ kind: 'downloading', source, progress })
    }
    setError(undefined)
    report({ stage: 'downloading', received: 0, total: update.assets.find((asset) => asset.source === source)?.size })
    try {
      const ok = await window.qn?.updates?.download(update.version, source, report)
      if (!current()) return
      if (!ok) throw new Error()
      setDownloaded(update.version)
    } catch {
      if (current()) setError(t('下载或校验更新失败，请重试。'))
    } finally {
      if (current()) {
        activeOperation.current = false
        setPhase(undefined)
      }
    }
  }

  const install = async () => {
    if (!update || !installerReady || phase || activeOperation.current) return
    activeOperation.current = true
    const report = (stage: AppUpdateInstallStage) => setPhase({ kind: 'installing', stage })
    setError(undefined)
    report('verifying')
    try {
      const result = await window.qn?.updates?.install(update.version, report)
      if (result === 'started') return
      if (result === 'invalid' || result === 'unavailable') {
        setDownloaded(undefined)
        setError(t('安装包不可用，请重新下载。'))
      } else {
        setError(t('无法启动安装程序，请重试。'))
      }
    } catch {
      setError(t('无法启动安装程序，请重试。'))
    }
    activeOperation.current = false
    setPhase(undefined)
  }

  if (!open) return null
  const installing = phase?.kind === 'installing'
  const downloading = phase?.kind === 'downloading'
  const progress = downloading && phase.progress.stage === 'downloading' ? phase.progress : undefined
  const percent = progress?.total ? Math.floor(progress.received * 100 / progress.total) : undefined
  const status = installing ? (phase.stage === 'verifying' ? t('正在检查安装包…') : t('正在准备安装更新…'))
    : downloading ? (progress ? t('正在从 {source} 下载', { source: phase.source }) : t('正在校验安装包…'))
    : installerReady ? t('安装包已校验，可以安装') : undefined
  const [preferred, ...mirrors] = update ? orderUpdateSources(update.assets, getLocale()) : []
  const sources = preferred ? [...mirrors, preferred] : []
  const alternatives = progress && downloading ? sources.filter((asset) => asset.source !== phase.source) : []
  const notes = update?.notes[locale] ?? update?.notes[locale === 'zh' ? 'en' : 'zh']

  return (
    <Modal
      title={update ? t('QingCode Next {version} 可更新', { version: update.version }) : t('软件更新')}
      onClose={installing ? undefined : () => setOpen(false)}
      footer={(update || error) && (
        <div className="space-y-3">
          <ErrorNote message={error ?? null} />
          {status && <div className="space-y-2 rounded-lg bg-qn-fg/[0.05] px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <div role="status" className="flex items-center gap-2 font-medium text-qn-text">
                {installing || downloading ? <LoadingIcon size={15} /> : <Check size={15} aria-hidden="true" className="text-qn-ok" />}
                {status}
              </div>
              {progress && <span className="text-ui-xs tabular-nums text-qn-muted">
                {formatBytes(progress.received)}{progress.total ? ` / ${formatBytes(progress.total)}` : ''}
              </span>}
            </div>
            {progress && <div className="flex items-center gap-2">
              <div role="progressbar" aria-label={t('下载进度')} aria-valuenow={percent}
                className="h-1.5 flex-1 overflow-hidden rounded-full bg-qn-hover">
                {percent !== undefined && <div className="h-full rounded-full bg-qn-accent motion-safe:transition-[width]"
                  style={{ width: `${percent}%` }} />}
              </div>
              {percent !== undefined && <span aria-hidden="true" className="min-w-10 text-right text-ui-xs tabular-nums text-qn-muted">
                {percent}%
              </span>}
            </div>}
            {installing && <p className="pl-[23px] text-ui-xs text-qn-muted">{t('覆盖安装完成后将自动打开新版。')}</p>}
          </div>}
          {update && !installing && <div className="flex flex-wrap justify-end gap-2">
            {alternatives.map((asset) => (
              <button key={asset.source} type="button" className="qn-button-subtle" onClick={() => void download(asset.source)}>
                {t('改从 {source} 下载', { source: asset.source })}
              </button>
            ))}
            <button type="button" className="qn-button-subtle" onClick={() => setOpen(false)}>
              {downloading ? t('后台下载') : t('稍后')}
            </button>
            {installerReady ? (
              <button type="button" className="qn-button inline-flex items-center gap-1.5" disabled={Boolean(phase)} onClick={() => void install()}>
                <RotateCw size={14} aria-hidden="true" />
                {t('安装并重启')}
              </button>
            ) : !downloading && sources.map((asset) => (
              <button key={asset.source} type="button"
                className={asset === preferred ? 'qn-button inline-flex items-center gap-1.5' : 'qn-button-subtle'}
                onClick={() => void download(asset.source)}>
                {asset === preferred && <Download size={14} aria-hidden="true" />}
                {t('从 {source} 下载', { source: asset.source })}
              </button>
            ))}
          </div>}
        </div>
      )}
    >
      {update && (
        <div className="space-y-3">
          {update.notes.zh && update.notes.en && (
            <div role="group" aria-label={t('升级说明语言')} className="qn-segment inline-grid auto-cols-fr grid-flow-col gap-1">
              {/* i18n-ignore: 语言名称用本语言显示。 */}
              <button type="button" className="min-h-7 px-2.5 py-1 text-ui-sm" aria-pressed={locale === 'zh'} onClick={() => setLocale('zh')}>中文</button>
              <button type="button" className="min-h-7 px-2.5 py-1 text-ui-sm" aria-pressed={locale === 'en'} onClick={() => setLocale('en')}>English</button>
            </div>
          )}
          <div className="qn-markdown break-words text-qn-text">
            {notes ? <ReactMarkdown skipHtml disallowedElements={['a', 'img']} unwrapDisallowed>{notes}</ReactMarkdown>
              : t('此版本未提供升级说明。')}
          </div>
        </div>
      )}
      {phase?.kind === 'checking' && <Spinner label={t('正在检查更新…')} />}
      {!update && !phase && !error && <p>{t('当前已是最新版本。')}</p>}
    </Modal>
  )
}
