import { useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { retainDraftAttachments, t, takeSkillTokens, translateMessage } from '@qn/codex-client'
import type { AgentKind, Target } from '../../../shared/backendApi'
import { buildAnnotatedMessage, type Annotation } from '../lib/annotations'
import {
  attachmentsBlocking, buildUserInput, composeMessageText, imagePlaceholder, insertImagePlaceholders, isImageFile,
  MAX_ATTACHMENTS, MAX_FILE_BYTES, removePlaceholder, stripAttachmentPlaceholders, uniqueImageName, type Attachment, type SkillRef,
} from '../lib/attachments'
import { readImage, uploadToTarget } from '../lib/attachmentIo'
import { friendlyError } from '../lib/errors'
import type { ModelPrefs } from '../lib/models'
import { screenFiles, useImageSupport } from '../features/composer'
import type { DraftClipboardAttachment } from '../features/composer/draftClipboard'
import { composerDraftKey, currentChatKey, useCodex, type SendMode } from '../store/codex'

type Draft = {
  text: string
  annotations: Annotation[]
  attachments: Attachment[]
  skills: Partial<Record<AgentKind, SkillRef[]>>
}
const emptyDraft: Draft = { text: '', annotations: [], attachments: [], skills: {} }
const emptySkills: SkillRef[] = []

function hasDraft(draft: Draft): boolean {
  return !!(draft.text || draft.annotations.length || draft.attachments.length ||
    Object.values(draft.skills).some((skills) => skills?.length))
}

export function useChatDraft({ draftKey, currentTargetId, currentThreadId, currentAgent, currentCwd, skillList, targets, sending, sendAndFollow, sideDraft }: {
  draftKey: string
  currentTargetId: string | null
  currentThreadId: string | null
  currentAgent: AgentKind
  currentCwd: string | null
  skillList?: { items: readonly SkillRef[] }
  targets: readonly Target[]
  sending: boolean
  sendAndFollow?: ReturnType<typeof useCodex.getState>['send']
  sideDraft?: { id: symbol; model?: ModelPrefs; follow: () => void }
}) {
  const annotationCounter = useRef(0)
  const sendingDraftKey = useRef<string | null>(null)
  const [readingImages, setReadingImages] = useState(0)
  const attachmentReads = useRef(new Map<string | symbol, Map<string, DraftClipboardAttachment>>())
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const side = useCodex((state) => sideDraft ? state.sideChats[draftKey] : undefined)
  const localDraft = drafts[draftKey] ?? emptyDraft
  const draft = side?.draft ?? localDraft.text
  const annotations = side?.annotations ?? localDraft.annotations
  const attachments = side?.attachments ?? localDraft.attachments
  const skills = side?.skills ?? localDraft.skills[currentAgent] ?? emptySkills
  const attachmentKey = sideDraft?.id ?? draftKey
  const isCurrentDraft = () => {
    const state = useCodex.getState()
    return sideDraft ? currentChatKey(state) === draftKey && state.sideChats[draftKey]?.draftId === sideDraft.id && state.sideChats[draftKey]?.open
      : draftKey === composerDraftKey(state)
  }
  const updateDraft = (change: (previous: Draft) => Draft, key = draftKey) => {
    if (sideDraft) {
      useCodex.getState().updateSideDraft(key, sideDraft.id, (current) => {
        const next = change({ text: current.draft, annotations: current.annotations,
          attachments: current.attachments ?? emptyDraft.attachments, skills: { [currentAgent]: current.skills } })
        return { draft: next.text, attachments: next.attachments, skills: next.skills[currentAgent] }
      })
      return
    }
    if (key.startsWith('draft:') && key !== composerDraftKey(useCodex.getState()) && key !== sendingDraftKey.current) {
      return
    }
    setDrafts((previous) => {
      const next = change(previous[key] ?? emptyDraft)
      const drafts = { ...previous }
      if (hasDraft(next)) drafts[key] = next
      else delete drafts[key]
      return drafts
    })
  }
  const setDraft = (value: string) => {
    const pending = attachmentReads.current.get(attachmentKey)
    if (pending) {
      for (const name of pending.keys()) {
        if (!value.includes(imagePlaceholder(name))) pending.delete(name)
      }
      if (!pending.size) attachmentReads.current.delete(attachmentKey)
      setReadingImages(pending.size)
    }
    updateDraft((item) => ({
      ...item,
      text: value,
      attachments: retainDraftAttachments(item.text, value, item.attachments),
    }))
  }
  const setAnnotations = (change: (items: Annotation[]) => Annotation[]) =>
    updateDraft((item) => ({ ...item, annotations: change(item.annotations) }))
  const [highlights, setHighlights] = useState<Record<string, Range>>({})
  const highlightRanges = useMemo(() => Object.values(highlights), [highlights])
  const setAttachments = (change: (items: Attachment[]) => Attachment[]) =>
    updateDraft((item) => ({ ...item, attachments: change(item.attachments) }))
  const setSkills = (skills: SkillRef[]) =>
    updateDraft((item) => ({ ...item, skills: { ...item.skills, [currentAgent]: skills } }))
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const imageSupport = useImageSupport(currentTargetId, currentAgent, !!currentTargetId, currentThreadId, sideDraft?.model)

  const knownSkills = useMemo(() => [...skills, ...(skillList?.items ?? [])], [skills, skillList?.items])
  // 换会话后原消息节点会卸载，引用文本仍由对应的草稿保存。
  useLayoutEffect(() => {
    setHighlights({})
  }, [draftKey])

  const addAnnotation = (quote: string, comment: string, range?: Range) => {
    annotationCounter.current += 1
    const id = `annotation-${annotationCounter.current}`
    setAnnotations((prev) => [...prev, { id, quote, comment }])
    if (range) setHighlights((prev) => ({ ...prev, [id]: range }))
  }

  const removeAnnotation = (id: string) => {
    setAnnotations((prev) => prev.filter((item) => item.id !== id))
    setHighlights((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const submit = async (text: string, mode: SendMode): Promise<boolean> => {
    if (sideDraft) {
      if (!isCurrentDraft()) return false
      sideDraft.follow()
      return useCodex.getState().sendSide(text, mode, knownSkills)
    }
    if (!sendAndFollow) return false
    // 手输的已知技能也随消息发送。已选技能优先，保留当时选中的同名技能路径。
    const { skills: used } = takeSkillTokens(text, knownSkills)
    const message = buildAnnotatedMessage(annotations, composeMessageText(text, attachments))
    const input = buildUserInput(message, attachments, used)
    const newDraft = currentThreadId === null
    if (input.length === 0 || (newDraft && sendingDraftKey.current)) return false
    let createdKey: string | null = null
    let accepted = false
    if (newDraft) sendingDraftKey.current = draftKey
    try {
      accepted = await sendAndFollow(message, { input, mode, onThreadCreated: (threadId) => {
        createdKey = JSON.stringify([currentTargetId, currentCwd, currentAgent, threadId])
      } })
    } catch (error) {
      const state = useCodex.getState()
      if (composerDraftKey(state) === (createdKey ?? draftKey)) {
        useCodex.setState({ error: friendlyError(error, t('发送消息失败')) })
      }
    } finally {
      if (newDraft) sendingDraftKey.current = null
    }
    const restoreDraft = !newDraft || createdKey !== null || draftKey === composerDraftKey(useCodex.getState())
    // 新草稿的第一轮可能在建会话后发送失败，重试内容要留在已创建的会话里。
    setDrafts((previous) => {
      const source = previous[draftKey]
      if (!source) return previous
      const next = { ...previous }
      delete next[draftKey]
      const unsent = accepted ? {
        text: source.text === text ? '' : stripAttachmentPlaceholders(source.text, attachments),
        annotations: source.annotations.filter((item) => !annotations.includes(item)),
        attachments: source.attachments.filter((item) => !attachments.includes(item)),
        skills: {
          ...source.skills,
          [currentAgent]: source.skills[currentAgent]?.filter((item) => !skills.includes(item)),
        },
      } : source
      const remaining = createdKey ? { ...unsent, skills: { [currentAgent]: unsent.skills[currentAgent] } } : unsent
      if (restoreDraft && hasDraft(remaining)) {
        const key = createdKey ?? draftKey
        const dest = next[key]
        next[key] = dest ? {
          text: [remaining.text, dest.text].filter(Boolean).join('\n\n'),
          annotations: [...remaining.annotations, ...dest.annotations],
          attachments: [...remaining.attachments, ...dest.attachments],
          skills: {
            [currentAgent]: [...new Set([...(remaining.skills[currentAgent] ?? []), ...(dest.skills[currentAgent] ?? [])])],
          },
        } : remaining
      }
      return next
    })
    if (!accepted) return false
    setHighlights((previous) => Object.fromEntries(Object.entries(previous)
      .filter(([id]) => !annotations.some((item) => item.id === id))))
    return true
  }

  const notify = (message: string) => useCodex.setState({ notice: message })

  const patchAttachment = (id: string, patch: Partial<Attachment>) =>
    setAttachments((prev) => prev.map((item) => (item.id === id ? ({ ...item, ...patch } as Attachment) : item)))

  /** 返回通过校验的附件名（图片与文件），供输入框插入蓝色占位。 */
  const addAttachments = (sources: DraftClipboardAttachment[], fromTarget?: string): string[] => {
    if (!currentTargetId || sending || (!currentThreadId && sendingDraftKey.current)) {
      if (fromTarget) notify(t('正在发送另一条消息，请稍后重试'))
      return []
    }
    const targetId = currentTargetId
    const pending = attachmentReads.current.get(attachmentKey) ?? new Map<string, DraftClipboardAttachment>()
    const reads = pending.size
    const { accepted, rejected } = screenFiles(sources.map((source) => ({
      source, name: source.file.name, type: source.file.type, size: source.file.size,
    })), {
      existingImages: attachments.filter((item) => item.kind === 'image').length + reads,
      imagesAllowed: imageSupport.allowed,
      unsupportedReason: imageSupport.reason ?? undefined,
    })
    if (rejected.length > 0) {
      const detail = rejected
        .map((item) => t('{name}：{reason}', { name: item.name, reason: translateMessage(item.reason) }))
        .join(t('；'))
      notify(t('未添加 {count} 张图片（{detail}）', { count: rejected.length, detail }))
      if (fromTarget) return []
    }
    if (accepted.length === 0) return []
    const room = MAX_ATTACHMENTS - attachments.length - reads
    if (room <= 0 || (fromTarget && accepted.length > room)) {
      notify(t('最多添加 {max} 个附件', { max: MAX_ATTACHMENTS }))
      return []
    }
    if (accepted.length > room) notify(
      t('最多添加 {max} 个附件，已忽略多出的 {count} 个', { max: MAX_ATTACHMENTS, count: accepted.length - room }),
    )
    // 只有本机目标能直接引用本机路径；SSH 与直连目标都要先上传。
    const isLocal = targets.find((item) => item.id === targetId)?.kind === 'local'
    const taken = new Set([...pending.keys(), ...attachments.map((item) => item.name)])
    for (const [, name] of draft.matchAll(/\[([^\]\n]+)\]/g)) if (name) taken.add(name)
    const names: string[] = []
    for (const { source: { file, name: preferredName, ready } } of accepted.slice(0, room)) {
      const id = 'att-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7)
      const image = isImageFile(file)
      if (!image && file.size > MAX_FILE_BYTES) {
        notify(t('{name} 超过 {size} MB，未添加', { name: file.name, size: MAX_FILE_BYTES / 1024 / 1024 }))
        continue
      }
      const name = uniqueImageName(preferredName, taken)
      taken.add(name)
      names.push(name)
      // 同目标的文件可以沿用已有路径，图片可以直接重用已读入的数据。
      if (ready && (ready.kind === 'image' || fromTarget === targetId)) {
        setAttachments((prev) => [...prev, { ...ready, id, name }])
        continue
      }
      if (image) {
        const reading = { name, file }
        pending.set(name, reading)
        attachmentReads.current.set(attachmentKey, pending)
        setReadingImages(pending.size)
        void readImage(file)
          .then(({ dataUrl, size }) => {
            if (pending.get(name) !== reading) return
            updateDraft((item) => item.text.includes(imagePlaceholder(name))
              ? { ...item, attachments: [...item.attachments, { id, kind: 'image', name, size, dataUrl, sourceFile: file }] }
              : item)
          })
          .catch((err: unknown) => {
            if (pending.get(name) !== reading) return
            updateDraft((item) => ({ ...item, text: removePlaceholder(item.text, name) }))
            if (isCurrentDraft()) {
              notify(t('{name}：{reason}', {
                name,
                reason: err instanceof Error ? translateMessage(err.message) : t('读取失败'),
              }))
            }
          })
          .finally(() => {
            if (pending.get(name) !== reading) return
            pending.delete(name)
            if (!pending.size) attachmentReads.current.delete(attachmentKey)
            if (isCurrentDraft()) setReadingImages(attachmentReads.current.get(attachmentKey)?.size ?? 0)
          })
        continue
      }
      const localPath = window.qn?.pathForFile?.(file) ?? ''
      if (isLocal && localPath) {
        setAttachments((prev) => [
          ...prev,
          { id, kind: 'file', name, size: file.size, localPath, targetPath: localPath, status: 'ready', sourceFile: file },
        ])
        continue
      }
      setAttachments((prev) => [
        ...prev,
        { id, kind: 'file', name, size: file.size, localPath, targetPath: null, status: 'uploading', sourceFile: file },
      ])
      uploadToTarget(targetId, file)
        .then((path) => patchAttachment(id, { status: 'ready', targetPath: path }))
        .catch((err: unknown) =>
          patchAttachment(id, { status: 'error', error: err instanceof Error ? err.message : t('上传失败') }),
        )
    }
    return names
  }

  const addFiles = (files: File[]): string[] => addAttachments(files.map((file) => ({ file, name: file.name })))

  const clipboardAttachments = (): DraftClipboardAttachment[] => [
    ...(attachmentReads.current.get(attachmentKey)?.values() ?? []),
    ...attachments.flatMap((item) => item.sourceFile ? [{
      name: item.name, file: item.sourceFile,
      ready: item.kind === 'image' || item.status === 'ready' ? item : undefined,
    }] : []),
  ]

  const removeAttachment = (id: string) => updateDraft((item) => {
    const attachment = item.attachments.find((entry) => entry.id === id)
    return {
      ...item,
      text: attachment ? removePlaceholder(item.text, attachment.name) : item.text,
      attachments: item.attachments.filter((entry) => entry.id !== id),
    }
  })

  // 拖入文件：dragenter/leave 在子元素间会成对触发，用计数判断是否真正离开主区。
  const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files')
  const onDragEnter = (event: DragEvent) => {
    if (!hasFiles(event) || !currentTargetId) return
    event.preventDefault()
    dragDepth.current += 1
    setDragging(true)
  }
  const onDragLeave = (event: DragEvent) => {
    if (!hasFiles(event)) return
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragging(false)
  }
  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event)) return
    dragDepth.current = 0
    setDragging(false)
    if (event.defaultPrevented) return
    event.preventDefault()
    const names = addFiles([...event.dataTransfer.files])
    if (names.length > 0) {
      updateDraft((item) => ({
        ...item,
        text: insertImagePlaceholders(item.text, names).value,
      }))
    }
  }

  // 切换草稿后只跟踪当前输入框的读图进度。
  useLayoutEffect(() => {
    setReadingImages(attachmentReads.current.get(attachmentKey)?.size ?? 0)
    // 已开始发送的新草稿保留到 RPC 完成，以便把失败的输入留给刚创建的会话。
    const pendingKey = sendingDraftKey.current
    setDrafts((previous) => {
      const entries = Object.entries(previous)
      const kept = entries.filter(([key]) => !key.startsWith('draft:') || key === draftKey || key === pendingKey)
      return kept.length === entries.length ? previous : Object.fromEntries(kept)
    })
  }, [draftKey, attachmentKey, side?.open])

  return {
    draft, annotations, skills, knownSkills, highlightRanges, setDraft, setSkills, addAnnotation, removeAnnotation, submit,
    attach: {
      attachments, imageSupport, onAddFiles: addFiles, onRemoveAttachment: removeAttachment,
      clipboard: { getAttachments: clipboardAttachments, paste: addAttachments },
      blockedReason: readingImages > 0 ? t('正在读取图片…') : attachmentsBlocking(attachments),
    },
    dragging, hasFiles, onDragEnter, onDragLeave, onDrop,
  }
}
