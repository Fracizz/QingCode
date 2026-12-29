import { getLocale, t } from '@qn/codex-client'
import { Download } from 'lucide-react'
import { useEffect, useState } from 'react'
import { prepareBrowserDownload } from '../downloads'
import { formatFileTime, type ProjectFile } from '../projectApi'
import { friendlyError } from '../state'
import type { Project } from '../types'
import { formatBytes } from '../viewer'
import { Button, Dialog, Loading, Note } from './ui'

type State = { path: string } | { error: string } | null

/** 票据就绪后才提供下载链接，Safari 可把用户的真实点击交给下载管理器。 */
export function BrowserDownloadDialog({ desktopId, project, file, notice, onClose }: {
  desktopId: string | null
  project: Project
  file: Pick<ProjectFile, 'path' | 'name' | 'size'> & Partial<Pick<ProjectFile, 'mtimeMs'>>
  notice?: string
  onClose: () => void
}) {
  const [state, setState] = useState<State>(null)
  const [retry, setRetry] = useState(0)
  const { id, targetId } = project
  const modified = formatFileTime(file.mtimeMs ?? 0, getLocale())
  useEffect(() => {
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    void prepareBrowserDownload(desktopId, { id, targetId }, file.path).then(({ path, expiresInMs }) => {
      if (!current) return
      setState({ path })
      timer = setTimeout(() => setState({ error: t('下载链接已失效，请重新生成') }), expiresInMs)
    }, (error: unknown) => {
      if (current) setState({ error: friendlyError(error, t('下载失败')) })
    })
    return () => { current = false; clearTimeout(timer) }
  }, [desktopId, id, targetId, file.path, retry])

  return (
    <Dialog title={t('下载文件')} onClose={onClose}>
      <p className="text-sm font-medium break-all">{file.name}</p>
      {file.path !== file.name && <p className="qn-mono mt-1 text-xs break-all text-qn-muted">{file.path}</p>}
      <p className="mt-1 text-xs text-qn-muted">{[formatBytes(file.size), modified].filter(Boolean).join(' · ')}</p>
      {notice && <p className="qn-hint mt-2">{notice}</p>}
      <div className="mt-3">
        {state === null ? <Loading text={t('正在准备下载…')} />
          : 'error' in state ? (
            <Note tone="error" message={state.error} actionLabel={t('重试')} onAction={() => {
              setState(null)
              setRetry((value) => value + 1)
            }} />
          ) : (
            <a className="qn-button qn-button-primary w-full" href={state.path} download rel="noreferrer"
              onClick={() => setTimeout(onClose, 0)}>
              <Download size={18} strokeWidth={1.75} aria-hidden />{t('下载')}
            </a>
          )}
      </div>
    </Dialog>
  )
}
