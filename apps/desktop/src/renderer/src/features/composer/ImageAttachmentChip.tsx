import { useRef } from 'react'
import { X } from 'lucide-react'
import { t } from '@qn/codex-client'
import { ImageMenu } from '../../components/ImageMenu'
import { useImagePreview } from '../../components/ImagePreview'
import { Tip } from '../../components/primitives'
import { IconButton } from '../../components/ui'
import { formatBytes, type ImageAttachment } from '../../lib/attachments'
import { cn } from '../../lib/cn'

export function ImageAttachmentChip({
  item,
  problem,
  onRemove,
  previewButtonRef,
}: {
  item: ImageAttachment
  problem?: string | null
  onRemove: () => void
  previewButtonRef?: (button: HTMLButtonElement | null) => void
}) {
  const preview = useImagePreview({ src: item.dataUrl, alt: item.name,
    label: t('图片预览 {name}', { name: item.name }) }, previewButtonRef)
  const button = useRef<HTMLButtonElement | null>(null)

  return (
    <ImageMenu src={item.dataUrl} label={item.name} onPreview={() => { if (button.current) preview.open(button.current) }}>
      <div
        className={cn(
          'relative inline-flex shrink-0 rounded-lg p-1.5',
          problem ? 'bg-qn-warn/15' : 'bg-qn-fg/[0.07]',
        )}
      >
        <Tip label={`${item.name} · ${problem ?? formatBytes(item.size)}`} align="start">
          <button
            ref={(node) => {
              button.current = node
              return preview.ref(node)
            }}
            type="button"
            aria-label={t('查看图片 {name}', { name: item.name })}
            aria-haspopup="dialog"
            className="block rounded-md outline-offset-2 hover:outline hover:outline-qn-outline-hover focus-visible:outline-2 focus-visible:outline-qn-outline-hover"
            onClick={(event) => preview.open(event.currentTarget)}
          >
            <img src={item.dataUrl} alt="" className="size-11 shrink-0 rounded-md bg-qn-bg object-contain" />
          </button>
        </Tip>
        <IconButton
          label={t('移除 {name}', { name: item.name })}
          tooltipAlign="end"
          size="sm"
          className="absolute -right-1.5 -top-1.5 size-5 bg-qn-active shadow"
          onClick={onRemove}
        >
          <X size={12} />
        </IconButton>
      </div>
    </ImageMenu>
  )
}
