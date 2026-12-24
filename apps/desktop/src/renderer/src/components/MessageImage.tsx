import { t } from '@qn/codex-client'
import { ImageIcon } from 'lucide-react'
import { useRef, type MouseEvent, type ReactElement, type ReactNode } from 'react'
import { ImageMenu } from './ImageMenu'
import { useImagePreview } from './ImagePreview'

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
  const preview = useImagePreview({ src, alt: label, label: t('{label}预览', { label }), onSave, path }, previewButtonRef)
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
  const withMenu = (element: ReactElement) => (
    <ImageMenu src={src} label={label} onSave={onSave} path={path} onPreview={() => { if (button.current) preview.open(button.current) }}>{element}</ImageMenu>
  )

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
  if (compact) return withMenu(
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
