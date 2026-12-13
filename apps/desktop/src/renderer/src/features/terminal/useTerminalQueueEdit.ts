import { basename, isQueueMessage, t, type TerminalChatController, type TerminalChatState, type TerminalQueueItem } from '@qn/codex-client'
import { useEffect, useMemo, useState, type RefObject } from 'react'
import type { QueuedEditActions } from '../../components/useComposerEditor'
import type { Attachment } from '../../lib/attachments'
import { dataUrlBytes } from '../../lib/attachmentIo'
import { loadThumbnail } from './TerminalAttachmentsButton'

type Edit = {
  index: number
  version: string
  initial: TerminalQueueItem
  text: string
  images: string[]
  thumbs: Record<string, string>
  error: string | null
}

const sameImages = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((path, i) => path === b[i])

/**
 * 与主聊一致：「重新编辑」把排队消息放进底部输入框编辑，队列行显示「编辑中」。
 * 编辑期间本端暂停自动发送，保存或取消后由队列决定是否恢复原轮；其他端改动队列时退出编辑。
 * 图片只保存目标机路径，正文里的占位不随图片增删联动，与原先行内编辑一致。
 */
export function useTerminalQueueEdit(state: TerminalChatState | null, controller: RefObject<TerminalChatController | null>, targetId: string) {
  const [edit, setEdit] = useState<Edit | null>(null)
  const items = state?.queueItems
  const stale = !!edit && (state?.queueVersion !== edit.version || !items?.[edit.index])
  useEffect(() => {
    if (stale) setEdit(null)
  }, [stale])
  const active = edit && !stale ? edit : null

  const begin = async (index: number) => {
    const version = state?.queueVersion
    const item = items?.[index]
    if (edit || !version || !item || state?.sending || state?.queueBusy) return
    const current = controller.current
    const reserved = await current?.beginQueueEdit?.(version)
    if (!reserved || controller.current !== current) return
    setEdit({ index, version: reserved, initial: item, text: item.text, images: item.images, thumbs: {}, error: null })
    for (const path of item.images) {
      void loadThumbnail(targetId, path).then((dataUrl) => {
        if (dataUrl) setEdit((now) => now?.version === reserved ? { ...now, thumbs: { ...now.thumbs, [path]: dataUrl } } : now)
      })
    }
  }

  const finish = async (next: TerminalQueueItem[] | undefined) => {
    if (!active) return false
    return !!await controller.current?.finishQueueEdit?.(next, active.version)
  }
  const cancel = () => {
    if (active) void finish(undefined)
    setEdit(null)
  }
  const canSave = !!active && !state?.queueBusy && isQueueMessage(active.text, active.images) &&
    (active.text !== active.initial.text || !sameImages(active.images, active.initial.images))
  const save = async () => {
    if (!active || !items) return
    if (!isQueueMessage(active.text, active.images)) {
      setEdit({ ...active, error: t('无法保存：消息为空或超过大小上限。') })
      return
    }
    const item = { text: active.text, images: active.images }
    if (await finish(items.map((row, i) => i === active.index ? item : row))) setEdit(null)
    else setEdit((now) => now && { ...now, error: t('无法保存：消息为空或超过大小上限。') })
  }
  const remove = async () => {
    if (!active || !items) return
    if (await finish(items.filter((_, i) => i !== active.index))) setEdit(null)
  }

  const images = active?.images
  const thumbs = active?.thumbs
  const attachments = useMemo<Attachment[]>(() => images?.map((path) => {
    const dataUrl = thumbs?.[path]
    return dataUrl
      ? { kind: 'image', id: path, name: basename(path), dataUrl, size: dataUrlBytes(dataUrl) }
      : { kind: 'file', id: path, name: basename(path), size: 0, localPath: '', targetPath: path, status: 'ready' }
  }) ?? [], [images, thumbs])

  const actions: QueuedEditActions | undefined = active ? {
    id: active.index, canSave, save: () => void save(), cancel, remove: () => void remove(),
  } : undefined
  return {
    active,
    begin,
    actions,
    change: (text: string) => setEdit((now) => now && { ...now, text, error: null }),
    clearError: () => setEdit((now) => now?.error ? { ...now, error: null } : now),
    attach: {
      attachments, imageSupport: { allowed: true, reason: null },
      onRemoveAttachment: (id: string) => setEdit((now) => now && { ...now, images: now.images.filter((path) => path !== id), error: null }),
    },
  }
}
