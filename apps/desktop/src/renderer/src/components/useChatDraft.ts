import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { addDraftQuote, mergeDraftInput, retainDraftAttachments, t, takeSkillTokens, translateMessage } from '@qn/codex-client'
import type { AgentKind, Target } from '../../../shared/backendApi'
import { buildAnnotatedMessage, type Annotation, type AnnotationEdit } from '../lib/annotations'
import {
  attachmentsBlocking, buildUserInput, composeMessageText, imagePlaceholder, insertImagePlaceholders, insertInPlaceholderOrder, isImageFile,
  MAX_ATTACHMENTS, MAX_FILE_BYTES, removePlaceholder, stripAttachmentPlaceholders, uniqueImageName, type Attachment, type SkillRef,
} from '../lib/attachments'
import { readImage, uploadToTarget } from '../lib/attachmentIo'
import { flushChatDrafts, loadChatDrafts, saveChatDrafts, type ChatDraft } from '../lib/chatDraftStorage'
import { friendlyError } from '../lib/errors'
import type { ModelPrefs } from '../lib/models'
import { startConversation } from '../features/terminal/agentConversation'
import { takeHandoffDraft, useHandoff } from '../features/handoff/handoffStore'
import { screenFiles, useImageSupport, type ImageSupport } from '../features/composer'
import type { DraftClipboardAttachment } from '../features/composer/draftClipboard'
import { composerDraftKey, currentSideKey, useCodex, type SendMode } from '../store/codex'
import { draftExcerpt, publishMainDrafts, rememberNewChatAgent, useMainDrafts } from '../store/draftMarks'

type Draft = ChatDraft
type PendingImage = DraftClipboardAttachment & { id: string }
const emptyDraft: Draft = { text: '', annotations: [], attachments: [], skills: {} }
const emptySkills: SkillRef[] = []

function hasDraft(draft: Draft): boolean {
  return !!(draft.text || draft.annotations.length || draft.attachments.length ||
    Object.values(draft.skills).some((skills) => skills?.length))
}

/** Whitespace alone is kept as a draft but is not worth marking in the chat list. */
const hasUnsent = (draft: Draft) => hasDraft({ ...draft, text: draft.text.trim() })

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
  const sendingDraftKeys = useRef(new Set<string>())
  const [startingTerminal, setStartingTerminal] = useState(false)
  // Only the main chat panel sends through sendAndFollow. Side chats keep their drafts in the store.
  const isMain = !!sendAndFollow
  const [restored] = useState(() => isMain ? loadChatDrafts() : null)
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => restored?.drafts ?? {})
  useEffect(() => {
    if (!restored) return
    for (const [key, agent] of Object.entries(restored.agents)) rememberNewChatAgent(key, agent)
    if (restored.dropped) useCodex.setState({
      notice: t('已恢复上次未发送的草稿，其中 {count} 个图片或未传完的附件没有保留，请重新添加', { count: restored.dropped }),
    })
    window.addEventListener('pagehide', flushChatDrafts)
    return () => {
      window.removeEventListener('pagehide', flushChatDrafts)
      flushChatDrafts()
    }
  }, [restored])
  useEffect(() => {
    if (isMain) saveChatDrafts(drafts, useMainDrafts.getState().newChatAgents)
  }, [isMain, drafts])
  useEffect(() => {
    if (isMain) publishMainDrafts(Object.fromEntries(Object.entries(drafts).filter(([, draft]) => hasUnsent(draft))
      .map(([key, draft]) => [key, draftExcerpt({ ...draft, skills: Object.values(draft.skills).flat() })])))
  }, [isMain, drafts])
  useEffect(() => {
    if (isMain) return () => publishMainDrafts({})
  }, [isMain])
  useEffect(() => {
    if (isMain && currentThreadId === null) rememberNewChatAgent(draftKey, currentAgent)
  }, [isMain, currentThreadId, draftKey, currentAgent])
  const side = useCodex((state) => sideDraft ? state.sideChats[draftKey] : undefined)
  const localDraft = drafts[draftKey] ?? emptyDraft
  const draft = side?.draft ?? localDraft.text
  const annotations = side?.annotations ?? localDraft.annotations
  const attachments = side?.attachments ?? localDraft.attachments
  const skills = side?.skills ?? localDraft.skills[currentAgent] ?? emptySkills
  const attachmentKey = sideDraft?.id ?? draftKey
  const isCurrentDraft = () => {
    const state = useCodex.getState()
    return sideDraft ? currentSideKey(state) === draftKey && state.sideChats[draftKey]?.draftId === sideDraft.id && state.sideChats[draftKey]?.open
      : draftKey === composerDraftKey(state)
  }
  const updateDraft = (change: (previous: Draft) => Draft) => {
    if (sideDraft) {
      useCodex.getState().updateSideDraft(draftKey, sideDraft.id, (current) => {
        const next = change({ text: current.draft, annotations: current.annotations,
          attachments: current.attachments ?? emptyDraft.attachments, skills: { [currentAgent]: current.skills } })
        return { draft: next.text, attachments: next.attachments, skills: next.skills[currentAgent] }
      })
      return
    }
    setDrafts((previous) => {
      const next = change(previous[draftKey] ?? emptyDraft)
      const drafts = { ...previous }
      if (hasDraft(next)) drafts[draftKey] = next
      else delete drafts[draftKey]
      return drafts
    })
  }
  const setAnnotations = (change: (items: Annotation[]) => Annotation[]) =>
    updateDraft((item) => ({ ...item, annotations: change(item.annotations) }))
  const setSkills = (skills: SkillRef[]) =>
    updateDraft((item) => ({ ...item, skills: { ...item.skills, [currentAgent]: skills } }))
  const imageSupport = useImageSupport(currentTargetId, currentAgent, !!currentTargetId, currentThreadId, sideDraft?.model)

  const { setDraft, attach, addAttachments, removeAttachment } = useDraftAttachments({
    draft, attachments, attachmentKey, currentTargetId, targets, imageSupport, updateDraft, isCurrentDraft,
    blocked: () => sending || (!currentThreadId && sendingDraftKeys.current.has(draftKey)), open: side?.open,
  })

  const knownSkills = useMemo(() => [...skills, ...(skillList?.items ?? [])], [skills, skillList?.items])
  const addAnnotation = (quote: string, comment: string, screenshotId?: string) => {
    annotationCounter.current += 1
    const id = `annotation-${annotationCounter.current}`
    setAnnotations((prev) => addDraftQuote(prev, { id, quote, comment, screenshotId }))
  }

  const editAnnotation = (id: string, change: AnnotationEdit) =>
    setAnnotations((prev) => prev.map((item) => item.id === id ? { ...item, ...change } : item))

  const removeAnnotation = (id: string) => {
    const screenshotId = annotations.find((item) => item.id === id)?.screenshotId
    if (screenshotId) removeAttachment(screenshotId)
    setAnnotations((prev) => prev.filter((item) => item.id !== id))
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
    if (input.length === 0 || sendingDraftKeys.current.has(draftKey)) return false
    const sent: Draft = { text, annotations, attachments, skills: { [currentAgent]: skills } }
    const merge = (earlier: Draft, later: Draft): Draft => ({
      ...mergeDraftInput(earlier, later),
      annotations: [...earlier.annotations, ...later.annotations],
      skills: { ...earlier.skills, ...later.skills,
        [currentAgent]: [...new Set([...(earlier.skills[currentAgent] ?? []), ...(later.skills[currentAgent] ?? [])])] },
    })
    let createdKey: string | null = null
    // React 可能延后执行草稿更新。以本次独有的对象标记恢复的原稿，后续编辑或合并过的草稿绝不清除。
    const restored = { ...sent }
    const onLateDelivery = () => setDrafts(previous => {
      const key = createdKey ?? draftKey
      if (previous[key] !== restored) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
    let accepted = false
    sendingDraftKeys.current.add(draftKey)
    updateDraft((current) => ({
      text: current.text === text ? '' : stripAttachmentPlaceholders(current.text, attachments),
      annotations: current.annotations.filter((item) => !annotations.includes(item)),
      attachments: current.attachments.filter((item) => !attachments.includes(item)),
      skills: { ...current.skills, [currentAgent]: current.skills[currentAgent]?.filter((item) => !skills.includes(item)) },
    }))
    try {
      accepted = await sendAndFollow(message, { input, mode, onLateDelivery, onThreadCreated: (threadId) => {
        createdKey = JSON.stringify([currentTargetId, currentCwd, currentAgent, threadId])
      } })
    } catch (error) {
      const state = useCodex.getState()
      if (composerDraftKey(state) === (createdKey ?? draftKey)) {
        useCodex.setState({ error: friendlyError(error, t('发送消息失败')) })
      }
    } finally {
      sendingDraftKeys.current.delete(draftKey)
    }
    // 新草稿的第一轮可能在建会话后发送失败，重试内容要留在已创建的会话里。
    setDrafts((previous) => {
      if (accepted && (!createdKey || !previous[draftKey])) return previous
      const source = previous[draftKey] ?? emptyDraft
      const unsent = accepted ? source : merge(sent, source)
      const next = { ...previous }
      delete next[draftKey]
      const remaining = createdKey ? { ...unsent, skills: { [currentAgent]: unsent.skills[currentAgent] } } : unsent
      if (hasDraft(remaining)) {
        const key = createdKey ?? draftKey
        const dest = next[key]
        next[key] = dest ? merge(remaining, dest) : !accepted && !hasDraft(source) ? restored : remaining
      }
      return next
    })
    return accepted
  }

  /** 首条消息交给新的终端聊天。终端接收前草稿原样保留，上传或启动失败时可直接重试。 */
  const submitToTerminal = async (text: string): Promise<boolean> => {
    if (!currentTargetId || !currentCwd || sendingDraftKeys.current.has(draftKey)) return false
    if (!text.trim() && !attachments.length && !annotations.length) return false
    const targetId = currentTargetId
    const revision = useCodex.getState().access.draftRevision
    sendingDraftKeys.current.add(draftKey)
    setStartingTerminal(true)
    try {
      const files = await Promise.all(attachments.map(async (item) => {
        if (item.kind === 'file' && item.targetPath) return { name: item.name, path: item.targetPath }
        if (!item.sourceFile) throw new Error(t('附件上传失败'))
        const local = targets.find((target) => target.id === targetId)?.kind === 'local' && window.qn?.pathForFile?.(item.sourceFile)
        return { name: item.name, path: local || await uploadToTarget(targetId, item.sourceFile) }
      }))
      const state = useCodex.getState()
      // 上传期间切换了项目、对话或 Agent，不再替用户启动。
      if (!isCurrentDraft() || state.currentAgent !== currentAgent || state.access.draftRevision !== revision) return false
      return startConversation({ agent: currentAgent, targetId, cwd: currentCwd, firstMessage: {
        draft: { text, files, ...(annotations.length ? { annotations: annotations.map(({ quote, comment }) => ({ quote, comment })) } : {}) },
        onAccepted: () => updateDraft((current) => ({
          text: current.text === text ? '' : stripAttachmentPlaceholders(current.text, attachments),
          annotations: current.annotations.filter((item) => !annotations.includes(item)),
          attachments: current.attachments.filter((item) => !attachments.includes(item)),
          skills: { ...current.skills, [currentAgent]: undefined },
        })),
      } }) === 'terminal'
    } catch (error) {
      if (isCurrentDraft()) useCodex.setState({ error: friendlyError(error, t('附件上传失败')) })
      return false
    } finally {
      sendingDraftKeys.current.delete(draftKey)
      setStartingTerminal(false)
    }
  }

  const addBrowserAnnotation = (quote: string, comment: string, screenshot?: File): boolean => {
    if (!quote.trim() || !isCurrentDraft() || sending || sendingDraftKeys.current.has(draftKey)) return false
    const attachment = screenshot && imageSupport.allowed ? addAttachments([{ file: screenshot, name: screenshot.name }])[0] : undefined
    if (attachment) {
      updateDraft((item) => ({
        ...item,
        text: insertImagePlaceholders(item.text, [attachment.name]).value,
      }))
    }
    // 用附件 id 绑定截图，避免用户移除截图后添加的同名文件被误删。
    addAnnotation(quote, comment, attachment?.id)
    return true
  }

  // 迁移来的对话预填说明和记录附件，已有草稿保留在后面。
  const handoffPending = useHandoff((state) => !sideDraft && draftKey in state.drafts)
  useLayoutEffect(() => {
    const incoming = handoffPending ? takeHandoffDraft(draftKey) : undefined
    if (!incoming) return
    const { name, path, size } = incoming.file
    updateDraft((item) => ({
      ...item,
      text: incoming.text + item.text,
      attachments: [{ id: `handoff-${path}`, kind: 'file', name, size, localPath: '', targetPath: path, status: 'ready' }, ...item.attachments],
    }))
  }, [handoffPending, draftKey])

  return {
    draft, annotations, skills, knownSkills, setDraft, setSkills, addAnnotation, addBrowserAnnotation, editAnnotation, removeAnnotation, submit, submitToTerminal, startingTerminal,
    attach,
  }
}

type AttachmentDraft = Pick<Draft, 'text' | 'attachments'>

/** 主草稿和排队编辑稿各自持有读图任务，按草稿标识隔离异步回写。 */
export function useDraftAttachments<T extends AttachmentDraft>({
  draft, attachments, attachmentKey, currentTargetId, targets, imageSupport, updateDraft, isCurrentDraft, blocked, open,
}: {
  draft: string
  attachments: Attachment[]
  attachmentKey: string | symbol
  currentTargetId: string | null
  targets: readonly Target[]
  imageSupport: ImageSupport
  updateDraft: (change: (current: T) => T) => void
  isCurrentDraft: () => boolean
  blocked?: () => boolean
  open?: boolean
}) {
  const [readingImages, setReadingImages] = useState(0)
  const attachmentReads = useRef(new Map<string | symbol, Map<string, PendingImage>>())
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
  const setAttachments = (change: (items: Attachment[]) => Attachment[]) =>
    updateDraft((item) => ({ ...item, attachments: change(item.attachments) }))
  const notify = (message: string) => useCodex.setState({ notice: message })

  const patchAttachment = (id: string, patch: Partial<Attachment>) =>
    setAttachments((prev) => prev.map((item) => (item.id === id ? ({ ...item, ...patch } as Attachment) : item)))

  const addAttachments = (sources: DraftClipboardAttachment[], fromTarget?: string): Pick<Attachment, 'id' | 'name'>[] => {
    if (!currentTargetId || blocked?.()) {
      if (fromTarget) notify(t('正在发送另一条消息，请稍后重试'))
      return []
    }
    const targetId = currentTargetId
    const pending = attachmentReads.current.get(attachmentKey) ?? new Map<string, PendingImage>()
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
    const added: Pick<Attachment, 'id' | 'name'>[] = []
    for (const { source: { file, name: preferredName, ready } } of accepted.slice(0, room)) {
      const id = 'att-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7)
      const image = isImageFile(file)
      if (!image && file.size > MAX_FILE_BYTES) {
        notify(t('{name} 超过 {size} MB，未添加', { name: file.name, size: MAX_FILE_BYTES / 1024 / 1024 }))
        continue
      }
      const name = uniqueImageName(preferredName, taken)
      taken.add(name)
      added.push({ id, name })
      // 同目标的文件可以沿用已有路径，图片可以直接重用已读入的数据。
      if (ready && (ready.kind === 'image' || fromTarget === targetId)) {
        setAttachments((prev) => [...prev, { ...ready, id, name }])
        continue
      }
      if (image) {
        const reading = { id, name, file }
        pending.set(name, reading)
        attachmentReads.current.set(attachmentKey, pending)
        setReadingImages(pending.size)
        void readImage(file)
          .then(({ dataUrl, size }) => {
            if (pending.get(name) !== reading) return
            updateDraft((item) => item.text.includes(imagePlaceholder(name))
              ? { ...item, attachments: insertInPlaceholderOrder(item.attachments, { id, kind: 'image', name, size, dataUrl, sourceFile: file }, item.text) }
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
    return added
  }

  const clipboardAttachments = (): DraftClipboardAttachment[] => [
    ...Array.from(attachmentReads.current.get(attachmentKey)?.values() ?? [], ({ name, file }) => ({ name, file })),
    ...attachments.flatMap((item) => item.sourceFile ? [{
      name: item.name, file: item.sourceFile,
      ready: item.kind === 'image' || item.status === 'ready' ? item : undefined,
    }] : []),
  ]

  const removeAttachment = (id: string) => {
    const pending = attachmentReads.current.get(attachmentKey)
    const reading = pending && [...pending.values()].find((item) => item.id === id)
    if (pending && reading) {
      pending.delete(reading.name)
      if (!pending.size) attachmentReads.current.delete(attachmentKey)
      setReadingImages(pending.size)
    }
    updateDraft((item) => {
      const name = item.attachments.find((entry) => entry.id === id)?.name ?? reading?.name
      return name ? {
        ...item,
        text: removePlaceholder(item.text, name),
        attachments: item.attachments.filter((entry) => entry.id !== id),
      } : item
    })
  }

  // 切换草稿后只跟踪当前输入框的读图进度。
  useLayoutEffect(() => {
    setReadingImages(attachmentReads.current.get(attachmentKey)?.size ?? 0)
  }, [attachmentKey, open])

  return {
    setDraft, addAttachments, removeAttachment,
    attach: {
      attachments, imageSupport,
      onAddFiles: (files: File[]) => addAttachments(files.map((file) => ({ file, name: file.name }))).map(({ name }) => name),
      onRemoveAttachment: removeAttachment,
      clipboard: { getAttachments: clipboardAttachments, paste: (sources: DraftClipboardAttachment[], fromTarget: string) =>
        addAttachments(sources, fromTarget).map(({ name }) => name) },
      blockedReason: readingImages > 0 ? t('正在读取图片…') : attachmentsBlocking(attachments),
    },
  }
}
