import { searchAddress } from '@qn/codex-client'
import { TerminalCommandPanel } from './TerminalCommandPanel'
import { TerminalQueue, useTerminalQueueEdit, type TerminalQueueNewChat } from './TerminalQueue'
import { TerminalQueueImages } from './TerminalQueueImages'
import { useTerminalHistory } from './TerminalHistoryActions'
import { openAgentTerminal } from './agentConversation'
import { threadListFor } from '../../store/codexState'
import { ChatFind } from '../../components/ChatFind'
import { AGENT_CAPABILITIES, isAgentSessionId, MAX_BASE64_READ_BYTES, type AgentKind, type TermInfo } from '@qn/protocol'
import {
  addDraftQuote, attachmentDraftText, terminalImageNames, imageDataUrl, newTerminalConversation, isTerminalQuestion, type TerminalQueueItem, isQueueMessage, loadTerminalDraft, saveTerminalDraft, type TerminalQueueSnapshot,
  terminalCommandOptions, terminalCompactAction, isTerminalComposerCommand, isTerminalChatSkill, separateTerminalSkillArgs, isTerminalCompactCommand, canCompleteTerminalSkill, isTerminalDirective, isTerminalLiveText, cachedTerminalChatState, canResumeTerminalDraft, createTerminalChat, isImagePath, retainDraftAttachments,
  accessOptions, agentLabel, effortLabel, runningCommand, t, terminalActiveTurn, terminalChatItems, terminalChatTimeline, terminalPermissionLabel,
  takeTerminalDraft, terminalDecisionId, terminalForkPointAt, terminalForkPoints, terminalModelChoices, terminalSubagentEntries, terminalSendWaitMessage, terminalSubmittingId, terminalThreadStatus, translateMessage,
  type ItemView, type TerminalChatController, type TerminalChatRpc, type TerminalChatState, type TerminalModelSetting, terminalSpeedConfirmation,
} from '@qn/codex-client'
import { PanelRightOpen, SlidersHorizontal, SquareTerminal } from 'lucide-react'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AgentPicker } from '../../components/AgentPicker'
import { AnnotationBar } from '../../components/AnnotationBar'
import { SideQuotes } from '../../components/SideQuotes'
import { useReply } from '../../components/ReplyDraft'
import { ChatHistoryWindow, ChatReadingArea } from '../../components/ChatReadingArea'
import { CHAT_SURFACE_CLASS, CHAT_TITLE_CLASS, ChatHeaderTools, ChatInputArea, ChatMainHeaderFrame } from '../../components/ChatLayout'
import { ContextCompactAction, ContextUsagePopover } from '../../components/ContextUsageDetails'
import { Composer } from '../../components/Composer'
import { ChatTranscript } from '../../components/ChatTranscript'
import { ChatFindButton } from '../../components/ChatFindButton'
import { RewindDialog } from '../../components/RewindDialog'
import { useFileCheckpoints } from '../../components/useFileCheckpoints'
import { MessageItem, ReplyMarkdown, TurnProgress } from '../../components/MessageItem'
import { showsRunningCommand } from '../../lib/turnGroups'
import { SubagentAvatarsProvider, SubagentLauncher } from '../../components/SubagentDetails'
import { useChatHistory } from '../../components/useChatHistory'
import { ModelPickerPopover, ModelSettings } from '../../components/ModelPicker'
import { MenuItem, menuItemClass } from '../../components/primitives'
import { WelcomePane, type WelcomeActions } from '../../components/shell/WelcomePane'
import { SessionStatusBadge } from '../../components/shell/SessionStatusBadge'
import { ErrorNote, IconButton, Modal, Spinner } from '../../components/ui'
import { MessageFileContext } from '../../components/useMessageFileContext'
import { useRevisionSlashDraft } from '../composer/useMessageRevision'
import { call, on } from '../../lib/backend'
import { TerminalHistoryLoading, TerminalLive, useTerminalQuestion } from './TerminalLive'
import { cn } from '../../lib/cn'
import { friendlyError } from '../../lib/errors'
import { sessionKey } from '../../lib/agents'
import { threadKey } from '../../lib/threads'
import { useCodex, type SendMode } from '../../store/codex'
import { useModels } from '../../store/models'
import { useCwdUntrusted } from '../../store/projectTrust'
import { AccessOptionsMenu } from '../access/AccessMenu'
import { useSetting } from '../settings/settingsStore'
import { TurnDeliveryCard } from '../turnDelivery/TurnDeliveryCard'
import { useFiles } from '../files/filesStore'
import { useDeliveryFits } from '../turnDelivery/useDeliveryFits'
import { useReviewSync } from '../turnDelivery/useReviewSync'
import { terminalConversationDelivery } from './terminalDelivery'
import { useTerminalBackgroundTasks } from './useTerminalBackgroundTasks'
import { readImage } from '../../lib/attachmentIo'
import { attachmentsBlocking, uniqueImageName, type FileAttachment, type ImageAttachment, type SlashItem } from '../../lib/attachments'
import { CHAT_CONTENT_WIDTH_CLASS, SIDE_CHAT_CONTENT_PADDING_CLASS } from '../../lib/layout'
import { useUi } from '../../store/ui'
import { useComposerShortcuts } from '../composer/shortcuts'
import { receiveTerminalProjectInput } from '../composer/projectMention'
import { serverCall } from '../workspace/serverCall'
import { registerTerminalDraft, removeChatAttachments, replaceTerminalDraft, restoredTerminalDraft, storedTerminalDraft, terminalChatMessage, terminalSkillBody,
  type TerminalChatAttachment, type TerminalChatDraft } from './terminalChatDraft'
import { isTerminalDockExpanded, useTerminalDock } from './dockState'
import { terminalAttachmentKey, useTerminalAttachments } from './terminalAttachmentHistory'
import { noteTerminalQueue, registerTerminalChat } from './terminalQueueRunner'
import { prepareTerminalAttachments } from './terminalAttachmentUpload'
import { appendComposerSeed } from './terminalComposerModel'
import { useRememberTerminalModel } from './terminalModelPrefs'
import { useTerminalHistoryFill } from './useTerminalHistoryFill'
import { appendTerminalDraft, awaitsTerminalAutoSend, finishTerminalAutoSend, requestTerminalAutoSend, terminalDraftKey } from './terminalChatDraft'
import { terminalLocalCommands, type TerminalLocalCommand } from './terminalLocalCommands'
import { copyText } from '../../lib/clipboard'
import { useDock } from '../../store/dock'
import { TerminalSideChatPanel } from './TerminalSideChat'
import { TerminalLaunchOverlay } from './TerminalLaunchOverlay'
import { TerminalConversationMenu } from './TerminalConversationMenu'
import { currentTerminalSideKey, useTerminalSideChats, type TerminalSideSeed } from './terminalSideChats'
import { useTerminalStatus } from './agentTerminals'

export type TerminalChatHeader = {
  title: string
  project?: { name: string; path: string }
  onLocate?: () => void
  viewActions: ReactNode
}

type Props = {
  agent: AgentKind
  targetId: string
  info: TermInfo
  sessionId: string
  projectCwd: string
  visible: boolean
  focused: boolean
  ready: boolean
  ptyWritable: boolean
  /** 正在接回终端。暂时不可写，但屏幕和状态很快恢复，已显示的审批与提问卡片不撤下。 */
  attaching?: boolean
  screen: () => string[] | null
  screenSeq: () => number
  subscribeScreen?: TerminalChatRpc['subscribeScreen']
  repaintScreen?: TerminalChatRpc['repaintScreen']
  onShowTerminal: () => void
  onHandleHere?: () => void
  temporaryTerminal?: boolean
  status?: ReactNode
  header?: TerminalChatHeader
  welcome?: WelcomeActions
  /** 预填到输入框的内容（如从主聊天队列移来的消息），按 id 只追加一次。 */
  seed?: TerminalSideSeed
  /** 是否提供侧边对话；侧聊里不再嵌套。 */
  sideChat?: boolean
  compact?: boolean
  toolsHost?: HTMLDivElement | null
  /** CLI 仍在启动：没有可显示的记录时盖上启动动效，续接的会话直接显示已有记录。 */
  launch?: { agent: AgentKind; startedAt: number; newChat?: true }
  onLaunchSettled?: () => void
}

/** 已填入输入框的预填内容。侧聊收起再展开、切走再回来都会重新挂载，不能据组件内状态判断，否则已发送的内容会再次出现。 */
const appliedSeeds = new WeakSet<TerminalSideSeed>()

export function TerminalChatPane({
  agent, targetId, info, sessionId, projectCwd, visible, focused, ready, ptyWritable, attaching = false, screen, screenSeq, subscribeScreen, repaintScreen, onShowTerminal,
  onHandleHere, temporaryTerminal, status, header, welcome, seed, sideChat = false, compact = false, toolsHost, launch, onLaunchSettled,
}: Props) {
  const { termId } = info
  const cwd = info.agentCwd ?? info.cwd
  const [state, setState] = useState<TerminalChatState | null>(
    () => cachedTerminalChatState(terminalDraftKey(targetId, termId, sessionId, info.startedAt)))
  // 与主聊天发送后一样，会话里确认的模型或强度切换成为下次新建 Claude 终端对话的默认。
  useRememberTerminalModel(agent === 'claude', targetId, sessionId, state)
  const waitingForNewChat = launch?.newChat && (!state || state.loading || state.starting)
  useEffect(() => {
    if (launch?.newChat && !waitingForNewChat) onLaunchSettled?.()
  }, [launch, waitingForNewChat, onLaunchSettled])
  const terminalStatus = useTerminalStatus(targetId, header ? termId : undefined)
  // 快捷标签可能在同一事件内先填入再发送，迟到回执必须核对填入后的那份草稿。
  const draftKey = terminalDraftKey(targetId, termId, sessionId, info.startedAt)
  const [draft, renderDraft] = useState(() => restoredTerminalDraft(loadTerminalDraft(draftKey)))
  const draftRef = useRef(draft)
  // 卸载后仍在进行的发送失败时会放回原稿，迟到确认送达时再清除。此时改存储或重新打开的输入框，切走再回来不丢正文也不残留。
  const unmountedKey = useRef<string | null>(null)
  useEffect(() => {
    unmountedKey.current = null
    const persist = () => saveTerminalDraft(draftKey, storedTerminalDraft(draftRef.current))
    const unregister = registerTerminalDraft(draftKey, {
      read: () => draftRef.current,
      write: (next) => {
        draftRef.current = next
        renderDraft(next)
      },
    })
    window.addEventListener('pagehide', persist)
    return () => {
      window.removeEventListener('pagehide', persist)
      unregister()
      persist()
      unmountedKey.current = draftKey
    }
  }, [draftKey])
  // Hidden panes stay mounted, so save on every change to keep the chat list mark in sync.
  useEffect(() => { saveTerminalDraft(draftKey, storedTerminalDraft(draft)) }, [draftKey, draft])
  const setDraft = (change: (previous: TerminalChatDraft) => TerminalChatDraft) => {
    const previous = draftRef.current
    const next = change(previous)
    draftRef.current = next
    if (!unmountedKey.current) renderDraft(next)
    else if (next !== previous) replaceTerminalDraft(unmountedKey.current, previous, next)
  }
  const { text: draftText, attachments, annotations = [] } = draft
  const addAnnotation = (quote: string, comment: string) => {
    const item = { id: String(nextId.current++), quote, comment }
    setDraft((current) => ({ ...current, annotations: addDraftQuote(current.annotations ?? [], item) }))
  }
  const removeAnnotation = (id: string) => setDraft((current) => ({
    ...current, annotations: current.annotations?.filter((item) => item.id !== id),
  }))
  // 输入框保留原文，判断和发送都用补过空格的正文。
  const text = separateTerminalSkillArgs(draftText, state?.skills)
  useEffect(() => {
    if (!seed || appliedSeeds.has(seed)) return
    appliedSeeds.add(seed)
    const { text, attachments, annotations } = draftRef.current
    setDraft((current) => appendTerminalDraft(current, { text: seed.text, files: seed.files ?? [], annotations: seed.annotations }, `seed-${seed.id}-`))
    // 侧聊里已有未发送的内容时只追加，不替用户一并发出。
    if (seed.send && !text.trim() && !attachments.length && !annotations?.length) requestTerminalAutoSend(draftKey, storedTerminalDraft(draftRef.current))
    else seed.onSettled?.()
    if (focused) textarea.current?.focus()
    // setDraft 每次渲染重建，只按新的 id 触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seed?.id])
  const [restoredPreviews, setRestoredPreviews] = useState<Record<string, Pick<ImageAttachment, 'dataUrl' | 'size'>>>({})
  useEffect(() => {
    if (!ready) return
    let active = true
    const restore = async () => {
      // 依次读取原目标上的图片，避免重开草稿时同时拉取多份大文件。
      for (const item of draftRef.current.attachments) {
        if (!active) break
        const path = item.targetPath
        if (item.kind !== 'file' || item.size !== undefined || !path || !isImagePath(path) ||
            !draftRef.current.attachments.includes(item)) continue
        const file = await serverCall(targetId, 'fs.read', { path, encoding: 'base64', length: MAX_BASE64_READ_BYTES }).catch(() => null)
        if (!active || !file || file.encoding !== 'base64' || !draftRef.current.attachments.includes(item)) continue
        const dataUrl = file.truncated ? '' : imageDataUrl(file.content, path)
        setRestoredPreviews((current) => ({ ...current, [item.id]: { dataUrl, size: file.size } }))
      }
    }
    void restore()
    return () => { active = false }
  }, [draftKey, ready, targetId])
  // 恢复预览不修改草稿，发送回执仍可按原草稿判断用户是否编辑过。
  const displayAttachments = useMemo(() => attachments.map((item): TerminalChatAttachment => {
    const preview = restoredPreviews[item.id]
    if (!preview) return item
    if (!preview.dataUrl) return { ...item, size: preview.size }
    return { ...preview, kind: 'image', id: item.id, name: item.name, targetPath: item.targetPath }
  }), [attachments, restoredPreviews])
  const [actionError, setActionError] = useState<string | null>(null)
  const [rejectedCommand, setRejectedCommand] = useState<string>()
  const [interrupting, setInterrupting] = useState(false)
  const controller = useRef<TerminalChatController | null>(null)
  const submitting = useRef(false)
  const nextId = useRef(0)
  const pane = useRef<HTMLDivElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const composerSubmit = useRef<(() => void) | null>(null)
  const beforePage = useRef<{ cursor?: string; reveal: () => void } | null>(null)
  const shortcuts = useComposerShortcuts((s) => s.shortcuts)
  const chatWidth = useUi((s) => s.chatWidth)
  const width = CHAT_CONTENT_WIDTH_CLASS[chatWidth]
  const showTurnDelivery = useSetting((settings) => settings.general.showTurnDelivery)
  const messageArea = useRef<HTMLDivElement>(null)
  // 紧凑侧聊没有右侧留白，与主聊的侧聊一样不显示卡片。
  const deliveryFits = useDeliveryFits(messageArea, visible && !compact && showTurnDelivery, chatWidth)
  const showWelcome = welcome && ready && !waitingForNewChat && !info.agent?.from && state && !state.loading && !state.error
    && !state.items.length && !state.hasEarlier && !state.working && !state.blocked && !state.sending && !state.panel
  const items = useMemo(() => terminalChatItems(state?.items ?? [], state?.submission, state?.confirmedSteers, state?.liveReply),
    [state?.items, state?.submission, state?.confirmedSteers, state?.liveReply])
  const timeline = useMemo(() => terminalChatTimeline(items, !!(state?.working || state?.blocked)),
    [items, state?.working, state?.blocked])
  const progress = useMemo(() => {
    if (!state?.working) return undefined
    const { startMs, itemIds } = terminalActiveTurn(items)
    return { since: startMs, command: runningCommand(items, itemIds) }
  }, [items, state?.working])
  const submittingId = terminalSubmittingId(state)
  const reading = useChatHistory({
    chatKey: sessionId, flow: timeline, visible: visible && !showWelcome, hasEarlier: state?.hasEarlier,
    loadEarlierHistory: async (reveal) => {
      const page = { cursor: state?.historyBefore, reveal }
      beforePage.current = page
      try {
        await controller.current?.earlier()
      } finally {
        if (beforePage.current === page) beforePage.current = null
      }
    },
  })
  const { scrollRef: scroll, scrollToBottom } = reading
  const filling = useTerminalHistoryFill({
    scrollRef: scroll, enabled: visible && ready && !showWelcome && !state?.loading && !state?.sending,
    cursor: state?.historyBefore, entries: timeline, load: () => controller.current?.earlier(),
  })
  const lastSubmission = useRef<string | undefined>(undefined)
  const submissionId = state?.submission?.item.id
  useLayoutEffect(() => {
    if (!visible || !submittingId || submissionId === lastSubmission.current) return
    lastSubmission.current = submissionId
    scrollToBottom()
  }, [visible, submissionId, submittingId, scrollToBottom])
  const readingBeforeSplit = useRef<number | null>(null)
  const handleHere = () => {
    if (!onHandleHere) return onShowTerminal()
    reading.stopScrollAnimation()
    // 临时双窗改变了折行，收起后恢复原宽度下的阅读位置。
    readingBeforeSplit.current = !reading.pinned && scroll.current ? scroll.current.scrollTop : null
    onHandleHere()
  }
  useLayoutEffect(() => {
    if (!visible || !scroll.current) return
    if (showWelcome) scroll.current.scrollTop = 0
    else if (!temporaryTerminal && readingBeforeSplit.current !== null) {
      scroll.current.scrollTop = readingBeforeSplit.current
      readingBeforeSplit.current = null
    }
  }, [showWelcome, temporaryTerminal, visible, scroll])
  const context = useMemo(() => ({ targetId, cwd }), [targetId, cwd])
  const syncChatVisibility = useEffectEvent((chat: TerminalChatController) => {
    // 断线或终端正在接回时，用户仍停留在聊天，正在发送的消息等恢复并重新核对后继续，与手机一致。
    chat.setConnection?.(visible && !document.hidden, ready && ptyWritable)
    // 切到终端、其他标签或窗口最小化后仍连着可写的 PTY，排队消息照常在原轮结束时发出，与主聊一致。
    chat.setVisible?.(visible && ready && !document.hidden, ready && ptyWritable)
  })

  useEffect(() => {
    // 与终端一样向当前目标转发，参数里的终端与会话身份由控制器绑定。
    const rpc: TerminalChatRpc = {
      screenSeq,
      subscribeScreen,
      repaintScreen,
      subscribe: (receive) => on('server.evt', (event) => {
        if (event.targetId === targetId && event.name.startsWith('term.')) receive(event.name, event.payload)
      }),
      queue: (params) => call('server.req', { targetId, method: 'term.chatQueue', params }) as Promise<TerminalQueueSnapshot>,
      queueDelivered: (images) => {
        useTerminalAttachments.getState().record(terminalAttachmentKey(targetId, termId, sessionId), images.map((path) => ({ path })))
      },
      read: (params) => call('server.req', { targetId, method: 'term.chatRead', params }) as ReturnType<TerminalChatRpc['read']>,
      input: (params) => call('server.req', { targetId, method: 'term.chatInput', params }) as ReturnType<TerminalChatRpc['input']>,
      restart: (params) => call('server.req', { targetId, method: 'term.chatRestart', params }),
    }
    let current = true
    const chat = createTerminalChat(rpc, () => current ? screen() : null, (next) => {
      if (!current) return
      // PTY 用同一回调推送状态和历史。只在更早页到达时记下旧消息位置，避免普通轮询抢走锚点。
      const page = beforePage.current
      if (page && (!next.hasEarlier || page.cursor !== next.historyBefore)) {
        beforePage.current = null
        page.reveal()
      }
      noteTerminalQueue(targetId, termId, sessionId, next)
      setState(next)
    }, { termId, sessionId }, draftKey)
    controller.current = chat
    // 面板挂载期间由这个控制器代发排队消息；卸载后仍有待发消息时交给电脑后台接手。
    const release = registerTerminalChat(targetId, termId, sessionId)
    syncChatVisibility(chat)
    chat.start()
    return () => {
      current = false
      controller.current = null
      chat.dispose()
      release()
    }
  }, [targetId, termId, sessionId, draftKey, screen, screenSeq, subscribeScreen, repaintScreen])

  useEffect(() => {
    // 停止、切换权限等操作断线即放弃，迅速重连也不补发剩余按键。只有普通消息和技能会等重连后核对再继续。
    const current = controller.current
    if (!current) return
    const sync = () => syncChatVisibility(current)
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => document.removeEventListener('visibilitychange', sync)
  }, [visible, ready, ptyWritable, targetId, termId, sessionId, screen])

  useLayoutEffect(() => {
    if (visible && focused && !pane.current?.contains(document.activeElement)) textarea.current?.focus()
  }, [visible, focused])

  useEffect(() => {
    if (!visible || !focused) return
    return receiveTerminalProjectInput(targetId, projectCwd, {
      preferred: isTerminalDockExpanded,
      fill: (text) => {
        setDraft((previous) => ({ ...previous, text: appendComposerSeed(previous.text, text) }))
        textarea.current?.focus()
        return true
      },
    })
  }, [targetId, projectCwd, visible, focused])

  const connected = visible && ready && ptyWritable
  const queueEdit = useTerminalQueueEdit(state, controller, !connected)
  const editing = queueEdit.edit
  const editDraft = useMemo(() => {
    if (!editing) return
    if (editing.draft) return editing.draft
    const { text, images } = editing.original
    const names = terminalImageNames(text, images)
    const files = images.map((path, index) => ({ path, name: names[index]! }))
    return restoredTerminalDraft({ text: attachmentDraftText(text, files), files })
  }, [editing])
  const editBlocked = editDraft && attachmentsBlocking(editDraft.attachments)
  const updateComposerDraft = (change: (previous: TerminalChatDraft) => TerminalChatDraft) => {
    if (!editDraft) return setDraft(change)
    queueEdit.update((current) => {
      const draft = change(current.draft ?? editDraft)
      const item = terminalChatMessage(draft.text, draft.attachments, state?.skills)
      return { ...current, draft, item: item ?? current.item }
    })
  }
  const reply = useReply(addAnnotation, textarea, ready && !editing)
  const editingIndex = editing?.index
  useLayoutEffect(() => {
    if (editingIndex !== undefined && focused && visible) textarea.current?.focus()
  }, [editingIndex, focused, visible])
  const writable = !!(connected && state?.writable && !state.blocked && !state.sending)
  // 只有原样恢复的草稿可以补发回车，快捷操作、切档和新消息仍要求空提示符。
  const resumeDraft = state?.resumeText === undefined ? null : terminalChatMessage(text, attachments, state.skills, annotations)
  const canResume = connected && !state?.blocked && !state?.sending && !state?.working && !!resumeDraft &&
    canResumeTerminalDraft(state, resumeDraft.text, resumeDraft.images)
  const revisionScope = JSON.stringify(['terminal', targetId, termId, sessionId])
  const history = useTerminalHistory({
    state, controller, pending: submitting, enabled: visible && ready && ptyWritable,
    scope: revisionScope,
    uploadImages: async (files) => (await prepareTerminalAttachments(targetId, info, files.map((file) => ({ kind: 'file', file })))).paths,
    onSent: scrollToBottom, onTerminal: handleHere, onError: setActionError,
  })
  const checkpointIds = useFileCheckpoints(targetId, agent, sessionId, cwd,
    visible && ready && connected && !state?.working && !state?.blocked && !state?.sending, state?.items.length ?? 0)
  const [rewinding, setRewinding] = useState<{ sessionId: string; id: string }>()
  const messageOptions = useMemo(() => (item: ItemView) => ({
    ...history.message(item), onOpenRewindMenu: history.rewind,
    onRewind: item.kind === 'user' && checkpointIds.has(item.id) ? () => setRewinding({ sessionId, id: item.id }) : undefined,
  }), [history, checkpointIds, sessionId])
  // 用户在 QingCode 选了不信任的项目，不在聊天里提供 Claude 的信任选项。
  const untrusted = useCwdUntrusted(targetId, projectCwd || cwd)
  const decision = visible && ready && (ptyWritable || attaching) && !(untrusted && state?.decision?.trust) ? state?.decision : undefined
  const waitingForUser = !decision && (state?.blocked || state?.panel?.kind === 'permission' || state?.panel?.kind === 'question')
  const forkTitle = useCallback(() => threadListFor(useCodex.getState(), targetId, projectCwd || cwd)?.threads
    .find((thread) => thread.id === sessionId && thread.agent === agent)?.title, [targetId, projectCwd, cwd, sessionId, agent])
  const openFork = useCallback((initialView?: 'chat', draft?: TerminalQueueItem, forkAt?: string) => {
    const seed = draft ? { draft: draft.text, draftFiles: draft.images } : {}
    openAgentTerminal(targetId, projectCwd || cwd, { kind: agent, from: sessionId, fork: true, ...(forkAt ? { forkAt } : {}) }, forkTitle(),
      initialView || draft ? { ...seed, ...(initialView ? { initialView } : {}) } : undefined)
  }, [targetId, projectCwd, cwd, agent, sessionId, forkTitle])
  const fork = ready && AGENT_CAPABILITIES[agent].fork && isAgentSessionId(sessionId) ? () => openFork() : undefined
  // 与主聊排队消息一致：「新对话开始」开空白终端对话，「新对话继续」从当前会话分支，正文和图片先填入新对话输入框，就绪后自动发送。
  const queueNewChat: TerminalQueueNewChat | undefined = ready ? {
    start: (item) => openAgentTerminal(targetId, projectCwd || cwd, newTerminalConversation(agent, 'chat'), undefined,
      { draft: item.text, draftFiles: item.images, initialView: 'chat' }),
    continue: fork ? (item) => openFork('chat', item) : undefined,
  } : undefined
  // 序列化后作依赖：运行中每次更新都会重建列表，位置没变时不重渲染所有消息。
  const forkPoints = JSON.stringify(fork ? terminalForkPoints(state).map(({ replyId, at }) => [replyId, at]) : [])
  const forkFromMessage = useMemo(() => {
    const points = new Map(JSON.parse(forkPoints) as [string, string | null][])
    return (id: string) => points.has(id) ? () => openFork('chat', undefined, points.get(id) ?? undefined) : undefined
  }, [forkPoints, openFork])
  // 与主聊侧聊对齐：从当前会话分出 Claude 终端，在右侧以聊天视图打开。
  const sideOwner = JSON.stringify([targetId, termId, sessionId])
  const canSide = sideChat && agent === 'claude' && !!fork
  const sideOpen = useTerminalSideChats((s) => !!s.chats[currentTerminalSideKey(s, sideOwner)]?.open)
  const sideExists = useTerminalSideChats((s) => !!s.chats[currentTerminalSideKey(s, sideOwner)])
  const sideRequest = (draft?: string, forkAt?: string) => ({ targetId, cwd: projectCwd || cwd, parent: sessionId, title: forkTitle(),
    ...(draft ? { draft } : {}), ...(forkAt ? { forkAt } : {}) })
  // 与主聊一致的 QingCode 本地命令：在客户端执行，不写入 CLI。
  const localCommands = terminalLocalCommands.filter(({ name }) => name !== 'fork' || !!fork)
  const localCommand = (value: string) => !attachments.length && !annotations.length
    ? localCommands.find(({ name }) => value.trim() === '/' + name) : undefined
  const runLocalCommand = (name: TerminalLocalCommand['name']) => {
    const root = projectCwd || cwd
    switch (name) {
      case 'new': openAgentTerminal(targetId, root, { kind: agent }); return
      case 'fork': fork?.(); return
      case 'diff': useDock.getState().showTool('git'); return
      case 'copy': {
        const reply = state?.items.findLast((item) => item.kind === 'agent')
        if (reply?.kind !== 'agent') { useCodex.setState({ notice: t('暂无可复制的回复') }); return }
        void copyText(reply.text).then((ok) => useCodex.setState({ notice: ok ? t('已复制最近一条回复') : t('复制失败') }))
      }
    }
  }
  const pending = attachmentsBlocking(attachments)
  // 以 `/目录/文件` 开头的正文是普通消息，CLI 不会当成命令。
  const directive = isTerminalDirective(text, state?.pathMessages)
  const slashDraft = directive && text.trimStart().startsWith('/')
  // 正文中段也能补全技能名。
  const completeSkill = (!directive || slashDraft) && canCompleteTerminalSkill(text, state?.pathMessages)
  // 编辑稿也可能是技能调用，重发前同样要拿到当前 PTY 的技能列表。
  const revisionSlash = useRevisionSlashDraft(revisionScope)
  const loadSkills = visible && ready && (slashDraft || completeSkill || revisionSlash) && !state?.sending
  useEffect(() => {
    if (loadSkills) void controller.current?.loadSkills?.()
  }, [loadSkills, targetId, termId, sessionId, cwd, screen])
  // 开头和正文中段的已知 /技能名 都显示为标签，Shell 命令和无法提交的命令除外。
  const styleSkills = !directive || slashDraft
  const knownSkills = useMemo(() => styleSkills
    ? state?.skills?.map(({ name, path = '' }) => ({ name, path })) ?? [] : [], [styleSkills, state?.skills])
  // 技能可以带附件和注释，其他命令不行。
  const skillBody = (text: string, skills = state?.skills) => terminalSkillBody(text, attachments, skills, annotations)
  const supportsCommand = (text: string, skills = state?.skills) => !!localCommand(text) ||
    (!attachments.length && isTerminalComposerCommand(text.trim(), state)) ||
    skillBody(text, skills) !== undefined
  const unsupported = directive && !supportsCommand(text)
  // 终端留有草稿时，普通消息、技能和压缩由 CLI 先暂存草稿再提交，其他命令仍要求空输入框。
  const stashReady = connected && state?.canStashPrompt && !state.sending && !state.blocked && !state.working
  const stashCommand = (text: string, skills = state?.skills) => (!attachments.length && isTerminalCompactCommand(text)) ||
    skillBody(text, skills) !== undefined
  const canStash = stashReady && !unsupported && (!slashDraft || stashCommand(text))
  // 暂时读不到输入框也允许点发送，由控制器自动恢复并重新核对，发不出时说明原因并保留草稿。
  const attemptReady = connected && state?.canAttempt && !state.sending && !state.blocked && !state.working
  const canAttempt = attemptReady && !unsupported
  const canCommand = writable && !state?.working
  // CLI 画在输入框下方的原生提示，排在目标状态之前，与终端里的位置一致。
  const hints = state?.inputHints?.length ? state.inputHints.join(' · ') : null
  // 紧凑侧聊没有底栏，提示改和其他说明一起显示在输入框上方。
  const footer = !compact && (hints || status) ? <>
    {hints && <span className="min-w-0 truncate" title={hints}>{hints}</span>}
    {status}
  </> : undefined
  const compactAction = terminalCompactAction(state, connected)
  const compactConversation = async () => {
    if (compactAction.blocked) return
    if (!compactAction.willQueue) return void await sendCommand('/compact')
    if (submitting.current) return
    submitting.current = true
    try {
      await run(async (chat) => { await chat.enqueue?.('/compact') }, t('终端输入发送失败'))
    } finally {
      submitting.current = false
    }
  }
  const slashItems: SlashItem[] = [
    ...localCommands.map((item) => ({ name: item.name, description: item.description, id: 'local:' + item.name, kind: 'native' as const })),
    ...terminalCommandOptions(state).map((item) => ({ ...item, id: item.name, kind: 'native' as const })),
  ]
  if (completeSkill) {
    for (const item of state?.skills ?? []) slashItems.push({ ...item, id: 'skill:' + item.name, kind: 'skill' })
  }
  // 打字途中不提示：点过发送且正文没改时才说明去向。
  const showUnsupported = unsupported && rejectedCommand === text

  const upload = async (files: File[], batch: FileAttachment[]) => {
    const chat = controller.current
    setActionError(null)
    try {
      const result = await prepareTerminalAttachments(targetId, info,
        files.map((file, index) => ({ kind: 'file', file, name: batch[index]!.name })))
      if (controller.current !== chat) return
      const resolved = new Map<FileAttachment, TerminalChatAttachment>()
      await Promise.all(result.paths.map(async (path, index) => {
        const source = result.sourceIndices[index]!
        const item = batch[source]!
        // 预览读取失败仍能按原路径发送，终端使用未压缩的原图。
        const preview = isImagePath(path) ? await readImage(files[source]!).catch(() => null) : null
        resolved.set(item, preview
          ? { kind: 'image', id: item.id, name: item.name, ...preview, targetPath: path }
          : { ...item, status: 'ready', targetPath: path })
      }))
      if (controller.current !== chat) return
      // 只替换尚未删除的占位，上传期间可以继续改草稿或添加下一批。
      const skipped = batch.filter((item) => !resolved.has(item))
      updateComposerDraft((previous) => {
        const current = removeChatAttachments(previous, skipped)
        return { ...current, attachments: current.attachments.map((item) =>
          item.kind === 'file' ? resolved.get(item) ?? item : item) }
      })
      if (skipped.length) {
        setActionError(t('已跳过无法上传的项目（如文件夹）：{names}', { names: result.skipped.join(', ') }))
      }
    } catch (error) {
      if (controller.current !== chat) return
      const message = translateMessage(friendlyError(error, t('附件上传失败')))
      setActionError(message)
      updateComposerDraft((previous) => ({
        ...previous,
        attachments: previous.attachments.map((item) => item.kind === 'file' && batch.includes(item)
          ? { ...item, status: 'error', error: message } : item),
      }))
    }
  }

  const addFiles = (files: File[]) => {
    if (!ready || !files.length || !controller.current) return []
    const taken = (editDraft?.attachments ?? attachments).map((item) => item.name)
    const batch = files.map((file): FileAttachment => {
      const name = uniqueImageName(file.name, taken)
      taken.push(name)
      return { id: String(nextId.current++), kind: 'file', name, size: file.size,
        localPath: '', targetPath: null, status: 'uploading' }
    })
    updateComposerDraft((previous) => ({ ...previous, attachments: [...previous.attachments, ...batch] }))
    void upload(files, batch)
    return batch.map((item) => item.name)
  }

  const run = async (action: (chat: TerminalChatController) => Promise<unknown>, fallback: string) => {
    const chat = controller.current
    if (!chat) return
    setActionError(null)
    try {
      await action(chat)
    } catch (error) {
      if (controller.current === chat) setActionError(translateMessage(friendlyError(error, fallback)))
    }
  }

  const sendCommand = async (text: string, skills = state?.skills, onSent?: () => void) => {
    const skill = isTerminalChatSkill(text, skills)
    if ((!canCommand && !attemptReady && !(stashReady && (skill || stashCommand(text)))) || submitting.current) return false
    submitting.current = true
    // 技能与普通消息一致：立即移出输入框，由消息流里的待发送气泡展示进度；未发出时放回空输入框。
    const pendingDraft = skill
      ? takeTerminalDraft(draftRef.current, { text: '', attachments: [] }, setDraft) : undefined
    let sent = false
    try {
      await run(async (chat) => {
        // 发送途中切走对话时命令也可能已执行，以控制器的结果为准，不能把已发出的原稿放回。
        sent = await (pendingDraft ? chat.send(text.trim(), undefined, () => {
          onSent?.()
          pendingDraft.confirm()
        }) : chat.send(text.trim()))
      }, t('终端输入发送失败'))
      if (sent) {
        onSent?.()
        pendingDraft?.confirm()
      } else pendingDraft?.restore()
      return sent
    } finally {
      submitting.current = false
    }
  }

  const setModelOption = (setting: TerminalModelSetting) => {
    const model = state?.model
    if (!canCommand || submitting.current || !model) return
    void run((chat) => chat.setModelOption(model, setting), t('终端输入发送失败'))
  }

  const stop = async () => {
    if (!writable || !state?.working || submitting.current || document.hidden) return
    submitting.current = true
    setInterrupting(true)
    try {
      await run((chat) => chat.stop(), t('停止失败'))
    } finally {
      submitting.current = false
      setInterrupting(false)
    }
  }

  const canQueueBody = (body: string, images: string[]) => isQueueMessage(body, images, {
    allowSkill: state?.queueSkills && isTerminalChatSkill(body, state.skills),
    allowCompact: state?.queueCompact && !attachments.length && !annotations.length,
    pathMessages: !!state?.pathMessages,
  })
  const queuedDraft = state?.canQueue && terminalChatMessage(text, attachments, state.skills, annotations)
  const canQueue = !!(connected && queuedDraft && !state?.queueUnverified && !state?.queueBusy && !state?.sending && !pending &&
    canQueueBody(queuedDraft.text, queuedDraft.images))
  const liveText = canQueue && writable && !attachments.length && !annotations.length && isTerminalLiveText(text, state?.pathMessages)
  const canSteer = liveText && !!state?.canSteer
  // 技能只能插入：中断后单独提交，不能写进当前轮。
  const liveSkill = canQueue && writable && skillBody(text) !== undefined
  const canInsert = (liveText || liveSkill) && !!state?.canInsert

  const sendDuringTurn = async (value: string, mode: 'queue' | 'steer' | 'insert') => {
    const chat = controller.current
    if (!chat || !canQueue || !state?.working || submitting.current || document.hidden) return false
    if (mode === 'steer' && !canSteer || mode === 'insert' && !canInsert) return false
    const original = draftRef.current
    const message = terminalChatMessage(value, attachments, state.skills, annotations)
    if (!message) return false
    const body = message.text
    if (!canQueueBody(body, message.images)) return false
    const pendingDraft = mode === 'queue' ? undefined : takeTerminalDraft(original, { text: '', attachments: [] }, setDraft)
    const clear = () => {
      if (pendingDraft) pendingDraft.confirm()
      else setDraft((latest) => latest === original ? { text: '', attachments: [] } : latest)
    }
    submitting.current = true
    let accepted = false
    try {
      await run(async () => {
        accepted = !!(mode === 'queue' ? await chat.enqueue?.(body, message.images) : await chat[mode]?.(body, clear))
      }, t('终端输入发送失败'))
      if (accepted) clear()
      return accepted
    } finally {
      if (!accepted) pendingDraft?.restore()
      submitting.current = false
    }
  }

  // 草稿图片上传后可能被移除，只有原会话确认提交后才加入终端附件列表。
  const recordAttachments = () => {
    const files = attachments.flatMap(({ targetPath }) => targetPath ? [{ path: targetPath }] : [])
    if (files.length) useTerminalAttachments.getState().record(terminalAttachmentKey(targetId, termId, sessionId), files)
  }

  const send = async (input: string, mode: SendMode) => {
    let skills = state?.skills
    let value = separateTerminalSkillArgs(input, skills)
    const local = localCommand(value)
    if (local) {
      runLocalCommand(local.name)
      setDraft((current) => current.text === input ? { ...current, text: '' } : current)
      return true
    }
    if (unsupported) {
      if (submitting.current) return false
      // 技能列表可能还没读到或已过期。先重读再判断，避免把可用的技能当成未知命令。
      const chat = controller.current
      if (slashDraft) {
        submitting.current = true
        try {
          skills = await chat?.loadSkills?.()
        } finally {
          submitting.current = false
        }
        // 等待期间切走对话或改了草稿，不再代发。
        if (controller.current !== chat || draftRef.current !== draft) return false
        value = separateTerminalSkillArgs(input, skills)
      }
      if (!supportsCommand(value, skills)) {
        setRejectedCommand(input)
        return false
      }
    }
    if (state?.working) return sendDuringTurn(value, mode === 'immediate' ? 'insert' : mode)
    const stashSkill = unsupported && (stashReady || attemptReady) && stashCommand(value, skills)
    if ((!writable && !stashSkill && ((!canResume && !canStash && !canAttempt) || value !== text)) || pending || submitting.current) return false
    const skill = skillBody(value, skills)
    if (skill !== undefined || (!attachments.length && supportsCommand(value, skills))) {
      if (!await sendCommand(skill ?? value, skills, recordAttachments)) return false
      setDraft((current) => current.text === input ? { ...current, text: '' } : current)
      return true
    }
    const sentDraft = draftRef.current
    const message = terminalChatMessage(value, attachments, undefined, annotations)
    if (!message || isTerminalDirective(message.text, state?.pathMessages)) return false
    submitting.current = true
    let sent = false
    let delivered = false
    // 与普通对话一致：消息立即移出输入框，由消息流里的待发送气泡展示进度；未确认送达时再放回空输入框。
    const pendingDraft = takeTerminalDraft(sentDraft, { text: '', attachments: [] }, setDraft)
    try {
      await run(async (chat) => {
        // 切走对话后控制器仍会短暂对账，确认送达时同样清除已写回该会话的原稿。
        const onLateConfirmation = () => {
          recordAttachments()
          pendingDraft.confirm()
        }
        const previews = displayAttachments.flatMap((item) => item.targetPath && isImagePath(item.targetPath)
          ? [item.kind === 'image' ? item.dataUrl : item.targetPath] : [])
        const sending = previews.length
          ? chat.send(message.text, message.images, onLateConfirmation, previews)
          : chat.send(message.text, message.images.length ? message.images : undefined, onLateConfirmation)
        if (!await sending) return
        // 延迟回执仍由 onLateConfirmation 按同一份草稿清除。
        delivered = true
        sent = controller.current === chat
        if (sent) recordAttachments()
      }, t('终端输入发送失败'))
      if (!delivered) pendingDraft.restore()
      return sent
    } finally {
      submitting.current = false
    }
  }

  // 「侧边栏继续」「新对话开始」「新对话继续」与主聊一致直接发送。新 CLI 启动要几秒，正文先显示在输入框，可写后再发出；侧聊正在运行时加入它的队列。
  const autoSendReady = connected && !pending && !unsupported && (state?.working ? canQueue : writable || !!canStash)
  const autoSend = useEffectEvent(() => {
    if (!awaitsTerminalAutoSend(draftKey, draftRef.current)) {
      if (seed && appliedSeeds.has(seed) && !submitting.current) seed.onSettled?.()
      return
    }
    // 刚填入时本次渲染仍是旧草稿，等下一次渲染。
    if (!autoSendReady || draft !== draftRef.current || submitting.current || document.hidden) return
    finishTerminalAutoSend(draftKey)
    void send(draftText, 'queue').finally(() => seed?.onSettled?.())
  })
  useEffect(() => { autoSend() }, [draftKey, autoSendReady, draft])
  useEffect(() => {
    // 就绪时窗口可能正最小化，恢复显示后补发。
    const resume = () => autoSend()
    document.addEventListener('visibilitychange', resume)
    return () => document.removeEventListener('visibilitychange', resume)
  }, [])

  const subagents = useMemo(() => terminalSubagentEntries(state?.subagents ?? []), [state?.subagents])
  // 打开审阅会让对话变窄、卡片隐藏，这时仍要继续汇总对话的改动。
  const reviewing = useFiles((files) => files.tabs.some((tab) => tab.review))
  const delivery = useMemo(() => deliveryFits || reviewing ? terminalConversationDelivery(state) : null, [deliveryFits, reviewing, state])
  const summary = useReviewSync({ targetId, agent, threadId: sessionId }, delivery?.view, cwd, deliveryFits)
  const showDeliveryCard = deliveryFits && !!delivery && !!state && !showWelcome
  const backgroundTasks = useTerminalBackgroundTasks({
    tasks: state?.backgroundTasks, items: state?.items, sessionId,
    processStartedAt: state?.processStartedAt ?? info.startedAt, connected: ready, onTerminal: onShowTerminal,
    onStop: visible && ptyWritable && state?.canStopTask ? async (id) => await controller.current?.stopTask?.(id) ?? false : undefined,
  })
  const subagentLauncher = !!subagents.length && <MessageFileContext.Provider value={context}><SubagentLauncher key={`subagents-${sessionId}`} entries={subagents} rpc={null}
    inDeliveryCard={showDeliveryCard} Markdown={ReplyMarkdown}
    renderItem={(item) => <MessageItem key={item.id} item={item} />} /></MessageFileContext.Provider>
  const pendingCard = decision && { key: terminalDecisionId(decision), label: isTerminalQuestion(decision) ? t('待回答') : t('待审批') }
  const respond = (value: string) => {
    if (decision && ptyWritable) void controller.current?.respond?.(decision, value)
  }
  const question = useTerminalQuestion({
    scope: JSON.stringify([targetId, info.termId, info.startedAt, sessionId]), decision, state, width,
    latest: scrollToBottom, onTerminal: onShowTerminal,
    respond,
  })
  const live = question?.record ?? (ready && <TerminalLive state={state}
    onCloseSide={visible && ptyWritable ? () => void controller.current?.closeSideQuestion?.() : undefined}
    onRespond={decision && respond}
    onTerminal={onShowTerminal}><TurnProgress
      command={showsRunningCommand(reading.visibleFlow) ? undefined : progress?.command} since={visible ? progress?.since : undefined} /></TerminalLive>)
  const tools = visible && <>
    {/* 与主聊一致：默认不占顶栏，从「对话操作」开启；侧聊已收起时才显示展开按钮，可见时由侧聊顶栏收起。 */}
    {canSide && sideExists && !sideOpen && <IconButton size="sm" label={t('展开侧边对话')} tooltipSide="bottom" aria-expanded={false}
      onClick={() => void useTerminalSideChats.getState().open(sideOwner, sideRequest())}>
      <PanelRightOpen size={14} aria-hidden />
    </IconButton>}
    {!showDeliveryCard && subagentLauncher}
  </>
  const sessionMenu = visible && ready && <TerminalConversationMenu targetId={targetId} agent={agent} termId={termId} sessionId={sessionId} title={forkTitle}
    fork={state?.history?.hasUser ? fork : undefined} rewind={compact || state?.history?.hasUser ? history.rewind : undefined}
    side={canSide ? () => void useTerminalSideChats.getState().open(sideOwner, { ...sideRequest(), add: true }) : undefined} sideExists={sideExists}
    newShell={compact ? undefined : () => useTerminalDock.getState().openNew({ targetId, cwd: projectCwd || cwd })}
    widthOptions={!compact} />
  const sideHeaderTools = visible && toolsHost && createPortal(<>{tools}<ChatFindButton />{sessionMenu}</>, toolsHost)
  const activity = state?.blocked ? (isTerminalQuestion(decision) || state.panel?.kind === 'question' || state.panel?.kind === 'menu' ? 'input' : 'pending')
    : state?.working || submittingId || terminalThreadStatus(terminalStatus, true) === 'running' ? 'running'
      : terminalStatus?.state === 'error' ? 'failed' : null
  // 能在聊天里作答时定位到对应卡片，其余情况与输入框上方的提示一样交给终端处理。
  const attention = decision ? [{ key: terminalDecisionId(decision), title: decision.title, question: isTerminalQuestion(decision) }]
    : waitingForUser ? [{ key: 'terminal', title: t('终端正在等待审批或回答。'), question: state?.panel?.kind === 'question' || state?.panel?.kind === 'menu' }] : []
  const deliveryCard = showDeliveryCard && <TurnDeliveryCard key={sessionId} chat={{ targetId, agent, threadId: sessionId }}
    view={delivery.view} delivery={summary} cwd={cwd} turnError={delivery.error?.text} attention={attention}
    onAttention={(key) => {
      if (key === 'turn-error') reading.jumpToEntry(delivery.error!.id)
      else if (decision) reading.jumpToAttention(key)
      else handleHere()
    }}
    partial={state.hasEarlier} onQuestion={reading.jumpToEntry} subagents={subagentLauncher || undefined}
    backgroundTasks={backgroundTasks} />
  const conversationHeader = header && (
    <ChatMainHeaderFrame terminal project={header.project}>
      {header.onLocate ? <button type="button" onClick={header.onLocate}
        aria-label={t('{label}：{title}', { label: t('在侧栏定位当前对话'), title: header.title })}
        data-qn-tip={header.title} data-qn-tip-align="start"
        className={cn(CHAT_TITLE_CLASS, 'truncate rounded-md px-1.5 py-1 text-left font-medium text-qn-text outline-none focus-visible:ring-1 focus-visible:ring-qn-outline-hover')}>
        {header.title}
      </button> : <span className={cn(CHAT_TITLE_CLASS, 'truncate font-medium text-qn-text')}>{header.title}</span>}
      <SessionStatusBadge status={activity} />
      <div className="flex-1" />
      {tools}
      <ChatHeaderTools>
        {header.viewActions}
        <ChatFindButton />
        {sessionMenu}
      </ChatHeaderTools>
    </ChatMainHeaderFrame>
  )

  return (
    <div inert={!visible} className={cn('absolute inset-0 flex min-h-0 min-w-0', !visible && 'invisible pointer-events-none')}>
    {rewinding && rewinding.sessionId === sessionId && (
      <RewindDialog chat={{ targetId, agent, threadId: sessionId }} turnId={rewinding.id}
        checkpoint={{ id: rewinding.id, cwd }} native={false} onClose={() => setRewinding(undefined)} />
    )}
    <div ref={pane} data-chat-find-scope="" className={CHAT_SURFACE_CLASS}>
      <ChatFind searchKey={searchAddress(null, targetId, agent, sessionId)} chatKey={sessionId} visible={visible} items={items} entries={timeline} scrollRef={scroll}
        header={conversationHeader || sideHeaderTools} tools={!header && !toolsHost && visible && <>{tools}{sessionMenu}</>}
        cursor={state?.historyBefore} loadEarlier={async () => { await controller.current?.earlier() }} onJump={reading.jumpToEntry}>
        <ChatReadingArea history={reading} areaRef={messageArea} overlay={deliveryCard} floatingTasks={showDeliveryCard ? null : backgroundTasks}
          turns={compact ? undefined : timeline} queued={!!state?.queued?.length} contentWidthClassName={width}
          label={t('聊天记录')} layoutKey={visible ? width : undefined} pending={pendingCard}
          onSide={canSide && ready ? (quote, itemId) => void useTerminalSideChats.getState().open(sideOwner,
            { ...sideRequest(undefined, terminalForkPointAt(state, itemId)), quote }) : undefined}
          onAdd={(quote, comment) => {
            addAnnotation(quote, comment)
            textarea.current?.focus()
          }}
          onSend={ready && !editing ? () => composerSubmit.current?.() : undefined}>
          {showWelcome ? <WelcomePane {...welcome} excludeThreadKey={threadKey(agent, sessionId)} /> : (
            <ChatHistoryWindow history={filling ? { ...reading, hasEarlier: false } : reading} disabled={!ready || state?.loading} latest={<>
              {visible && ready && !launch?.newChat && (!state || state.loading) && !items.length && <TerminalHistoryLoading />}
              {submittingId && !state?.working && !state?.blocked && <TurnProgress />}
              {pendingCard ? <div data-chat-attention={pendingCard.key} tabIndex={-1}>{live}</div> : live}
            </>}>
              <MessageFileContext.Provider value={context}>
                {state && <SubagentAvatarsProvider entries={subagents}>
                  <ChatTranscript entries={reading.visibleFlow} messageKeyPrefix={sessionId}
                    anchoredUsers onReply={reply} onFork={forkFromMessage} messageOptions={messageOptions} />
                </SubagentAvatarsProvider>}
              </MessageFileContext.Provider>
            </ChatHistoryWindow>
          )}
        </ChatReadingArea>
      </ChatFind>
      <ChatInputArea questions={question?.panel} composer={<Composer
          agent={agent} terminalScope={{ targetId, cwd, canStop: writable, canQueue, canSteer, canInsert, inputRef: textarea,
            inPlanMode: state?.permissionMode === 'plan' }}
          contentWidthClassName={width} suggestionBoundaryRef={scroll} submitRef={composerSubmit}
          compact={compact}
          queuedEdit={editing && { id: editing.index, canSave: queueEdit.canSave && !editBlocked, cancel: queueEdit.cancel,
            remove: () => void queueEdit.remove(), save: () => void queueEdit.save() }}
          value={editDraft?.text ?? draftText} annotationCount={editing ? 0 : annotations.filter(({ quote }) => quote.trim()).length}
          context={compact && !editing && <SideQuotes annotations={annotations} onRemove={removeAnnotation} onEdit={(id, quote) => {
            setDraft((current) => ({ ...current, annotations: current.annotations?.map((item) => item.id === id ? { ...item, quote } : item) }))
          }} />}
          onChange={(text) => updateComposerDraft((previous) => ({
            ...previous, text, attachments: retainDraftAttachments(previous.text, text, previous.attachments),
          }))}
          running={!!state?.working} sending={!!state?.sending}
          continueAction={editing ? undefined : history.continueAction}
          error={queueEdit.stale ? t('队列已变化，请保留修改并重新打开编辑。') : actionError} onClearError={() => setActionError(null)}
          onSend={send} onInterrupt={stop}
          slash={editing ? undefined : {
            items: slashItems,
            loading: state?.skillsLoading,
            skills: [], knownSkills, onSkillsChange: () => {}, onCommand: () => {},
          }}
          shortcuts={editing ? undefined : { entries: shortcuts, sendBlocked: !writable, queued: false }}
          attach={{
            attachments: editDraft?.attachments ?? displayAttachments, imageSupport: { allowed: true, reason: null },
            blockedReason: editing ? editBlocked : pending ?? (!unsupported && !writable && !canQueue && !canResume && !canStash && !canAttempt
              ? t('请到终端检查提示或未发送的输入。') : null),
            onAddFiles: ready ? addFiles : undefined,
            // 草稿附件只有目标路径，这里只接收从消息或主聊草稿复制来的原文件。
            clipboard: { getAttachments: () => [], paste: (sources) => addFiles(sources.map(({ file }) => file)) },
            onRemoveAttachment: (id) => {
              const item = (editDraft?.attachments ?? attachments).find((entry) => entry.id === id)
              if (!item) return
              updateComposerDraft((current) => removeChatAttachments(current, [item]))
              textarea.current?.focus()
            },
          }}
          leading={<>
            <AgentPicker targetId={targetId} agent={agent} locked />
            <AccessOptionsMenu key={revisionScope} mode={state?.permissionMode} label={t('权限设置')} disabled={!canCommand}
              tip={state?.permissionMode ? t('访问模式：{mode}', { mode: terminalPermissionLabel(state.permissionMode) }) : t('权限设置')}
              scope={state?.fullAccessRestart
                ? t('启用会重启当前对话：Claude 将退出并在原终端续接，历史保留，正在后台运行的任务会结束。仅应用于当前对话。')
                : t('仅应用于当前对话。')}
              confirmLabel={state?.fullAccessRestart ? t('重启并启用') : undefined}
              options={!state?.canCyclePermission ? [] : accessOptions.claude.map((option) => {
                const current = option.mode === state.permissionMode
                const unavailable = option.mode === 'fullAccess' && state.fullAccessAvailable === false && !state.fullAccessRestart
                return {
                  mode: option.mode,
                  label: option.label,
                  disabled: !canCommand || unavailable,
                  note: unavailable ? t('未开放') : undefined,
                  warning: current ? undefined : option.warning,
                  select: () => {
                    if (current || submitting.current) return
                    setActionError(null)
                    void controller.current?.setPermissionMode(option.mode)
                  },
                }
              })}>
              {!state?.canCyclePermission && <MenuItem icon={<SquareTerminal size={16} aria-hidden />} onSelect={onShowTerminal}>
                {t('请在终端中切换权限模式')}
              </MenuItem>}
            </AccessOptionsMenu>
          </>}
          model={<TerminalModelMenu key={revisionScope} targetId={targetId} disabled={!writable}
            unavailable={!connected || !!state?.blocked || !!state?.picker} state={state} sendCommand={sendCommand}
            setOption={setModelOption} />}
          trailing={<>
            {state?.starting && !launch?.newChat && !state.sending && <Spinner label={t('正在启动 {agent}', { agent: agentLabel(agent) })} />}
            {state?.sending && !interrupting && !submittingId && !state.permissionTarget && (!state.delivery || state.delivery === 'sending') &&
              <Spinner label={t('正在发送…')} />}
            {visible && state?.tokenUsage !== undefined && (
              <ContextUsagePopover agent={agent} terminal={state}>
                <ContextCompactAction blocked={compactAction.blocked} willQueue={compactAction.willQueue}
                  onConfirm={() => void compactConversation()} />
              </ContextUsagePopover>
            )}
          </>}
          footer={footer}
        />}>
        <div className={compact ? SIDE_CHAT_CONTENT_PADDING_CLASS : 'px-6'}>
          <div className={cn('mx-auto space-y-1', width)}>
            {state?.error && <ErrorNote message={state.error} actions={ready && ptyWritable && !state.writable && !waitingForUser && !showUnsupported && (
              <button type="button" className="qn-button-subtle" onClick={onShowTerminal}>{t('前往终端')}</button>
            )} />}
            {state?.permissionTarget && <Spinner label={t('正在切换到「{mode}」…', { mode: terminalPermissionLabel(state.permissionTarget) })} />}
            {state?.slowSend && <div role="status" className="flex flex-wrap items-center gap-2 text-ui-xs text-qn-muted">
              <span>{terminalSendWaitMessage(state)}</span>
              <button type="button" className="qn-button-subtle" onClick={() => controller.current?.stopWaiting?.()}>{t('停止等待')}</button>
            </div>}
            {compact && hints && <p className="break-words text-ui-xs text-qn-muted">{hints}</p>}
            {state?.notice && <div role="status" className="flex flex-wrap items-center gap-2 text-ui-xs text-qn-muted">
              <span className="whitespace-pre-wrap break-words">{state.notice}</span>
              {!state.error && !state.writable && !state.blocked && !unsupported &&
                <button type="button" className="qn-button-subtle" onClick={onShowTerminal}>{t('前往终端')}</button>}
            </div>}
            {(waitingForUser || showUnsupported) && <div className="flex flex-wrap items-center gap-2 text-ui-sm text-qn-warn" role="status">
              <span>{waitingForUser ? t('终端正在等待审批或回答。') : t('请在终端中输入命令。')}</span>
              {waitingForUser && onHandleHere && ready && ptyWritable &&
                <button type="button" className="qn-button-subtle" onClick={handleHere}>{t('在此处理')}</button>}
              <button type="button" className="qn-button-subtle" onClick={onShowTerminal}>{t('前往终端')}</button>
            </div>}
          </div>
        </div>
        <div className={compact ? SIDE_CHAT_CONTENT_PADDING_CLASS : 'px-6'}>
          <div className={cn('mx-auto', width)}>
            <TerminalCommandPanel state={state} controller={controller} disabled={!connected} />
            <div className="py-1.5 empty:hidden">
              <TerminalQueue state={state} controller={controller} editor={queueEdit} draft={text}
                hasAttachments={!!attachments.length || !!annotations.length} disabled={!connected}
                sideContinue={canSide ? (item) => void useTerminalSideChats.getState().open(sideOwner,
                  { ...sideRequest(item.text), draftFiles: item.images, send: true, add: true }) : undefined}
                newChat={queueNewChat}
                renderImages={(item) => <TerminalQueueImages targetId={targetId} item={item} />}
                setDraft={(value) => {
                  setDraft((current) => ({ ...current, text: appendComposerSeed(current.text, value) }))
                  textarea.current?.focus()
                }} />
            </div>
          </div>
        </div>
        {!compact && !editing && <AnnotationBar annotations={annotations} contentWidthClassName={width} onRemove={removeAnnotation} />}
      </ChatInputArea>
    </div>
    {canSide && <TerminalSideChatPanel owner={sideOwner} visible={visible}
      onAdd={ready ? () => void useTerminalSideChats.getState().open(sideOwner, { ...sideRequest(), add: true }) : undefined} />}
    {launch && (launch.newChat ? waitingForNewChat : !items.length) &&
      <TerminalLaunchOverlay agent={launch.agent} startedAt={launch.startedAt} newChat={launch.newChat} phase="booting" className="z-20" />}
    </div>
  )
}

function TerminalModelMenu({ targetId, disabled, unavailable, state, sendCommand, setOption }: {
  targetId: string
  disabled: boolean
  unavailable: boolean
  state: TerminalChatState | null
  sendCommand: (text: string) => Promise<boolean>
  setOption: (setting: TerminalModelSetting) => void
}) {
  const { model, effort, fastMode, effortPicker, commandPicker } = state ?? {}
  const key = sessionKey(targetId, 'claude')
  const list = useModels((s) => s.lists[key])
  const models = list?.models ?? []
  const [open, setOpen] = useState(false)
  const choices = terminalModelChoices(models, model, !!state?.modelIds, state ?? undefined)
  const effortPending = choices.canReadEffort && !effort
  // 运行中可以查看和搜索。变更仍需 CLI 空闲，不能将选择作为下一轮偏好写入。
  const locked = disabled || !!state?.working
  const lockedReason = state?.working ? t('Claude 正在运行，本轮结束后可切换模型与思考强度。')
    : state?.sending ? t('正在发送…') : disabled ? t('请到终端检查提示或未发送的输入。') : undefined
  const [pendingSpeed, setPendingSpeed] = useState<boolean>()
  useEffect(() => { setPendingSpeed(undefined) }, [unavailable, locked, model, fastMode, choices.speeds.length])
  useEffect(() => { if (unavailable) setOpen(false) }, [unavailable])
  const inline = choices.efforts.length > 0

  // 复用目标连接预取的列表。首次打开或读取失败时补查元数据，不创建 SDK 对话。
  const load = async (refresh = false) => {
    if (list?.loading || (!refresh && models.length && !list?.error)) return
    if (!await useCodex.getState().ensureOpen(targetId, 'claude')) return
    const session = useCodex.getState().sessions[key]
    const store = useModels.getState()
    if (session?.opened && !store.lists[key]?.loading) await store.load(targetId, 'claude', session.rpc, true, refresh)
  }
  const run = (command: string) => {
    if (locked) return
    setOpen(false)
    void sendCommand(command)
  }

  return <>
    <ModelPickerPopover agent="claude" open={open && !unavailable} setOpen={(next) => {
      setOpen(next)
      if (next) void load()
    }} models={choices.options} selectedModel={choices.selected} loading={list?.loading} error={list?.error}
      source={state?.modelIds ? choices.options[0]?.aliasFallback ? t('模型别名') : t('目标机模型缓存') : undefined}
      pick={(id) => { if (!locked && id !== choices.selected) void sendCommand('/model ' + id) }} reload={() => void load(true)}
      lockedReason={lockedReason}
      actions={inline && <IconButton disabled={locked} size="sm" label={t('在终端中选择模型')} onClick={() => run('/model')}>
        <SquareTerminal size={14} aria-hidden />
      </IconButton>}
      trigger={{ label: t('切换模型'), name: choices.label, tooltip: choices.tooltip, disabled,
        effort: effortPending ? t('档位待确认') : effortLabel(effort),
        speed: fastMode ? { label: t('快速'), boltCount: 1 } : undefined }}>
      <ModelSettings disabled={locked} efforts={choices.efforts} selectedEffort={effort} speeds={choices.speeds}
        selectedSpeed={choices.speedId}
        onEffort={(value) => { if (!locked && value !== effort) setOption({ effort: value }) }}
        onSpeed={(id) => {
          // 没有回执时“标准”只是默认显示，CLI 可能记着快速模式，仍允许点“标准”明确关闭。
          if (locked || (fastMode !== undefined && id === choices.speedId)) return
          setOpen(false)
          setPendingSpeed(id === 'fast')
        }} />
      {(!inline || effortPending) && <div className="shrink-0 border-t border-qn-border p-1.5">
        {!inline && <button type="button" disabled={locked} className={cn(menuItemClass, 'w-full text-qn-text hover:bg-qn-hover focus-visible:bg-qn-hover')} onClick={() => run('/model')}>
          <SquareTerminal size={16} className="text-qn-muted" aria-hidden />{t('在终端中选择模型')}
        </button>}
        {effortPicker && <button type="button" disabled={locked} className={cn(menuItemClass, 'w-full text-qn-text hover:bg-qn-hover focus-visible:bg-qn-hover')} onClick={() => run('/effort')}>
          <SlidersHorizontal size={16} className="text-qn-muted" aria-hidden />{effortPending ? t('查看当前思考强度') :
            commandPicker ? t('调整思考强度') : t('在终端中调整思考强度')}
        </button>}
      </div>}
    </ModelPickerPopover>
    {!unavailable && !locked && pendingSpeed !== undefined && choices.speeds.length > 0 && (
      <Modal title={t('速度')} onClose={() => setPendingSpeed(undefined)}
        footer={<div className="flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" onClick={() => setPendingSpeed(undefined)}>{t('取消')}</button>
          <button type="button" className="qn-button" onClick={() => {
            setPendingSpeed(undefined)
            setOption({ fastMode: pendingSpeed })
          }}>{t('确认切换')}</button>
        </div>}>
        <p className="text-ui text-qn-muted">{terminalSpeedConfirmation(pendingSpeed)}</p>
      </Modal>
    )}
  </>
}
