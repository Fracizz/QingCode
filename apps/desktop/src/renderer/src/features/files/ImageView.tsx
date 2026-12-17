import { useMemo, useState } from 'react'
import { Binary, Download, ExternalLink } from 'lucide-react'
import { t } from '@qn/codex-client'
import type { FileDownloadProgress } from '../../../../shared/backendApi'
import { copyImageSource, ImageMenu, saveImageUrl } from '../../components/MessageImage'
import { ZoomableImage } from '../../components/ZoomableImage'
import { formatBytes } from '../../lib/attachments'
import { cn } from '../../lib/cn'
import { basename, imageDataUrl } from './fileLinks'

type DownloadAction = (openAfterDownload: boolean, onProgress: (progress: FileDownloadProgress) => void) => Promise<void>

export function ImageView({
  content,
  path,
  className,
  onDownload,
}: {
  content: string
  path: string
  className?: string
  onDownload?: DownloadAction
}) {
  const src = useMemo(() => imageDataUrl(content, path), [content, path])
  if (!src) return <BinaryNotice path={path} className={className} onDownload={onDownload} />
  const name = basename(path)
  return (
    <ImageMenu src={src} label={name} path={path} onSave={() => saveImageUrl(src, name)}>
      <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', className)} onKeyDown={(event) => {
        if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'c') return
        event.preventDefault()
        if (!event.repeat) void copyImageSource(src)
      }}>
        <ZoomableImage src={src} alt={name} allowOriginalSize className="bg-qn-code" />
      </div>
    </ImageMenu>
  )
}

export function BinaryNotice({
  path,
  message = t('这是二进制文件，无法按文本显示'),
  className,
  onDownload,
}: {
  path: string
  message?: string
  className?: string
  onDownload?: DownloadAction
}) {
  const [downloading, setDownloading] = useState(false)
  const [progress, setProgress] = useState<FileDownloadProgress | null>(null)
  const download = async (openAfterDownload: boolean) => {
    if (!onDownload) return
    setDownloading(true)
    setProgress(null)
    try {
      await onDownload(openAfterDownload, setProgress)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div className={cn('flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center', className)}>
      <Binary size={28} className="text-qn-dim" />
      <div className="text-ui text-qn-muted">{message}</div>
      <div className="max-w-full truncate font-mono text-ui-sm text-qn-dim">{path}</div>
      {onDownload && (
        <div className="mt-2 flex flex-wrap justify-center gap-2">
          <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5"
            disabled={downloading} onClick={() => void download(false)}>
            <Download size={14} aria-hidden />
            {t('下载')}
          </button>
          <button type="button" className="qn-button-subtle inline-flex items-center gap-1.5"
            disabled={downloading} onClick={() => void download(true)}>
            <ExternalLink size={14} aria-hidden />
            {t('下载并打开')}
          </button>
        </div>
      )}
      {downloading && <div role="status" className="text-ui-sm text-qn-muted tabular-nums">
        {progress && progress.total > 0 ? t('正在下载 · {percent}%（{written} / {total}）', {
          percent: Math.floor(progress.written / progress.total * 100),
          written: formatBytes(progress.written),
          total: formatBytes(progress.total),
        }) : t('正在下载…')}
      </div>}
    </div>
  )
}
