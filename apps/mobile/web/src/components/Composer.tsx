import { useAtomicComposer } from '../../../../desktop/src/renderer/src/features/composer/atomicComposer'
import { watchComposerUnderlap } from '../../../../desktop/src/renderer/src/lib/glass'
import { MobileComposerResize, setComposerHeight } from './MobileComposerResize'
import { useStopSendGuard } from '../../../../desktop/src/renderer/src/features/composer/useStopSendGuard'
import {
  AGENT_CAPABILITIES, applyMention, mentionToken, attachmentTextPattern, canCompleteTerminalSkill, chatCommandQuery, composeAttachmentText, exactChatCommand, hasSkillToken, imagePlaceholder,
  inputHistory, inputHistoryDirection, stepInputHistory, type InputHistoryPosition,
  insertImagePlaceholders, insertSkillToken, isChatCommandDraft, matchingChatCommands, planCommandTask, quoteView, removePlaceholder, runningSendMode, skillBadgeLabel, splitComposerTokens, t,
  takeSkillTokens, uniqueImageName, type ChatCommandId, type PiExtensionUi, type SlashCommandView, type TerminalChatState, type UserInput,
} from '@qn/codex-client'
import { bindImageSelection } from '@qn/codex-client/browser/image-selection'
import { syncComposerMirror, type ComposerComposition } from '@qn/codex-client/browser/composer-mirror'
import { ArrowUp, ChevronDown, CornerDownRight, FoldVertical, Image as ImageIcon, ImagePlus, ListEnd, ListStart, ListTodo, MessageSquareText, Play, Quote, Reply, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { browserBuild } from '../browserGateway'
import { prepareBrowserImages } from '../browserImages'
import { callDevice } from '../client'
import { fileTransferHandlers } from '../fileTransfer'
import { copyWithFeedback } from '../clipboard'
import { attachmentBytes, IMAGE_BYTES, insertFileMention, isDraftImage, MAX_IMAGES, mentionAt, type DraftImage } from '../composerLogic'
import { useMobilePreferences } from '../mobilePreferences'
import { useTerminalEnter } from './useTerminalDraftInput'
import { useFileSuggestions } from './useFileSuggestions'
import { friendlyError, type Annotation } from '../state'
import type { SendMode } from '../store'
import { matchingSkills, type SkillItem } from '../skills'
import { matchingSlashCommands, matchingTerminalCommands } from '../slashCommands'
import type { AgentKind, Project } from '../types'
import { InputHistoryDialog } from './InputHistoryDialog'
import { ComposerImages } from './ComposerImages'
import type { PopupAnchor } from '../popup'
import { Button, Dialog, LoadingIcon, SheetAction } from './ui'
import { toast } from '../toast'

/** 终端只接收已上传的图片路径，回执和草稿由 PTY 控制器管理。 */
type TerminalComposer = {
  input: RefObject<HTMLTextAreaElement | null>
  desktopId: string
  state: TerminalChatState | null
  onComposition: (active: boolean) => void
  available: boolean
  busy: boolean
  canSend: boolean
  canInsert: boolean
  submit: (mode: SendMode) => Promise<void>
  images: readonly { name: string; preview?: string; remove: () => void }[]
  pickImages?: () => void
  onFiles?: (files: File[]) => void
  uploading: boolean
  commandNotice?: ReactNode
}

export type ComposerProps = ({
  terminal?: never
  queuedEdit?: undefined
  onSend: (text: string, attachments: UserInput[], mode: SendMode) => Promise<boolean>
  onInterrupt: () => void
} | {
  terminal?: never
  queuedEdit: { canSave: boolean; save: () => void; cancel: () => void; terminal?: Pick<TerminalComposer, 'images' | 'pickImages' | 'onFiles' | 'uploading' | 'available'> }
  onSend?: never
  onInterrupt?: never
} | {
  terminal: TerminalComposer
  queuedEdit?: never
  onSend?: never
  onInterrupt: () => void
}) & {
  draftKey: string
  historyScope?: string | null
  historyDialog?: { onClose: () => void }
  text: string
  images?: readonly DraftImage[]
  onChangeText: (text: string, images?: readonly DraftImage[]) => void
  /** 用于判断斜杠命令；缺省按 Codex。 */
  agent?: AgentKind
  /** 上一轮被停止时，输入框为空的发送键改为继续。 */
  continueAction?: { disabled: boolean; onClick: () => void }
  interrupting?: boolean
  running: boolean
  sending: boolean
  submissionVisible?: boolean
  compacting?: boolean
  /** 有待审批请求时收成一行，把高度让给审批卡片；开始输入后恢复。 */
  compact?: boolean
  /** 新对话进入时闪烁顶部拖拽条，提示输入框高度可调。 */
  resizeHint?: boolean
  disabled?: boolean
  imageUnavailable?: string
  project?: Project
  annotations: Annotation[]
  onUpdateAnnotation: (id: string, comment: string) => void
  onRemoveAnnotation: (id: string) => void
  quoteDraft: string | null
  onConfirmQuote: (quote: string, comment: string) => void
  onCancelQuote: () => void
  inputRef?: RefObject<HTMLTextAreaElement | null>
  placeholder?: string
  promptSuggestion?: string
  piExtensionUi?: PiExtensionUi
  /** 左侧低频设置（访问模式、模型与推理强度）。 */
  toolbar?: ReactNode
  /** 右侧紧挨添加图片和发送键的常看信息（如上下文占用环）。 */
  trailing?: ReactNode
  canSteer: boolean
  steerHint?: string
  commands?: { run: (id: ChatCommandId) => boolean | void; unavailable: (id: ChatCommandId) => string | null; hidden?: readonly ChatCommandId[] }
  /** 输入 / 时与对话命令一起列出的技能；选中后作为 skill 输入随消息发送。 */
  onOpenSkill?: (path: string) => void
  skills?: readonly SkillItem[]
  /** Agent 原生斜杠命令（已与内置命令、技能去重）；选中后写进输入框随消息发送。 */
  nativeCommands?: readonly SlashCommandView[]
  /** 命令菜单打开时刷新原生命令。 */
  onCommandMenuOpen?: () => void
  /** 有值表示下一轮按计划模式发送，输入区常驻标识。 */
  planMode?: { disabled: boolean; onExit: () => void }
}

type SlashEntry = { kind: 'command'; id: ChatCommandId; name: string; description: string }
  | { kind: 'native'; command: SlashCommandView; badge?: string }
  | { kind: 'skill'; skill: SkillItem }

const slashEntryName = (entry: SlashEntry): string =>
  entry.kind === 'command' ? entry.name : entry.kind === 'native' ? entry.command.name : entry.skill.name

// 选过的技能（名字→路径）同样只留在内存草稿里，发送时按正文里仍在的 /名字 取用。
const skillDrafts = new Map<string, SkillItem[]>()
const NO_SKILLS: SkillItem[] = []
const NO_IMAGES: readonly DraftImage[] = []
// 技能名可含 : . _（如 plugin:skill），比对话命令的查询更宽；/ 在开头或空白后即可，一条消息能挂多个技能。
const SKILL_QUERY = /(?:^|\s)\/([\p{L}\p{N}_.:-]*)$/u

function rememberSkills(key: string, skills: SkillItem[]) {
  skillDrafts.delete(key)
  if (skills.length > 0) skillDrafts.set(key, skills)
  if (skillDrafts.size > 12) skillDrafts.delete(skillDrafts.keys().next().value ?? '')
}

function fitTextarea(input: HTMLTextAreaElement) {
  input.style.height = 'auto'
  // CSS 按键盘弹出后的可视高度限制显示区域，超出后内部滚动。
  input.style.height = `${input.scrollHeight}px`
}

/** 玻璃材质下正文从输入框后面滚过，止于 24px 圆角（--radius-input）起点。 */
function trackUnderlap(footer: HTMLElement | null) {
  const chat = footer?.closest<HTMLElement>('.qn-chat-surface')
  if (footer && chat) return watchComposerUnderlap(footer, chat, '.qn-composer', 24)
}

export function Composer({
  draftKey, text, images = NO_IMAGES, onChangeText, onSend, onInterrupt, continueAction, interrupting, running, sending, submissionVisible, compacting, compact, resizeHint, disabled, imageUnavailable,
  project, inputRef, annotations = [], onUpdateAnnotation, onRemoveAnnotation, quoteDraft, onConfirmQuote,
  onCancelQuote, placeholder = t('和 Codex 一起工作'), toolbar, trailing, canSteer, steerHint, commands, skills, onOpenSkill, agent = 'codex',
  nativeCommands, onCommandMenuOpen, planMode, promptSuggestion, piExtensionUi, queuedEdit, historyScope = null, historyDialog, terminal,
}: ComposerProps) {
  const preferredSendKey = useMobilePreferences((state) => state.sendKey)
  const resized = useMobilePreferences((state) => state.composerHeight !== null) && !queuedEdit
  const enterSends = preferredSendKey === 'send'
  const imageCompression = useMobilePreferences((state) => state.imageCompression)
  const defaultMode = runningSendMode(useMobilePreferences((state) => state.runningSend))
  const [comment, setComment] = useState('')
  const pendingQuotes = annotations.map((annotation) => ({ id: annotation.id, annotation, view: quoteView(annotation.quote) }))
  const replies = pendingQuotes.filter(({ view }) => view.reply)
  const quotes = pendingQuotes.filter(({ view }) => !view.reply)
  const [showAnnotations, setShowAnnotations] = useState(false)
  const [pickedSkills, setPickedSkills] = useState(() => skillDrafts.get(draftKey) ?? NO_SKILLS)
  const [picking, setPicking] = useState(false)
  const [caret, setCaret] = useState<number | null>(null)
  const [dismissedSuggestionsText, setDismissedSuggestionsText] = useState<string | null>(null)
  const historyPosition = useRef<InputHistoryPosition | null>(null)
  const historyEntries = useSyncExternalStore(inputHistory.subscribe, () => inputHistory.getEntries(historyScope))
  const [imeActive, setImeActive] = useState(false)
  const [activeCommand, setActiveCommand] = useState(0)
  const commandList = useRef<HTMLDivElement>(null)
  const localInput = useRef<HTMLTextAreaElement>(null)
  const textarea = terminal?.input ?? inputRef ?? localInput
  const canEditHistory = !(disabled || sending || picking || terminal?.busy || terminal?.uploading)
  function setComposing(active: boolean) {
    setImeActive(active)
    terminal?.onComposition(active)
  }
  const imageInput = useRef<HTMLInputElement>(null)
  const imagePick = useRef<AbortController | null>(null)
  const latestImages = useRef(images)
  latestImages.current = images
  const mirror = useRef<HTMLDivElement>(null)
  const imagePreviewTriggers = useRef(new Map<string, HTMLButtonElement>())
  const editorHost = useAtomicComposer(textarea, mirror, () => setCaret(textarea.current?.selectionStart ?? null))
  const pendingCaret = useRef<number | null>(null)
  // 终端聊天每次渲染都传入新的图片数组，按文件名缓存，避免反复重建标签。
  const terminalAttachments = terminal ?? queuedEdit?.terminal
  const imageNames = JSON.stringify((terminalAttachments?.images ?? images).map(({ name }) => name))
  const { imageTokens, imagePattern } = useMemo(() => {
    const imageTokens = new Map((JSON.parse(imageNames) as string[]).map((name) => [imagePlaceholder(name), name]))
    return { imageTokens, imagePattern: attachmentTextPattern(imageTokens.keys()) }
  }, [imageNames])
  // 手动输入和菜单选中的技能使用同一套标记，选过的技能在列表加载前仍可识别。
  const knownSkills = useMemo(() => [...pickedSkills, ...(skills ?? [])], [pickedSkills, skills])
  // 终端聊天的技能来自当前 PTY，开头和正文中段的 /技能名 与电脑端一样上色，`!` 开头的 Shell 命令除外。
  // 仅用于显示：技能随正文原样写入终端，不拆成 skill 输入。
  const terminalSkills = terminal?.state?.skills
  const styleTerminalSkills = !!terminalSkills?.length && !/^[\s\p{Cf}]*!/u.test(text)
  const styledSkills = useMemo(() => styleTerminalSkills && terminalSkills
    ? [...knownSkills, ...terminalSkills.map(({ name, description, scope, path = '' }) => ({ name, description, scope, path }))]
    : knownSkills, [knownSkills, styleTerminalSkills, terminalSkills])
  const tokenParts = useMemo(() => splitComposerTokens(text, imagePattern, styledSkills), [text, imagePattern, styledSkills])
  const highlightTokens = tokenParts.some((part) => part.kind !== 'text')
  useLayoutEffect(() => {
    if (textarea.current && imagePattern) return bindImageSelection(textarea.current, imagePattern)
  }, [imagePattern, textarea])
  const composing = useRef<ComposerComposition | null>(null)
  const syncMirror = useCallback((input: HTMLTextAreaElement) => syncComposerMirror(input, mirror.current, composing.current), [])
  const mounted = useRef(true)
  const suggestionsEnabled = !disabled && (!terminal || terminal.available) && !imeActive && dismissedSuggestionsText !== text
  const mention = project && suggestionsEnabled && caret !== null ? (terminal ? mentionToken : mentionAt)(text, caret) : null
  const suggestions = useFileSuggestions(project, mention?.query, selectFile, () => setCaret(null), terminal?.desktopId)
  const slashOpen = suggestionsEnabled && caret === text.length
  const commandQuery = commands && slashOpen ? chatCommandQuery(text) : undefined
  // 技能可插在正文中间：只看光标前的片段；光标后紧跟文字时不弹，避免把后文当成技能名。
  const caretBefore = suggestionsEnabled && caret !== null && (caret === text.length || /^\s/u.test(text.slice(caret)))
    ? text.slice(0, caret) : undefined
  const skillQuery = skills?.length && caretBefore !== undefined ? SKILL_QUERY.exec(caretBefore)?.[1] : undefined
  const terminalQuery = terminal && slashOpen && !terminal.images.length && !annotations.length
    ? /^\s*\/(\S*)$/u.exec(text)?.[1]?.toLowerCase() : undefined
  // 正文中段只补全技能名，内置命令仅在草稿开头有效。
  const terminalSkillQuery = terminal && caretBefore !== undefined && canCompleteTerminalSkill(text, terminal.state?.pathMessages)
    ? /\S\s+\/([^\s/]*)$/u.exec(caretBefore)?.[1]?.toLowerCase() : undefined
  const slashQuery = terminalQuery ?? terminalSkillQuery ?? commandQuery ?? skillQuery
  const commandMatches: SlashEntry[] = [
    ...(terminalQuery === undefined || !terminal ? [] : matchingTerminalCommands(terminal.state, terminalQuery)
      .map((command) => ({ kind: 'native' as const, command, badge: command.badge }))),
    ...(terminalSkillQuery === undefined || !terminal ? [] : matchingTerminalCommands(terminal.state, terminalSkillQuery, true)
      .filter((command) => !hasSkillToken(text, command.name))
      .map((command) => ({ kind: 'native' as const, command, badge: command.badge }))),
    ...(commandQuery === undefined ? [] : matchingChatCommands(commandQuery, agent)
      .filter(({ id }) => !commands?.hidden?.includes(id))
      .map(({ id, name, description }) => ({ kind: 'command' as const, id, name, description }))),
    ...(commandQuery === undefined || !nativeCommands ? [] : matchingSlashCommands(nativeCommands, commandQuery)
      .map((command) => ({ kind: 'native' as const, command }))),
    ...(skillQuery === undefined || !skills ? [] : matchingSkills(skills, skillQuery)
      .filter((skill) => !hasSkillToken(text, skill.name) && (skill.name !== 'plan' || !commands || !exactChatCommand('/plan', agent)))
      .map((skill) => ({ kind: 'skill' as const, skill }))),
  ]
  const selectedCommand = activeCommand < commandMatches.length ? activeCommand : 0
  const terminalEnter = useTerminalEnter(textarea, !!terminal, enterSends, async () => {
    // 安卓软键盘可能只发 beforeinput，补全候选优先于发送。
    if (composing.current || suggestions.choose()) return
    const entry = commandMatches[selectedCommand]
    if (entry) chooseSlash(entry)
    else await submit()
  })
  const commandMenu = commandQuery !== undefined
  const openMenu = useRef(onCommandMenuOpen)
  openMenu.current = onCommandMenuOpen
  useEffect(() => {
    if (commandMenu) openMenu.current?.()
  }, [commandMenu])

  useEffect(() => setActiveCommand(0), [slashQuery])
  useEffect(() => {
    commandList.current?.children[selectedCommand]?.scrollIntoView?.({ block: 'nearest' })
  }, [selectedCommand, slashQuery])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      imagePick.current?.abort()
    }
  }, [])
  useEffect(() => setComment(''), [quoteDraft])
  useLayoutEffect(() => {
    const input = textarea.current
    if (!input) return
    // CodeMirror 自行排版，原生输入框只在兼容路径参与布局。
    if (!input.parentElement?.hasAttribute('data-atomic-composer')) fitTextarea(input)
  }, [text, textarea])
  useLayoutEffect(() => {
    const input = textarea.current
    if (!input) return
    if (pendingCaret.current !== null) {
      input.setSelectionRange(pendingCaret.current, pendingCaret.current)
      pendingCaret.current = null
    }
    syncMirror(input)
  }, [tokenParts, imeActive, syncMirror, textarea])
  useLayoutEffect(() => {
    const input = textarea.current
    if (!input || input.parentElement?.hasAttribute('data-atomic-composer') || typeof ResizeObserver === 'undefined') return
    let width = input.getBoundingClientRect().width
    let frame: number | null = null
    const observer = new ResizeObserver(([entry]) => {
      const nextWidth = entry?.borderBoxSize?.[0]?.inlineSize ?? input.getBoundingClientRect().width
      if (nextWidth === width) {
        if (frame === null) syncMirror(input)
        return
      }
      width = nextWidth
      // 宽度改变后在下一帧测高，避免在 ResizeObserver 回调中再改变被观察元素的尺寸。
      if (frame !== null) return
      frame = requestAnimationFrame(() => {
        frame = null
        fitTextarea(input)
        syncMirror(input)
      })
    })
    observer.observe(input, { box: 'border-box' })
    return () => {
      observer.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [syncMirror, textarea])

  function updateSkills(next: SkillItem[]) {
    rememberSkills(draftKey, next)
    if (mounted.current) setPickedSkills(next)
  }

  /** 粘贴或拖入的文件。对话只能附带图片，其他文件在终端对话里可用。 */
  function dropImages(files: File[]) {
    if (imageUnavailable) return toast(imageUnavailable, { tone: 'warn' })
    if (images.length >= MAX_IMAGES) return toast(t('一条消息最多 {max} 张图片', { max: MAX_IMAGES }), { tone: 'warn' })
    void pickImages(files)
  }
  const receiveFiles = terminalAttachments
    ? terminalAttachments.available && !terminalAttachments.uploading ? terminalAttachments.onFiles : undefined
    : disabled || sending ? undefined : dropImages

  async function pickImages(browserFiles?: File[]) {
    if (disabled || imageUnavailable || imagePick.current || images.length >= MAX_IMAGES) return
    const request = new AbortController()
    imagePick.current = request
    setPicking(true)
    try {
      const options = {
        maxCount: MAX_IMAGES - images.length,
        maxBytes: IMAGE_BYTES - attachmentBytes(images),
        compression: imageCompression,
      }
      const result = browserFiles
        ? await prepareBrowserImages(browserFiles, { ...options, signal: request.signal })
        : await callDevice<{ images: unknown[]; skipped: number; overLimit?: number; heifUnsupported?: number }>('images.pick', options, 300_000)
      if (!mounted.current || request.signal.aborted) return
      const existing = latestImages.current
      const incoming = Array.isArray(result?.images) ? result.images.filter(isDraftImage) : []
      const next = [...existing, ...incoming].slice(0, MAX_IMAGES)
      const overLimit = (result?.overLimit ?? 0) + existing.length + incoming.length - next.length
      if (attachmentBytes(next) > IMAGE_BYTES) {
        toast(t('图片超过可用空间，请选择较小的图片'), { tone: 'warn' })
        return
      }
      const added = next.slice(existing.length)
      if (added.length) {
        const input = textarea.current
        const value = input?.value ?? text
        const taken = new Set(existing.map((image) => image.name))
        for (const [, name] of value.matchAll(/\[([^\]\n]+)\]/g)) if (name) taken.add(name)
        const selected = added.map((image) => {
          const name = uniqueImageName(image.name, taken)
          taken.add(name)
          return { ...image, name }
        })
        const inserted = insertImagePlaceholders(value, selected.map((image) => image.name),
          input ? { start: input.selectionStart, end: input.selectionEnd } : undefined)
        pendingCaret.current = inserted.caret
        onChangeText(inserted.value, [...existing, ...selected])
      }
      if (overLimit > 0) {
        toast(t('一条消息最多 {max} 张图片，已忽略多出的 {count} 张', { max: MAX_IMAGES, count: overLimit }), { tone: 'warn' })
      }
      if (result?.heifUnsupported) {
        const params = { count: result.heifUnsupported }
        toast(browserFiles ? t('有 {count} 张 HEIF 照片无法添加，请在浏览器中选择 JPEG 或 PNG', params)
          : t('有 {count} 张 HEIF 照片无法添加：需要 Android 9 及以上系统', params), { tone: 'warn' })
      }
      if (result?.skipped) {
        const params = { count: result.skipped }
        toast(browserFiles ? t('有 {count} 张图片无法添加，请检查图片格式或选择较小的图片', params)
          : result.skipped === 1 ? t('有 1 张图片无法添加，请选择较小的图片')
            : t('有 {count} 张图片无法添加，请选择较小的图片', params), { tone: 'warn' })
      }
    } catch (error) {
      if (mounted.current && !request.signal.aborted) toast(friendlyError(error, t('无法选择图片')), { tone: 'warn' })
    } finally {
      imagePick.current = null
      if (mounted.current) setPicking(false)
    }
  }

  const canSend = terminal?.canSend ?? (!disabled && !sending && !picking &&
    (!imageUnavailable || images.length === 0) && Boolean(text.trim() || images.length || annotations.length))
  const busy = running || !!compacting
  const showSend = !running || canSend || sending || (terminal && (text.trim() || terminal.images.length > 0 || annotations.length > 0))
  const stopGuard = useStopSendGuard(draftKey, running, running && !showSend, true)
  // 没有待发内容时才接管发送键，有草稿仍按正常发送。
  const continuing = !!continueAction && !busy && !canSend && !text.trim() && !images.length && !annotations.length
  const suggestedText = AGENT_CAPABILITIES[agent].promptSuggestions && !text && !busy && !sending && !disabled &&
    !imeActive && !picking && !images.length && !annotations.length && !quoteDraft && !planMode ? promptSuggestion : undefined
  // 按钮与占位文字显示消息实际的去向，引导不可用时会转入排队。
  const draft = useMemo(() => takeSkillTokens(text, knownSkills), [text, knownSkills])
  const commandDraft = isChatCommandDraft(agent, draft.text)
  // 压缩刚发起、轮次事件还没到时（compacting 但未运行），任何方式都只能排队。
  const actualMode: SendMode = (compacting && !running) || (defaultMode === 'steer' && (compacting || !canSteer || commandDraft))
    || (defaultMode === 'immediate' && terminal && !terminal.canInsert)
    ? 'queue' : defaultMode

  async function submit(mode: SendMode = running ? (terminal ? actualMode : defaultMode) : 'queue') {
    if (terminal) {
      if (composing.current || !canSend) return
      historyPosition.current = null
      setCaret(null)
      return terminal.submit(mode)
    }
    const command = exactChatCommand(text, agent)
    if (commands && !disabled && !composing.current && command && !commands.hidden?.includes(command.id)) {
      chooseCommand(command.id)
      return
    }
    if (!onSend || !canSend || composing.current) return
    historyPosition.current = null
    setCaret(null)
    // 正文保留输入位置，同时用 skill 输入让 Agent 加载技能。
    const { skills: used } = draft
    const attachments: UserInput[] = [
      ...used.map((skill): UserInput => ({ type: 'skill', name: skill.name, path: skill.path })),
      ...images.map((image): UserInput => ({ type: 'image', url: image.dataUrl })),
    ]
    const message = images.length ? composeAttachmentText(text, images) : text
    if (await onSend(message, attachments, mode)) {
      if (historyScope !== null) inputHistory.record(historyScope, text, images)
      updateSkills([])
    }
  }

  function chooseSlash(entry: SlashEntry) {
    if (entry.kind === 'command') { chooseCommand(entry.id); return }
    if (composing.current || slashQuery === undefined) return
    // 原生命令与技能都以 /名字 留在输入框里，命令可接着写参数；只有技能随消息拆成 skill 输入。
    const name = entry.kind === 'native' ? entry.command.name : entry.skill.name
    if (entry.kind === 'skill' && !pickedSkills.some((item) => item.name === name)) updateSkills([...pickedSkills, entry.skill])
    // 查询词里没有 /，光标前最后一个 / 就是正在输入的片段开头；整段命令只在光标位于末尾时出现。
    const before = caretBefore ?? text
    const next = terminalQuery !== undefined ? insertSkillToken(text, 0, text.length, name)
      : insertSkillToken(text, before.lastIndexOf('/'), before.length, name)
    onChangeText(next.text)
    setCaret(next.caret)
    requestAnimationFrame(() => {
      const input = textarea.current
      if (!input || input.value !== next.text) return
      input.focus()
      input.setSelectionRange(next.caret, next.caret)
      syncMirror(input)
    })
  }

  function chooseCommand(id: ChatCommandId) {
    if (!commands || composing.current) return
    if (id === 'plan' && !commands.run(id)) return
    onChangeText(id === 'plan' ? planCommandTask(text) ?? '' : '')
    setCaret(null)
    if (id !== 'plan') commands.run(id)
  }

  function fillFromHistory(next: string) {
    pendingCaret.current = next.length
    setCaret(next.length)
    setDismissedSuggestionsText(next)
    onChangeText(next)
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if ((event.target as HTMLElement).closest('[data-composer-reference]')) return
    if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return
    if (queuedEdit) {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
        event.preventDefault()
        if (queuedEdit.canSave && !imagePick.current && !event.repeat) queuedEdit.save()
      }
      return
    }
    if (suggestions.onKeyDown(event)) return
    if (slashQuery !== undefined) {
      if (event.key === 'Escape') {
        event.preventDefault()
        // 光标同步可能在下一帧触发选区事件。直到正文变化才重新打开建议。
        setDismissedSuggestionsText(text)
        setCaret(null)
        return
      }
      if (commandMatches.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setActiveCommand((selectedCommand + delta + commandMatches.length) % commandMatches.length)
        return
      }
      if (commandMatches.length && !event.shiftKey && (event.key === 'Enter' || event.key === 'Tab')) {
        event.preventDefault()
        if (!event.repeat) chooseSlash(commandMatches[selectedCommand]!)
        return
      }
    }
    if (suggestedText && event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      if (!event.repeat) acceptPromptSuggestion()
      return
    }
    const direction = inputHistoryDirection(event)
    if (direction && !mention && slashQuery === undefined && canEditHistory && (!terminal || terminal.available && !terminal.images.length) && !images.length &&
      !annotations.length && !quoteDraft) {
      const input = textarea.current
      const next = input?.selectionStart === text.length && input.selectionEnd === text.length
        ? stepInputHistory(historyEntries, historyPosition.current, text, direction) : null
      historyPosition.current = next?.position ?? null
      if (next) {
        event.preventDefault()
        if (next.text !== text) fillFromHistory(next.text)
        return
      }
    }
    if (terminal) return terminalEnter(event)
    if (event.key !== 'Enter' || event.shiftKey || event.altKey) return
    if (!event.ctrlKey && !event.metaKey && !enterSends) return
    event.preventDefault()
    if (!event.repeat) void submit()
  }

  function acceptPromptSuggestion() {
    if (!suggestedText) return
    onChangeText(suggestedText)
    setCaret(suggestedText.length)
    textarea.current?.focus()
  }

  function confirmQuote() {
    if (quoteDraft) onConfirmQuote(quoteDraft, comment)
  }

  function selectFile(path: string) {
    if (!mention) return
    if (terminal && /[\x00-\x1f\x7f]/.test(path)) {
      toast(t('附件路径包含无法安全粘贴的字符'), { tone: 'error' })
      return
    }
    const next = terminal ? applyMention(text, mention, path) : insertFileMention(text, mention, path)
    onChangeText('value' in next ? next.value : next.text)
    setCaret(null)
    requestAnimationFrame(() => {
      textarea.current?.focus()
      textarea.current?.setSelectionRange(next.caret, next.caret)
    })
  }

  const previews = terminalAttachments?.images ?? images.map((image) => ({
    name: image.name, preview: image.dataUrl,
    remove: () => onChangeText(removePlaceholder(text, image.name), images.filter((item) => item !== image)),
  }))

  const attachmentPicker = <>
    {!terminalAttachments && browserBuild && <input ref={imageInput} type="file" accept="image/*,.heic,.heif" multiple={images.length < MAX_IMAGES - 1} hidden
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        if (files.length > 0) void pickImages(files)
      }} />}
    {terminalAttachments ? terminalAttachments.pickImages && <Button variant="ghost" className="qn-icon-button"
      aria-label={terminalAttachments.uploading ? t('正在上传附件…') : t('添加图片')} aria-busy={terminalAttachments.uploading}
      disabled={!terminalAttachments.available || terminalAttachments.uploading} onClick={terminalAttachments.pickImages}>
      {terminalAttachments.uploading ? <LoadingIcon size={16} /> : <ImagePlus size={20} strokeWidth={1.75} absoluteStrokeWidth aria-hidden />}
    </Button> : <Button variant="ghost" className="qn-icon-button" aria-label={t('添加图片')}
      title={imageUnavailable ?? (images.length >= MAX_IMAGES ? t('一条消息最多 {max} 张图片', { max: MAX_IMAGES }) : undefined)}
      onClick={() => {
        // Safari 要求系统选图在用户点击产生的激活期间打开。
        if (browserBuild) imageInput.current?.click()
        else void pickImages()
      }} disabled={Boolean(disabled || picking || sending || imageUnavailable || images.length >= MAX_IMAGES)}>
      <ImagePlus size={20} strokeWidth={1.75} absoluteStrokeWidth aria-hidden />
    </Button>}
  </>

  return (
    <div ref={queuedEdit ? undefined : trackUnderlap} className={queuedEdit ? 'relative' : 'qn-footer qn-composer-footer relative'}>
      {quoteDraft && (
        <div className="qn-quote-draft">
          <div className="qn-quote-draft-text">{quoteDraft}</div>
          <div className="flex gap-2">
            <input
              className="qn-input flex-1"
              value={comment}
              aria-label={t('引用评论')}
              placeholder={t('添加可选评论…')}
              onChange={(event) => setComment(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) confirmQuote()
                if (event.key === 'Escape') onCancelQuote()
              }}
            />
            <Button variant="primary" className="px-3" onClick={confirmQuote}>{t('引用')}</Button>
            <Button variant="ghost" className="px-3" onClick={onCancelQuote} aria-label={t('取消引用')}><X size={16} /></Button>
          </div>
        </div>
      )}
      {replies.map(({ id, view }) => (
        <div key={id} className="mb-2 flex min-h-[44px] items-center gap-2 rounded-card bg-qn-card pl-3 text-sm text-qn-muted">
          <Reply size={14} className="shrink-0" aria-hidden />
          <span className="shrink-0 font-medium text-qn-text">{view.label}</span>
          <span className="min-w-0 flex-1 truncate">{view.text.replace(/\s+/g, ' ').slice(0, 120)}</span>
          <Button variant="ghost" className="qn-icon-button size-[44px]" aria-label={t('取消回复')} onClick={() => onRemoveAnnotation(id)}>
            <X size={16} aria-hidden />
          </Button>
        </div>
      ))}
      {quotes.length > 0 && (
        <div className="mb-2 rounded-card bg-qn-card text-sm">
          <Button variant="ghost" className="group min-h-[44px] w-full justify-between px-3 text-left" aria-expanded={showAnnotations} onClick={() => setShowAnnotations(!showAnnotations)}>
            <span className="inline-flex items-center gap-1 font-medium">
              <MessageSquareText size={14} className="shrink-0 text-qn-muted" aria-hidden />
              {quotes.length === 1 ? t('1 条引用') : t('{count} 条引用', { count: quotes.length })}
            </span>
            <ChevronDown size={14} className="shrink-0 text-qn-muted group-aria-expanded:rotate-180" aria-hidden />
          </Button>
          {showAnnotations && (
            <ul className="max-h-40 space-y-2 overflow-y-auto overscroll-contain px-3 pb-2">
              {quotes.map(({ annotation }) => (
                <li key={annotation.id}>
                  <figure className="qn-sent-source relative pr-[48px]">
                    <figcaption className="qn-sent-label text-xs"><Quote size={12} aria-hidden />{t('引用原文')}</figcaption>
                    <blockquote className="qn-sent-quote whitespace-pre-wrap">{annotation.quote}</blockquote>
                    <Button variant="ghost" className="qn-icon-button absolute top-0 right-0 size-[44px]" aria-label={t('删除引用')} onClick={() => onRemoveAnnotation(annotation.id)}>
                      <X size={16} aria-hidden />
                    </Button>
                  </figure>
                  <label className="qn-sent-comment block">
                    <span className="qn-sent-label text-xs">{t('评论')}</span>
                    <input className="qn-input" value={annotation.comment} aria-label={t('引用评论')} placeholder={t('评论（可空）')}
                      onChange={(event) => onUpdateAnnotation(annotation.id, event.target.value)} />
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {terminal && !commandMatches.length && !imeActive && terminal.commandNotice}
      {/* CLI 画在输入框下方的原生提示，位置与终端一致。 */}
      {terminal && !commandMatches.length && !imeActive && !!terminal.state?.inputHints?.length && (
        <p className="px-4 pt-1 text-xs text-qn-muted">{terminal.state.inputHints.join(' · ')}</p>
      )}
      {suggestions.menu && <div className="absolute inset-x-3 bottom-full z-10">{suggestions.menu}</div>}
      {commandMatches.length > 0 && (
        <div ref={commandList} role="group" aria-label={t('对话命令')}
          className="qn-popover absolute inset-x-3 bottom-full z-10 mb-2 max-h-[min(18rem,42cqh)] overflow-y-auto">
          {commandMatches.map((entry, index) => (
            <button key={`${entry.kind}:${slashEntryName(entry)}`} type="button"
              aria-label={terminal ? '/' + slashEntryName(entry) : undefined}
              aria-current={index === selectedCommand ? true : undefined}
              className="qn-row qn-popover-row qn-slash-row"
              onMouseDown={(event) => event.preventDefault()} onClick={() => chooseSlash(entry)}>
              <span className="min-w-0 flex-1">
                <span className="block truncate">
                  <span className="qn-mono font-normal">/{slashEntryName(entry)}</span>
                  {entry.kind === 'native' && entry.command.argumentHint && <span className="ml-1.5 text-xs text-qn-muted">{entry.command.argumentHint}</span>}
                </span>
                <span className="block truncate text-xs text-qn-muted">
                  {entry.kind === 'command' ? commands?.unavailable(entry.id) ?? entry.description
                    : entry.kind === 'native' ? entry.command.description || t('Agent 命令') : entry.skill.description}
                </span>
              </span>
              {(entry.kind !== 'native' || entry.badge) && (
                <span className="shrink-0 rounded-full bg-qn-text/10 px-2 text-xs leading-5 whitespace-nowrap text-qn-text/85">
                  {entry.kind === 'skill' ? skillBadgeLabel(entry.skill.scope) : entry.kind === 'native' ? entry.badge : t('Agent内置')}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      {images.length > 0 && imageUnavailable && <div className="mb-2 text-xs text-qn-warn">{imageUnavailable}</div>}
      {/* 固定两行：上面书写区，下面工具行（访问模式、模型 | 上下文、图片、发送/停止）。 */}
      {!queuedEdit && <PiWidgetLines lines={piExtensionUi?.above} />}
      <div className="qn-composer" data-compact={compact && !text && !previews.length && !planMode && !queuedEdit && !suggestedText || undefined}
        data-resize-hint={resizeHint || undefined} {...fileTransferHandlers(receiveFiles)}>
        {!queuedEdit && <MobileComposerResize key={draftKey} />}
        {planMode && (
          <div className="qn-plan-mode" role="status">
            <ListTodo size={15} aria-hidden />
            <span className="min-w-0 flex-1 truncate"><span className="font-semibold">{t('计划模式')}</span> · {t('批准计划后才动手')}</span>
            <Button variant="ghost" aria-label={t('退出计划模式')} disabled={planMode.disabled} onClick={planMode.onExit}>
              <X size={15} aria-hidden />
            </Button>
          </div>
        )}
        {/* 附件放进输入框内：方形缩略图 + 右上角移除角标，与常见聊天应用一致。 */}
        {previews.length > 0 && (
          <ComposerImages key={draftKey} triggers={imagePreviewTriggers} disabled={!terminal && Boolean(disabled || sending || picking)}
            images={previews.map((image, index) => {
              const indexed = terminalAttachments
              return { ...image, key: indexed ? index : image.name,
                removeLabel: indexed ? t('移除图片 {name}', { name: image.name }) : t('移除 {name}', { name: image.name }) }
            })} />
        )}
        <div className="qn-composer-editor relative" data-composing={imeActive || undefined}>
          <div ref={editorHost} className="qn-atomic-host" onKeyDownCapture={onKeyDown} />
          <textarea
            ref={textarea}
            className="qn-textarea"
            rows={1}
            value={text}
            disabled={disabled}
            aria-label={queuedEdit ? t('排队消息正文') : t('消息')}
            enterKeyHint={!queuedEdit && enterSends ? 'send' : 'enter'}
            placeholder={suggestedText ? undefined : !busy ? placeholder : actualMode === 'steer' ? t('输入补充内容，发送后引导当前一轮')
              : actualMode === 'immediate' ? t('输入下一条，发送后打断本轮') : t('输入下一条，发送后排队')}
            onChange={(event) => {
              historyPosition.current = null
              setDismissedSuggestionsText(null)
              onChangeText(event.target.value)
              setCaret(event.target.selectionStart)
            }}
            onFocus={(event) => syncMirror(event.currentTarget)}
            onSelect={(event) => {
              setCaret(event.currentTarget.selectionStart)
              syncMirror(event.currentTarget)
            }}
            onScroll={(event) => { if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop }}
            onBlur={(event) => {
              composing.current = null
              setComposing(false)
              syncMirror(event.currentTarget)
              if (!commandList.current?.contains(event.relatedTarget)) setCaret(null)
            }}
            onKeyDown={onKeyDown}
            onCompositionStart={({ currentTarget }) => {
              composing.current = { start: currentTarget.selectionStart, end: currentTarget.selectionEnd }
              setComposing(true)
            }}
            onCompositionUpdate={({ data }) => {
              if (composing.current) composing.current.end = composing.current.start + data.length
            }}
            onCompositionEnd={() => { composing.current = null; setComposing(false) }}
          />
          {/* 镜像层只让可打开的引用接收点击。 */}
          {highlightTokens && (
            <div ref={mirror} className="qn-textarea qn-composer-mirror">
              {tokenParts.map(({ kind, text: token }, index) => {
                if (kind === 'text') return <span key={index} aria-hidden>{token}</span>
                const image = kind === 'attachment'
                const skill = image ? undefined : styledSkills.find((entry) => entry.name === token.slice(1))
                // 恢复的终端草稿和排队图片可能只有文件名，没有可打开的预览。
                const previewable = previews.some(({ name, preview }) => preview && name === imageTokens.get(token))
                const open = image ? previewable ? () => imagePreviewTriggers.current.get(imageTokens.get(token)!)?.click() : undefined
                  : skill?.path && onOpenSkill ? () => onOpenSkill(skill.path) : undefined
                const label = <>{token}<i aria-hidden><span data-label={image ? token.slice(1, -1) : token}>{image && <ImageIcon className="qn-reference-icon" />}</span></i></>
                const className = image ? 'qn-composer-attachment-reference qn-composer-image-reference' : 'qn-composer-skill-reference'
                return open ? <span key={index} role="button" tabIndex={0} className={className} data-inline-code={token}
                  aria-label={image ? t('查看图片：{alt}', { alt: imageTokens.get(token)! }) : `${t('查看技能')} ${skill?.name}`}
                  aria-haspopup={image ? 'dialog' : undefined} onClick={open}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    open()
                  }}>{label}</span> : <span key={index} aria-hidden className={className} data-inline-code={token}>{label}</span>
              })}
              {text.endsWith('\n') && <span aria-hidden>{'\u200b'}</span>}
            </div>
          )}
          {resized && (
            <Button variant="ghost" className="qn-icon-button qn-composer-height-reset" aria-label={t('恢复默认高度')}
              onMouseDown={(event) => event.preventDefault()} onClick={() => setComposerHeight(null)}>
              <FoldVertical size={16} aria-hidden />
            </Button>
          )}
          {suggestedText && (
            // 拉高后右上角有恢复高度按钮，让出位置；高度也够，两行建议从正文首行的位置开始。
            <div className={`pointer-events-none absolute left-[18px] top-0 flex ${resized ? 'right-11' : 'right-[18px]'}`}>
              <button type="button" onClick={acceptPromptSuggestion}
                aria-label={t('填入建议：{text}', { text: suggestedText })}
                className={`pointer-events-auto flex min-h-11 min-w-0 gap-2 rounded-sm text-left text-[length:var(--chat-font,16px)] leading-5 text-qn-muted focus-visible:outline focus-visible:outline-qn-outline-hover ${resized ? 'items-start pt-[13px]' : 'items-center'}`}
              >
                <span className="line-clamp-2 min-w-0 wrap-anywhere">{suggestedText}</span>
                <span className="shrink-0 rounded-sm bg-qn-raised px-1.5 py-0.5 text-xs" aria-hidden>{t('填入')}</span>
              </button>
            </div>
          )}
        </div>
        {queuedEdit ? (
          <div className="qn-compact-actions px-3 pb-1">
            {attachmentPicker}
            <Button disabled={!text.trim()} onClick={(event) => void copyWithFeedback(text, { from: event.currentTarget })}>
              {t('复制')}
            </Button>
            <Button type="button" disabled={sending} onClick={queuedEdit.cancel}>{t('取消')}</Button>
            <Button type="button" variant="primary" disabled={!queuedEdit.canSave || picking} onClick={queuedEdit.save}>{t('保存')}</Button>
          </div>
        ) : <div className="qn-composer-toolbar">
          <div className="qn-composer-tools">{toolbar}</div>
          {/* 常用操作靠右、离拇指近：上下文环、添加图片、发送/停止；低频的访问模式与模型在左。 */}
          <div className="qn-composer-actions">
            {trailing}
            {attachmentPicker}
            {running && (
              <Button variant="ghost" className="qn-stop-button" aria-label={interrupting ? t('正在中断') : t('停止运行')}
                aria-busy={interrupting} disabled={interrupting || (terminal && (!terminal.available || terminal.busy))}
                onClick={() => { stopGuard.markStop(); onInterrupt?.() }}>
                {interrupting ? <LoadingIcon size={14} /> : <span className="size-[14px] rounded-[3px] bg-current" aria-hidden />}
              </Button>
            )}
            {!!showSend && (
              <SendButton running={busy} actualMode={actualMode} sending={sending && !submissionVisible} continuing={continuing}
                disabled={continuing ? continueAction!.disabled : !canSend}
                canSteer={canSteer && !compacting && !commandDraft} steerHint={steerHint} canInsert={terminal?.canInsert}
                onPress={stopGuard.pointerDown}
                ignoreClick={stopGuard.ignore}
                onSend={(mode) => continuing ? continueAction!.onClick() : void submit(mode)} />
            )}
          </div>
        </div>}
        {picking && <div className="px-3 pb-2 text-xs text-qn-muted" role="status">{t('选图中…')}</div>}
      </div>
      {!queuedEdit && piExtensionUi && <PiWidgetLines lines={[...piExtensionUi.below, ...piExtensionUi.status]} />}
      {historyDialog && historyEntries.length > 0 && !queuedEdit && (
        <InputHistoryDialog entries={historyEntries} text={text} disabled={!canEditHistory || imeActive}
          onClose={historyDialog.onClose} onFill={(value) => {
            historyPosition.current = null
            fillFromHistory(value)
          }} />
      )}
    </div>
  )
}

function PiWidgetLines({ lines }: { lines?: readonly string[] }) {
  if (!lines?.length) return null
  return <div className="qn-scroll my-1 max-h-16 overflow-y-auto whitespace-pre-wrap wrap-anywhere px-3 text-xs text-qn-muted">
    {lines.join('\n')}
  </div>
}

const LONG_PRESS_MS = 450

const MODE_LABELS: Record<SendMode, string> = { steer: t('引导'), queue: t('排队'), immediate: t('插入') }

/** 发送键：空闲时直接发送；运行中点按走设置里的“运行中发送”，长按（或右键）临时选择发送方式。 */
function SendButton({ running, actualMode, sending, continuing, disabled, canSteer, canInsert = true, steerHint = t('补充到当前一轮'), onSend, onPress, ignoreClick }: {
  running: boolean
  /** 输入框为空且上一轮被停止：点按继续上一轮。 */
  continuing?: boolean
  /** 点按时消息实际的去向，只用于说明文字。 */
  actualMode: SendMode
  sending: boolean
  disabled: boolean
  canSteer: boolean
  canInsert?: boolean
  steerHint?: string
  /** 不传方式表示按设置发送。 */
  onSend: (mode?: SendMode) => void
  onPress: (event: ReactPointerEvent<HTMLButtonElement>) => void
  ignoreClick: (event: MouseEvent<HTMLButtonElement>) => boolean
}) {
  const [anchor, setAnchor] = useState<PopupAnchor | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const longPressed = useRef(false)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  function select(mode: SendMode) {
    setAnchor(null)
    onSend(mode)
  }

  function cancelPress() {
    window.clearTimeout(timer.current)
    timer.current = undefined
  }

  return (
    <>
      <Button variant="primary" className="qn-send-button"
        aria-busy={sending}
        aria-label={sending ? t('发送中') : running ? MODE_LABELS[actualMode] : continuing ? t('继续') : t('发送')}
        title={running ? t('点按{action}，长按选择发送方式', { action: MODE_LABELS[actualMode] }) : undefined}
        aria-haspopup={running ? 'dialog' : undefined}
        disabled={disabled}
        onPointerDown={(event) => {
          onPress(event)
          longPressed.current = false
          if (!running || disabled) return
          cancelPress()
          const element = event.currentTarget
          timer.current = window.setTimeout(() => {
            longPressed.current = true
            navigator.vibrate?.(12)
            setAnchor({ element })
          }, LONG_PRESS_MS)
        }}
        onPointerUp={cancelPress} onPointerLeave={cancelPress} onPointerCancel={cancelPress}
        onContextMenu={(event) => {
          if (!running) return
          event.preventDefault()
          if (!longPressed.current && !disabled) setAnchor({ element: event.currentTarget })
          longPressed.current = true
        }}
        onClick={(event) => {
          if (longPressed.current) {
            longPressed.current = false
            return
          }
          if (!ignoreClick(event)) onSend()
        }}>
        {sending ? <LoadingIcon size={16} /> : continuing
          ? <Play size={16} strokeWidth={2.5} aria-hidden /> : <ArrowUp size={18} strokeWidth={2.5} aria-hidden />}
      </Button>
      {/* 发送键旁不再放下拉箭头：手机上几乎不用，还挤占输入区；其他发送方式靠长按发送键。 */}
      {anchor && running && !disabled && (
        <Dialog openedByLongPress anchor={anchor} title={t('发送方式')} onClose={() => setAnchor(null)}>
          <div className="qn-sheet-actions">
            <SheetAction icon={ListEnd} hint={t('本轮结束后发送')} selected={actualMode === 'queue'} onClick={() => select('queue')}>{t('排队')}</SheetAction>
            <SheetAction icon={CornerDownRight} hint={canSteer ? steerHint : t('当前无法引导')} selected={actualMode === 'steer'} disabled={!canSteer}
              onClick={() => select('steer')}>{t('引导')}</SheetAction>
            <SheetAction icon={ListStart} hint={t('停止本轮后发送')} selected={actualMode === 'immediate'} disabled={!canInsert}
              onClick={() => select('immediate')}>{MODE_LABELS.immediate}</SheetAction>
          </div>
        </Dialog>
      )}
    </>
  )
}
