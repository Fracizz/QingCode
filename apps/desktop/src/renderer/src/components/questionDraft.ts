import { useState } from 'react'

// 仅在本窗口内暂存，切换对话或题组时恢复。秘密字段不参与缓存。
const drafts = new Map<string, { scope: string; value: unknown }>()

export function discardResolvedDrafts(scope: string, active: readonly string[]) {
  for (const [key, entry] of drafts) {
    if (entry.scope === scope && !active.includes(key)) drafts.delete(key)
  }
}

export type QuestionDraftKey = { scope: string; key: string }

export function useQuestionDraft<T>(id: QuestionDraftKey | undefined, initial: T) {
  const [value, setValue] = useState<T>(() => id ? drafts.get(id.key)?.value as T ?? initial : initial)
  function update(next: T) {
    setValue(next)
    if (!id) return
    drafts.delete(id.key)
    drafts.set(id.key, { scope: id.scope, value: next })
    if (drafts.size > 64) drafts.delete(drafts.keys().next().value!)
  }
  return [value, update] as const
}
