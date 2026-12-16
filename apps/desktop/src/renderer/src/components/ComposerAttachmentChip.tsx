import { t, translateMessage } from '@qn/codex-client'
import { CircleAlert, FileText, X } from 'lucide-react'
import { formatBytes, imagePlaceholder, type Attachment } from '../lib/attachments'
import { ImageAttachmentChip } from '../features/composer/ImageAttachmentChip'
import { LoadingIcon } from './LoadingIcon'

export function AttachmentChip({
  item,
  problem,
  onRemove,
  onOpen,
  previewButtonRef,
}: {
  item: Attachment
  /** 不能随消息发送的原因（如当前模型不支持图片），有值时标红提示。 */
  problem?: string | null
  onRemove: () => void
  onOpen?: () => void
  previewButtonRef?: (button: HTMLButtonElement | null) => void
}) {
  if (item.kind === 'image') {
    return <ImageAttachmentChip item={item} problem={problem} onRemove={onRemove} previewButtonRef={previewButtonRef} />
  }
  const displayName = imagePlaceholder(item.name).slice(1, -1)

  const remove = (
    <button
      type="button"
      className="absolute -right-1.5 -top-1.5 hidden h-5 w-5 items-center justify-center rounded-full bg-qn-active text-qn-muted shadow hover:text-qn-text group-hover/att:flex"
      aria-label={`${t('移除')} ${item.name}`}
      onClick={onRemove}
    >
      <X size={12} />
    </button>
  )
  const status =
    item.status === 'uploading' || item.status === 'pending' ? (
      <span className="flex items-center gap-1 text-qn-muted">
        <LoadingIcon size={11} /> {t('上传中')}
      </span>
    ) : item.status === 'error' ? (
      <span className="flex min-w-0 items-center gap-1 text-qn-danger">
        <CircleAlert size={11} className="shrink-0" /> <span className="truncate">{item.error ? translateMessage(item.error) : t('上传失败')}</span>
      </span>
    ) : item.size !== undefined ? (
      <span className="text-qn-dim">{formatBytes(item.size)}</span>
    ) : null
  return (
    <div
      className="group/att relative flex h-14 min-w-0 max-w-[min(100%,15rem)] items-center gap-2.5 rounded-lg bg-qn-fg/[0.07] pl-2.5 pr-3"
      data-qn-tip={item.targetPath ?? item.localPath ?? item.name}
      data-qn-tip-align="start"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-qn-accent/12 text-qn-accent">
        <FileText size={16} />
      </span>
      <span className="min-w-0 text-ui-sm leading-4">
        {onOpen ? (
          <button type="button" data-qn-tip={item.name} data-qn-tip-align="start" aria-label={`${t('打开附件')} ${item.name}`}
            className="block max-w-full truncate text-ui text-qn-text hover:underline focus-visible:outline-2 focus-visible:outline-qn-outline-hover"
            onClick={onOpen}>{displayName}</button>
        ) : <span className="block truncate text-ui text-qn-text">{displayName}</span>}
        {status}
      </span>
      {remove}
    </div>
  )
}
