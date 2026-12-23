import { t } from '@qn/codex-client'
import { Copy, Download, Maximize2 } from 'lucide-react'
import { ContextMenu } from 'radix-ui'
import type { ReactElement } from 'react'
import { copyImage, toPng } from '../features/composer/imageClipboard'
import { copyText } from '../lib/clipboard'
import { useTargets } from '../store/targets'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from './primitives'

type Notify = (message: string) => void

const showNotice: Notify = (notice) => useTargets.setState({ notice })

const IMAGE_EXTENSIONS: Record<string, string> = { 'image/svg+xml': 'svg', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }

/** 默认文件名取图片说明，去掉 Windows 文件名不允许的字符，并按 data URL 的类型补扩展名。 */
export function imageFileName(label: string, src: string): string {
  const base = label.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').trim().slice(0, 80) || 'image'
  if (/\.(?:png|jpe?g|gif|webp)$/i.test(base)) return base
  const mime = /^data:([^;,]+)/i.exec(src)?.[1]?.toLowerCase()
  return `${base}.${(mime && IMAGE_EXTENSIONS[mime]) || 'png'}`
}

/** data/blob 图片交给 Chromium 下载流程，Electron 未接管主窗口下载时会弹出系统另存为对话框。 */
export function saveImageUrl(src: string, fileName: string): void {
  const anchor = document.createElement('a')
  anchor.href = src
  anchor.download = fileName
  anchor.rel = 'noopener'
  anchor.click()
}

async function saveDiagramPng(src: string, notify: Notify): Promise<void> {
  const image = new Image()
  image.src = src
  try {
    const url = URL.createObjectURL(await toPng(image))
    try {
      saveImageUrl(url, 'Mermaid.png')
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  } catch {
    notify(t('保存失败'))
  }
}

export async function copyImageSource(src: string, notify: Notify = showNotice): Promise<void> {
  const image = new Image()
  image.src = src
  notify(await copyImage(image) ? t('已复制图片') : t('复制失败'))
}

type ImageMenuItemsProps = {
  src: string
  label: string
  /** 已在看图页时不传，菜单不再提供「查看大图」。 */
  onPreview?: () => void
  /** 另存为的自定义实现；缺省时保存当前显示的图片数据。 */
  onSave?: () => void
  /** 图片在目标机上的路径，传入后可复制。 */
  path?: string
  /** 操作结果的显示方式，默认用应用通知。 */
  notify?: Notify
}

/** 图片操作菜单项，可单独嵌入已有的右键菜单。 */
export function ImageMenuItems({ src, label, onPreview, onSave, path, notify = showNotice }: ImageMenuItemsProps) {
  return <>
    {onPreview && <ContextMenuItem icon={<Maximize2 size={14} />} onSelect={onPreview}>{t('查看大图')}</ContextMenuItem>}
    <ContextMenuItem icon={<Copy size={14} />} onSelect={() => void copyImageSource(src, notify)}>{t('复制图片')}</ContextMenuItem>
    <ContextMenuItem icon={<Download size={14} />} onSelect={onSave ?? (() => saveImageUrl(src, imageFileName(label, src)))}>{t('图片另存为…')}</ContextMenuItem>
    {src.startsWith('data:image/svg+xml;') && !onSave &&
      <ContextMenuItem icon={<Download size={14} />} onSelect={() => void saveDiagramPng(src, notify)}>{t('另存为 PNG…')}</ContextMenuItem>}
    {path && <>
      <ContextMenuSeparator />
      <ContextMenuItem icon={<Copy size={14} />} onSelect={() => void copyText(path).then((ok) =>
        notify(ok ? t('已复制路径') : t('复制失败')))}>{t('复制路径')}</ContextMenuItem>
    </>}
  </>
}

/** 对话、附件和看图窗口共用的图片右键菜单。 */
export function ImageMenu({ container, children, ...items }: ImageMenuItemsProps & {
  /** 模态 dialog 位于浏览器顶层，菜单须挂在其中才可见、可点。 */
  container?: HTMLElement | null
  children: ReactElement
}) {
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenuContent container={container} aria-label={t('图片操作')}>
        <ImageMenuItems {...items} />
      </ContextMenuContent>
    </ContextMenu.Root>
  )
}
