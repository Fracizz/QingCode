import { lazy, memo, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { Folder, ImagePlus, Monitor, Server } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { CodexRpcLike, ItemView, ThreadView, TurnEntry } from '@qn/codex-client'
import { AGENT_CAPABILITIES, availablePromptSuggestion, backgroundWorkLabel, branchPoint, collectSubagents, DRAFT_THREAD_ID,
  currentTurnErrorEntryKey, interruptedContinueUserId, interruptedTurnUserId, latestStoppedEntryKey, quietTurnDeadline, sessionAccessOptions, t, translateMessage,
  canReviseMessage, canSendAfterInterruption, turnOpeningMessages, turnSteerBlock, withoutContinuePrompts } from '@qn/codex-client'
import { sideChatExcerpt } from '../lib/annotations'
import { agentLabel, sessionKey } from '../lib/agents'
import { getAccessMode } from '../features/access/accessModel'
import { appendProjectFileReference } from '../features/composer/projectMention'
import { useCwdUntrusted } from '../store/projectTrust'
import { useComposerShortcuts } from '../features/composer/shortcuts'
import { GitBranchBadge } from '../features/git'
import { useSetting } from '../features/settings/settingsStore'
import { TurnDeliveryCard } from '../features/turnDelivery/TurnDeliveryCard'
import { CHAT_CONTENT_WIDTH_CLASS } from '../lib/layout'
import { resolveSshPreviewUrl } from '../lib/browserPreview'
import { useBrowserPreviewObscured } from '../hooks/useBrowserPreviewObscured'
import { useWorkspaceWidth } from '../hooks/useWorkspaceWidth'
import { targetDotClass, targetStateLabel } from '../lib/targetStatus'
import { hasPendingSubmission, needsTurnProgress, streamingReplyId } from '../lib/turnGroups'
import { composerDraftKey, currentThreadApprovals, pendingSendKey, useCodex } from '../store/codex'
import { browserPreviewScope, closeBrowserPreview, rememberBrowserPreviewUrl, type BrowserPreviewRequest } from '../store/browserPreview'
import { toolPanelLayout, useDock } from '../store/dock'
import { useProjects } from '../store/projects'
import { skillsKey, useSkills } from '../store/skills'
import { useTargets } from '../store/targets'
import { useUi } from '../store/ui'
import { AgentPicker } from './AgentPicker'
import { AnnotationBar } from './AnnotationBar'
import { ChatApprovals, ChatHistoryButton, ChatJumpToBottom, ChatTranscript } from './ChatTranscript'
import { ChatTargetNote } from './ChatTargetNote'
import { ChatCommandDialogs, ChatContextUsage, useChatCommands } from './ChatCommands'
import { BackgroundTasksPanel, useBackgroundTasks } from './BackgroundTasksPanel'
import { Composer } from './Composer'
import { LoadingIcon } from './LoadingIcon'
import { MessageItem, ReplyMarkdown, TurnProgress, TurnStopped } from './MessageItem'
import { MissingThreadNote } from './MissingThreadNote'
import { ModelPicker } from './ModelPicker'
import { PlanPanel } from './PlanPanel'
import { RewindDialog } from './RewindDialog'
import { ResizeHandle } from './ResizeHandle'
import { SelectionLayer } from './SelectionLayer'
import { SendQueue } from './SendQueue'
import { StatusDot } from './StatusDot'
import { TargetMetrics } from './TargetMetrics'
import { MainHeader } from './shell/MainHeader'
import { WelcomePane } from './shell/WelcomePane'
import { SubagentLauncher } from './SubagentDetails'
import { TurnErrorNote } from './TurnErrorNote'
import { targetDisplayName } from './targetName'
import { TurnNavigation } from './TurnNavigation'
import { EmptyState, ErrorNote, Spinner } from './ui'
import { useChatDraft } from './useChatDraft'
import { useChatHistory, useChatTimeline, useVisibleChatState } from './useChatHistory'
import { useQueuedMessageEdit } from './useQueuedMessageEdit'

const noItems: ItemView[] = []
const noFlow: TurnEntry[] = []
const noTurnOpeners = new Map<string, string>()
const BrowserPreviewPanel = lazy(() => import('../features/browserPreview').then(({ BrowserPreviewPanel }) => ({ default: BrowserPreviewPanel })))

function BrowserPreviewDock({ children }: { children: ReactNode }) {
  const workspaceWidth = useWorkspaceWidth()
  const preferredWidth = useDock((s) => s.previewWidth)
  const { width, min, max } = toolPanelLayout(preferredWidth ?? Math.round(workspaceWidth / 2), workspaceWidth)
  const { setPreviewWidth } = useDock.getState()
  return (
    <aside className="relative flex min-h-0 min-w-0 shrink-0 flex-col border-l border-qn-border bg-qn-panel" style={{ width }}>
      <ResizeHandle orientation="vertical" direction={-1} value={width} min={min} max={max}
        onChange={setPreviewWidth} onReset={() => setPreviewWidth(null)}
        label={t('调整网页预览宽度')} className="absolute inset-y-0 -left-1 z-10" />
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
    renderItem={(item, showStreamingDots) => <MessageItem key={item.id} item={item} showStreamingDots={showStreamingDots} />} />
    : null
  return renderInDelivery ? renderInDelivery(launcher) : launcher
})

export function ChatPanel({ visible = true, preview: browserPreview, onConnect, onAddTarget, firstRun }: {
  visible?: boolean
  preview?: BrowserPreviewRequest | null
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
  const openSideChat = useCodex((s) => s.openSideChat)
  const currentCwd = useCodex((s) => s.currentCwd)
  const selectedProjectId = useProjects((s) => s.selectedId)
  const projects = useProjects((s) => s.projects)
  const chatWidth = useUi((s) => s.chatWidth)
  const showTurnDelivery = useSetting((settings) => settings.general.showTurnDelivery)
  const shortcuts = useComposerShortcuts((s) => s.shortcuts)
  const contentWidthClassName = CHAT_CONTENT_WIDTH_CLASS[chatWidth]
  const messageArea = useRef<HTMLDivElement>(null)
  const [deliveryFits, setDeliveryFits] = useState(false)
  useLayoutEffect(() => {
    const area = messageArea.current
    if (!area || !visible || !showTurnDelivery) return
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      // 正文最大宽度加两侧各 18rem，右侧可放 15rem 卡片和各 1.5rem 的间距。
      const minWidth = (chatWidth === 'wide' ? 108 : 92) * rem
      setDeliveryFits(area.clientWidth >= minWidth && area.clientHeight >= 9 * rem)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(area)
    return () => observer.disconnect()
  }, [visible, showTurnDelivery, chatWidth])

  const draftKey = useCodex(composerDraftKey)
  const previewObscured = useBrowserPreviewObscured(visible && !!browserPreview)
  const previewCanAnnotate = browserPreview?.canAnnotate === true && browserPreview.scope === browserPreviewScope(currentTargetId, currentCwd)
  const previewTargetId = browserPreview?.targetId
  const previewUsesSsh = targets.some((target) => target.id === previewTargetId && target.kind === 'ssh')
  const resolvePreviewUrl = useCallback((url: string) => resolveSshPreviewUrl(previewTargetId ?? '', url), [previewTargetId])
  // 只订阅当前会话里用到的字段：订阅整个 sessions 时，后台会话的每个流式增量也会让对话区整体重渲染。
  const sessionId = currentTargetId ? sessionKey(currentTargetId, currentAgent) : null
  const { opening, opened, openError, directory, rpc, approvalSubmissions } = useCodex(useShallow((s) => {
    const session = sessionId ? s.sessions[sessionId] : undefined
    return {
      opening: session?.opening, opened: session?.opened, openError: session?.openError,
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
  const sendingQueued = !!queueHead?.sending
  const queued = !!queueHead
  const compactionStarting = useCodex((s) => !!(chatKey && s.compacting[chatKey]))
  const compactionQueued = useCodex((s) => !!(chatKey && s.pendingSends[chatKey]?.some((item) => item.compact)))
  const view = useVisibleChatState(chatKey, visible, (s) => sessionId ? s.sessions[sessionId]?.state.threads[visibleThreadId] : undefined)
  const backgroundLabel = useVisibleChatState(chatKey, visible, (s) =>
    backgroundWorkLabel(sessionId ? s.sessions[sessionId]?.state.threads : undefined, currentThreadId))
  const preview = sendingMessage?.preview
  const items: ItemView[] = useMemo(() => preview ? [...(view?.items ?? noItems), preview] : view?.items ?? noItems, [preview, view?.items])
  const revisionCaps = AGENT_CAPABILITIES[currentAgent]
  const { rewindFiles } = revisionCaps
  const messageChat = useMemo(() => currentTargetId && currentThreadId
    ? { targetId: currentTargetId, agent: currentAgent, threadId: currentThreadId } : null, [currentTargetId, currentAgent, currentThreadId])
  // 卡片与输入框上方共用任务状态，切换显示位置时保留正在提交的停止请求。
  const backgroundTasks = useBackgroundTasks(messageChat, view?.backgroundTasks)
  // 从开启一轮的消息定位回退边界。
  const running = view?.status === 'running'
  const turnOpeners = useMemo(() => running ? noTurnOpeners : turnOpeningMessages(view), [running, view?.items, view?.turns])
  const interruptedUserId = interruptedTurnUserId(view)
  // Claude SDK 恢复到已有消息边界；首轮之前没有可用边界。
  const startingMessage = useMemo(() => {
    const first = turnOpeners.keys().next().value ?? interruptedUserId
    return first && branchPoint(view, first)?.kind === 'start' ? first : null
  }, [turnOpeners, view?.historyCursor, interruptedUserId])
  const [rewinding,setRewinding] = useState<{ key: string | null; turnId: string } | null>(null)
  const approvals = useCodex(currentThreadApprovals)
  const activeItems = running ? view.turns?.find((turn) => turn.id === view.activeTurnId)?.itemIds : undefined
  const compacting = compactionStarting || items.some((item) => item.kind === 'other' &&
    item.type === 'contextCompaction' && item.status === 'inProgress' && activeItems?.includes(item.id))
  const streamingId = streamingReplyId(view)
  const interrupted = !running && view?.activity === 'interrupted'
  const turnError = interrupted ? undefined : view?.error
  // 停止后补发的"继续"不显示气泡，续跑内容接在停止提示之后。
  const flowItems = useMemo(() => withoutContinuePrompts(items, view?.turns), [items, view?.turns])
  const flow = useChatTimeline(flowItems, view?.turns, running)
  const errorEntryKey = currentTurnErrorEntryKey(view)
  const showCurrentError = (turnError || (running && view.retry)) && (!errorEntryKey || !flow.some((entry) => entry.key === errorEntryKey))
  const waitDeadline = quietTurnDeadline(currentAgent, view, visible && targetState === 'ready' && !!opened && !openError)
  const loadEarlierHistory = useCodex((state) => state.loadEarlierHistory)
  const { scrollRef, contentRef, pinned, firstVisible, visibleFlow, hasNewer, historyLoading, historyError,
    jumpToTurn, jumpToEntry, jumpToAttention, showEarlier, showNewer, onScroll, scrollToBottom } = useChatHistory({
    flow, chatKey, visible, animateFromThread: currentThreadId, historyCursor: view?.historyCursor, loadEarlierHistory,
  })
  // 进入当前对话的时刻：刚切换（含草稿建成会话、占位气泡换新 key）时不播新消息入场。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const chatShownAt = useMemo(() => performance.now(), [chatKey])
  const showProgress = approvals.length === 0 && !openError && !(running && showCurrentError)
    && (running ? waitDeadline !== undefined || needsTurnProgress(view, visibleFlow)
      : backgroundLabel || hasPendingSubmission(items, !!sendingMessage || sendingQueued))
  const currentStopKey = interrupted ? latestStoppedEntryKey(flow, view?.turns) : undefined
  const empty = items.length === 0 && flow.length === 0 && approvals.length === 0 && !running && !showProgress && !interrupted
  const sendAndFollow = useCallback<typeof send>((text, options) => {
    scrollToBottom()
    return send(text, options)
  }, [scrollToBottom, send])
  const canContinue = canSendAfterInterruption(view, queueHead)
  const continueAction = useMemo(() => interrupted && messageChat ? {
    disabled: targetState !== 'ready' || !opened || !!openError || !!openingThread || sending || !canContinue || compacting || approvals.length > 0,
    onClick: () => void sendAndFollow(t('继续'), messageChat),
  } : undefined, [interrupted, messageChat, targetState, opened, openError, openingThread, sending, canContinue, compacting, approvals.length, sendAndFollow])
  const continueUserId = useMemo(() => interruptedContinueUserId(view), [view])

  const { draft, annotations, skills, knownSkills, highlightRanges, setDraft, setSkills, addAnnotation, addBrowserAnnotation, removeAnnotation,
    submit, attach, dragging, hasFiles, onDragEnter, onDragLeave, onDrop } = useChatDraft({
    draftKey, currentTargetId, currentThreadId, currentAgent, currentCwd, skillList, targets, sending, sendAndFollow,
  })
  const queueEdit = useQueuedMessageEdit(visible ? chatKey : null, skillList?.items)
  const editing = queueEdit.active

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
  const messageOptions = useCallback<NonNullable<ComponentProps<typeof ChatTranscript>['messageOptions']>>((item) => {
    const turnId = turnOpeners.get(item.id)
    const stoppedUser = item.id === interruptedUserId
    const editable = !confirmingCurrentThread && !!messageChat && item.kind === 'user' &&
      (revisionCaps.revertFirstTurn || item.id !== startingMessage) &&
      (stoppedUser ? revisionCaps.revert
        : !item.pending && canReviseMessage(revisionCaps, running, item.id, turnOpeners))
    return {
      availableSkills: skillList?.items,
      continueAction: item.id === continueUserId ? continueAction : undefined,
      onEdit: editable && messageChat ? (_text, input) => sendRevision(messageChat, item.id, input) : undefined,
      revisionScope: messageChat ? pendingSendKey(messageChat) : undefined,
      editNote: editable ? t('这条消息及之后的旧对话将被替换。') : undefined,
      onRewind: !confirmingCurrentThread && rewindFiles && !running && turnId && item.kind === 'user'
        ? () => setRewinding({ key: chatKey, turnId })
        : undefined,
    }
  }, [turnOpeners, interruptedUserId, confirmingCurrentThread, messageChat, revisionCaps, startingMessage, running, skillList?.items, continueUserId, continueAction, sendRevision, rewindFiles, chatKey])

  const target = targets.find((item) => item.id === currentTargetId)
  const project = projects.find((item) => item.id === selectedProjectId)
  const TargetIcon = target && target.kind !== 'local' ? Server : Monitor
  const isDraft = !currentThreadId

  const skillRpc = opened ? rpc : undefined
  const showDeliveryCard = visible && showTurnDelivery && deliveryFits && !!messageChat && !openingThread
  const subagents = messageChat && sessionId ? {
    sessionId, threadId: messageChat.threadId, items: view?.items ?? noItems, rpc: skillRpc ?? null, visible,
  } : null
  const renderDeliveryCard = (launcher?: ReactNode) => messageChat && (
    <TurnDeliveryCard key={chatKey} chat={messageChat} view={view} approvals={approvals}
      cwd={currentCwd ?? ''} turnError={running ? undefined : turnError} onAttention={jumpToAttention} onQuestion={jumpToEntry}
      subagents={launcher} backgroundTasks={backgroundTasks && <BackgroundTasksPanel state={backgroundTasks} inDeliveryCard />} />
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
  const showTargetNote = targetState !== 'ready' && !(targetState === 'idle' && isDraft && empty)

  return <>
    <main
      className="qn-enter qn-vt-chat relative flex min-h-0 min-w-0 flex-1 flex-col bg-qn-bg [container-type:size]"
      style={{ ['--qn-enter-order' as string]: 2 }}
      onDragEnter={editing ? undefined : onDragEnter}
      onDragOver={(event) => {
        if (hasFiles(event)) event.preventDefault()
      }}
      onDragLeave={onDragLeave}
      onDrop={(event) => {
        if (editing && hasFiles(event)) event.preventDefault()
        onDrop(event)
      }}
    >
      <MainHeader previewOpen={!!browserPreview}
        subagents={!showDeliveryCard && subagents && <ChatSubagents key={chatKey} {...subagents} />} />

      {openingThread && targetState === 'ready' && (
        <div className="flex items-center gap-2 border-b border-qn-border px-6 py-2 text-ui-md text-qn-muted" role="status">
          <LoadingIcon size={14} aria-hidden /> {t('正在加载对话历史…')}
        </div>
      )}

      <div ref={messageArea} className="relative flex min-h-12 flex-1">
        <SelectionLayer
          containerRef={scrollRef}
          layoutKey={JSON.stringify([chatWidth, draftKey])}
          className={`qn-scroll min-w-0 flex-1 overflow-y-auto px-6 ${pinned && queued ? 'pb-3' : 'pb-6'} pt-2 [container-type:size] [scrollbar-gutter:stable_both-edges]${pinned ? ' [overflow-anchor:none]' : ''}`}
          onScroll={onScroll}
          highlights={highlightRanges}
          onAdd={addAnnotation}
          showSideAction={!!currentThreadId && !confirmingCurrentThread}
          onSide={(text, itemId) => {
            if (browserPreview) closeBrowserPreview()
            openSideChat(sideChatExcerpt(items, { text, itemId }))
          }}
        >
          <div ref={contentRef} className={`mx-auto flex min-h-full flex-col ${contentWidthClassName}`}>
            {currentTargetId && showTargetNote && <ChatTargetNote targetId={currentTargetId} onConnect={onConnect} />}
            {targetState === 'ready' && openError && (
              <div className="mb-3">
                <ErrorNote
                  message={openError}
                  onRetry={() => {
                    if (currentTargetId) {
                      void ensureOpen(currentTargetId, currentAgent).then(() => void refreshThreads())
                    }
                  }}
                />
              </div>
            )}
            <MissingThreadNote />
            {isDraft && empty ? (
              <div className="flex flex-1 flex-col">
                {firstRun ?? <WelcomePane onConnect={onConnect} onAddTarget={onAddTarget} />}
              </div>
            ) : empty && !view?.historyCursor ? (
              <div className="flex flex-1 items-center justify-center">
                <EmptyState>{t('对话暂无消息，发送一条开始对话。')}</EmptyState>
              </div>
            ) : (
              <div className="space-y-4 pt-4">
                {(firstVisible > 0 || view?.historyCursor) && (
                  <ChatHistoryButton disabled={historyLoading || confirmingCurrentThread} onClick={() => void showEarlier()}>
                    {historyLoading ? t('正在加载更早消息…') : t('查看更早消息')}
                  </ChatHistoryButton>
                )}
                {historyError && <div role="alert" className="text-center text-ui-md text-qn-danger">{translateMessage(historyError)}</div>}
                <ChatTranscript entries={visibleFlow} items={items} chat={messageChat} streamingId={streamingId} enterSince={chatShownAt}
                  replyDisabled={targetState !== 'ready' || !opened || !!openError || !!openingThread || sending}
                  messageKeyPrefix={`${currentTargetId}:${currentAgent}:${currentThreadId}:`} anchoredUsers onFork={forkFromMessage}
                  messageOptions={messageOptions} attentionErrorKey={errorEntryKey} />
                {hasNewer && <ChatHistoryButton onClick={showNewer}>{t('查看较新消息')}</ChatHistoryButton>}
                {!hasNewer && interrupted && !currentStopKey && <TurnStopped durationMs={null} />}
                {!hasNewer && showProgress && <TurnProgress activity={running ? view.activity : undefined}
                  backgroundLabel={running ? undefined : backgroundLabel} waitDeadline={waitDeadline} />}
                {!hasNewer && messageChat && chatKey && <ChatApprovals chat={messageChat} chatKey={chatKey} approvals={approvals} view={view}
                  submissions={approvalSubmissions} respondApproval={respondApproval} respondUserInput={respondUserInput} anchored />}
              </div>
            )}
            {showCurrentError && (
              <div className="mt-4" data-chat-attention="turn-error" tabIndex={-1}>
                <TurnErrorNote error={turnError} retrying={running} retry={view?.retry} />
              </div>
            )}
          </div>
        </SelectionLayer>
        {/* 常驻挂载：换对话或轮次不足时清空刻度而不是卸载，避免合成层残影留下点不动的刻度。 */}
        <TurnNavigation chatKey={chatKey} flow={currentThreadId ? flow : noFlow} firstVisible={firstVisible} hasNewer={hasNewer}
          scrollRef={scrollRef} contentRef={contentRef} onJump={jumpToTurn} />
        {showDeliveryCard && (subagents
          ? <ChatSubagents key={chatKey} {...subagents} renderInDelivery={renderDeliveryCard} />
          : renderDeliveryCard())}
        {!pinned && <ChatJumpToBottom onClick={scrollToBottom} />}
      </div>

      {/* 队列和注释在剩余空间内滚动，避免把消息列表或输入框挤出窗口。 */}
      <div className="qn-scroll min-h-0 overflow-y-auto" inert={confirmingCurrentThread}>
        <PlanPanel key={`plan:${chatKey}`} plan={view?.plan} running={running} contentWidthClassName={contentWidthClassName} />
        {!showDeliveryCard && backgroundTasks && (
          <BackgroundTasksPanel state={backgroundTasks} contentWidthClassName={contentWidthClassName} />
        )}
        <SendQueue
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
        {!editing && <AnnotationBar annotations={annotations} onRemove={removeAnnotation} contentWidthClassName={contentWidthClassName} />}
      </div>
      {commandMessage && !activeCommand && (
        <div role="status" className={`mx-auto w-full ${contentWidthClassName} px-4 py-1 text-ui text-qn-muted`}>{commandMessage}</div>
      )}
      <Composer
        key={draftKey}
        queuedEdit={queueEdit.actions}
        piExtensionUi={view?.piExtensionUi}
        promptSuggestion={editing ? undefined : availablePromptSuggestion(view, !!opened && !openError, queued, approvals.length > 0)}
        suggestionBoundaryRef={scrollRef}
        contentWidthClassName={contentWidthClassName}
        onSend={submit}
        onInterrupt={() => void interrupt()}
        continueAction={editing ? undefined : continueAction}
        running={running}
        compacting={compacting}
        compactionStarting={compactionStarting}
        steerBlocked={running && turnSteerBlock(currentAgent, view) !== null}
        sending={sending}
        disabled={!currentTargetId || confirmingCurrentThread}
        error={editing ? editing.error : error}
        onClearError={editing ? queueEdit.clearError : clearError}
        value={editing?.value ?? draft}
        onChange={editing ? queueEdit.change : setDraft}
        agent={currentAgent}
        annotationCount={editing ? 0 : annotations.length}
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
          loading: skillList?.loading,
          skills,
          knownSkills,
          onSkillsChange: setSkills,
          onCommand: runCommand,
          onOpen: refreshCommands,
        }}
        leading={<AgentPicker targetId={currentTargetId} agent={currentAgent} locked={!isDraft || sending} />}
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
          currentThreadId={currentThreadId} compacting={compacting} view={view} />}
        footer={
          <>
            <span className="flex min-w-0 max-w-40 items-center gap-1.5 @max-[30rem]:max-w-28" data-qn-tip={target ? targetDisplayName(target) : undefined}>
              <StatusDot className={targetDotClass[targetState]} title={targetStateLabel[targetState]} />
              <TargetIcon size={13} className="shrink-0" aria-hidden />
              <span className="truncate text-qn-text">{target ? targetDisplayName(target) : t('未选择目标')}</span>
            </span>
            {project && (
              <span className="flex min-w-0 items-center gap-1.5 @max-[30rem]:max-w-28" data-qn-tip={project.path}>
                <Folder size={13} className="shrink-0" aria-hidden />
                <span className="truncate font-mono @max-[30rem]:hidden">{project.path}</span>
                <span className="hidden truncate @max-[30rem]:inline">{project.name}</span>
              </span>
            )}
            {visible && currentTargetId && project?.targetId === currentTargetId && targetState === 'ready' && (
              <GitBranchBadge targetId={currentTargetId} cwd={project.path} />
            )}
            {visible && currentTargetId && targetState === 'ready' && (
              <TargetMetrics key={currentTargetId} targetId={currentTargetId} />
            )}
            {agentStatus && <span className="shrink-0 text-qn-warn">{agentStatus}</span>}
          </>
        }
      />
      <ChatCommandDialogs commands={commands} currentTargetId={currentTargetId} currentAgent={currentAgent} access={access} />
      {rewinding && rewinding.key === chatKey && messageChat && (
        <RewindDialog chat={messageChat} turnId={rewinding.turnId} onClose={() => setRewinding(null)} />
      )}
      {dragging && !editing && (
        <div className="pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-qn-outline bg-qn-bg/85 text-ui-md text-qn-text">
          <ImagePlus size={28} className="text-qn-accent" />
          {t('松开以添加图片或文件')}
          <span className="text-ui-sm text-qn-muted">
            {target && target.kind !== 'local'
              ? t('图片随消息发送；其他文件会先上传到目标机')
              : t('图片随消息发送；其他文件按本机路径引用')}
          </span>
        </div>
      )}
    </main>
    {browserPreview && (
      <BrowserPreviewDock>
        <Suspense fallback={<div className="m-auto"><Spinner label={t('正在加载…')} /></div>}>
          <BrowserPreviewPanel key={browserPreview.id}
            scopeKey={browserPreview.scope} initialUrl={browserPreview.initialUrl}
            suspended={!visible || previewObscured}
            draftKey={previewCanAnnotate && !editing && !confirmingCurrentThread && !sending ? draftKey : null}
            canAttachScreenshot={attach.imageSupport.allowed}
            resolveUrl={previewUsesSsh ? resolvePreviewUrl : undefined}
            onNavigate={(url) => rememberBrowserPreviewUrl(browserPreview.id, url)}
            onAddAnnotation={(annotation) => previewCanAnnotate && !editing && !confirmingCurrentThread && annotation.draftKey === draftKey &&
              addBrowserAnnotation(annotation.context, annotation.comment, annotation.screenshot)}
            onClose={() => {
              closeBrowserPreview()
              requestAnimationFrame(() => document.getElementById('qn-right-panel-toggle')?.focus())
            }} />
        </Suspense>
      </BrowserPreviewDock>
    )}
  </>
}
