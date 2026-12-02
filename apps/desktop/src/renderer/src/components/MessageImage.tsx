import { t } from '@qn/codex-client'
import { ImageIcon } from 'lucide-react'
import type { MouseEvent, ReactNode } from 'react'
import { useImagePreview } from './ImagePreview'

export function MessageImage({ src, label, compact = false, inline = false, tooltip, previewButtonRef, onImageError, children }: {
  src: string
  label: string
  children?: ReactNode
  compact?: boolean
  inline?: boolean
  tooltip?: string
  previewButtonRef?: (button: HTMLButtonElement | null) => void
  onImageError?: () => void
}) {
  const preview = useImagePreview({ src, alt: label, label: t('{label}预览', { label }) }, previewButtonRef)
  const trigger = {
    ref: preview.ref,
    type: 'button' as const,
    'aria-label': t('查看{label}', { label }),
    'aria-haspopup': 'dialog' as const,
    onClick: (event: MouseEvent<HTMLButtonElement>) => preview.open(event.currentTarget),
  }

  if (children != null) return (
    <button {...trigger} className="max-w-full text-start text-qn-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover">
      {children}
    </button>
  )
  if (inline) return (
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
  return (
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
