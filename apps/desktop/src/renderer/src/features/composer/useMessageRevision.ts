import { attachmentReferenceText, splitDraftQuotes, uniqueImageName } from '@qn/codex-client'
import { useState } from 'react'
import { create } from 'zustand'

/** 编辑时新加的图片。file 供终端聊天上传到目标机。 */
export type AddedImage = { name: string; dataUrl: string; file: File }
export type AddedImages = { images: AddedImage[]; problem?: string }

type RevisionDraft = ReturnType<typeof splitDraftQuotes> & {
  removedImages?: readonly number[]
  addedImages?: readonly AddedImage[]
  /** 仍在读取的图片批次，读完前不能发送。 */
  readingImages?: readonly symbol[]
  imageProblem?: string
  saving?: boolean
  failed?: boolean
  attempt?: symbol
}
type UpdateDraft = (draft: RevisionDraft | null) => RevisionDraft | null

// 消息历史会在切换对话和分页时卸载。草稿在当前窗口内按消息保留。
const useRevisionDrafts = create<ReadonlyMap<string, RevisionDraft>>(() => new Map())

// 终端的发送确认可能晚于编辑器超时。只撤下本次仍未被改动的编辑稿。
export function lateRevisionConfirmation(scope: string, itemId: string) {
  const key = JSON.stringify([scope, itemId])
  const attempt = useRevisionDrafts.getState().get(key)?.attempt
  return () => useRevisionDrafts.setState((drafts) => {
    if (!attempt || drafts.get(key)?.attempt !== attempt) return drafts
    const updated = new Map(drafts)
    updated.delete(key)
    return updated
  }, true)
}

/**
 * 本作用域内是否有以 / 开头的编辑稿。终端聊天按需加载技能列表，编辑重发技能时也要拿到。
 */
export function useRevisionSlashDraft(scope: string | undefined): boolean {
  const prefix = scope === undefined ? null : `[${JSON.stringify(scope)},`
  return useRevisionDrafts((drafts) => {
    if (prefix === null) return false
    for (const [key, draft] of drafts) {
      if (key.startsWith(prefix) && draft.body.trimStart().startsWith('/')) return true
    }
    return false
  })
}

export function useMessageRevision(scope: string | undefined, itemId: string) {
  const key = scope === undefined ? null : JSON.stringify([scope, itemId])
  const saved = useRevisionDrafts((drafts) => key === null ? null : drafts.get(key) ?? null)
  const [local, setLocal] = useState<RevisionDraft | null>(null)
  const draft = key === null ? local : saved

  function update(change: UpdateDraft) {
    if (key === null) {
      setLocal(change)
      return
    }
    useRevisionDrafts.setState((drafts) => {
      const current = drafts.get(key) ?? null
      const next = change(current)
      if (next === current) return drafts
      const updated = new Map(drafts)
      if (next) updated.set(key, next)
      else updated.delete(key)
      return updated
    }, true)
  }

  return {
    draft,
    begin: (text: string, skills: readonly string[]) => update((current) => current ?? splitDraftQuotes(text, skills)),
    cancel: () => update((current) => current?.saving ? current : null),
    /** removedImages 是原消息附图的序号，随正文一起更新。 */
    setBody: (body: string, removedImages?: readonly number[]) => update((current) => current && {
      ...current, body, removedImages: removedImages ?? current.removedImages, attempt: undefined,
      // 与输入框一致：删掉最后一个标签，同时移除它代表的图片。
      addedImages: current.addedImages?.filter(({ name }) => {
        const label = attachmentReferenceText(name)
        return !current.body.includes(label) || body.includes(label)
      }) }),
    /** 读完图片后由 insert 写入正文标签。读取期间取消编辑则丢弃。 */
    async addImages(read: Promise<AddedImages>, taken: readonly string[], insert: (body: string, names: string[]) => string) {
      const batch = Symbol()
      update((current) => current && { ...current, readingImages: [...current.readingImages ?? [], batch], imageProblem: undefined })
      const { images, problem } = await read
      update((current) => {
        if (!current?.readingImages?.includes(batch)) return current
        const names = [...taken, ...(current.addedImages ?? []).map(({ name }) => name),
          ...Array.from(current.body.matchAll(/\[([^\]\n]+)\]/g), (match) => match[1]!)]
        const added = images.map((image) => {
          const name = uniqueImageName(image.name, names)
          names.push(name)
          return { ...image, name }
        })
        return { ...current, body: insert(current.body, added.map(({ name }) => name)), attempt: undefined, imageProblem: problem,
          addedImages: [...current.addedImages ?? [], ...added], readingImages: current.readingImages.filter((entry) => entry !== batch) }
      })
    },
    setQuotes: (change: (quotes: RevisionDraft['quotes']) => RevisionDraft['quotes']) =>
      update((current) => current && { ...current, quotes: change(current.quotes), attempt: undefined }),
    async submit(send: () => Promise<boolean>) {
      const current = key === null ? draft : useRevisionDrafts.getState().get(key)
      if (!current || current.saving || current.readingImages?.length) return
      update(() => ({ ...current, saving: true, failed: false, attempt: Symbol() }))
      let sent = false
      try {
        sent = await send()
      } finally {
        update((latest) => sent || !latest ? null : { ...latest, saving: false, failed: true })
      }
    },
  }
}
