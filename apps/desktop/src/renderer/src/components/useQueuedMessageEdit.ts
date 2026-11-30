import { useCallback, useEffect, useRef, useState } from 'react'
import { formatQueuedMessageText, t, type QueuedMessageSkill } from '@qn/codex-client'
import { pendingSendKey, useCodex } from '../store/codex'
import type { ChatAddress, PendingSend } from '../store/codexState'

type Edit = {
  key: string
  chat: ChatAddress
  id: number
  initial: string
  value: string
  error: string | null
}

export function useQueuedMessageEdit(chatKey: string | null, availableSkills?: readonly QueuedMessageSkill[]) {
  const [edit, setEdit] = useState<Edit | null>(null)
  const release = useRef<(() => void) | null>(null)
  const exists = useCodex((state) => !!edit && state.pendingSends[edit.key]?.some((item) => item.id === edit.id))
  const active = edit && edit.key === chatKey && exists ? edit : null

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
    const initial = formatQueuedMessageText(item.text, item.input, { trim: false })
    setEdit({ key, chat, id: item.id, initial, value: initial, error: null })
    return true
  }

  const canSave = !!active && active.value !== active.initial
  const save = () => {
    if (!active || !canSave) return
    if (useCodex.getState().editPendingSend(active.chat, active.id, active.value, availableSkills)) cancel()
    else setEdit({ ...active, error: t('无法保存：消息为空或超过大小上限。') })
  }

  const change = (value: string) => setEdit((current) => current ? { ...current, value, error: null } : current)
  const clearError = () => setEdit((current) => current?.error ? { ...current, error: null } : current)

  return { active, begin, change, clearError, actions: active ? { id: active.id, canSave, save, cancel } : undefined }
}
