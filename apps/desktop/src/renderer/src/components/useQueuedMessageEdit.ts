import { useCallback, useEffect, useRef, useState } from 'react'
import { attachmentDraftText, queuedMessageDraft, queuedMessageFiles, t, type AddedQueueAttachment, type QueuedMessageSkill } from '@qn/codex-client'
import type { Target } from '../../../shared/backendApi'
import type { Attachment } from '../lib/attachments'
import type { ImageSupport } from '../features/composer'
import { useDraftAttachments } from './useChatDraft'
import { dataUrlBytes } from '../lib/attachmentIo'
import { pendingSendKey, useCodex } from '../store/codex'
import type { ChatAddress, PendingSend } from '../store/codexState'

type Edit = {
  key: string
  chat: ChatAddress
  id: number
  initial: string
  text: string
  session: symbol
  initialAttachments: Attachment[]
  attachments: Attachment[]
  error: string | null
}

export function useQueuedMessageEdit(chatKey: string | null, targets: readonly Target[], imageSupport: ImageSupport, availableSkills?: readonly QueuedMessageSkill[]) {
  const [edit, setEdit] = useState<Edit | null>(null)
  const release = useRef<(() => void) | null>(null)
  const exists = useCodex((state) => !!edit && state.pendingSends[edit.key]?.some((item) => item.id === edit.id))
  const active = edit && edit.key === chatKey && exists ? edit : null
  const session = active?.session
  const resume = release.current
  const { setDraft: change, attach } = useDraftAttachments<Edit>({
    draft: active?.text ?? '', attachments: active?.attachments ?? [], attachmentKey: session ?? '',
    currentTargetId: active?.chat.targetId ?? null, targets, imageSupport,
    isCurrentDraft: () => !!session && release.current === resume,
    updateDraft: (update) => setEdit((current) => current && current.session === session
      ? { ...update(current), error: null } : current),
  })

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
    const files = queuedMessageFiles(item.input)
    const text = attachmentDraftText(draft.text, files)
    const attachments: Attachment[] = [
      ...draft.images.map(({ index, name, dataUrl }) => ({
        id: String(index), kind: 'image' as const, name, dataUrl, size: dataUrlBytes(dataUrl),
      })),
      ...files.map(({ index, name, path }) => ({
        id: String(index), kind: 'file' as const, name, localPath: '', targetPath: path, status: 'ready' as const,
      })),
    ]
    setEdit({ key, chat, id: item.id, session: Symbol(), initial: text, text, initialAttachments: attachments, attachments, error: null })
    return true
  }

  const removed = active?.initialAttachments.filter((item) => !active.attachments.includes(item)).map(({ id }) => Number(id)) ?? []
  const added = active?.attachments.filter((item) => !active.initialAttachments.includes(item)) ?? []
  const canSave = !!active && !attach.blockedReason && (active.text !== active.initial || !!removed.length || !!added.length)
  const save = () => {
    if (!active || !canSave) return
    const additions = added.map((item): AddedQueueAttachment => item.kind === 'image'
      ? { name: item.name, dataUrl: item.dataUrl } : { name: item.name, path: item.targetPath! })
    if (useCodex.getState().editPendingSend(active.chat, active.id, active.text, availableSkills, removed, additions)) cancel()
    else setEdit({ ...active, error: t('无法保存：消息为空或超过大小上限。') })
  }
  const remove = () => {
    if (!active) return
    useCodex.getState().removePendingSend(active.chat, active.id)
    cancel()
  }

  const clearError = () => setEdit((current) => current?.error ? { ...current, error: null } : current)

  return { active, begin, change, clearError, attach, actions: active ? { id: active.id, canSave, save, cancel, remove } : undefined }
}
