import { t } from '@qn/codex-client'
import { Copy, Download, ImageIcon, Maximize2 } from 'lucide-react'
import { ContextMenu } from 'radix-ui'
import { useRef, type MouseEvent, type ReactElement, type ReactNode } from 'react'
import { copyImage, toPng } from '../features/composer/imageClipboard'
import { copyText } from '../lib/clipboard'
import { useTargets } from '../store/targets'
import { useImagePreview } from './ImagePreview'
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from './primitives'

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

async function saveDiagramPng(src: string): Promise<void> {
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
    useTargets.setState({ notice: t('保存失败') })
  }
}

export async function copyImageSource(src: string): Promise<void> {
  const image = new Image()
  image.src = src
  useTargets.setState({ notice: await copyImage(image) ? t('已复制图片') : t('复制失败') })
}

/** 对话和文件预览共用的图片右键菜单：查看大图、复制、另存为，有目标机路径时可复制路径。 */
export function ImageMenu({ src, label, onPreview, onSave, path, children }: {
  src: string
  label: string
  /** 已在看图页时不传，菜单不再提供「查看大图」。 */
  onPreview?: () => void
  onSave?: () => void
  path?: string
  children: ReactElement
}) {
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
      <ContextMenuContent aria-label={t('图片操作')}>
        {onPreview && <ContextMenuItem icon={<Maximize2 size={14} />} onSelect={onPreview}>{t('查看大图')}</ContextMenuItem>}
        <ContextMenuItem icon={<Copy size={14} />} onSelect={() => void copyImageSource(src)}>{t('复制图片')}</ContextMenuItem>
        <ContextMenuItem icon={<Download size={14} />} onSelect={onSave ?? (() => saveImageUrl(src, imageFileName(label, src)))}>{t('图片另存为…')}</ContextMenuItem>
        {src.startsWith('data:image/svg+xml;') && !onSave &&
          <ContextMenuItem icon={<Download size={14} />} onSelect={() => void saveDiagramPng(src)}>{t('另存为 PNG…')}</ContextMenuItem>}
        {path && <>
          <ContextMenuSeparator />
          <ContextMenuItem icon={<Copy size={14} />} onSelect={() => void copyText(path).then((ok) =>
            useTargets.setState({ notice: ok ? t('已复制路径') : t('复制失败') }))}>{t('复制路径')}</ContextMenuItem>
        </>}
      </ContextMenuContent>
    </ContextMenu.Root>
  )
}

export function MessageImage({ src, label, compact = false, inline = false, tooltip, previewButtonRef, onImageError, onSave, path, children }: {
  src: string
  /** 另存为的自定义实现，例如沙箱图片按原文件下载；缺省时保存当前显示的图片数据。 */
  onSave?: () => void
  /** 图片在目标机上的路径，右键菜单可复制。 */
  path?: string
  label: string
  children?: ReactNode
  compact?: boolean
  inline?: boolean
  tooltip?: string
  previewButtonRef?: (button: HTMLButtonElement | null) => void
  onImageError?: () => void
}) {
  const preview = useImagePreview({ src, alt: label, label: t('{label}预览', { label }) }, previewButtonRef)
  const button = useRef<HTMLButtonElement | null>(null)
  const trigger = {
    // 同时记住按钮，右键“查看大图”从这里打开预览并保持翻页顺序。
    ref: (node: HTMLButtonElement | null) => {
      button.current = node
      return preview.ref(node)
    },
    type: 'button' as const,
    'aria-label': t('查看{label}', { label }),
    'aria-haspopup': 'dialog' as const,
    onClick: (event: MouseEvent<HTMLButtonElement>) => preview.open(event.currentTarget),
  }
  const withMenu = (element: ReactElement) => compact ? element
    : <ImageMenu src={src} label={label} onSave={onSave} path={path} onPreview={() => { if (button.current) preview.open(button.current) }}>{element}</ImageMenu>

  if (children != null) return withMenu(
    <button {...trigger} className="max-w-full text-start text-qn-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover">
      {children}
    </button>
  )
  if (inline) return withMenu(
    <button {...trigger} data-qn-tip={label} className="max-w-full outline-offset-2 hover:outline hover:outline-qn-outline-hover focus-visible:outline-2 focus-visible:outline-qn-outline-hover">
      <img src={src} alt={label} className="max-w-full" onError={onImageError} />
    </button>
  )
  if (compact) return (
    // 紧凑模式用于排队列表：缩略图配文字标签，单靠 24px 小图看不清是什么。
    <button {...trigger} data-qn-tip={tooltip ?? label}
      className="inline-flex h-5.5 max-w-40 shrink-0 items-center gap-1 rounded-md bg-qn-active pl-0.5 pr-1.5 text-ui-xs text-qn-muted hover:bg-qn-nav-selected hover:text-qn-text focus-visible:outline-2 focus-visible:outline-qn-outline-hover">
      <img src={src} alt="" className="size-4.5 shrink-0 rounded-sm bg-qn-bg object-cover" onError={onImageError} />
      <span className="truncate">{label}</span>
    </button>
  )
  return withMenu(
    <button {...trigger} data-qn-tip={label}
      className="w-[clamp(6.5rem,30cqw,9rem)] max-w-full rounded-xl bg-qn-card p-1 text-start text-qn-muted shadow-[var(--qn-card-shadow)] transition-colors hover:bg-qn-hover hover:text-qn-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-qn-outline-hover">
      <span className="block aspect-[16/10] overflow-hidden rounded-lg bg-qn-code">
        <img src={src} alt="" className="size-full object-contain" onError={onImageError} />
      </span>
      <span className="flex min-w-0 items-center gap-1.5 px-1.5 py-1 text-ui-xs">
        <ImageIcon size={12} className="shrink-0" aria-hidden />
        <span className="truncate">{label}</span>
      </span>
    </button>
  )
}
