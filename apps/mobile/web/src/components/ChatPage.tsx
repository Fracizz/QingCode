import { registerBackHandler } from '../workspace'
import { ChatFind } from '../../../../desktop/src/renderer/src/components/ChatFind'
import { ArrowDown, Bot, Copy, Ellipsis, FileText, GitBranch, History, ListChecks, MessageCirclePlus, SquareTerminal } from 'lucide-react'
import { useProjectTerminalSync, useTerminalThreadHibernated, useTerminalThreadLink } from '../agentTerminals'
import { canContinueInTerminal, focusTerminal, launchTerminal } from '../terminalLaunch'
import { AGENT_CAPABILITIES, asyncQuestionAnswerState, availablePromptSuggestion, backgroundWorkLabel, canSendAfterInterruption, changedStreamingReply, chatCommandsForAgent, chatCommandUnavailable, collectSubagents, currentTurnErrorEntryKey, inputHistory, interruptTurnIdOf, isActiveThread, isMissingPiExecutable, latestStoppedEntryKey, mergeSlashCommands, messageRevisionModes, messageRevisionNote, quietTurnDeadline, quietTurnLabel, readConversationMarkdown, readConversationStoragePath, resolveAccessMode, sessionAccessOptions, sessionStatus, sessionStatusLabels, slashCommandCache, subscribeToQuietTurn, threadDisplayStatus, turnSteerBlock, userItemFromInput, withoutContinuePrompts, type ChatCommandId, type ItemView, type ThreadView, type UserInput, t, translateMessage } from '@qn/codex-client'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type CSSProperties } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { agentLabel, agentPlaceholder, mobileChatEnabled, sessionKey } from '../agents'
import { getCorrectedBrowserWidth, subscribeToBrowserWidth } from '../browserViewport'
import { readChatFont } from '../chatFont'
import { dismissToast, toast } from '../toast'
import { copyWithFeedback } from '../clipboard'
import { browserBuild } from '../browserGateway'
import { startProjectDownload } from '../downloads'
import { sandboxDownloadLocation, projectRpc } from '../projectApi'
import { basename } from '../fileLinks'
import { BrowserDownloadDialog } from './BrowserDownloadDialog'
import { getGateway } from '../client'
import { prefsFor, resolveSelection } from '../models'
import { useMobilePreferences } from '../mobilePreferences'
import { queuedInput } from '../queuedSends'
import { chatPathUntrusted, currentCwd, displayedAccessMode, selectedAccessMode, selectedAccessPreference, selectedCompactionBlockedReason, selectedCompactionStarting, selectedPlanReturn, selectedQueuedSends, useApp } from '../store'
import { activeConnection } from '../store/chatState'
import { chatTimeline, isChatVisible, replyProgressLabel } from '../chatGroups'
import { draftKey, friendlyError } from '../state'
import { saveCachedHistoryPosition } from '../offlineHistory'
import { changeThreadPreference, threadPreferenceKey, useWorkspacePreferences, workspaceProject } from '../workspace'
import { AccessModePicker, NoApprovalNotice } from './AccessModePicker'
import { ChatTranscript } from './ChatTranscript'
import { ChatSidebarResizeHandle } from './ChatSidebarResizeHandle'
import { CodexThreadActions } from './CodexThreadActions'
import { mobileHistoryScope } from './InputHistoryDialog'
import { Composer } from './Composer'
import { ContextUsage } from './ContextUsage'
import { FileActionsContext, MessageItem, type FileActions } from './MessageItem'
import { SandboxImageLoaderContext } from './MessageMarkdown'
import { ModelPicker } from './ModelSheet'
import { NewSessionButton } from './NewSessionButton'
import { scrollToPendingCard, usePendingCardsInView } from './pendingCards'
import { DownloadConfirm, ProjectTools, type ProjectToolAction } from './ProjectTools'
import { usePullToRefresh } from './PullToRefresh'
import { QueuedMessages } from './QueuedMessages'
import { AgentQuota } from './RateLimitView'
import { SessionSwitcher } from './SessionSwitcher'
import { skillsKey, useSkills } from '../skills'
import { planLabel, StatusDock, type DockSheet } from './StatusDock'
import { Button, Dialog, Empty, Header, Note, SheetAction } from './ui'
import { useChatScroll } from './useChatScroll'

const NO_ITEMS: ItemView[] = []
// 手机版不提供 Git 差异，/diff 不出现在命令列表里，输入后按普通文本发送。
const MOBILE_HIDDEN_COMMANDS: readonly ChatCommandId[] = ['diff']
const WIDE_CHAT_WIDTH = 900
const WIDE_CHAT = `(min-width: ${WIDE_CHAT_WIDTH}px)`
/** 打开对话后多久内查到终端关联仍自动转到终端；首轮终端列表同步一般在这段时间内返回。 */
const TERMINAL_REDIRECT_MS = 10_000

function subscribeToChatWidth(notify: () => void) {
  const media = window.matchMedia?.(WIDE_CHAT)
  const unsubscribe = subscribeToBrowserWidth(notify)
  media?.addEventListener('change', notify)
  return () => {
    media?.removeEventListener('change', notify)
    unsubscribe()
  }
}

function isWideChat() {
  const width = getCorrectedBrowserWidth()
  return width === null ? window.matchMedia?.(WIDE_CHAT).matches ?? false : width >= WIDE_CHAT_WIDTH
}

export function ChatPage() {
  const wide = useSyncExternalStore(subscribeToChatWidth, isWideChat)
  const sidebarWidth = useMobilePreferences((s) => s.chatSidebarWidth)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const layout = useRef<HTMLDivElement>(null)
  const closeDrawer = () => setDrawerOpen(false)
  const switchSession = () => {
    if (wide) layout.current?.querySelector<HTMLInputElement>('.qn-session-sidebar input[type="search"]')?.focus()
    else setDrawerOpen(true)
  }
  useEffect(() => { if (wide) setDrawerOpen(false) }, [wide])

  return (
    <div ref={layout} className="qn-chat-layout" data-wide={wide}
      style={wide ? { '--qn-chat-sidebar-width': `${sidebarWidth}px` } as CSSProperties : undefined}>
      {(wide || drawerOpen) && <SessionSwitcher sidebar={wide} onClose={closeDrawer} />}
      {wide && <ChatSidebarResizeHandle layout={layout} width={sidebarWidth} />}
      <div className="qn-chat-main">
        <ChatConversation wide={wide} drawerOpen={drawerOpen} switchSession={switchSession} />
      </div>
    </div>
  )
}

function ChatComposer(props: Omit<Extract<ComponentProps<typeof Composer>, { queuedEdit?: undefined }>, 'text' | 'images' | 'annotations'>) {
  const text = useApp((state) => state.draftText)
  const images = useApp((state) => state.draftImages)
  const annotations = useApp((state) => state.annotations)
  return <Composer {...props} text={text} images={images} annotations={annotations} />
}

function ChatConversation({ wide, drawerOpen, switchSession }: {
  wide: boolean
  drawerOpen: boolean
  switchSession: () => void
}) {
  const activeId = useApp((s) => s.activeId)
  const agentSettings = useApp((s) => s.agentSettings)
  const versionIncompatible = useApp((s) => !!(s.activeId && s.connectionVersionErrors[s.activeId]))
  const connection = useApp(activeConnection)
  const fingerprint = useApp((s) => s.connections.find((connection) => connection.id === s.activeId)?.fp)
  const projects = useApp((s) => s.projects)
  const selectedProjectId = useApp((s) => s.selectedProjectId)
  const selectedTargetId = useApp((s) => s.selectedTargetId)
  const selectedThreadId = useApp((s) => s.selectedThreadId)
  const selectedAgent = useApp((s) => s.selectedAgent)
  const localDraft = useApp((s) => s.selectedLocalDraftId ? s.localDrafts[s.selectedLocalDraftId] : undefined)
  const cancelLocalDraftSend = useApp((s) => s.cancelLocalDraftSend)
  const cached = useApp((s) => s.cachedConversation?.desktopId === activeId && s.cachedConversation?.targetId === selectedTargetId &&
    s.cachedConversation?.agent === selectedAgent && s.cachedConversation?.threadId === selectedThreadId ? s.cachedConversation : null)
  const openingCurrent = useApp((s) => s.openingThread?.desktopId === activeId && s.openingThread?.targetId === selectedTargetId &&
    s.openingThread?.agent === selectedAgent && s.openingThread?.threadId === selectedThreadId)
  const openFile = useApp((s) => s.openFile)
  const openDiff = useApp((s) => s.openDiff)
  const key = selectedTargetId ? sessionKey(selectedTargetId, selectedAgent) : ''
  const session = useApp(useShallow((s) => {
    const current = s.sessions[key]
    if (!current) return undefined
    const { rpc, opened, linkInterrupted, recoveryError, accessSupported, openError } = current
    return { rpc, opened, linkInterrupted, recoveryError, accessSupported, openError }
  }))
  const view = useApp((s) => selectedThreadId ? s.sessions[key]?.state.threads[selectedThreadId] : undefined)
  // accessMode 是本轮实际生效的档位；选择器显示已选档位（运行中修改时下一轮才生效）。
  const accessMode = useApp(displayedAccessMode)
  const nextAccessMode = useApp(selectedAccessMode)
  const untrusted = useApp(chatPathUntrusted)
  const threadAccess = useApp(selectedAccessPreference)
  const accessSelection = localDraft?.access ?? localDraft?.preset?.accessMode ?? threadAccess ?? 'inherit'
  const inheritedAccessMode = useApp((s) => s.agentSettings || s.legacyAgentSettings
    ? resolveAccessMode(s.selectedAgent, s.agentSettings?.globalAccessModes) : undefined)
  const setAccessMode = useApp((s) => s.setAccessMode)
  const planReturn = useApp(selectedPlanReturn)
  const models =useApp((s) => s.models[key]?.models)
  const prefsTable = useApp((s) => s.modelPrefs)
  const savedConfig = view?.lastTurnConfig ?? view?.savedConfig
  const modelPrefs = useMemo(() => localDraft?.prefs ?? (localDraft?.preset
    ? { model: localDraft.preset.model, effort: localDraft.preset.effort, serviceTier: null }
    : prefsFor(prefsTable, selectedAgent, key, selectedThreadId, models, savedConfig)),
  [localDraft?.prefs, localDraft?.preset, prefsTable, selectedAgent, key, selectedThreadId, models, savedConfig])
  const thread = useApp((s) => s.threads.find((item) => item.id === selectedThreadId && item.agent === selectedAgent))
  const preferences = useWorkspacePreferences()
  const sending = useApp((s) => s.sending)
  const setDraftText = useApp((s) => s.setDraftText)
  const eventsConnected = useApp((s) => s.eventsConnected)
  const targetReady = useApp((s) => !!selectedTargetId && s.targetStates[selectedTargetId]?.state === 'ready')
  const needsRepair = useApp((s) => (activeId ? s.needsRepair[activeId] : undefined))
  const beginRepair = useApp((s) => s.beginRepair)
  const send = useApp((s) => s.send)
  const sendRevision = useApp((s) => s.sendRevision)
  const interrupt = useApp((s) => s.interrupt)
  const compactConversation = useApp((s) => s.compactConversation)
  const compactionBlockedReason = useApp(selectedCompactionBlockedReason)
  const compactionStarting = useApp(selectedCompactionStarting)
  const queuedSends = useApp(selectedQueuedSends)
  const queuedCount = queuedSends?.length ?? 0
  const addAnnotation = useApp((s) => s.addAnnotation)
  const updateAnnotation = useApp((s) => s.updateAnnotation)
  const removeAnnotation = useApp((s) => s.removeAnnotation)
  const ensureOpen = useApp((s) => s.ensureOpen)

  const chatKey = JSON.stringify([activeId, fingerprint, selectedTargetId, selectedAgent, selectedProjectId, selectedThreadId, localDraft?.id])
  const historyScope = activeId && selectedTargetId
    ? mobileHistoryScope(activeId, fingerprint, selectedTargetId, selectedProjectId) : null
  const hasInputHistory = useSyncExternalStore(inputHistory.subscribe, () => inputHistory.getEntries(historyScope).length > 0)
  const [historyDialogKey, setHistoryDialogKey] = useState<string | null>(null)
  useEffect(() => { setHistoryDialogKey(null) }, [chatKey])
  const [quote, setQuote] = useState<{ key: string; text: string } | null>(null)
  const [stopRequest, setStopRequest] = useState<{ chatKey: string; turnId: string } | null>(null)
  const [dockSheet, setDockSheet] = useState<{ key: string; sheet: DockSheet } | null>(null)
  const [conversationMenu, setConversationMenu] = useState<string | null>(null)
  const [copyProgress, setCopyProgress] = useState<number | null>(null)
  const copying = copyProgress !== null
  useEffect(() => () => { if (copyProgress !== null) dismissToast(copyProgress) }, [chatKey, copyProgress])
  const [commandDialog, setCommandDialog] = useState<{ key: string; id: ChatCommandId } | null>(null)
  const [contextPanel, setContextPanel] = useState<{ key: string; panel: 'usage' } | null>(null)
  const [commandFeedback, setCommandFeedback] = useState<{ key: string; message: string } | null>(null)
  const [commandName, setCommandName] = useState('')
  const [commandPending, setCommandPending] = useState(false)
  const activeCommand = commandDialog?.key === chatKey ? commandDialog.id : null
  const commandMessage = commandFeedback?.key === chatKey ? commandFeedback.message : null
  const [chatFont] = useState(readChatFont)
  const [selection, setSelection] = useState<{ key: string; text: string } | null>(null)
  const previewKey = activeId && selectedTargetId
    ? draftKey(activeId, selectedTargetId, selectedProjectId, selectedAgent, localDraft ? `draft:${localDraft.id}` : selectedThreadId, fingerprint ?? null)
    : null
  const sendPreview = useApp((s) => previewKey ? s.sendPreviews[previewKey] : undefined)
  const pendingDraft = localDraft?.pending
  const canOpenOriginal = !!pendingDraft?.error && !!pendingDraft.threadId
  const canRestoreDraft = !!pendingDraft?.error && !pendingDraft.threadId && !pendingDraft.sendAttempt
  const pendingDraftAction = canOpenOriginal ? t('打开原对话')
    : canRestoreDraft ? t('恢复为草稿') : pendingDraft && !pendingDraft.createAttempt ? t('取消发送') : undefined
  const draftPreview = useMemo(() => pendingDraft ? userItemFromInput(pendingDraft.sendId, queuedInput(selectedAgent, pendingDraft)) : undefined,
    [pendingDraft, selectedAgent])
  const firstSendConfirmed = sendPreview?.awaitingFirstEcho === true
  const firstEcho = firstSendConfirmed && view?.items.some((item) => item.kind === 'user' && !item.pending)
  useEffect(() => {
    if (!firstEcho || !previewKey) return
    useApp.setState((state) => {
      if (state.sendPreviews[previewKey] !== sendPreview) return state
      const sendPreviews = { ...state.sendPreviews }
      delete sendPreviews[previewKey]
      return { sendPreviews }
    })
  }, [firstEcho, previewKey, sendPreview])
  const preview = firstEcho ? undefined : draftPreview ?? sendPreview
  const items = useMemo(() => {
    const entries = view?.items ?? NO_ITEMS
    if (!preview || entries.some((item) => item.id === preview.id)) return entries
    return firstSendConfirmed ? [preview, ...entries] : [...entries, preview]
  }, [view?.items, preview, firstSendConfirmed])
  const referencedSubagents = useMemo(() => {
    const ids = new Set<string>()
    for (const item of items) {
      if (item.kind !== 'subagent') continue
      for (const agent of item.agents ?? []) ids.add(agent.threadId)
    }
    return ids
  }, [items])
  // 保留当前对话、它引用的会话和登记到它名下的子代理，供状态与活动记录使用。
  const relatedThreads = useApp(useShallow((s) => {
    const threads = s.sessions[key]?.state.threads
    if (!selectedThreadId || !threads) return undefined
    const related: Record<string, ThreadView> = Object.create(null)
    for (const id of Object.keys(threads)) {
      const thread = threads[id]!
      if (id === selectedThreadId || thread.subagent?.parentThreadId === selectedThreadId || referencedSubagents.has(id)) related[id] = thread
    }
    return related
  }))
  const subagents = useMemo(() => collectSubagents(items, selectedThreadId ?? undefined, relatedThreads),
    [items, selectedThreadId, relatedThreads])
  const approvals = view?.pendingApprovals ?? []
  // 消息流里还没答的异步提问卡片数，与 ChatTranscript 的显示条件一致。
  const asyncQuestionCards = useMemo(() => {
    if (!AGENT_CAPABILITIES[selectedAgent].asyncQuestions) return 0
    const { answered } = asyncQuestionAnswerState(items, queuedSends)
    return items.filter((item) => item.kind === 'agent' && item.asyncQuestions?.some(({ id }) => !answered.has(id))).length
  }, [selectedAgent, items, queuedSends])
  const running = view?.status === 'running'
  const interrupted = !running && view?.activity === 'interrupted'
  const turnError = interrupted ? undefined : view?.error
  const retry = running ? view.retry : undefined
  const waitDeadline = quietTurnDeadline(selectedAgent, view, !!(!cached && eventsConnected && targetReady && session?.opened && !session.linkInterrupted))
  const subscribeToWait = useCallback((notify: () => void) => subscribeToQuietTurn(waitDeadline, notify), [waitDeadline])
  const waiting = useSyncExternalStore(subscribeToWait, () => quietTurnLabel(waitDeadline))
  const currentStop = running && stopRequest?.chatKey === chatKey && stopRequest.turnId === interruptTurnIdOf(view) ? stopRequest : null
  const stopping = currentStop !== null
  // 中断失败回来时本轮可能已结束或已切走，只对仍在运行的同一轮提示失败。
  const liveTurn = useRef<string | null>(null)
  liveTurn.current = running ? JSON.stringify([chatKey, interruptTurnIdOf(view)]) : null
  const activeItemIds = running ? view.turns?.find((turn) => turn.id === view.activeTurnId)?.itemIds : undefined
  const submitting = localDraft ? eventsConnected && !pendingDraft?.error
    : sending || queuedSends?.some((item) => item.sending)
  const pendingUser = submitting ? items.findLast((item) =>
    item.kind === 'user' && item.pending && !item.pendingSteer && !item.sendError &&
    !(firstSendConfirmed && item.id === sendPreview?.id)) : undefined
  const submittingId = running ? undefined : pendingUser?.id
  // 轮次开始、思考和命令可能先于消息到达。等本地气泡或本轮可见条目出现，再显示普通回复进度。
  const waitingForTurnItems = running && !pendingUser && !(preview && firstSendConfirmed)
    && (!view.activeTurnId || !items.findLast((item) => isChatVisible(item)
      && (activeItemIds?.includes(item.id) ?? !view.turns?.length)))
  const syncing = !!(selectedThreadId && (cached || session?.linkInterrupted))
  const syncError = syncing && !versionIncompatible ? session?.recoveryError ?? session?.openError ??
    (cached && !openingCurrent && !session?.linkInterrupted ? t('对话同步未完成') : null) : null
  const progress = !eventsConnected || syncing || approvals.length > 0 || (running && (turnError || retry)) ? null
    : running ? view.activity === 'input' ? t('等待输入…')
      : view.activity === 'pending' ? t('等待审批…')
        : waiting ?? (waitingForTurnItems ? null : replyProgressLabel(agentLabel(selectedAgent), items, activeItemIds))
    : backgroundWorkLabel(relatedThreads, selectedThreadId) ?? null
  const compacting = compactionStarting || items.some((item) => item.kind === 'other' &&
    item.type === 'contextCompaction' && item.status === 'inProgress' && activeItemIds?.includes(item.id))
  const canSteer = !cached && eventsConnected && running && turnSteerBlock(selectedAgent, view, compactionStarting) === null
  const turnBusy = running || sending || approvals.length > 0 || queuedCount > 0
  const queueHead = queuedSends?.[0]
  const canContinue = canSendAfterInterruption(view, queueHead) && !!activeId && eventsConnected && session?.opened === true
    && !session.linkInterrupted && !compacting && !submitting && approvals.length === 0
    && (!queueHead?.relayPending || !!queueHead.relaySession)
  // 停止后补发的"继续"不显示气泡，续跑内容接在停止提示之后。
  const flowItems = useMemo(() => withoutContinuePrompts(items, view?.turns), [items, view?.turns])
  const previousTimeline = useRef<{ items: readonly ItemView[]; turns: ThreadView['turns']; running: boolean; entries: ReturnType<typeof chatTimeline> }>(undefined)
  const timeline = useMemo(() => {
    const previous = previousTimeline.current
    const tail = running && previous?.running && previous.turns === view?.turns ? changedStreamingReply(flowItems, previous.items) : undefined
    const last = previous?.entries.at(-1)
    const entries = tail && last?.kind === 'visible' && last.block.kind === 'item' && last.key === tail.id
      ? [...previous!.entries.slice(0, -1), { ...last, block: { kind: 'item' as const, item: tail } }]
      : chatTimeline(withoutErrorEcho(flowItems, view?.error, running), view?.turns, running, activeItemIds)
    previousTimeline.current = { items: flowItems, turns: view?.turns, running, entries }
    return entries
  }, [flowItems, view?.error, view?.turns, running, activeItemIds])
  const errorEntryKey = currentTurnErrorEntryKey(view)
  const currentError = errorEntryKey && timeline.some((entry) => entry.key === errorEntryKey) ? undefined : turnError
  const currentStopKey = interrupted ? latestStoppedEntryKey(timeline, view?.turns) : undefined
  const pendingSteerCount = useMemo(() => items.filter((item) => item.kind === 'user' && item.pendingSteer).length, [items])
  const loadEarlierHistory = useApp((s) => s.loadEarlierHistory)
  const liveHistoryCursor = eventsConnected && !cached ? view?.historyCursor : null
  const { scrollRef, contentRef, firstVisible, lastVisible, historyLoading, historyError, awayFromBottom, enterFrom,
    updateScroll, showEarlier, showNewer, jumpToLatest, jumpToEntry } = useChatScroll({
    chatKey, timeline, historyCursor: liveHistoryCursor, approvalCount: approvals.length,
    progress, interrupted, turnError: currentError, pendingSteerCount, loadEarlierHistory,
    readingPosition: cached?.position,
    saveReadingPosition: activeId && fingerprint && selectedTargetId && selectedThreadId && !localDraft
      ? (position) => { void saveCachedHistoryPosition({ id: activeId, fp: fingerprint },
        { targetId: selectedTargetId, agent: selectedAgent, threadId: selectedThreadId }, position) }
      : undefined,
  })
  const pendingCards = approvals.length + asyncQuestionCards
  const pendingCardsInView = usePendingCardsInView(scrollRef, pendingCards)
  const attention = pendingCards > 0 && !pendingCardsInView ? {
    kind: approvals.every((item) => item.questions?.length) ? 'answer' as const : 'approval' as const,
    count: pendingCards,
    onClick: () => scrollToPendingCard(scrollRef.current, jumpToLatest),
  } : null
  const reconnectPull = usePullToRefresh(scrollRef, { disabled: !activeId || !!needsRepair, connection: 'reconnect' })

  useLayoutEffect(() => {
    const capture = () => {
      const range = window.getSelection()
      const transcript = scrollRef.current
      const text = range && transcript?.contains(range.anchorNode) && transcript.contains(range.focusNode)
        ? range.toString().trim().slice(0, 4000) : ''
      setSelection(text ? { key: chatKey, text } : null)
    }
    document.addEventListener('selectionchange', capture)
    return () => document.removeEventListener('selectionchange', capture)
  }, [chatKey])

  const project = projects.find((item) => item.id === selectedProjectId)
  // 会话仍在 Agent 终端里运行时对话只读，输入转到终端；终端因空闲休眠结束时「在终端中继续」按原会话续接。
  useProjectTerminalSync(project)
  const terminalLink = useTerminalThreadLink(activeId, project?.targetId, project?.id, selectedAgent, selectedThreadId)
  const terminalHibernated = useTerminalThreadHibernated(activeId, project?.targetId, project?.id, selectedAgent, selectedThreadId)
  // 与电脑侧栏一致：在终端里运行的对话点开即进终端。列表点击时终端关联可能还没同步到，
  // 打开后短时间内查到关联就自动转一次；之后（含从终端返回）停在只读对话页，不再强制跳转。
  const terminalRedirect = useRef<{ key: string; at: number; done: boolean } | null>(null)
  if (terminalRedirect.current?.key !== chatKey) terminalRedirect.current = { key: chatKey, at: Date.now(), done: false }
  useEffect(() => {
    const redirect = terminalRedirect.current
    if (!redirect || redirect.done || !terminalLink || !project || !activeId || !selectedThreadId) return
    redirect.done = true
    if (Date.now() - redirect.at <= TERMINAL_REDIRECT_MS) focusTerminal(activeId, project, terminalLink.termId)
  }, [activeId, chatKey, project, selectedThreadId, terminalLink])
  // 冷启动恢复会话时列表可能还没加载，先用首条用户消息顶上，避免标题只剩项目名。
  const firstUser = items.find((item) => item.kind === 'user')
  // 冷启动直接恢复到对话页时会话列表为空：补拉一次，让标题换成真正的会话名。
  const titleFetched = useRef('')
  useEffect(() => {
    if (!selectedThreadId || thread || !eventsConnected || titleFetched.current === chatKey) return
    titleFetched.current = chatKey
    void useApp.getState().refreshThreads({ skipFailed: true })
  }, [chatKey, eventsConnected, selectedThreadId, thread])
  const threadTitle = (selectedTargetId && selectedThreadId
    ? preferences?.threads[threadPreferenceKey(selectedTargetId, selectedAgent, selectedThreadId)]?.title : undefined) || thread?.title
    || (firstUser?.kind === 'user' ? firstUser.text.replace(/\s+/g, ' ').trim().slice(0, 60) : '')
  const subtitleProject = threadTitle ? project?.name : undefined
  const statusLabel = !selectedThreadId ? null : versionIncompatible ? t('版本不兼容')
    : !eventsConnected ? t('等待重连') : syncError ? t('对话同步未完成') : syncing ? t('正在同步对话…')
    : sessionStatusLabels[threadDisplayStatus(relatedThreads, selectedThreadId, thread?.activity)]
  const cwd = currentCwd({ projects, selectedProjectId })
  // 技能随 Agent、目标和项目变化；会话连上后再拉，Claude 空闲时强制刷新以带出刚装的技能。
  const skillKey = connection && selectedTargetId ? skillsKey(connection.id, connection.fp, selectedTargetId, selectedAgent, cwd || null) : null
  const { skills, skillRevision } = useSkills(useShallow((s) => {
    const list = skillKey ? s.lists[skillKey] : undefined
    const current = list?.rpc === session?.rpc ? list : undefined
    return { skills: current?.items, skillRevision: current?.revision ?? 0 }
  }))
  const loadSkills = useSkills((s) => s.load)
  const skillRpc = session?.opened ? session.rpc : undefined
  const readSkillsRpc = eventsConnected && !session?.linkInterrupted ? skillRpc : undefined
  // pi 的技能要借运行中的会话进程读取，会话载入后再取一次。
  const loadedThreadId = view ? selectedThreadId : null
  useEffect(() => {
    if (skillKey && readSkillsRpc) void loadSkills(skillKey, cwd || null, readSkillsRpc, selectedAgent !== 'codex' && !running)
  }, [skillKey, cwd, readSkillsRpc, skillRevision, loadSkills, selectedAgent, running, loadedThreadId])
  const commandThreadId = AGENT_CAPABILITIES[selectedAgent].commandList ? selectedThreadId : null
  const commandPhase = !loadedThreadId ? 'opening' : running ? 'running' : 'idle'
  const nativeList = useSyncExternalStore(slashCommandCache.subscribe,
    () => commandThreadId && skillRpc ? slashCommandCache.items(skillRpc, commandThreadId) : undefined)
  const nativeCommands = useMemo(() => mergeSlashCommands(selectedAgent, nativeList ?? [], skills?.map((skill) => skill.name)),
    [selectedAgent, nativeList, skills])
  const refreshCommands = () => {
    if (commandThreadId && skillRpc && eventsConnected) {
      void slashCommandCache.load(skillRpc, commandThreadId, commandPhase)
    }
  }
  useEffect(() => {
    if (commandThreadId && skillRpc && eventsConnected) {
      void slashCommandCache.load(skillRpc, commandThreadId, commandPhase, true)
    }
  }, [commandThreadId, skillRpc, commandPhase, eventsConnected])
  const imageUnavailable = resolveSelection(models ?? [], modelPrefs).model?.imageInput === false
    ? t('当前模型不支持图片') : undefined
  const [download, setDownload] = useState<ComponentProps<typeof BrowserDownloadDialog> | null>(null)
  const downloadRequest = useRef(0)
  useEffect(() => {
    setDownload(null)
    return () => { downloadRequest.current++ }
  }, [chatKey])
  const downloadSandbox = useCallback(async (path: string) => {
    if (!activeId || !selectedTargetId) return
    const location = sandboxDownloadLocation(selectedTargetId, path)
    if (!location) return
    // 快速点按多个附件时，只展示最后一次选择的文件，切换会话后忽略旧响应。
    const request = ++downloadRequest.current
    try {
      const { size } = await projectRpc<{ size: number }>(location.project, 'mobile.files.read',
        { path: location.path, offset: 0, length: 1 }, activeId)
      const state = useApp.getState()
      if (request !== downloadRequest.current || state.activeId !== activeId || state.selectedTargetId !== selectedTargetId) return
      const file = { path: location.path, name: basename(path), size }
      setDownload({ desktopId: activeId, project: location.project, file, onClose: () => setDownload(null) })
    } catch (error) {
      if (request === downloadRequest.current) toast(friendlyError(error, t('下载失败')), { tone: 'error' })
    }
  }, [activeId, selectedTargetId])
  const fileActions = useMemo<FileActions>(() => ({
    downloadSandbox,
    cwd,
    skillPath: (name) => skills?.find((skill) => skill.name === name)?.path,
    openFile: (location) => void openFile(location),
    openDiff: (path, diff) => void openDiff({ path, diff: diff ?? null }),
    annotateDiff: selectedThreadId && previewKey ? (text) => setQuote({ key: chatKey, text }) : undefined,
    diffHasSourceLines: selectedAgent === 'codex',
  }), [cwd, downloadSandbox, openFile, openDiff, skills, selectedThreadId, selectedAgent, previewKey, chatKey])
  const loadSandboxImage = useMemo(() => connection && selectedTargetId
    ? (url: string) => getGateway().rpc(connection, 'mobile.image.preview', { targetId: selectedTargetId, url })
    : null, [connection, selectedTargetId])

  const revisionCaps = AGENT_CAPABILITIES[selectedAgent]
  const turnByItem = useMemo(() => {
    const ids = new Map<string, string>()
    for (const turn of view?.turns ?? []) {
      for (const itemId of turn.itemIds) if (!ids.has(itemId)) ids.set(itemId, turn.id)
    }
    return ids
  }, [view?.turns])
  const revisions = useMemo(() => messageRevisionModes(view, revisionCaps), [view, revisionCaps])
  const revisionScope = selectedThreadId ? JSON.stringify([activeId, fingerprint, selectedTargetId, selectedAgent, selectedThreadId]) : undefined
  const revisionFor = (itemId: string) => {
    const mode = revisions.get(itemId)
    if (!selectedThreadId || !mode) return { revisionScope }
    return {
      revisionScope,
      onResend: async (text: string, attachments: UserInput[]) => {
        const sent = await sendRevision(itemId, text, attachments, mode)
        if (sent) jumpToLatest()
        return sent
      },
      resendNote: messageRevisionNote(mode),
    }
  }

  async function stopTurn() {
    const turnId = interruptTurnIdOf(view)
    if (!running || turnId === null || stopping) return
    const request = { chatKey, turnId }
    setStopRequest(request)
    try {
      await interrupt()
      setStopRequest((current) => current === request ? null : current)
    } catch (err) {
      setStopRequest((current) => current === request ? null : current)
      if (liveTurn.current === JSON.stringify([chatKey, turnId])) toast(t('未能中断本轮。{message}', { message: translateMessage(friendlyError(err, t('请重试'))) }), { tone: 'error' })
    }
  }

  async function continueTurn() {
    if (!canContinue || useApp.getState().sending) return
    if (await send(t('继续'), [], false, 'queue', { keepDraft: true })) jumpToLatest()
  }

  const changeDockSheet = useCallback((sheet: DockSheet | null) => setDockSheet(sheet ? { key: chatKey, sheet } : null), [chatKey])
  const copyActions: ProjectToolAction[] = selectedThreadId ? [
    { icon: Copy, label: t('复制完整对话为 Markdown'), disabled: copying, onClick: () => void copyConversation('markdown') },
    ...(AGENT_CAPABILITIES[selectedAgent].sessionStoragePath ? [{ icon: FileText, label: t('复制对话存储路径'), disabled: copying,
      onClick: () => void copyConversation('storagePath') }] : []),
  ] : []
  // 与桌面侧栏相同，Claude SDK 和 pi 在运行中从最近已结束的轮次分支。
  const needsForkBoundary = selectedAgent !== 'codex' && isActiveThread(sessionStatus(view, thread?.activity))
  const forkBoundary = needsForkBoundary ? view?.turns?.findLast((turn) => turn.outcome)?.id : undefined
  const conversationActions: ProjectToolAction[] = [
    ...(selectedThreadId && selectedTargetId && view && !terminalLink && AGENT_CAPABILITIES[selectedAgent].fork
      && mobileChatEnabled(agentSettings, selectedTargetId, selectedAgent) ? [{
      icon: GitBranch, label: t('创建分支对话'),
      disabled: syncing || !eventsConnected || !session?.opened || commandPending || (needsForkBoundary && !forkBoundary),
      onClick: () => void forkFromTurn(forkBoundary),
    }] : []),
    ...(hasInputHistory ? [{ icon: History, label: t('输入历史'), disabled: sending, onClick: () => setHistoryDialogKey(chatKey) }] : []),
    ...copyActions,
    ...(subagents.length ? [{ icon: Bot, label: `${t('子代理')} · ${subagents.length}`, onClick: () => changeDockSheet('subagents') }] : []),
    ...(view?.plan?.steps.length ? [{ icon: ListChecks, label: planLabel(view.plan), onClick: () => changeDockSheet('plan') }] : []),
    // 会话已在终端运行时转到该终端；终端休眠过的会话按原 id 续接；其余从当前对话分出新会话，原对话不受影响。
    ...(project && activeId && selectedThreadId && terminalLink ? [{
      icon: SquareTerminal, label: t('转到终端'), disabled: !eventsConnected,
      onClick: () => focusTerminal(activeId, project, terminalLink.termId),
    }] : project && activeId && selectedThreadId && view && canContinueInTerminal(agentSettings, selectedAgent, !terminalHibernated) ? [{
      icon: SquareTerminal, label: t('在终端中继续'), disabled: syncing || !eventsConnected || (!terminalHibernated && !session?.opened),
      onClick: () => launchTerminal(activeId, project, terminalHibernated
        ? { kind: selectedAgent, from: selectedThreadId }
        : { kind: selectedAgent, from: selectedThreadId, fork: true }, threadTitle),
    }] : []),
  ]
  const latestReply = items.findLast((item) => item.kind === 'agent' && !item.streaming && item.text.trim())
  const planBlocked = !eventsConnected || !session?.opened ? t('请先连接当前 Agent')
    : untrusted ? t('项目未信任')
    : !session.accessSupported ? t('当前电脑或目标服务版本暂不支持对话权限覆盖。')
    : !selectedThreadId || !view ? t('请先打开对话')
    : sending || compacting ? t('请先等待当前操作结束') : null
  const threadActionOffline = syncing || !eventsConnected || !session?.opened
  const threadActionBlocked = threadActionOffline ? t('请先连接当前 Agent') : !view ? t('请先打开对话') : null
  const reviewBlocked = untrusted ? t('项目未信任')
    : turnBusy ? t('请先等待当前操作结束') : compactionBlockedReason
  const commandReason = (id: ChatCommandId) => {
    if (id === 'model' && !session?.opened) return t('请先连接当前 Agent')
    return chatCommandUnavailable(id, {
      agent: selectedAgent, thread: !!selectedThreadId, running, busy: sending || compacting || commandPending,
      compactBlocked: compactionBlockedReason, hasReply: !!latestReply, planBlocked, threadActionBlocked, reviewBlocked,
    })
  }
  const closeCommand = () => setCommandDialog(null)
  // 弹窗外的命令反馈走悬浮提示；弹窗内的失败原因留在弹窗里。
  const showCommandMessage = (message: string) => toast(message)

  async function copyConversation(format: 'markdown' | 'storagePath') {
    if (!selectedThreadId || copying) return
    const rpc = eventsConnected && session?.opened ? session.rpc : undefined
    const isCurrent = () => {
      const state = useApp.getState()
      return state.page === 'chat' && state.activeId === activeId && state.selectedTargetId === selectedTargetId &&
        state.selectedAgent === selectedAgent && state.selectedThreadId === selectedThreadId && state.sessions[key]?.rpc === session?.rpc
    }
    const preparing = toast(t('正在准备复制…'), { duration: 0 })
    setCopyProgress(preparing)
    try {
      const content = format === 'storagePath'
        ? await readConversationStoragePath(rpc, selectedThreadId, selectedAgent)
        : await readConversationMarkdown({ rpc, threadId: selectedThreadId, view, title: threadTitle || t('未命名对话'),
          agent: agentLabel(selectedAgent), isCurrent })
      if (!isCurrent()) return
      if (!content) {
        toast(format === 'storagePath' ? t('当前对话没有可用的存储路径') : t('当前对话没有可复制的消息'), { tone: 'warn' })
        return
      }
      await copyWithFeedback(content, { showSuccessInApp: true,
        success: format === 'storagePath' ? t('已复制对话存储路径') : t('已复制完整对话 Markdown') })
    } catch (error) {
      if (isCurrent()) toast(translateMessage(friendlyError(error, t('复制失败'))), { tone: 'error' })
    } finally {
      dismissToast(preparing)
      setCopyProgress(null)
    }
  }

  function runCommand(id: ChatCommandId) {
    const blocked = commandReason(id)
    if (blocked) { showCommandMessage(blocked); return false }
    setCommandFeedback(null)
    const state = useApp.getState()
    switch (id) {
      case 'new':
        if (project && activeId) void state.openLocalDraft(selectedAgent, workspaceProject(project, activeId))
        else void state.newThread()
        return
      case 'plan':
        state.setAccessMode('plan')
        if (selectedAccessMode(useApp.getState()) === 'plan') return true
        showCommandMessage(t('无法进入计划模式'))
        return false
      case 'resume': switchSession(); return
      case 'stop': void stopTurn(); return
      case 'refresh':
        void state.refreshThreads()
        if (skillKey && readSkillsRpc) void loadSkills(skillKey, cwd || null, readSkillsRpc, true)
        return
      case 'compact':
        if (AGENT_CAPABILITIES[selectedAgent].compactInstructions && view?.compactInstructions) setContextPanel({ key: chatKey, panel: 'usage' })
        else void compactConversation()
        return
      case 'context': setContextPanel({ key: chatKey, panel: 'usage' }); return
      case 'rename': setCommandName(threadTitle); break
      case 'copy':
        if (latestReply?.kind === 'agent') {
          void copyWithFeedback(latestReply.text, { success: t('已复制最近一条回复') })
        }
        return
    }
    setCommandDialog({ key: chatKey, id })
  }

  function forkAction(itemId: string) {
    const turnId = turnByItem.get(itemId)
    // 进行中的一轮还没有完整回复，不能作为分叉点。
    if (!selectedThreadId || !turnId || turnId === view?.activeTurnId) return undefined
    return () => void forkFromTurn(turnId)
  }

  async function forkFromTurn(turnId?: string) {
    if (commandPending) return
    setCommandPending(true)
    try {
      if (await useApp.getState().forkConversation(turnId)) toast(t('已创建聊天分支'))
    } catch (error) {
      toast(translateMessage(friendlyError(error, t('创建分支失败'))), { tone: 'error' })
    } finally {
      setCommandPending(false)
    }
  }

  async function confirmCommand(id: 'rename' | 'archive' | 'fork') {
    if (!selectedTargetId || !selectedThreadId || commandReason(id)) return
    const name = commandName.trim()
    if (id === 'rename' && !name) return
    const state = useApp.getState()
    const address = { id: selectedThreadId, agent: selectedAgent, targetId: selectedTargetId }
    setCommandPending(true)
    try {
      if (id === 'archive') await state.archiveConversation(selectedTargetId, address)
      else if (id === 'fork') await state.forkConversation()
      else {
        const saved = await state.renameConversation(selectedTargetId, selectedThreadId, name, selectedAgent)
        if (activeId) changeThreadPreference(activeId, address, { title: saved === 'local' ? name : undefined })
      }
      setCommandDialog((current) => current?.key === chatKey && current.id === id ? null : current)
    } catch (error) {
      setCommandFeedback({ key: chatKey, message: friendlyError(error, t('对话操作失败')) })
    } finally {
      setCommandPending(false)
    }
  }

  return (
    <SandboxImageLoaderContext.Provider value={loadSandboxImage}>
      {download && download.desktopId === activeId && download.project.targetId === selectedTargetId && (
        browserBuild ? <BrowserDownloadDialog {...download} /> : (
          <DownloadConfirm file={download.file} onClose={download.onClose} onConfirm={() => {
            download.onClose()
            void startProjectDownload(download.desktopId, download.project, download.file)
              .catch((error) => toast(friendlyError(error, t('下载失败')), { tone: 'error' }))
          }} />
        )
      )}
      <Header
        className="qn-chat-header"
        title={threadTitle || project?.name || t('对话')}
        icon={!wide && (
          <Button variant="ghost" className="qn-header-icon qn-header-island size-[44px] shrink-0" onClick={switchSession}
            aria-label={t('切换对话')} title={t('切换对话')} aria-haspopup="dialog" aria-expanded={drawerOpen}>
            <MenuLinesIcon />
          </Button>
        )}
        subtitle={
          // 项目名可能很长：只让项目名截断，状态与 Agent 始终可见。
          <span className="flex min-w-0 items-center gap-1">
            {statusLabel && <span className="shrink-0">{statusLabel} ·</span>}
            {subtitleProject && <span className="min-w-0 truncate">{subtitleProject}</span>}
            <span className="shrink-0">{subtitleProject ? '· ' : ''}{agentLabel(selectedAgent)}</span>
          </span>
        }
        right={(!wide || project || conversationActions.length > 0) && (
          // 右侧操作收进一个悬浮按钮组，与左侧会话切换按钮呼应，标题区不再被分隔线截断。
          <div className="qn-header-island">
            {/* 常驻新建入口：不必先回到会话列表；无当前项目时由按钮内弹出项目选择。 */}
            {!wide && <NewSessionButton project={project} projects={projects} iconOnly icon={MessageCirclePlus} className="qn-header-icon h-[44px] w-[50px] shrink-0" />}
            {/* 对话中直接进入项目文件、终端等页面，不必先退回项目列表。 */}
            {project && <ProjectTools key={project.id} project={project} compact className="qn-header-icon h-[44px] w-[50px] shrink-0"
              actions={conversationActions} />}
            {!project && conversationActions.length > 0 && <Button variant="ghost" className="qn-header-icon size-[44px]"
              aria-label={t('对话操作')} aria-haspopup="dialog" aria-expanded={conversationMenu === chatKey}
              onClick={() => setConversationMenu(chatKey)}><Ellipsis size={20} aria-hidden /></Button>}
          </div>
        )}
      />
      {!project && conversationMenu === chatKey && (
        <Dialog title={t('对话操作')} onClose={() => setConversationMenu(null)}>
          <div className="qn-sheet-actions">
            {conversationActions.map(({ icon, label, onClick, disabled }) => (
              <SheetAction key={label} icon={icon} disabled={disabled} onClick={() => { setConversationMenu(null); onClick() }}>{label}</SheetAction>
            ))}
          </div>
        </Dialog>
      )}
      {needsRepair && activeId && (
        <div className="border-b border-qn-divider bg-qn-panel px-3 pt-2 empty:hidden">
          <Note
            tone="warn"
            message={t('电脑连接需要重新配对')}
            actionLabel={t('重新配对')}
            onAction={() => beginRepair(activeId)}
          />
        </div>
      )}
      {eventsConnected && syncError && !isMissingPiExecutable(syncError) && (
        <div className="border-b border-qn-divider bg-qn-panel px-3 pt-2 empty:hidden" role="status">
          <Note key={chatKey} message={syncError} tone="warn" actionLabel={t('重试')}
            onAction={() => void useApp.getState().retryRecovery()} />
        </div>
      )}
      <div className="qn-chat-surface" data-chat-find-scope="" style={{ '--chat-font': `${chatFont}px` } as CSSProperties}>
        <ChatFind registerBackHandler={registerBackHandler} chatKey={chatKey} items={items} entries={timeline} scrollRef={scrollRef}
          cursor={liveHistoryCursor} loadEarlier={() => loadEarlierHistory(() => {})} onJump={jumpToEntry}>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div ref={scrollRef} className="qn-body qn-scroll qn-pull-scroll" onScroll={updateScroll} aria-busy={reconnectPull.refreshing}>
            {!versionIncompatible && !syncing && session?.openError && !isMissingPiExecutable(session.openError) && (
              <Note key={chatKey} message={session.openError} tone="error" actionLabel={t('重试')}
                onAction={() => { if (selectedTargetId) void ensureOpen(selectedTargetId, selectedAgent) }} />
            )}
            {!running && !progress && items.length === 0 && approvals.length === 0 && !view?.historyCursor && !timeline.length && !interrupted && <Empty>{t('发送消息开始对话。')}</Empty>}
            <div ref={contentRef} className="space-y-4">
              {(firstVisible > 0 || liveHistoryCursor) && (
                <Button variant="ghost" className="mx-auto flex" disabled={historyLoading} onClick={() => void showEarlier()}>
                  {historyLoading ? t('正在加载更早消息…') : t('查看更早消息')}
                </Button>
              )}
              {historyError && <Note key={chatKey} message={historyError} tone="error" />}
              <ChatTranscript chatKey={chatKey} timeline={timeline} firstVisible={firstVisible} lastVisible={lastVisible} enterFrom={enterFrom}
                view={view} items={items} selectedAgent={selectedAgent} activeItemIds={activeItemIds} fileActions={fileActions}
                currentStopKey={currentStopKey} canContinue={canContinue} continueTurn={continueTurn}
                interrupted={interrupted} progress={lastVisible === timeline.length ? progress : null} turnError={currentError} retry={retry}
                submittingId={submittingId} onCancelSubmit={localDraft && pendingDraft && !pendingDraft.createAttempt
                  ? () => void cancelLocalDraftSend() : undefined}
                requestsOffline={threadActionOffline} replyOffline={threadActionOffline || sending}
                onQuote={(text) => setQuote({ key: chatKey, text })}
                revisionFor={revisionFor} forkAction={forkAction} />
              {lastVisible < timeline.length && (
                <Button variant="ghost" className="mx-auto flex" onClick={showNewer}>{t('查看较新消息')}</Button>
              )}
            </div>
          </div>
          {reconnectPull.indicator}
          {/* 右上角保留子代理记录入口，也会提示任务清单、后台任务和不在屏幕内的待回答、待审批。 */}
          <FileActionsContext.Provider value={fileActions}>
            <StatusDock key={`dock:${chatKey}`} sheet={dockSheet?.key === chatKey ? dockSheet.sheet : null} onSheetChange={changeDockSheet}
              scrollRef={scrollRef} plan={view?.plan} running={running} subagents={subagents} threads={relatedThreads}
              rpc={eventsConnected && session?.opened ? session.rpc : null} attention={attention}
              renderItem={(item, showStreamingDots) => <MessageItem key={item.id} item={item} showStreamingDots={showStreamingDots} />} />
          </FileActionsContext.Provider>
          {(selection?.key === chatKey || awayFromBottom) && (
            <div className="qn-chat-float-actions">
              {selection?.key === chatKey && (
                <Button className="qn-quote-selection"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => { setQuote(selection); window.getSelection()?.removeAllRanges(); setSelection(null) }}>
                  {t('引用选中文字')}
                </Button>
              )}
              {awayFromBottom && (
                <Button variant="ghost" className="qn-jump-latest" aria-label={t('回到最新消息')} onClick={jumpToLatest}>
                  <ArrowDown size={18} strokeWidth={1.9} aria-hidden />
                </Button>
              )}
            </div>
          )}
        </div>
        </ChatFind>
        <QueuedMessages key={`queue:${chatKey}`} running={running} canSteer={canSteer} skills={skills} />
        {pendingDraft && (pendingDraft.error || !eventsConnected) && (
          <div className="border-t border-qn-divider bg-qn-panel px-3 py-2 empty:hidden">
            <Note key={chatKey} tone={pendingDraft.error ? 'warn' : undefined} message={pendingDraft.error ?? t('联网后发送')}
              actionLabel={pendingDraftAction}
              onAction={() => void (canOpenOriginal
                ? useApp.getState().continueLocalDraftConversation() : cancelLocalDraftSend())} />
          </div>
        )}
        {terminalLink && project && activeId && (
          <div className="border-t border-qn-divider bg-qn-panel px-3 py-2 empty:hidden">
            <Note key={chatKey} message={t('该对话正在终端中运行，请在终端里继续输入。')} actionLabel={t('转到终端')}
              onAction={() => focusTerminal(activeId, project, terminalLink.termId)} />
          </div>
        )}
        <ChatComposer
          key={chatKey}
          piExtensionUi={view?.piExtensionUi}
          promptSuggestion={availablePromptSuggestion(view, eventsConnected, queuedCount > 0, approvals.length > 0)}
          draftKey={chatKey}
          historyScope={historyScope}
          historyDialog={historyDialogKey === chatKey ? { onClose: () => setHistoryDialogKey(null) } : undefined}
          onChangeText={setDraftText}
          onSend={(text, images, mode) => {
            const sent = send(text, images, false, mode)
            jumpToLatest()
            return sent
          }}
          onInterrupt={() => void stopTurn()}
          continueAction={interrupted ? { disabled: !canContinue, onClick: () => void continueTurn() } : undefined}
          interrupting={stopping}
          running={running}
          sending={sending}
          compacting={compacting}
          disabled={!selectedTargetId || !!localDraft?.pending || !!needsRepair || !!terminalLink}
          imageUnavailable={imageUnavailable}
          project={project}
          onUpdateAnnotation={updateAnnotation}
          onRemoveAnnotation={removeAnnotation}
          quoteDraft={quote?.key === chatKey ? quote.text : null}
          onConfirmQuote={(text, comment) => {
            if (quote?.key === chatKey && previewKey) addAnnotation(text, comment, previewKey)
            setQuote(null)
          }}
          onCancelQuote={() => setQuote(null)}
          placeholder={agentPlaceholder(selectedAgent)}
          agent={selectedAgent}
          canSteer={canSteer}
          steerHint={selectedAgent === 'claude' ? t('本轮结束时可能进入下一轮') : undefined}
          commands={{ run: runCommand, unavailable: commandReason, hidden: MOBILE_HIDDEN_COMMANDS }}
          onOpenSkill={(path) => fileActions.openFile({ path })}
          skills={skills}
          nativeCommands={nativeCommands}
          onCommandMenuOpen={refreshCommands}
          planMode={selectedThreadId && nextAccessMode === 'plan' ? {
            disabled: !eventsConnected || !session?.opened || sending || compacting,
            onExit: () => setAccessMode(planReturn),
          } : undefined}
          toolbar={
            <>
              {selectedAgent === 'pi' && <NoApprovalNotice />}
              {selectedTargetId && (selectedThreadId || localDraft) && selectedAgent !== 'pi' && (
                <AccessModePicker key={chatKey} agent={selectedAgent} mode={untrusted ? 'default' : accessSelection}
                  effectiveMode={localDraft ? (accessSelection === 'inherit' ? inheritedAccessMode ?? 'default' : accessSelection) : nextAccessMode}
                  inheritedMode={inheritedAccessMode}
                  supported={session?.accessSupported === true}
                  // 运行中也可修改：手机网关在每轮发送时读取访问模式，当前这一轮不受影响。
                  untrusted={untrusted || localDraft?.project.trusted === false} disabled={!eventsConnected || !session?.opened || sending || compacting || !!localDraft?.pending}
                  deferred={running}
                  onChange={setAccessMode} />
              )}
              {selectedTargetId && <ModelPicker targetId={selectedTargetId} agent={selectedAgent}
                open={activeCommand === 'model'} onOpenChange={(open) => setCommandDialog(open ? { key: chatKey, id: 'model' } : null)} />}
            </>
          }
          trailing={
            <ContextUsage key={`context:${chatKey}`} tokenUsage={view?.tokenUsage} agent={selectedAgent} thread={view}
              panel={contextPanel?.key === chatKey ? contextPanel.panel : null}
              onPanelChange={(panel) => setContextPanel(panel ? { key: chatKey, panel } : null)}
              compact={selectedThreadId ? {
                busy: compacting,
                blockedReason: compactionBlockedReason,
                willQueue: turnBusy,
                onCompact: (instructions) => void compactConversation(instructions),
              } : undefined} />
          }
        />
      </div>
      {activeCommand === 'help' && <Dialog title={t('对话命令')} onClose={closeCommand}>
        <ul className="space-y-2">{chatCommandsForAgent(selectedAgent).filter(({ id }) => !MOBILE_HIDDEN_COMMANDS.includes(id)).map(({ id, name, description }) => (
          <li key={name}><span className="font-medium">/{name}</span> <span className="text-sm text-qn-muted">{commandReason(id) ?? description}</span></li>
        ))}</ul>
      </Dialog>}
      {activeCommand === 'status' && selectedTargetId && <Dialog title={t('{agent} 用量', { agent: agentLabel(selectedAgent) })} onClose={closeCommand}>
        <AgentQuota targetId={selectedTargetId} agent={selectedAgent} showUsage />
      </Dialog>}
      {activeCommand === 'permissions' && <Dialog title={t('对话访问权限')} onClose={closeCommand}>
        <p className="text-sm">{sessionAccessOptions(selectedAgent).find((option) => option.mode === accessMode)?.label ?? t('Pi 不经审批直接执行工具')}</p>
        <p className="text-sm text-qn-muted">{sessionAccessOptions(selectedAgent).find((option) => option.mode === accessMode)?.hint}</p>
      </Dialog>}
      {(activeCommand === 'goal' || activeCommand === 'review') && session && selectedThreadId && (
        <CodexThreadActions key={chatKey} action={activeCommand} rpc={session.rpc} threadId={selectedThreadId}
          offline={threadActionOffline} untrusted={untrusted} reviewBlocked={commandReason('review')}
          onClose={() => setCommandDialog((current) => current?.key === chatKey && current.id === activeCommand ? null : current)} />
      )}
      {(activeCommand === 'rename' || activeCommand === 'archive' || activeCommand === 'fork') && (
        <Dialog title={activeCommand === 'rename' ? t('重命名对话') : activeCommand === 'archive' ? t('归档对话') : t('创建对话分支')} onClose={closeCommand}>
          <form onSubmit={(event) => { event.preventDefault(); void confirmCommand(activeCommand) }}>
            {activeCommand === 'rename'
              ? <input className="qn-input w-full" aria-label={t('对话名称')} value={commandName} onChange={(event) => setCommandName(event.target.value)} />
              : <p className="text-sm text-qn-muted">{activeCommand === 'archive' ? t('可在已归档对话中恢复。') : t('从当前对话复制上下文并打开新分支。')}</p>}
            {commandMessage && <Note tone="error" message={commandMessage} />}
            <div className="mt-4 flex justify-end gap-2">
              <Button onClick={closeCommand}>{t('取消')}</Button>
              <Button type="submit" variant="primary" className={activeCommand === 'archive' ? 'qn-archive-action' : undefined}
                disabled={commandPending || (activeCommand === 'rename' && !commandName.trim())}>{t('确认')}</Button>
            </div>
          </form>
        </Dialog>
      )}
    </SandboxImageLoaderContext.Provider>
  )
}

/** 会话切换按钮：长短两道横线，比侧栏图标更轻，表达“打开会话列表”。 */
function MenuLinesIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <path d="M4 8h16M4 16h10" />
    </svg>
  )
}

/** Claude 会把失败原因同时作为一条普通回复发出；交给错误卡片统一显示，不重复两遍。 */
function withoutErrorEcho(items: readonly ItemView[], error: string | undefined, running: boolean): readonly ItemView[] {
  const last = items.at(-1)
  if (running || !error || last?.kind !== 'agent' || last.text.trim() !== error.trim()) return items
  return items.slice(0, -1)
}
