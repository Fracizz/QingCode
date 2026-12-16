// 终端工具栏的「附件」面板：列出最近粘贴、拖入或上传到终端的文件，图片显示缩略图，
// 可在文件查看面板预览、重新粘贴路径、复制路径或从列表移除。
import { ClipboardPaste, Copy, FileText, Image as ImageIcon, Images, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { imageDataUrl, t } from '@qn/codex-client'
import { PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/primitives'
import { IconButton } from '../../components/ui'
import { copyText } from '../../lib/clipboard'
import { useTargets } from '../../store/targets'
import { serverCall } from '../workspace/serverCall'
import { useTerminalAttachmentList, useTerminalAttachments, type TerminalAttachmentRecord } from './terminalAttachmentHistory'

/** 缩略图最多读取的字节数；更大的图片只显示图标，点开后在文件查看面板完整预览。 */
const THUMBNAIL_MAX_BYTES = 4 * 1024 * 1024
const THUMBNAIL_CACHE_LIMIT = 60
/** 远程目标每张缩略图都要一次往返，按 目标 + 路径 缓存；null 表示读取失败或过大。 */
const thumbnails = new Map<string, Promise<string | null>>()

/** 读取目标机图片为 data URL；恢复的终端聊天草稿也用它补回预览。 */
export function loadThumbnail(targetId: string, path: string): Promise<string | null> {
  const key = `${targetId}\n${path}`
  const cached = thumbnails.get(key)
  if (cached) return cached
  const pending = serverCall(targetId, 'fs.read', { path, encoding: 'base64', length: THUMBNAIL_MAX_BYTES }).then(
    (file) => (file.encoding === 'base64' && !file.truncated ? imageDataUrl(file.content, path) || null : null),
    () => {
      // 失败不缓存，文件稍后出现或网络恢复时还能重试。
      thumbnails.delete(key)
      return null
    },
  )
  thumbnails.set(key, pending)
  if (thumbnails.size > THUMBNAIL_CACHE_LIMIT) thumbnails.delete(thumbnails.keys().next().value!)
  return pending
}

function Thumbnail({ targetId, item }: { targetId: string; item: TerminalAttachmentRecord }) {
  const [src, setSrc] = useState<string | null | undefined>(item.image ? undefined : null)
  useEffect(() => {
    if (!item.image) return
    let active = true
    void loadThumbnail(targetId, item.path).then((value) => { if (active) setSrc(value) })
    return () => { active = false }
  }, [targetId, item.path, item.image])
  return (
    <span className="grid size-12 shrink-0 place-items-center overflow-hidden rounded-md border border-qn-border bg-qn-bg text-qn-muted">
      {src
        ? <img src={src} alt="" className="size-full object-cover" draggable={false} onError={() => setSrc(null)} />
        : item.image ? <ImageIcon size={16} /> : <FileText size={16} />}
    </span>
  )
}

export function attachmentDisplayName(item: Pick<TerminalAttachmentRecord, 'name' | 'image' | 'pasted'>): string {
  if (!item.pasted) return item.name
  return item.image ? t('粘贴的图片') : t('粘贴的文本')
}

export function TerminalAttachmentsButton({ targetId, termKey, canPaste, onPreview, onPaste }: {
  targetId: string
  termKey: string
  canPaste: boolean
  onPreview: (path: string) => void
  onPaste: (path: string) => boolean
}) {
  const items = useTerminalAttachmentList(termKey)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!items.length) setOpen(false)
  }, [items.length])
  if (!items.length) return null
  const images = items.filter((item) => item.image).length
  const label = t('终端附件（{count}）', { count: items.length })
  const { remove, clear } = useTerminalAttachments.getState()
  const copyPath = async (path: string) => {
    useTargets.setState({ notice: await copyText(path) ? t('已复制路径') : t('复制失败') })
  }
  return (
    <PopoverRoot open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={label} data-qn-tip={label}
          className="qn-press inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-ui-xs text-qn-muted outline-none hover:bg-qn-hover hover:text-qn-text focus-visible:ring-1 focus-visible:ring-qn-outline-hover"
          onMouseDown={(event) => event.preventDefault()}>
          <Images size={13} />
          <span className="tabular-nums">{images && images === items.length ? t('图片 {count}', { count: images }) : t('附件 {count}', { count: items.length })}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label={t('终端附件')} className="flex max-h-[min(28rem,70vh)] w-80 flex-col rounded-xl p-1"
        onCloseAutoFocus={(event) => event.preventDefault()}>
        <div className="flex shrink-0 items-center justify-between gap-2 px-2 py-1">
          <span className="text-ui-sm font-medium text-qn-text">{t('终端附件')}</span>
          <button type="button" className="rounded px-1.5 py-0.5 text-ui-xs text-qn-muted hover:bg-qn-hover hover:text-qn-text"
            onClick={() => clear(termKey)}>{t('清空列表')}</button>
        </div>
        <ul className="qn-scroll min-h-0 flex-1 overflow-y-auto">
          {items.map((item) => {
            const name = attachmentDisplayName(item)
            const time = new Date(item.addedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
            return (
              <li key={item.path} className="group flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-qn-hover">
                <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-start outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover rounded-md"
                  data-qn-tip={item.path} aria-label={t('预览 {name}', { name })}
                  onClick={() => {
                    setOpen(false)
                    onPreview(item.path)
                  }}>
                  <Thumbnail targetId={targetId} item={item} />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-ui-sm text-qn-text">{name}</span>
                    <span className="truncate text-ui-xs text-qn-muted">{item.pasted ? `${time} · ${item.name}` : time}</span>
                  </span>
                </button>
                <span className="flex shrink-0 items-center">
                  <IconButton size="sm" label={t('粘贴路径到终端')} disabled={!canPaste}
                    onClick={() => { if (onPaste(item.path)) setOpen(false) }}>
                    <ClipboardPaste size={13} />
                  </IconButton>
                  <IconButton size="sm" label={t('复制路径')} onClick={() => void copyPath(item.path)}>
                    <Copy size={13} />
                  </IconButton>
                  <IconButton size="sm" label={t('从列表移除')} onClick={() => remove(termKey, item.path)}>
                    <X size={13} />
                  </IconButton>
                </span>
              </li>
            )
          })}
        </ul>
        <p className="shrink-0 px-2 pb-1 pt-1.5 text-ui-xs text-qn-muted">{t('从列表移除不会删除目标机上的文件')}</p>
      </PopoverContent>
    </PopoverRoot>
  )
}
