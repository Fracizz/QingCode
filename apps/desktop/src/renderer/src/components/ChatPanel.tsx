import { ReplyTranslationScope } from './ReplyTranslationScope'
import { PullBadge } from '../features/workspace/PullBadge'
import { searchAddress } from '@qn/codex-client'
import { SlowSendNotice, useSlowSend } from './SlowSendNotice'
import { useQuestionPanel } from './QuestionPanel'
import { dismissQuestions, useAttention, useDismissedQuestions } from '../store/threadAttention'
import { ChatFind } from './ChatFind'
import { lazy, memo, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { CodexRpcLike, ItemView, ThreadView, TurnEntry } from '@qn/codex-client'
import { AGENT_CAPABILITIES, availablePromptSuggestion, subagentProgressLabel, collectSubagents, DRAFT_THREAD_ID,
  currentTurnError, currentTurnErrorEntryKey, interruptedContinueUserId, interruptedResend, isMissingPiExecutable, latestStoppedEntryKey, quietRetryAvailable, quietTurnDeadline, runningCommand, sessionAccessOptions, t,
  canSendAfterInterruption, messageRevisionModes, messageRevisionNote, preferredTerminalView, turnOpeningMessages, turnStartMs, turnSteerBlock } from '@qn/codex-client'
import { useReply } from './ReplyDraft'
import { sideChatExcerpt } from '../lib/annotations'
import { stripAttachmentPlaceholders } from '../lib/attachments'
import { agentLabel, sessionKey } from '../lib/agents'
import { useTurnStall } from '../lib/useTurnStall'
import { getAccessMode } from '../features/access/accessModel'
import { addTerminalAnnotation, appendProjectFileReference } from '../features/composer/projectMention'
import { useCwdUntrusted } from '../store/projectTrust'
import { useComposerShortcuts } from '../features/composer/shortcuts'
import { useSetting } from '../features/settings/settingsStore'
import { ChatSchedule, type ScheduleSendAction } from '../features/schedule/ChatSchedule'
import { isSamePath, toWorkspaceRoot } from '../features/explorer/treeModel'
import { TurnDeliveryCard } from '../features/turnDelivery/TurnDeliveryCard'
import { approvalAttention } from '../features/turnDelivery/turnDeliveryModel'
import { useDeliveryFits } from '../features/turnDelivery/useDeliveryFits'
import { useReviewSync } from '../features/turnDelivery/useReviewSync'
import { CHAT_CONTENT_WIDTH_CLASS } from '../lib/layout'
import { cn } from '../lib/cn'
import { resolveRemotePreviewUrl } from '../lib/browserPreview'
import { useWorkspaceWidth } from '../hooks/useWorkspaceWidth'
import { needsTurnProgress, showsRunningCommand } from '../lib/turnGroups'
import { composerDraftKey, currentThreadApprovals, pendingSendKey, useCodex } from '../store/codex'
import { threadCwd } from '../store/codexState'
import { browserPreviewScope, closeBrowserPreview, rememberBrowserPreviewUrl, type BrowserPreviewRequest } from '../store/browserPreview'
import { toolPanelLayout, useDock } from '../store/dock'
import { useProjects } from '../store/projects'
import { skillsKey, useSkills } from '../store/skills'
import { useTargets } from '../store/targets'
import { useUi } from '../store/ui'
import { AgentPicker } from './AgentPicker'
import { DraftQuotes } from './DraftQuotes'
import { ChatApprovals, ChatTranscript } from './ChatTranscript'
import { ChatTargetNote } from './ChatTargetNote'
import { ChatCommandDialogs, ChatContextUsage, useChatCommands } from './ChatCommands'
import { BackgroundTaskList, useBackgroundTasks } from './BackgroundTaskList'
import { Composer } from './Composer'
import { ChatServiceButton } from './LocalServiceButton'
import { MessageItem, ReplyMarkdown, TurnProgress, TurnStopped } from './MessageItem'
import { FeedbackRow } from './FeedbackRow'
import { MissingThreadNote } from './MissingThreadNote'
import { ModelPicker } from './ModelPicker'
import { PlanPanel } from './PlanPanel'
import { useFileCheckpoints } from './useFileCheckpoints'
import { RewindDialog } from './RewindDialog'
import { ResizeHandle } from './ResizeHandle'
import { ChatHistoryWindow, ChatReadingArea } from './ChatReadingArea'
import { SendQueue } from './SendQueue'
import { CHAT_SURFACE_CLASS, ChatInputArea } from './ChatLayout'
import { TargetStatusItems } from './TargetStatusItems'
import { MainHeader } from './shell/MainHeader'
import { RightPanelTabs } from './shell/RightPanelTabs'
import { WelcomePane } from './shell/WelcomePane'
import { SubagentAvatarsProvider, SubagentLauncher } from './SubagentDetails'
import { TurnErrorNote } from './TurnErrorNote'
import { TurnStartContext } from './TurnElapsed'
import { EmptyState, ErrorNote, Spinner } from './ui'
import { useChatDraft } from './useChatDraft'
import { useAutoAgentFallback } from '../features/terminal/useAutoAgentFallback'
import { useChatHistory, useChatTimeline, useVisibleChatState } from './useChatHistory'
import { useQueuedMessageEdit } from './useQueuedMessageEdit'
import { useActiveAgentTerminalId, useTerminalDock } from '../features/terminal/dockState'
import { startConversation, threadOpensInTerminal } from '../features/terminal/agentConversation'
import { TerminalChatNote } from '../features/terminal/TerminalChatNote'
import { useTerminalChatLock } from '../features/terminal/terminalChatLock'

const noItems: ItemView[] = []
const noFlow: TurnEntry[] = []
const noTurnOpeners = new Map<string, string>()
const BrowserPreviewPanel = lazy(() => import('../features/browserPreview').then(({ BrowserPreviewPanel }) => ({ default: BrowserPreviewPanel })))

function BrowserPreviewDock({ children }: { children: ReactNode }) {
  const dock = useRef<HTMLElement>(null)
  const workspaceWidth = useWorkspaceWidth()
  const preferredWidth = useDock((s) => s.previewWidth)
  const { width, min, max } = toolPanelLayout(preferredWidth ?? Math.round(workspaceWidth / 2), workspaceWidth)
  const { setPreviewWidth } = useDock.getState()
  return (
    <aside ref={dock} className="relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-qn-border bg-qn-panel" style={{ width }}>
      <ResizeHandle orientation="vertical" direction={-1} value={width} min={min} max={max}
        onDragPreview={(next) => { if (dock.current) dock.current.style.width = `${next}px` }}
        onChange={setPreviewWidth} onReset={() => setPreviewWidth(null)}
        label={t('调整浏览器宽度')} className="absolute inset-y-0 -left-1 z-10" />
      {/* 预览独占右侧，顶部放面板标签条，可直接切到其他面板。 */}
      <RightPanelTabs />
      {children}
    </aside>
  )
}

const ChatSubagents = memo(function ChatSubagents({ sessionId, threadId, items, rpc, renderInDelivery, visible }: {
  sessionId: string
  threadId: string
  items: readonly ItemView[]
  rpc: CodexRpcLike | null
  visible: boolean
  renderInDelivery?: (launcher: ReactNode) => ReactNode
}) {
  const referenced = useMemo(() => {
    const ids = new Set<string>()
    for (const item of items) {
      if (item.kind !== 'subagent') continue
      for (const agent of item.agents ?? []) ids.add(agent.threadId)
    }
    return ids
  }, [items])
  // 子代理正文需要实时更新，但只影响入口和详情，主对话无需重绘。
  const threads = useVisibleChatState(threadId, visible, useShallow((s: ReturnType<typeof useCodex.getState>) => {
    const all = s.sessions[sessionId]?.state.threads
    if (!all) return undefined
    const related: Record<string, ThreadView> = Object.create(null)
    for (const id of Object.keys(all)) {
      const thread = all[id]!
      if (thread.subagent?.parentThreadId === threadId || referenced.has(id)) related[id] = thread
    }
    return related
  }))
  const entries = useMemo(() => collectSubagents(items, threadId, threads), [items, threadId, threads])
  const launcher = entries.length ? <SubagentLauncher entries={entries} threads={threads} rpc={rpc} Markdown={ReplyMarkdown}
    inDeliveryCard={!!renderInDelivery}
    renderItem={(item) => <MessageItem key={item.id} item={item} />} />
    : null
  return renderInDelivery ? renderInDelivery(launcher) : launcher
})

export function ChatPanel({ visible = true, preview: browserPreview, previewVisible = visible, previewBesideTerminal = false, onConnect, onAddTarget, firstRun }: {
  visible?: boolean
  preview?: BrowserPreviewRequest | null
  previewVisible?: boolean
  /** 终端最大化时只显示浏览器，主聊隐藏，批注交给当前 Agent 终端。 */
  previewBesideTerminal?: boolean
  onConnect: (id: string) => void
  onAddTarget: () => void
  firstRun?: ReactNode
}) {
  const targets = useTargets((s) => s.targets)
  const currentTargetId = useCodex((s) => s.currentTargetId)
  const targetState = useTargets((s) => s.states[currentTargetId ?? '']?.state ?? 'idle')
  const currentThreadId = useCodex((s) => s.currentThreadId)
  const currentAgent = useCodex((s) => s.currentAgent)
  const openingThread = useCodex((s) => s.openingThread)
  const confirmingCurrentThread = openingThread?.targetId === currentTargetId
    && openingThread.agent === currentAgent && openingThread.threadId === currentThreadId
  const sending = useCodex((s) => s.sending)
  const error = useCodex((s) => s.error)
  const clearError = useCodex((s) => s.clearError)
  const send = useCodex((s) => s.send)
  const sendRevision = useCodex((s) => s.sendRevision)
  const interrupt = useCodex((s) => s.interrupt)
  const respondApproval = useCodex((s) => s.respondApproval)
  const respondUserInput = useCodex((s) => s.respondUserInput)
  const ensureOpen = useCodex((s) => s.ensureOpen)
  const refreshThreads = useCodex((s) => s.refreshThreads)
  const addSideChat = useCodex((s) => s.addSideChat)
  const currentCwd = useCodex((s) => s.currentCwd)
  const statusCwd = useCodex((s) => s.currentTargetId && s.currentThreadId
    ? threadCwd(s, s.currentTargetId, s.currentAgent, s.currentThreadId) : s.currentCwd)
  const selectedProjectId = useProjects((s) => s.selectedId)
  const projects = useProjects((s) => s.projects)
  const chatWidth = useUi((s) => s.chatWidth)
  const showTurnDelivery = useSetting((settings) => settings.general.showTurnDelivery)
  const shortcuts = useComposerShortcuts((s) => s.shortcuts)
  const contentWidthClassName = CHAT_CONTENT_WIDTH_CLASS[chatWidth]
  const messageArea = useRef<HTMLDivElement>(null)
  const deliveryFits = useDeliveryFits(messageArea, visible && showTurnDelivery, chatWidth)

  const draftKey = useCodex(composerDraftKey)
  const previewTerminalId = useActiveAgentTerminalId()
  const previewTargetId = browserPreview?.targetId
  const remotePreview = targets.some((target) => target.id === previewTargetId && target.kind !== 'local')
  const resolvePreviewUrl = useCallback((url: string) => resolveRemotePreviewUrl(previewTargetId ?? '', url), [previewTargetId])
  // 只订阅当前会话里用到的字段：订阅整个 sessions 时，后台会话的每个流式增量也会让对话区整体重渲染。
  const sessionId = currentTargetId ? sessionKey(currentTargetId, currentAgent) : null
  const { opening, opened, threadRecovery, openError, directory, rpc, approvalSubmissions } = useCodex(useShallow((s) => {
    const session = sessionId ? s.sessions[sessionId] : undefined
    return {
      opening: session?.opening, opened: session?.opened, threadRecovery: session?.openedConfig?.threadRecovery, openError: session?.openError,
      directory: session?.openedConfig?.directory, rpc: session?.rpc, approvalSubmissions: session?.approvalSubmissions,
    }
  }))
  const skillKey = currentTargetId ? skillsKey(currentTargetId, currentAgent, currentCwd, directory) : null
  const skillList = useSkills((s) => skillKey ? s.lists[skillKey] : undefined)
  // 草稿态没有 threadId，发送中的用户消息先放在草稿线程里，避免对话区空白。
  const visibleThreadId = currentThreadId ?? DRAFT_THREAD_ID
  const chatKey = currentTargetId ? pendingSendKey({ targetId: currentTargetId, agent: currentAgent, threadId: visibleThreadId }) : null
  const sendingMessage = useCodex((s) => s.sendingMessage?.key === chatKey ? s.sendingMessage : null)
  const queueHead = useCodex((s) => chatKey ? s.pendingSends[chatKey]?.[0] : undefined)
  const queued = !!queueHead
  const compactionStarting = useCodex((s) => !!(chatKey && s.compacting[chatKey]))
  const compactionQueued = useCodex((s) => !!(chatKey && s.pendingSends[chatKey]?.some((item) => item.compact)))
  const hideStale = confirmingCurrentThread && openingThread.hideStale
  const view = useVisibleChatState(chatKey, visible, (s) =>
    sessionId && !hideStale ? s.sessions[sessionId]?.state.threads[visibleThreadId] : undefined)
  const displayView = confirmingCurrentThread && openingThread.preview && !view?.items.length ? openingThread.preview : view
  const subagentLabel = useVisibleChatState(chatKey, visible, (s) =>
    subagentProgressLabel(sessionId ? s.sessions[sessionId]?.state.threads : undefined, currentThreadId))
  const preview = sendingMessage?.preview
  const items: ItemView[] = useMemo(() => preview ? [...(displayView?.items ?? noItems), preview] : displayView?.items ?? noItems, [preview, displayView?.items])
  const revisionCaps = AGENT_CAPABILITIES[currentAgent]
  const { rewindFiles } = revisionCaps
  const messageChat = useMemo(() => currentTargetId && currentThreadId
    ? { targetId: currentTargetId, agent: currentAgent, threadId: currentThreadId } : null, [currentTargetId, currentAgent, currentThreadId])
  const backgroundTasks = useBackgroundTasks(messageChat, view)
  const delivery = useReviewSync(messageChat, view, currentCwd ?? '', deliveryFits && !openingThread)
  // 从开启一轮的消息定位回退边界。
  const running = view?.status === 'running'
  const turnOpeners = useMemo(() => running ? noTurnOpeners : turnOpeningMessages(view), [running, view?.items, view?.turns])
  const revisions = useMemo(() => messageRevisionModes(view, revisionCaps), [view, revisionCaps])
  const checkpointCwd = statusCwd ?? currentCwd
  const checkpointIds = useFileCheckpoints(currentTargetId, currentAgent, currentThreadId, checkpointCwd,
    visible && !!opened && !running && !openingThread, turnOpeners.size)
  const [rewinding, setRewinding] = useState<{ key: string | null; turnId: string; checkpoint?: { id: string; cwd: string } } | null>(null)
  const approvals = useCodex(currentThreadApprovals)
  const activeTurn = running ? view.turns?.find((turn) => turn.id === view.activeTurnId) : undefined
  const activeItems = activeTurn?.itemIds
  const command = useMemo(() => runningCommand(items, activeItems), [items, activeItems])
  const turnStart = visible ? turnStartMs(activeTurn) : undefined
  const compacting = compactionStarting || items.some((item) => item.kind === 'other' &&
    item.type === 'contextCompaction' && item.status === 'inProgress' && activeItems?.includes(item.id))
  const interrupted = !running && view?.activity === 'interrupted'
  const turnError = currentTurnError(view)
  const subagentEntries = useMemo(() => collectSubagents(items, currentThreadId ?? undefined), [items, currentThreadId])
  const flow = useChatTimeline(items, displayView?.turns, running)
  const errorEntryKey = currentTurnErrorEntryKey(view)
  const showCurrentError = (turnError || (running && view.retry)) && (!errorEntryKey || !flow.some((entry) => entry.key === errorEntryKey))
  const waitDeadline = quietTurnDeadline(currentAgent, view, visible && targetState === 'ready' && !!opened && !openError)
  const stalled = useTurnStall(view, visible && targetState === 'ready' && !!opened && !openError)
  const loadEarlierHistory = useCodex((state) => state.loadEarlierHistory)
  // 欢迎页和首次引导从顶部读起，不跟随底部，否则小窗口里标题和步骤会被滚出视野。
  const reading = currentThreadId !== null || flow.length > 0
  const history = useChatHistory({
    flow, chatKey, visible: visible && reading, animateFromThread: currentThreadId, hasEarlier: !!view?.historyCursor, loadEarlierHistory,
    readingKey: currentThreadId ? chatKey : null,
  })
  const { scrollRef, visibleFlow, jumpToEntry, jumpToAttention, scrollToBottom } = history
  useLayoutEffect(() => {
    if (!reading && scrollRef.current) scrollRef.current.scrollTop = 0
  }, [reading, scrollRef])
  // 进入当前对话的时刻：刚切换（含草稿建成会话、占位气泡换新 key）时不播新消息入场。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const chatShownAt = useMemo(() => performance.now(), [chatKey])
  const showProgress = approvals.length === 0 && !openError && !(running && showCurrentError)
    && (running ? stalled !== null || waitDeadline !== undefined || needsTurnProgress(view, visibleFlow)
      : subagentLabel)
  const currentStopKey = interrupted ? latestStoppedEntryKey(flow, view?.turns) : undefined
  const empty = items.length === 0 && flow.length === 0 && approvals.length === 0 && !running && !showProgress && !backgroundTasks && !interrupted
  const removePendingSend = useCodex((s) => s.removePendingSend)
  const questionQueue = useCodex((s) => chatKey ? s.pendingSends[chatKey] : undefined)
  const reported = useAttention((snapshot) => messageChat ? snapshot[messageChat.targetId]
    ?.find((entry) => entry.agent === messageChat.agent && entry.threadId === messageChat.threadId)?.questions ?? 0 : 0)
  const dismissed = useDismissedQuestions(messageChat)
  const questions = useQuestionPanel({
    dismissed, dismiss: async (ids) => { if (messageChat) await dismissQuestions(messageChat, ids) },
    scope: chatKey ?? '', width: contentWidthClassName, items, approvals, queue: questionQueue, reported,
    asyncEnabled: !!messageChat && AGENT_CAPABILITIES[messageChat.agent].asyncQuestions,
    submitting: (id) => !!approvalSubmissions?.has(id),
    respond: (id, answers) => messageChat && respondUserInput(messageChat, id, answers),
    jump: jumpToEntry, latest: scrollToBottom,
    cursor: visible ? view?.historyCursor : null, loadEarlier: loadEarlierHistory,
    offline: !visible || !view || targetState !== 'ready' || !opened || !!openError || !!openingThread, sending,
    reply: (text, replaced) => {
      if (!messageChat) return
      for (const id of replaced) removePendingSend(messageChat, Number(id))
      void send(text, { ...messageChat, mode: 'steer' })
    },
    withdraw: (id) => messageChat && removePendingSend(messageChat, Number(id)),
  })
  const sendAndFollow = useCallback<typeof send>((text, options) => {
    scrollToBottom()
    return send(text, options)
  }, [scrollToBottom, send])
  const canContinue = canSendAfterInterruption(view, queueHead)
  const resendAgent = messageChat?.agent
  const resend = useMemo(() => resendAgent && interruptedResend(resendAgent, view), [resendAgent, view])
  const continueAction = useMemo(() => interrupted && messageChat ? {
    disabled: targetState !== 'ready' || !opened || !!openError || !!openingThread || sending || !canContinue || compacting || approvals.length > 0,
    onClick: () => void questions.guard(() => resend
      ? sendAndFollow(resend.text, { ...messageChat, input: resend.input }) : sendAndFollow(t('继续'), { ...messageChat, continuation: true })),
  } : undefined, [interrupted, messageChat, targetState, opened, openError, openingThread, sending, canContinue, compacting, approvals.length, sendAndFollow, questions.guard, resend])
  const continueUserId = useMemo(() => interruptedContinueUserId(view), [view])

  const { draft, annotations, skills, knownSkills, setDraft, setSkills, addAnnotation, addBrowserAnnotation, editAnnotation, removeAnnotation,
    submit, submitToTerminal, startingTerminal, attach } = useChatDraft({
    draftKey, currentTargetId, currentThreadId, currentAgent, currentCwd, skillList, targets, sending, sendAndFollow,
  })
  const draftEmpty = !draft && !annotations.length && !skills.length && !attach.attachments.length && !attach.blockedReason
  useAutoAgentFallback(visible, draftEmpty)
  const queueEdit = useQueuedMessageEdit(visible ? chatKey : null, targets, attach.imageSupport, skillList?.items)
  const editing = queueEdit.active
  const [scheduleAction, setScheduleAction] = useState<ScheduleSendAction>()
  const composerInput = useRef<HTMLTextAreaElement>(null)
  const composerSubmit = useRef<(() => void) | null>(null)
  let previewAnnotationBlock: string | undefined
  if (browserPreview && !browserPreview.document) {
    if (!currentTargetId || !currentCwd) previewAnnotationBlock = t('请先打开项目，再标注网页元素。')
    // 网页可能从其他工作区的链接打开，回到网页来源后即可批注。
    else if ((browserPreview.sourceScope ?? browserPreview.scope) !== browserPreviewScope(currentTargetId, currentCwd)) {
      previewAnnotationBlock = t('请切回网页所属的工作区，或在当前工作区重新打开浏览器。')
    } else if (previewBesideTerminal) {
      if (!previewTerminalId) previewAnnotationBlock = t('请先切换到 Agent 终端，再标注网页元素。')
    } else if (editing) previewAnnotationBlock = t('请先结束当前草稿操作，再添加批注。')
    else if (confirmingCurrentThread) previewAnnotationBlock = t('正在打开对话')
    else if (sending) previewAnnotationBlock = t('正在发送…')
  }
  const previewDraftKey = browserPreview && !browserPreview.document && !previewAnnotationBlock
    ? previewBesideTerminal ? JSON.stringify(['terminal', currentTargetId, previewTerminalId]) : draftKey : null

  const forkThread = useCodex((s) => s.forkThread)
  const turnByItem = useMemo(() => {
    const byItem = new Map<string, string>()
    for (const turn of view?.turns ?? []) {
      for (const id of turn.itemIds) if (!byItem.has(id)) byItem.set(id, turn.id)
    }
    return byItem
  }, [view?.turns])
  const activeTurnId = view?.activeTurnId
  const forkFromMessage = useCallback((itemId: string) => {
    const turnId = turnByItem.get(itemId)
    if (confirmingCurrentThread || !currentThreadId || !turnId || turnId === activeTurnId) return
    return () => void forkThread(currentThreadId, currentAgent, turnId)
  }, [turnByItem, confirmingCurrentThread, currentThreadId, activeTurnId, currentAgent, forkThread])
  const { allowed: imagesAllowed, reason: imagesReason } = attach.imageSupport
  const imageSupport = useMemo(() => ({ allowed: imagesAllowed, reason: imagesReason }), [imagesAllowed, imagesReason])
  const { waitingId, stopWaiting } = useSlowSend(chatKey, items)
  const messageOptions = useCallback<NonNullable<ComponentProps<typeof ChatTranscript>['messageOptions']>>((item) => {
    const turnId = turnOpeners.get(item.id)
    // Codex 返回持久轮次 ID，Claude SDK 与 pi 重载后按消息重建轮次。
    const id = currentAgent === 'codex' ? turnId : item.id
    const checkpoint = id && checkpointCwd && checkpointIds.has(id) ? { id, cwd: checkpointCwd } : undefined
    const mode = confirmingCurrentThread ? undefined : revisions.get(item.id)
    return {
      stopWaiting: item.id === waitingId ? stopWaiting : undefined,
      availableSkills: skillList?.items,
      continueAction: item.id === continueUserId ? continueAction : undefined,
      onEdit: mode && messageChat ? (_text, input) => sendRevision(messageChat, item.id, input, { mode }) : undefined,
      imageSupport: mode ? imageSupport : undefined,
      revisionScope: messageChat ? pendingSendKey(messageChat) : undefined,
      editNote: mode ? messageRevisionNote(mode) : undefined,
      onRewind: !confirmingCurrentThread && (rewindFiles || checkpoint) && !running && turnId && item.kind === 'user'
        ? () => setRewinding({ key: chatKey, turnId, checkpoint })
        : undefined,
    }
  }, [waitingId, stopWaiting, turnOpeners, revisions, confirmingCurrentThread, messageChat, running, skillList?.items, continueUserId, continueAction, sendRevision, rewindFiles, chatKey, imageSupport, currentAgent, checkpointCwd, checkpointIds])

  const project = projects.find((item) => item.id === selectedProjectId)
  const isDraft = !currentThreadId
  // 终端对话在这里只读：CLI 仍在运行时避免同写，CLI 已退出时由用户选择续接方式。
  const terminalLock = useTerminalChatLock(currentTargetId, currentAgent, currentThreadId)
  const reply = useReply(addAnnotation, composerInput, !editing && !confirmingCurrentThread && !terminalLock)

  const skillRpc = opened ? rpc : undefined
  // Agent 启动完才能读技能，这段时间同样提示正在加载。
  const skillsLoading = skillList?.loading || (!opened && opening)
  const showDeliveryCard = deliveryFits && !!messageChat && !openingThread
  const subagents = messageChat && sessionId ? {
    sessionId, threadId: messageChat.threadId, items: view?.items ?? noItems, rpc: skillRpc ?? null, visible,
  } : null
  const renderDeliveryCard = (launcher?: ReactNode) => messageChat && (
    <TurnDeliveryCard key={chatKey} chat={messageChat} view={view} delivery={delivery} attention={approvalAttention(approvals)}
      cwd={currentCwd ?? ''} turnError={running ? undefined : turnError} onAttention={jumpToAttention} onQuestion={jumpToEntry}
      partial={!!view?.historyCursor} subagents={launcher} />
  )
  const commands = useChatCommands({
    draftKey, currentTargetId, currentAgent, currentThreadId, currentCwd, project, sessionId, view, items,
    running, opened, skillKey, skillRpc, skillList, openingThread, sending, queued, compacting,
    compactionQueued, hasApprovals: approvals.length > 0,
  })
  const { activeCommand, commandMessage, slashItems, closeCommand, showCommand, runCommand, refreshCommands } = commands

  // 未信任项目显示与实际发送一致的默认档位。
  const untrustedCwd = useCwdUntrusted(currentTargetId, currentCwd)
  const accessDefaults = useSetting((settings) => settings.general.globalAccessModes)
  const accessMode = useCodex((state) => untrustedCwd ? 'default' : currentTargetId ? getAccessMode(state.access,
    { targetId: currentTargetId, agent: currentAgent, threadId: currentThreadId },
    accessDefaults) : 'default')
  const access = sessionAccessOptions(currentAgent).find((option) => option.mode === accessMode)

  const agentStatus = targetState !== 'ready' ? null : opening
    ? t('{agent} 启动中…', { agent: agentLabel(currentAgent) })
    : openError && !opened
      ? t('{agent} 不可用', { agent: agentLabel(currentAgent) })
      : null
  const terminalDraft = useSetting((settings) => isDraft && !!currentTargetId &&
    threadOpensInTerminal(currentAgent, settings.agents[currentTargetId]?.[currentAgent]))
  const unavailable = useCodex((s) => terminalDraft && !!currentTargetId && s.agents[currentTargetId]?.[currentAgent]?.state === 'unavailable')
  // 默认使用终端聊天时直接在欢迎页写首条消息；偏好原始终端时只提供启动按钮。
  const terminalChatDraft = useSetting((settings) => terminalDraft && !!currentTargetId &&
    preferredTerminalView(currentAgent, settings.agents[currentTargetId]?.[currentAgent]?.terminalView) === 'chat')
  const terminalInput = useRef<HTMLTextAreaElement>(null)
  // term.open 返回前不重复启动，失败时启动记录移除，输入框随即恢复。
  const terminalStarting = useTerminalDock((dock) => terminalChatDraft && dock.launches.some((launch) => !launch.termId && launch.newChat
    && launch.targetId === currentTargetId && launch.cwd === currentCwd && launch.agent === currentAgent))
  const terminalBlocked = targetState !== 'ready' ? t('请先连接目标')
    : unavailable ? t('{agent} 不可用', { agent: agentLabel(currentAgent) })
      : openingThread ? t('正在加载对话历史…') : null
  const picker = <AgentPicker targetId={currentTargetId} agent={currentAgent} locked={!isDraft || sending} />
  const targetStatus = <TargetStatusItems targetId={currentTargetId} project={project} cwd={statusCwd} active={visible} running={running} cliUpdates />
  const draftQuotes = <DraftQuotes annotations={annotations} onEdit={editAnnotation} onRemove={removeAnnotation} />
  const showTargetNote = targetState !== 'ready' && !(targetState === 'idle' && isDraft && empty)

  return <>
    <ReplyTranslationScope view={view}>
    <main data-chat-find-scope=""
      className={cn('qn-enter qn-vt-chat', CHAT_SURFACE_CLASS, previewBesideTerminal && 'hidden')}
      style={{ ['--qn-enter-order' as string]: 2 }}
    >
      <ChatFind searchKey={searchAddress(null, currentTargetId, currentAgent, currentThreadId)} chatKey={chatKey} visible={visible} items={items} entries={flow} scrollRef={scrollRef}
        header={<MainHeader previewOpen={!!browserPreview}
          services={visible && currentTargetId && currentThreadId && !openingThread
            && <ChatServiceButton items={items} source={{ targetId: currentTargetId, cwd: currentCwd ?? '' }} size="auto" />}
          subagents={!showDeliveryCard && subagents && <ChatSubagents key={chatKey} {...subagents} />} />}
        cursor={view?.historyCursor} loadEarlier={() => loadEarlierHistory(() => {})} onJump={jumpToEntry}>
      {openingThread && targetState === 'ready' && !(confirmingCurrentThread && empty) && (
        <div className="px-6 py-1 text-ui text-qn-muted" role="status">{t('正在加载对话历史…')}</div>
      )}

      <ChatReadingArea history={history} areaRef={messageArea} turns={currentThreadId ? flow : noFlow}
        layoutKey={JSON.stringify([chatWidth, draftKey])} contentWidthClassName={contentWidthClassName}
        queued={queued} onAdd={(quote, comment) => {
          addAnnotation(quote, comment)
          composerInput.current?.focus()
        }}
        onSend={editing || confirmingCurrentThread || terminalLock ? undefined : () => composerSubmit.current?.()}
        onSide={currentThreadId && !confirmingCurrentThread ? (text, itemId) => {
          if (browserPreview) closeBrowserPreview()
          addSideChat(sideChatExcerpt(items, { agent: currentAgent, text, itemId }))
        } : undefined}
        overlay={showDeliveryCard && (subagents
          ? <ChatSubagents key={chatKey} {...subagents} renderInDelivery={renderDeliveryCard} />
          : renderDeliveryCard())}>
        {currentTargetId && showTargetNote && <ChatTargetNote key={currentTargetId} targetId={currentTargetId} onConnect={onConnect} />}
        {targetState === 'ready' && openError && !isMissingPiExecutable(openError) && (
          <ErrorNote
            key={sessionId}
            className="mb-3"
            message={openError}
            onRetry={() => {
              if (currentTargetId) {
                void ensureOpen(currentTargetId, currentAgent).then(() => void refreshThreads())
              }
            }}
          />
        )}
        <MissingThreadNote />
        {confirmingCurrentThread && empty ? (
          <div className={cn('mx-auto w-full px-4 py-6', contentWidthClassName)} role="status">
            {openingThread.excerpt && <p className="mb-5 line-clamp-3 whitespace-pre-wrap wrap-anywhere text-qn-muted">{openingThread.excerpt}</p>}
            <div aria-hidden className="mb-3 space-y-2">
              <div className="h-3 w-2/3 rounded bg-qn-border" />
              <div className="h-3 w-1/2 rounded bg-qn-border" />
            </div>
            <span className="text-ui text-qn-muted">{t('正在加载对话历史…')}</span>
          </div>
        ) : isDraft && empty ? (
          <div className="flex flex-1 flex-col">
            {firstRun ?? <WelcomePane onConnect={onConnect} onAddTarget={onAddTarget} />}
          </div>
        ) : empty && !view?.historyCursor ? (
          <div className="flex flex-1 items-center justify-center">
            <EmptyState>{t('对话暂无消息，发送一条开始对话。')}</EmptyState>
          </div>
        ) : (
          <ChatHistoryWindow history={history} disabled={confirmingCurrentThread} latest={<>
            {interrupted && !currentStopKey && <TurnStopped durationMs={null} />}
            {showProgress && <TurnProgress activity={running ? view.activity : undefined}
              onRetry={threadRecovery && waitDeadline && messageChat && activeTurnId && !sending && !confirmingCurrentThread && quietRetryAvailable(view)
                ? mode => void useCodex.getState().retryQuietTurn(messageChat, activeTurnId, mode) : undefined}
              subagentLabel={running ? undefined : subagentLabel} waitDeadline={waitDeadline} stalled={stalled}
              command={showsRunningCommand(visibleFlow) ? undefined : command} since={turnStart} />}
            {backgroundTasks && <BackgroundTaskList key={backgroundTasks.scope} state={backgroundTasks} visible={visible} />}
            {messageChat && chatKey && <ChatApprovals chat={messageChat} chatKey={chatKey} approvals={approvals} view={view}
              submissions={approvalSubmissions} respondApproval={respondApproval} questionRecord={questions.request} anchored />}
          </>}>
            <SubagentAvatarsProvider entries={subagentEntries}>
              <TurnStartContext.Provider value={turnStart}>
                <ChatTranscript entries={visibleFlow} questionRecord={questions.record} enterSince={chatShownAt}
                  messageKeyPrefix={`${currentTargetId}:${currentAgent}:${currentThreadId}:`} anchoredUsers onReply={reply} onFork={forkFromMessage}
                  messageOptions={messageOptions} attentionErrorKey={errorEntryKey}
                  continueAction={editing || terminalLock ? undefined : continueAction} />
              </TurnStartContext.Provider>
            </SubagentAvatarsProvider>
          </ChatHistoryWindow>
        )}
        {showCurrentError && (
          <TurnErrorNote key={chatKey} attention error={turnError} continueAction={editing || terminalLock ? undefined : continueAction} retrying={running} retry={view?.retry} />
        )}
      </ChatReadingArea>
      </ChatFind>

      {stopWaiting && !waitingId && <div className="flex justify-end"><SlowSendNotice stop={stopWaiting} /></div>}
      {visible && project?.trusted && project.path === statusCwd && currentTargetId && currentThreadId && !editing && (
        <PullBadge key={draftKey} place="composer" targetId={currentTargetId} cwd={project.path}
          append={(text) => setDraft([draft, text].filter(Boolean).join('\n\n'))} />
      )}
      <ChatInputArea questions={questions.panel} inert={confirmingCurrentThread} composer={terminalChatDraft && currentTargetId ? (!firstRun && <Composer
        key={`terminal:${draftKey}`}
        agent={currentAgent}
        terminalScope={{ targetId: currentTargetId, cwd: currentCwd ?? '', canStop: false, draft: true, inputRef: terminalInput }}
        suggestionBoundaryRef={scrollRef}
        contentWidthClassName={contentWidthClassName}
        onSend={submitToTerminal}
        onInterrupt={() => {}}
        running={false}
        sending={sending || startingTerminal || terminalStarting}
        disabled={!currentCwd}
        placeholder={currentCwd ? undefined : t('请先选择项目')}
        error={error}
        onClearError={clearError}
        value={draft}
        onChange={setDraft}
        annotationCount={annotations.length}
        context={draftQuotes}
        onProjectQuote={(quote, comment) => addAnnotation(quote, comment ?? '')}
        projectQuoteKey={draftKey}
        shortcuts={{ entries: shortcuts, sendBlocked: !!terminalBlocked, queued: false }}
        attach={{ ...attach, blockedReason: terminalBlocked ?? attach.blockedReason }}
        slash={{
          // 会话命令要等终端启动后才能执行，这里只补全技能。
          items: slashItems.filter((item) => item.kind === 'skill'),
          loading: skillsLoading,
          skills,
          knownSkills,
          onSkillsChange: setSkills,
          onCommand: () => {},
          onOpen: refreshCommands,
        }}
        leading={picker}
        model={<ModelPicker targetId={currentTargetId} agent={currentAgent} threadId={null} speed={false} />}
        footer={targetStatus}
      />) : terminalDraft ? (!firstRun && (
        <div className="qn-vt-composer shrink-0 px-6 pb-3 pt-1">
          <div className={cn('mx-auto', contentWidthClassName)}>
            <ErrorNote message={error} copyable className="mb-2" onClose={clearError} />
            <div className="qn-composer-surface flex flex-wrap items-center justify-between gap-2 p-3">
              {picker}
              {!draftEmpty && <span className="text-ui-sm text-qn-muted">{t('已保留普通对话草稿，切回原 Agent 可继续编辑')}</span>}
              <button type="button" className="qn-button"
                disabled={!currentCwd || targetState !== 'ready' || unavailable || sending || !!openingThread}
                onClick={() => startConversation({ agent: currentAgent })}>
                {currentCwd ? t('开始对话') : t('请先选择项目')}
              </button>
            </div>
            <div className="mt-1.5 flex min-h-6 flex-wrap items-baseline gap-x-2 px-(--qn-composer-padding-inline) py-0.5 text-ui-xs text-qn-muted">
              {targetStatus}
            </div>
          </div>
        </div>
      )) : <Composer
        key={draftKey}
        queuedEdit={queueEdit.actions}
        onScheduleSend={scheduleAction?.open}
        piExtensionUi={view?.piExtensionUi}
        promptSuggestion={editing ? undefined : availablePromptSuggestion(view, !!opened && !openError, queued, approvals.length > 0)}
        suggestionBoundaryRef={scrollRef}
        contentWidthClassName={contentWidthClassName}
        onSend={(text, mode) => questions.guard(() => submit(text, mode), running && mode === 'queue')}
        onInterrupt={interrupt}
        continueAction={editing || terminalLock ? undefined : continueAction}
        running={running}
        compacting={compacting}
        compactionStarting={compactionStarting}
        steerBlocked={running && turnSteerBlock(currentAgent, view) !== null}
        sending={sending}
        disabled={!currentTargetId || confirmingCurrentThread || !!terminalLock}
        placeholder={terminalLock ? t('终端对话只读') : undefined}
        error={editing ? editing.error : error}
        onClearError={editing ? queueEdit.clearError : clearError}
        value={editing?.text ?? draft}
        onChange={editing ? queueEdit.change : setDraft}
        agent={currentAgent}
        inputRef={composerInput}
        submitRef={composerSubmit}
        annotationCount={editing ? 0 : annotations.length}
        context={!editing && draftQuotes}
        onProjectQuote={editing ? undefined : (quote, comment) => addAnnotation(quote, comment ?? '')}
        projectQuoteKey={draftKey}
        onQueuedEditFileReference={editing ? (reference) => {
          setDraft(appendProjectFileReference(draft, reference))
          useTargets.setState({ notice: t('已添加到对话草稿') })
        } : undefined}
        shortcuts={editing ? undefined : { entries: shortcuts, sendBlocked: targetState !== 'ready' || !!openingThread || !!openError, queued }}
        attach={editing ? queueEdit.attach : attach}
        slash={editing ? undefined : {
          items: slashItems,
          loading: skillsLoading,
          skills,
          knownSkills,
          onSkillsChange: setSkills,
          onCommand: runCommand,
          onOpen: refreshCommands,
        }}
        leading={picker}
        model={currentTargetId && (
          <ModelPicker
            targetId={currentTargetId}
            agent={currentAgent}
            threadId={currentThreadId}
            open={activeCommand === 'model'}
            onOpenChange={(open) => open ? showCommand('model') : closeCommand()}
          />
        )}
        trailing={currentTargetId && <ChatContextUsage commands={commands} currentAgent={currentAgent}
          currentThreadId={currentThreadId} compacting={compacting} view={view} rpc={opened ? rpc : undefined} />}
        footer={
          <>
            {targetStatus}
            {agentStatus && <span className="shrink-0 text-qn-warn">{agentStatus}</span>}
          </>
        }
      />}>
        {visible && currentTargetId && currentThreadId && targetState === 'ready' && !terminalLock && !confirmingCurrentThread &&
          <ChatSchedule key={`schedule:${chatKey}`} targetId={currentTargetId} agent={currentAgent} threadId={currentThreadId}
            onActionChange={setScheduleAction}
            project={project && currentCwd && !untrustedCwd && isSamePath(toWorkspaceRoot(currentCwd), toWorkspaceRoot(project.path))
              ? { ...project, targetName: targets.find(({ id }) => id === currentTargetId)?.name ?? '' } : undefined}
            draft={editing ? undefined : stripAttachmentPlaceholders(draft, attach.attachments)} skills={skills} access={accessMode} contentWidthClassName={contentWidthClassName} />}
        <PlanPanel key={`plan:${chatKey}`} plan={view?.plan} running={running} contentWidthClassName={contentWidthClassName} />
        <SendQueue
          items={items}
          key={chatKey}
          targetId={currentTargetId}
          agent={currentAgent}
          threadId={currentThreadId}
          running={running}
          allowNewThread
          editingId={editing?.id}
          onEdit={queueEdit.begin}
          onSteer={scrollToBottom}
          contentWidthClassName={contentWidthClassName}
        />
      {commandMessage && !activeCommand && (
        <FeedbackRow key={`command:${draftKey}`} message={commandMessage} className={`mx-auto w-full ${contentWidthClassName} px-4 py-1 text-ui text-qn-muted`} />
      )}
      {terminalLock && currentTargetId && currentCwd && currentThreadId && (
        <div className={`mx-auto w-full ${contentWidthClassName} px-4`}>
          <TerminalChatNote lock={terminalLock} targetId={currentTargetId} cwd={currentCwd} agent={currentAgent} threadId={currentThreadId} />
        </div>
      )}
      </ChatInputArea>
      <ChatCommandDialogs commands={commands} currentTargetId={currentTargetId} currentAgent={currentAgent} access={access} />
      {rewinding && rewinding.key === chatKey && messageChat && (
        <RewindDialog chat={messageChat} turnId={rewinding.turnId} checkpoint={rewinding.checkpoint} native={rewindFiles} onClose={() => setRewinding(null)} />
      )}
    </main>
    </ReplyTranslationScope>
    {browserPreview && (
      <BrowserPreviewDock>
        <Suspense fallback={<div className="m-auto"><Spinner label={t('正在加载…')} /></div>}>
          <BrowserPreviewPanel key={browserPreview.id}
            scopeKey={browserPreview.scope} targetId={browserPreview.targetId} initialUrl={browserPreview.initialUrl} document={browserPreview.document}
            suspended={!previewVisible}
            draftKey={previewDraftKey} annotationBlock={previewAnnotationBlock}
            canAttachScreenshot={!previewBesideTerminal && attach.imageSupport.allowed}
            resolveUrl={remotePreview ? resolvePreviewUrl : undefined}
            onNavigate={(url) => rememberBrowserPreviewUrl(browserPreview.id, url)}
            onAddAnnotation={(annotation) => annotation.draftKey === previewDraftKey && (previewBesideTerminal
              ? !!currentTargetId && !!currentCwd && addTerminalAnnotation(currentTargetId, currentCwd, annotation.context, annotation.comment)
              : addBrowserAnnotation(annotation.context, annotation.comment, annotation.screenshot))}
            onClose={() => {
              closeBrowserPreview()
              requestAnimationFrame(() => document.getElementById('qn-right-panel-toggle')?.focus())
            }} />
        </Suspense>
      </BrowserPreviewDock>
    )}
  </>
}
