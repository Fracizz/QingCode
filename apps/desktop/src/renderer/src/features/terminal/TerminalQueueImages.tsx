import { t, terminalImageNames, type TerminalQueueItem } from '@qn/codex-client'
import { Image as ImageIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ImagePreviewGroup } from '../../components/ImagePreview'
import { MessageImage } from '../../components/MessageImage'
import { IconButton } from '../../components/ui'
import { openFile } from '../workspace/openers'
import { loadThumbnail } from './TerminalAttachmentsButton'

function QueueImage({ targetId, path, name, index }: { targetId: string; path: string; name: string; index: number }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    setSrc(null)
    void loadThumbnail(targetId, path).then((value) => { if (active) setSrc(value) })
    return () => { active = false }
  }, [targetId, path])
  const label = `${t('图片')} ${index + 1}`
  if (src) return <MessageImage src={src} label={label} tooltip={`${label} · [${name}]`} compact onImageError={() => setSrc(null)} />
  // 读取中、读不到或图片过大时仍可在文件面板打开。
  const openLabel = `${t('打开附件')} ${name}`
  return <IconButton label={openLabel} size="sm" tooltip={false} data-qn-tip={openLabel} className="bg-qn-panel" onClick={() => openFile({ targetId, path })}>
    <ImageIcon size={13} aria-hidden />
  </IconButton>
}

/** 终端队列只保存目标机路径，读取后与主聊排队消息一样显示可预览的缩略图。 */
export function TerminalQueueImages({ targetId, item }: { targetId: string; item: TerminalQueueItem }) {
  const names = terminalImageNames(item.text, item.images)
  return <ImagePreviewGroup>
    {item.images.map((path, index) => <QueueImage key={index} targetId={targetId} path={path} name={names[index]!} index={index} />)}
  </ImagePreviewGroup>
}
