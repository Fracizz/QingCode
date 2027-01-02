import { useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ClipboardEvent, type KeyboardEvent, type RefObject, type TextareaHTMLAttributes } from 'react'
import { insertNewline } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { AGENT_CAPABILITIES, alternateSendMode, attachmentTextPattern, exactChatCommand, hasSkillToken, inputHistory,
  inputHistoryDirection, insertSkillToken, isChatCommandDraft, planCommandTask, runningSendMode, splitComposerTokens,
  stepInputHistory, t, takeSkillTokens, type InputHistoryPosition } from '@qn/codex-client'
import { bindImageSelection } from '@qn/codex-client/browser/image-selection'
import { syncComposerMirror, type ComposerComposition } from '@qn/codex-client/browser/composer-mirror'
import type { AgentKind } from '../../../shared/backendApi'
import { consumeSlashToken, filterSlashItems, imagePlaceholder, insertImagePlaceholders, slashToken,
  type Attachment, type SkillRef, type SlashItem } from '../lib/attachments'
import { coveredTop } from '../lib/glass'
import { useRunningSend } from '../features/settings/runningSend'
import { SEND_KEY_BINDINGS } from '../features/settings/settingsModel'
import { useSetting } from '../features/settings/settingsStore'
import { applyMention, imageSendBlock, mentionToken, useMentionSearch, type ImageSupport, type MentionCandidate } from '../features/composer'
import { appendProjectMention } from '../features/composer/mentions'
import { readDraftClipboard, writeDraftClipboard, type DraftClipboardAttachment } from '../features/composer/draftClipboard'
import { appendProjectFileReference, receiveProjectMentions } from '../features/composer/projectMention'
import type { ShortcutAction } from '../features/composer/ComposerShortcutBar'
import type { ComposerShortcut } from '../features/composer/shortcuts'
import type { SendMode } from '../store/codex'
import { useDock } from '../store/dock'

export type TerminalScope = {
  targetId: string
  cwd: string
  canStop: boolean
  canQueue?: boolean
  canSteer?: boolean
  canInsert?: boolean
  inPlanMode?: boolean
  /** 终端尚未启动的主聊草稿，与普通草稿一样接收文件面板和浏览器的引用。 */
  draft?: boolean
  inputRef: RefObject<HTMLTextAreaElement | null>
}

export type AttachmentProps = {
  attachments: Attachment[]
  imageSupport: ImageSupport
  /** 返回通过校验的附件名，按添加顺序插入输入框。 */
  onAddFiles?: (files: File[]) => string[]
  onRemoveAttachment: (id: string) => void
  clipboard?: {
    getAttachments: () => DraftClipboardAttachment[]
    paste: (attachments: DraftClipboardAttachment[], fromTarget: string) => string[]
  }
  /** 还不能发送的原因（如附件上传中）。 */
  blockedReason?: string | null
}

export type SlashProps = {
  /** 斜杠菜单候选（内置命令 + 技能）；不传则不启用斜杠菜单。 */
  items: SlashItem[]
  loading?: boolean
  /** 从菜单选中的技能，按选择顺序记录。 */
  skills: SkillRef[]
  /** 发送时也识别当前项目里已加载的技能。 */
  knownSkills: readonly SkillRef[]
  onSkillsChange: (skills: SkillRef[]) => void
  onCommand: (id: string) => boolean | void
  /** 菜单每次打开时调用，用于刷新随会话变化的原生命令。 */
  onOpen?: () => void
}

export type QueuedEditActions = { id: number; canSave: boolean; save: () => void; cancel: () => void; remove: () => void }

export function useComposerEditor({
  value, onChange, onSend, agent, running, sending, compacting, compactionStarting, steerBlocked, disabled, compact,
  targetId, root, terminalScope, inputRef, inPlanMode, annotationCount, onProjectQuote, projectQuoteKey, onQueuedEditFileReference, fontSize, fontFamily,
  attach, slash, shortcuts, promptSuggestion, suggestionBoundaryRef, queuedEdit,
}: {
  value: string
  onChange: (value: string) => void
  onSend: (text: string, mode: SendMode) => void | Promise<boolean>
  agent: AgentKind
  running: boolean
  sending: boolean
  compacting: boolean
  compactionStarting: boolean
  steerBlocked: boolean
  disabled?: boolean
  compact: boolean
  targetId: string | null
  root: string | null
  terminalScope?: TerminalScope
  inputRef?: RefObject<HTMLTextAreaElement | null>
  inPlanMode: boolean
  annotationCount: number
  onProjectQuote?: (quote: string, comment?: string) => void
  projectQuoteKey?: string
  onQueuedEditFileReference?: (reference: string) => void
  fontSize: number
  fontFamily: string
  attach?: AttachmentProps
  slash?: SlashProps
  shortcuts?: { entries: readonly ComposerShortcut[]; sendBlocked: boolean; queued: boolean }
  promptSuggestion?: string
  suggestionBoundaryRef: RefObject<HTMLDivElement | null>
  queuedEdit?: QueuedEditActions
}) {
  const sendKey = useSetting((settings) => settings.general.sendKey)
  const composing = useRef<ComposerComposition | null>(null)
  const localArea = useRef<HTMLTextAreaElement>(null)
  const areaRef = terminalScope?.inputRef ?? inputRef ?? localArea
  const historyPosition = useRef<InputHistoryPosition | null>(null)
  const historyScope = targetId ? JSON.stringify([targetId, root]) : null
  const hasFocusedArea = useRef(false)
  const submittingShortcut = useRef<string | null>(null)
  const queuedSaveKeyHeld = useRef(false)
  const [pendingShortcutId, setPendingShortcutId] = useState<string | null>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const syncMirror = (area: HTMLTextAreaElement) => syncComposerMirror(area, mirrorRef.current, composing.current)
  const suggestionAnchorRef = useRef<HTMLDivElement>(null)
  const [caret, setCaret] = useState(0)
  const [dismissed, setDismissed] = useState(false)
  const [active, setActive] = useState(0)
  // composing 是 ref，组合期间要让菜单收起需要一个能触发重渲染的状态。
  const [imeActive, setImeActive] = useState(false)
  const { imageTextPattern, caretImagePattern, attachmentTokens } = useMemo(() => {
    const items = attach?.attachments ?? []
    return {
      caretImagePattern: attachmentTextPattern(items.filter((item) => item.kind === 'image').map((item) => imagePlaceholder(item.name))),
      imageTextPattern: attachmentTextPattern(items.map((item) => imagePlaceholder(item.name))),
      attachmentTokens: new Map(items.map((item) => [imagePlaceholder(item.name), item] as const)),
    }
  }, [attach?.attachments])
  useLayoutEffect(() => {
    if (areaRef.current && caretImagePattern) return bindImageSelection(areaRef.current, caretImagePattern)
  }, [caretImagePattern])
  const tokenParts = useMemo(() => splitComposerTokens(value, imageTextPattern, [
    ...(slash?.skills ?? []), ...(slash?.knownSkills ?? []),
  ]), [value, imageTextPattern, slash?.skills, slash?.knownSkills])
  const highlightTokens = tokenParts.some((part) => part.kind !== 'text')
  const pendingCaret = useRef<number | null>(null)
  const queuedEditId = queuedEdit?.id
  const wasEditing = useRef(false)
  const draftSelection = useRef<{ start: number; end: number } | null>(null)

  useLayoutEffect(() => {
    historyPosition.current = null
  }, [historyScope, queuedEditId])

  useLayoutEffect(() => {
    const editing = queuedEditId !== undefined
    const area = areaRef.current
    if (area && (editing || wasEditing.current)) {
      const selection = editing ? null : draftSelection.current
      area.focus()
      area.setSelectionRange(selection?.start ?? area.value.length, selection?.end ?? area.value.length)
      setCaret(area.selectionStart)
      setDismissed(true)
    }
    wasEditing.current = editing
  }, [queuedEditId])

  useLayoutEffect(() => {
    if ((terminalScope && !terminalScope.draft) || compact || disabled || !targetId || !root) return
    const append = (next: string) => {
      pendingCaret.current = next.length
      setCaret(next.length)
      useDock.getState().setView('chat')
      onChange(next)
    }
    return receiveProjectMentions(targetId, root, {
      mention: (relative) => append(appendProjectMention(value, relative)),
      quoteKey: projectQuoteKey,
      quote: onProjectQuote && ((quote, comment, focusComposer = true) => {
        onProjectQuote(quote, comment)
        if (!focusComposer) return
        useDock.getState().setView('chat')
        requestAnimationFrame(() => areaRef.current?.focus())
      }),
      fileReference: (reference) => {
        if (onQueuedEditFileReference) {
          onQueuedEditFileReference(reference)
          requestAnimationFrame(() => areaRef.current?.focus())
        } else {
          append(appendProjectFileReference(value, reference))
        }
      },
    })
  }, [terminalScope, compact, disabled, targetId, root, value, onChange, onProjectQuote, projectQuoteKey, onQueuedEditFileReference])

  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area) return
    // 从文件面板添加引用时，切回对话后把光标放到新内容之后。
    if (pendingCaret.current !== null) {
      area.focus()
      area.setSelectionRange(pendingCaret.current, pendingCaret.current)
      pendingCaret.current = null
    }
  }, [value])

  useLayoutEffect(() => {
    if (areaRef.current) syncMirror(areaRef.current)
  }, [tokenParts, fontSize, fontFamily, imeActive])

  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area || typeof ResizeObserver === 'undefined') return
    // 高度由原生控件随文字调整，避免重设高度时输入框和镜像层滚动跳动。
    const observer = new ResizeObserver(() => syncMirror(area))
    observer.observe(area)
    return () => observer.disconnect()
  }, [])

  const token = slash && !imeActive ? slashToken(value, caret) : null
  const query = token?.query ?? null
  const menuOpen = query !== null && !dismissed && !disabled
  const standaloneSlash = token && !value.slice(0, token.start).trim() && !value.slice(token.end).trim()
  const matches = menuOpen && slash ? filterSlashItems(
    // 已写进输入框的技能不再重复列出。
    slash.items.filter((item) => item.kind === 'skill' ? !hasSkillToken(value, item.name) : standaloneSlash),
    query,
  ) : []

  const mention = !disabled && !imeActive && targetId && root ? mentionToken(value, caret) : null
  const mentionOpen = mention !== null && !dismissed && !menuOpen
  const mentionQuery = mentionOpen ? mention.query : null
  const mentionSearch = useMentionSearch(targetId, root, mentionQuery)
  const candidates = mentionSearch.items
  const suggestionsOpen = menuOpen || mentionOpen

  useLayoutEffect(() => {
    const anchor = suggestionAnchorRef.current
    const boundary = suggestionBoundaryRef.current
    if (!suggestionsOpen || !anchor || !boundary) return

    const updateHeight = () => {
      // 用消息区的上沿限制浮层，给上下各留 8px，避免盖住会话标题或被窗体裁掉。
      const availableHeight = anchor.getBoundingClientRect().top - boundary.getBoundingClientRect().top - coveredTop(boundary) - 16
      anchor.style.setProperty('--qn-suggestions-max-height', `${Math.max(0, availableHeight)}px`)
    }
    updateHeight()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateHeight)
    observer.observe(anchor)
    observer.observe(boundary)
    return () => observer.disconnect()
  }, [suggestionsOpen, suggestionBoundaryRef])

  useEffect(() => setActive(0), [query, mentionQuery])
  const openSlash = useRef(slash?.onOpen)
  openSlash.current = slash?.onOpen
  useEffect(() => {
    if (menuOpen) openSlash.current?.()
  }, [menuOpen])

  const attachments = attach?.attachments ?? []
  const imageSupport = attach?.imageSupport ?? { allowed: true, reason: null }
  // 终端发送的是已上传的路径，缩略图不会进入 turn/start 帧。
  const imageBlock = useMemo(() => terminalScope ? null : imageSendBlock(
    attach?.attachments.flatMap((item) => item.kind === 'image' ? [item.dataUrl] : []) ?? [],
    imageSupport.allowed,
    imageSupport.reason ?? undefined,
  ), [terminalScope, attach?.attachments, imageSupport.allowed, imageSupport.reason])
  const hasAttachments = attachments.length > 0
  const blocked = attach?.blockedReason ?? imageBlock
  const { send: shortcut, newline: newlineShortcut, alternate: otherShortcut } = SEND_KEY_BINDINGS[sendKey]
  const ctrlEnterNewline = sendKey === 'ctrlEnterNewline'
  const queuedSaveShortcut = ctrlEnterNewline ? otherShortcut : 'Ctrl+Enter'
  const queuedSaveAriaKeys = ctrlEnterNewline ? 'Enter Control+Shift+Enter Meta+Shift+Enter' : 'Enter Control+Enter Meta+Enter'
  const runningSend = useRunningSend((state) => state.preference)
  const defaultMode = runningSendMode(runningSend)
  const otherMode = alternateSendMode(runningSend)
  const busy = running || compacting
  const commandDraft = useMemo(() => {
    const { text } = takeSkillTokens(value, slash?.knownSkills ?? [])
    return isChatCommandDraft(agent, text)
  }, [agent, value, slash?.knownSkills])
  // 按钮与提示显示消息实际的去向，引导不可用时会转入排队。
  const canSteer = !steerBlocked && !compacting && !commandDraft && !compactionStarting &&
    (!terminalScope || !!terminalScope.canSteer)
  const canInsert = !terminalScope || !!terminalScope.canInsert
  const actualMode = (mode: SendMode): SendMode =>
    compactionStarting || (mode === 'steer' && !canSteer) || (mode === 'immediate' && !canInsert) ? 'queue' : mode
  const modeText: Record<SendMode, { label: string; hint: string }> = {
    steer: { label: t('引导'), hint: agent === 'claude' ? t('本轮结束时可能进入下一轮') : t('补充到当前一轮') },
    queue: { label: t('排队'), hint: t('本轮结束后发送') },
    immediate: { label: t('插入'), hint: t('停止本轮后发送') },
  }
  const primary = modeText[actualMode(defaultMode)]
  const alternate = modeText[actualMode(otherMode)]
  const sendHint = busy
    ? t('{action}（{shortcut}）· {hint}', { action: primary.label, shortcut, hint: primary.hint }) +
      (running && alternate !== primary ? `${t('；')}${otherShortcut} ${alternate.label}` : '') +
      ` · ${t('换行（{newline}）', { newline: newlineShortcut })}`
    : t('发送（{shortcut}）· 换行（{newline}）', { shortcut, newline: newlineShortcut })
  const hasDraft = value.trim() !== '' || hasAttachments || annotationCount > 0
  const canSend = !(terminalScope && running && !terminalScope.canQueue) && !disabled && !sending && !blocked && hasDraft
  const stopInPrimarySlot = running && !hasDraft && (!blocked || !!terminalScope)
  const suggestedText = AGENT_CAPABILITIES[agent].promptSuggestions && !value && !busy && !sending && !disabled &&
    !imeActive && !blocked && !hasAttachments && annotationCount === 0 && !inPlanMode ? promptSuggestion : undefined

  const acceptPromptSuggestion = () => {
    if (!suggestedText) return
    pendingCaret.current = suggestedText.length
    onChange(suggestedText)
    setCaret(suggestedText.length)
    areaRef.current?.focus()
  }

  const composerCommand = (text: string) => {
    const command = !terminalScope && slash && exactChatCommand(text, agent)
    return command && (!compact || slash?.items.some((item) => item.kind === 'command' && item.id === command.name))
      ? command : undefined
  }
  const sendText = async (text: string, mode: SendMode) => {
    historyPosition.current = null
    if (await onSend(text, mode) && historyScope !== null) inputHistory.record(historyScope, text, attachments)
  }
  const submit = (mode: SendMode = running ? defaultMode : 'queue') => {
    const command = composerCommand(value)
    if (slash && command && !disabled && !composing.current) {
      if (command.id === 'plan') {
        if (slash.onCommand(command.name)) onChange(planCommandTask(value) ?? '')
        return
      }
      onChange('')
      slash.onCommand(command.name)
      return
    }
    if (!canSend) return
    void sendText(value, terminalScope ? actualMode(mode) : mode)
  }

  const shortcutAction = (shortcut: ComposerShortcut): ShortcutAction => {
    // 终端运行中点击快捷标签只填入文字，用户按发送键或点排队后才加入队列。
    if (terminalScope && (running || /^[!/]/u.test(shortcut.text.trimStart()))) return 'fill'
    if (!shortcut.send || value || hasDraft || slash?.skills.length || sending || blocked || shortcuts?.sendBlocked ||
      pendingShortcutId || composerCommand(shortcut.text)) return 'fill'
    return busy || shortcuts?.queued ? 'queue' : 'send'
  }

  const activateShortcut = (shortcut: ComposerShortcut) => {
    if (disabled || composing.current || submittingShortcut.current === shortcut.id) return false
    const area = areaRef.current
    if (!area) return false
    const action = submittingShortcut.current ? 'fill' : shortcutAction(shortcut)
    const position = hasFocusedArea.current ? area.selectionEnd : value.length
    const text = value.slice(0, position) + shortcut.text + value.slice(position)
    const nextCaret = position + shortcut.text.length
    pendingCaret.current = nextCaret
    setCaret(nextCaret)
    setDismissed(true)
    onChange(text)
    if (action !== 'fill') {
      // 先落入草稿，再走正常的发送流程，失败时沿用草稿保留和重试行为。
      submittingShortcut.current = shortcut.id
      setPendingShortcutId(shortcut.id)
      void (async () => {
        try {
          await sendText(text, 'queue')
        } finally {
          submittingShortcut.current = null
          setPendingShortcutId(null)
        }
      })()
    }
    return true
  }

  const choose = (item: SlashItem | undefined) => {
    if (!item || !slash) return
    if (item.kind === 'skill' || item.kind === 'native') {
      // 技能以 /名字 留在输入框里，左右各留一个空格；发送时再拆成 skill 输入。
      // 原生命令同样写进输入框，用户可以接着写参数，随正文发给 Agent。
      const token = slashToken(value, caret)
      if (!token) return
      const next = insertSkillToken(value, token.start, token.end, item.name)
      const picked = { name: item.name, path: item.path ?? '' }
      if (item.kind === 'skill' && !slash.skills.some((skill) => skill.name === picked.name)) {
        slash.onSkillsChange([...slash.skills, picked])
      }
      pendingCaret.current = next.caret
      onChange(next.text)
      setCaret(next.caret)
    } else {
      if (item.id === 'plan' && !slash.onCommand(item.id)) return
      // 命令只去掉当前这个 "/片段"，其余正文原样保留。
      const nextValue = consumeSlashToken(value, caret)
      onChange(nextValue)
      setCaret(nextValue.length)
      if (item.id !== 'plan') slash.onCommand(item.id)
    }
    areaRef.current?.focus()
  }

  const chooseMention = (item: MentionCandidate | undefined) => {
    if (!item || !mention) return
    // 只插入相对路径文本，不在客户端读文件内容；Agent 自己按路径读取。
    const next = applyMention(value, mention, item.relative)
    pendingCaret.current = next.caret
    onChange(next.value)
    setCaret(next.caret)
  }

  // 输入法组合被意外打断时可能收不到 compositionend，遇到明确不在组合中的事件就复位。
  const endComposition = () => {
    if (!composing.current) return
    composing.current = null
    setImeActive(false)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest('[data-composer-reference]')) return
    if (!event.nativeEvent.isComposing && event.keyCode !== 229) endComposition()
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return
    const enterShortcut = event.key === 'Enter'
      ? `${event.ctrlKey || event.metaKey ? 'Ctrl+' : ''}${event.shiftKey ? 'Shift+' : ''}Enter`
      : null
    const choosingSuggestion = (mentionOpen && candidates.length > 0) || matches.length > 0
    const savesQueuedEdit = !!queuedEdit && !event.altKey &&
      (enterShortcut === queuedSaveShortcut || (enterShortcut === 'Enter' && !choosingSuggestion))
    // 保存后会恢复原草稿，按住同一次回车时不能继续操作该草稿。
    if (enterShortcut && !event.repeat) queuedSaveKeyHeld.current = savesQueuedEdit
    if (savesQueuedEdit || (enterShortcut && event.repeat && queuedSaveKeyHeld.current)) {
      event.preventDefault()
      event.stopPropagation()
      if (queuedEdit?.canSave && !event.repeat) queuedEdit.save()
      return
    }
    if (ctrlEnterNewline && enterShortcut === newlineShortcut && !event.altKey) {
      // 文件与技能候选展开时也要让换行键生效。
      event.preventDefault()
      const area = areaRef.current
      if (!area || area.disabled) return
      const editor = EditorView.findFromDOM(event.currentTarget)
      if (editor) insertNewline(editor)
      else {
        const { selectionStart: start, selectionEnd: end } = area
        applyDraftEdit(area, { value: value.slice(0, start) + '\n' + value.slice(end), caret: start + 1 })
      }
      return
    }
    if (imageTextPattern && (event.key === 'Backspace' || event.key === 'Delete')) {
      const area = areaRef.current
      if (!area) return
      let { selectionStart: start, selectionEnd: end } = area
      if (start === end) {
        if (event.key === 'Backspace') start--
        else end++
      }
      let includesAttachment = false
      for (const match of value.matchAll(new RegExp(imageTextPattern, 'g'))) {
        const tokenEnd = match.index + match[0].length
        if (match.index >= end || tokenEnd <= start) continue
        includesAttachment = true
        start = Math.min(start, match.index)
        end = Math.max(end, tokenEnd)
      }
      if (includesAttachment) {
        // 扩大选区后交给 textarea 删除，沿用浏览器的文字编辑行为。
        area.setSelectionRange(start, end)
        return
      }
    }
    if (mentionOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setActive((index) => (candidates.length ? (index + delta + candidates.length) % candidates.length : 0))
        return
      }
      if (!event.shiftKey && (event.key === 'Enter' || event.key === 'Tab') && candidates.length > 0) {
        event.preventDefault()
        chooseMention(candidates[active])
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissed(true)
        return
      }
    }
    if (menuOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setActive((index) => (matches.length ? (index + delta + matches.length) % matches.length : 0))
        return
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && matches.length > 0) {
        event.preventDefault()
        if (!event.repeat) choose(matches[active] ?? matches[0])
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissed(true)
        return
      }
    }
    if (suggestedText && event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      if (!event.repeat) acceptPromptSuggestion()
      return
    }
    if (queuedEdit) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        queuedEdit.cancel()
      }
      return
    }
    const direction = inputHistoryDirection(event)
    if (direction && historyScope !== null && !disabled && !sending && !blocked && !hasAttachments && !annotationCount) {
      const area = areaRef.current
      const next = area?.selectionStart === value.length && area.selectionEnd === value.length
        ? stepInputHistory(inputHistory.getEntries(historyScope), historyPosition.current, value, direction) : null
      historyPosition.current = next?.position ?? null
      if (next) {
        event.preventDefault()
        if (next.text !== value) {
          pendingCaret.current = next.text.length
          setCaret(next.text.length)
          setDismissed(true)
          onChange(next.text)
        }
        return
      }
    }
    if (enterShortcut === shortcut) {
      event.preventDefault()
      if (!terminalScope || !event.repeat) submit()
    } else if (running && enterShortcut === otherShortcut) {
      // 运行中用另一组组合键临时换一种发送方式。
      event.preventDefault()
      if (!terminalScope || !event.repeat) submit(otherMode)
    }
  }

  const applyDraftEdit = (area: HTMLTextAreaElement, next: { value: string; caret: number }) => {
    if (next.value === value) area.setSelectionRange(next.caret, next.caret)
    else {
      pendingCaret.current = next.caret
      onChange(next.value)
    }
    setCaret(next.caret)
    setDismissed(false)
  }

  const addFiles = (files: File[], { pastedText = '', append = false } = {}) => {
    const names = attach?.onAddFiles?.(files) ?? []
    const area = areaRef.current
    if (!area || (!pastedText && names.length === 0)) return
    if (append) onChange(insertImagePlaceholders(value, names).value)
    else applyDraftEdit(area, insertImagePlaceholders(value, names, { start: area.selectionStart, end: area.selectionEnd }, pastedText))
  }

  const copyDraftSelection = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!targetId || !attach?.clipboard) return
    const area = event.currentTarget
    const selection = writeDraftClipboard(event.clipboardData, targetId, value, area.selectionStart, area.selectionEnd,
      attach.clipboard.getAttachments())
    if (selection) event.preventDefault()
    return selection
  }

  const onCut = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const selection = copyDraftSelection(event)
    if (!selection) return
    const { start, end } = selection
    applyDraftEdit(event.currentTarget, { value: value.slice(0, start) + value.slice(end), caret: start })
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!attach?.onAddFiles) return
    const draft = attach.clipboard && readDraftClipboard(event.clipboardData)
    if (attach.clipboard && draft) {
      event.preventDefault()
      const names = attach.clipboard.paste(draft.attachments, draft.targetId)
      if (names.length !== draft.attachments.length) return
      const labels = new Map(draft.attachments.map(({ name }, index) => [imagePlaceholder(name), imagePlaceholder(names[index]!)]))
      const pattern = attachmentTextPattern(labels.keys())!
      const text = draft.text.replace(new RegExp(pattern, 'g'), (token) => labels.get(token) ?? token)
      const area = event.currentTarget
      const { selectionStart: start, selectionEnd: end } = area
      applyDraftEdit(area, { value: value.slice(0, start) + text + value.slice(end), caret: start + text.length })
      return
    }
    if (event.clipboardData.files.length === 0) return
    event.preventDefault()
    addFiles([...event.clipboardData.files], { pastedText: event.clipboardData.getData('text/plain') })
  }

  const syncCaret = () => {
    const area = areaRef.current
    if (!area) return
    if (!queuedEdit) draftSelection.current = { start: area.selectionStart, end: area.selectionEnd }
    setCaret(area.selectionStart)
    syncMirror(area)
  }

  const textareaHandlers: TextareaHTMLAttributes<HTMLTextAreaElement> = {
    onChange: (event) => {
      if (!(event.nativeEvent as InputEvent).isComposing) endComposition()
      historyPosition.current = null
      onChange(event.target.value)
      setCaret(event.target.selectionStart ?? 0)
      setDismissed(false)
    },
    onSelect: syncCaret,
    onFocus: (event) => {
      hasFocusedArea.current = true
      syncMirror(event.currentTarget)
    },
    onScroll: (event) => {
      if (mirrorRef.current) mirrorRef.current.scrollTop = event.currentTarget.scrollTop
    },
    onKeyDown,
    onCopy: copyDraftSelection,
    onCut,
    onPaste,
    onCompositionStart: ({ currentTarget }) => {
      composing.current = { start: currentTarget.selectionStart, end: currentTarget.selectionEnd }
      setImeActive(true)
    },
    onCompositionUpdate: ({ data }) => {
      if (composing.current) composing.current.end = composing.current.start + data.length
    },
    onCompositionEnd: () => {
      endComposition()
      syncCaret()
    },
    onBlur: (event) => {
      endComposition()
      const area = event.currentTarget
      if (!queuedEdit) draftSelection.current = { start: area.selectionStart, end: area.selectionEnd }
      syncMirror(area)
    },
  }

  return {
    areaRef, mirrorRef, syncCaret, onKeyDown, suggestionAnchorRef, pendingShortcutId, imageSupport, imageBlock, attachmentTokens,
    tokenParts, highlightTokens, imeActive, attachments, hasAttachments, active, setActive, menuOpen, mentionOpen,
    mentionQuery, matches, candidates, mentionSearch, choose, chooseMention, blocked, busy, primary,
    modeText, sendHint, canSend, canSteer, canInsert, stopInPrimarySlot, suggestedText, acceptPromptSuggestion, shortcutAction,
    activateShortcut, addFiles, textareaHandlers, submit, queuedSaveAriaKeys,
  }
}
