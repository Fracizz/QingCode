import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { queuedMessageDraft, removePlaceholder, retainDraftAttachments, t, type QueuedMessageImage, type QueuedMessageSkill } from '@qn/codex-client'
import { dataUrlBytes } from '../lib/attachmentIo'
import { pendingSendKey, useCodex } from '../store/codex'
import type { ChatAddress, PendingSend } from '../store/codexState'

type Edit = {
  key: string
  chat: ChatAddress
  id: number
  initial: string
  value: string
  initialImages: QueuedMessageImage[]
  images: QueuedMessageImage[]
  error: string | null
}

export function useQueuedMessageEdit(chatKey: string | null, availableSkills?: readonly QueuedMessageSkill[]) {
  const [edit, setEdit] = useState<Edit | null>(null)
  const release = useRef<(() => void) | null>(null)
  const exists = useCodex((state) => !!edit && state.pendingSends[edit.key]?.some((item) => item.id === edit.id))
  const active = edit && edit.key === chatKey && exists ? edit : null
  const images = active?.images
  const attachments = useMemo(() => images?.map(({ index, name, dataUrl }) => ({
    id: String(index), kind: 'image' as const, name, dataUrl, size: dataUrlBytes(dataUrl),
  })) ?? [], [images])

  const cancel = useCallback(() => {
    const resume = release.current
    release.current = null
    setEdit(null)
    resume?.()
  }, [])

  useEffect(() => {
    if (edit && !active) cancel()
  }, [active, edit, cancel])
  useEffect(() => () => release.current?.(), [])

  const begin = (chat: ChatAddress, item: PendingSend): boolean => {
    const key = pendingSendKey(chat)
    if (release.current || key !== chatKey) return false
    const resume = useCodex.getState().holdPendingSend(chat, item.id)
    if (!resume) return false
    release.current = resume
    const draft = queuedMessageDraft(item.text, item.input)
    setEdit({ key, chat, id: item.id, initial: draft.text, value: draft.text, initialImages: draft.images, images: draft.images, error: null })
    return true
  }

  const canSave = !!active && (active.value !== active.initial || active.images !== active.initialImages)
  const save = () => {
    if (!active || !canSave) return
    const removedImages = active.initialImages.filter((image) => !active.images.includes(image)).map(({ index }) => index)
    if (useCodex.getState().editPendingSend(active.chat, active.id, active.value, availableSkills, removedImages)) cancel()
    else setEdit({ ...active, error: t('无法保存：消息为空或超过大小上限。') })
  }
  const remove = () => {
    if (!active) return
    useCodex.getState().removePendingSend(active.chat, active.id)
    cancel()
  }

  const change = (value: string) => setEdit((current) => current
    ? { ...current, value, images: retainDraftAttachments(current.value, value, current.images), error: null } : current)
  const onRemoveAttachment = (id: string) => setEdit((current) => {
    const image = current?.images.find(({ index }) => String(index) === id)
    return current && image ? {
      ...current, value: removePlaceholder(current.value, image.name), images: current.images.filter((item) => item !== image), error: null,
    } : current
  })
  const clearError = () => setEdit((current) => current?.error ? { ...current, error: null } : current)

  const attach = { attachments, imageSupport: { allowed: true, reason: null }, onRemoveAttachment }
  return { active, begin, change, clearError, attach, actions: active ? { id: active.id, canSave, save, cancel, remove } : undefined }
}
