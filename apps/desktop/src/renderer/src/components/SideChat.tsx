import { ChatFind } from './ChatFind'
import { ChatFindButton } from './ChatFindButton'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import { ChevronDown, GitBranch, ListChecks, Maximize2, MessagesSquare, MoreHorizontal, PanelRightClose, Quote, Target, X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { CodexThreadAction, ItemView } from '@qn/codex-client'
import { AGENT_CAPABILITIES, availablePromptSuggestion, backgroundWorkLabel, canSendAfterInterruption, codexQuotaBlocked, collectSubagents, currentTurnErrorEntryKey, interruptedContinueUserId, isMissingPiExecutable, latestStoppedEntryKey, messageRevisionModes, messageRevisionNote, quietTurnDeadline, resolveAccessMode, sessionAccessOptions, stripUserAttachmentNotes, subagentAvatars, t, turnSteerBlock, withoutContinuePrompts } from '@qn/codex-client'
import { branchAccessSelection, getAccessSelection } from '../features/access/accessModel'
import { useComposerShortcuts } from '../features/composer/shortcuts'
import { useSetting } from '../features/settings/settingsStore'
import { agentLabel, DEFAULT_AGENT, sessionKey } from '../lib/agents'
import { annotationExcerpt, type Annotation } from '../lib/annotations'
import { CHAT_CONTENT_WIDTH_CLASS, SIDE_CHAT_CONTENT_PADDING_CLASS, SIDE_CHAT_DEFAULT_WIDTH, sideChatLayout } from '../lib/layout'
import { threadKey, type ThreadSummary } from '../lib/threads'
import { hasPendingSubmission, needsTurnProgress, streamingReplyId } from '../lib/turnGroups'
import { currentSideApprovals, currentSideChat, currentThreads, pendingSendKey, currentChatKey, threadListFor, useCodex } from '../store/codex'
import { sidePromotionBlock } from '../store/codexState'
import { supportsTemporarySideFork, usesPersistentSideFork } from '../store/codexSideChats'
import { prefsFor, useModels } from '../store/models'
import { useCwdUntrusted } from '../store/projectTrust'
import { useRateLimits } from '../store/rateLimits'
import { skillsKey, useSkills } from '../store/skills'
import { useTargets } from '../store/targets'
import { useThreadPrefs } from '../store/threadPrefs'
import { useUi } from '../store/ui'
import { AgentPicker } from './AgentPicker'
import { BackgroundTasksPanel, useBackgroundTasks } from './BackgroundTasksPanel'
import { ChatCommandDialogs, ChatContextUsage, useChatCommands } from './ChatCommands'
import { ChatApprovals, ChatHistoryButton, ChatJumpToBottom, ChatTranscript } from './ChatTranscript'
import { ChatTargetNote } from './ChatTargetNote'
import { CodexThreadActions } from './CodexThreadActions'
import { Composer } from './Composer'
import { TurnProgress, TurnStopped } from './MessageItem'
import { ModelPicker } from './ModelPicker'
import { Menu, MenuContent, MenuItem, MenuTrigger } from './primitives'
import { ResizeHandle } from './ResizeHandle'
import { SelectionLayer } from './SelectionLayer'
import { SendQueue } from './SendQueue'
import { SubagentAvatarsContext, SubagentRpcContext } from './SubagentDetails'
import { TurnErrorNote } from './TurnErrorNote'
import { EmptyState, ErrorNote, IconButton, Modal } from './ui'
import { useChatDraft } from './useChatDraft'
import { useChatHistory, useChatTimeline, useVisibleChatState } from './useChatHistory'
import { MessageFileContext } from './useMessageFileContext'
import { useQueuedMessageEdit } from './useQueuedMessageEdit'

const noItems: ItemView[] = []

function sideChatQuestionTitle(text: string): string | undefined {
  const lines = stripUserAttachmentNotes(text).split('\n').map((line) => line.trim()).filter(Boolean)
  // 优先用自己的问题。只发送引用时，用引用首行作为标题。
  return lines.find((line) => !line.startsWith('>')) || lines[0]?.replace(/^>+\s*/, '')
}

export function SideChat({ visible = true, onConnect }: { visible?: boolean; onConnect?: (id: string) => void }) {
  const ownerKey = useCodex(currentChatKey)
  const side = useCodex(currentSideChat)
  const sideOpen = side?.open
  const sideTargetId = side?.targetId
  const targetState = useTargets((s) => sideTargetId ? s.states[sideTargetId]?.state : undefined)
  const targets = useTargets((s) => s.targets)
  const shortcuts = useComposerShortcuts((s) => s.shortcuts)
  const sideCwd = side?.cwd ?? ''
  const attachmentContext = useMemo(() => sideTargetId ? { targetId: sideTargetId, cwd: sideCwd } : undefined, [sideTargetId, sideCwd])
  const sideAgent = side?.agent
  const sideThreadId = side?.threadId ?? null
  const sideError = side?.error
  const endSideChat = useCodex((s) => s.endSideChat)
  const send = useCodex((s) => s.send)
  const sendRevision = useCodex((s) => s.sendRevision)
  const sending = useCodex((s) => s.sending)
  const addSideAnnotation = useCodex((s) => s.addSideAnnotation)
  const editSideAnnotation = useCodex((s) => s.editSideAnnotation)
  const removeSideAnnotation = useCodex((s) => s.removeSideAnnotation)
  const clearSideError = useCodex((s) => s.clearSideError)
  const updateSideDraft = useCodex((s) => s.updateSideDraft)
  const closeSideChat = useCodex((s) => s.closeSideChat)
  const interruptSide = useCodex((s) => s.interruptSide)
  const respondApproval = useCodex((s) => s.respondApproval)
  const respondUserInput = useCodex((s) => s.respondUserInput)
  const panelRef = useRef<HTMLElement>(null)
  const [preferredWidth, setPreferredWidth] = useState(SIDE_CHAT_DEFAULT_WIDTH)
  const [availableWidth, setAvailableWidth] = useState(SIDE_CHAT_DEFAULT_WIDTH + 48)
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [threadAction, setThreadAction] = useState<CodexThreadAction | null>(null)
  const { docked, min, max, width } = sideChatLayout(preferredWidth, availableWidth)
  const contentWidthClassName = useUi((state) => CHAT_CONTENT_WIDTH_CLASS[state.chatWidth])

  // 只订阅侧聊所在会话里用到的字段，其他会话和无关字段的流式增量不触发重渲染。
  const sessionId = sideOpen && sideTargetId && sideAgent ? sessionKey(sideTargetId, sideAgent) : null
  const { opened, openError, rpc, directory, approvalSubmissions, temporaryForkAvailable } = useCodex(useShallow((s) => {
    const session = sessionId ? s.sessions[sessionId] : undefined
    return { opened: session?.opened, openError: session?.openError, rpc: session?.rpc, directory: session?.openedConfig?.directory,
      approvalSubmissions: session?.approvalSubmissions, temporaryForkAvailable: !!sideAgent && supportsTemporarySideFork(sideAgent, session) }
  }))
  const chat = useMemo(() => sideTargetId && sideAgent && sideThreadId
    ? { targetId: sideTargetId, agent: sideAgent, threadId: sideThreadId } : null, [sideTargetId, sideAgent, sideThreadId])
  const chatKey = chat && pendingSendKey(chat)
  const view = useVisibleChatState(chatKey, visible, (s) => sessionId && sideThreadId ? s.sessions[sessionId]?.state.threads[sideThreadId] : undefined)
  const backgroundTasks = useBackgroundTasks(sideOpen && side?.forked && !side.expired ? chat : null, view)
  const backgroundLabel = useVisibleChatState(chatKey, visible, (s) =>
    side?.expired ? undefined : backgroundWorkLabel(sessionId ? s.sessions[sessionId]?.state.threads : undefined, sideThreadId))
  const skillKey = sideTargetId && sideAgent ? skillsKey(sideTargetId, sideAgent, sideCwd || null, directory) : null
  const skillList = useSkills((s) => skillKey ? s.lists[skillKey] : undefined)
  const queueEdit = useQueuedMessageEdit(sideOpen ? chatKey : null, skillList?.items)
  const editing = queueEdit.active
  const sendingMessage = useCodex((s) => s.sendingMessage?.key === chatKey ? s.sendingMessage : null)
  const queueLength = useCodex((s) => chatKey ? s.pendingSends[chatKey]?.length : 0)
  const queueHead = useCodex((s) => chatKey ? s.pendingSends[chatKey]?.[0] : undefined)
  const sendingQueued = !!queueHead?.sending
  const preview = sendingMessage?.preview ?? side?.initialSend
  const items: ItemView[] = useMemo(() => preview ? [...(view?.items ?? noItems), preview] : view?.items ?? noItems, [preview, view?.items])
  const listedTitle = useCodex((state) => {
    if (!side?.forked || !sideThreadId) return undefined
    const matches = (thread: ThreadSummary) => thread.id === sideThreadId && thread.agent === side.agent
    return currentThreads(state).find(matches)?.title
      ?? threadListFor(state, side.targetId, side.cwd)?.threads.find(matches)?.title
      ?? threadListFor(state, side.targetId, null)?.threads.find(matches)?.title
  })
  const localTitle = useThreadPrefs((state) => side?.forked && sideThreadId
    ? state.byTarget[side.targetId]?.names[threadKey(side.agent, sideThreadId)] : undefined)
  const firstQuestion = side?.forked ? undefined
    : side?.firstMessage || items.find((item) => item.kind === 'user')?.text
  const questionTitle = useMemo(() => firstQuestion && sideChatQuestionTitle(firstQuestion), [firstQuestion])
  const chatTitle = localTitle || listedTitle || side?.title || questionTitle
  const avatars = useMemo(() => subagentAvatars(collectSubagents(items, sideThreadId ?? undefined)), [items, sideThreadId])
  const approvals = useCodex(currentSideApprovals)
  const running = !side?.expired && view?.status === 'running'
  const flowItems = useMemo(() => withoutContinuePrompts(items, view?.turns), [items, view?.turns])
  const timeline = useChatTimeline(flowItems, view?.turns, running, true)
  const historyCursor = side?.expired ? undefined : view?.historyCursor
  const loadEarlierHistory = useCodex((state) => state.loadEarlierHistory)
  const loadSideHistory = useCallback((beforeApply: () => void) => loadEarlierHistory(beforeApply, ownerKey), [loadEarlierHistory, ownerKey])
  const { scrollRef, contentRef, pinned, firstVisible, visibleFlow, hasNewer, historyLoading, historyError,
    jumpToEntry, showEarlier, showNewer, onScroll, scrollToBottom } = useChatHistory({
    flow: timeline, chatKey: chatKey ?? ownerKey, active: !!sideOpen, visible, historyCursor, loadEarlierHistory: loadSideHistory,
  })
  const streamingId = running ? streamingReplyId(view) : undefined
  const interrupted = !side?.expired && !running && view?.activity === 'interrupted'
  const turnError = interrupted ? undefined : view?.error
  const agent = sideAgent ?? DEFAULT_AGENT
  const errorEntryKey = currentTurnErrorEntryKey(view)
  const showCurrentError = (turnError || (running && view.retry)) && (!errorEntryKey || !timeline.some((entry) => entry.key === errorEntryKey))
  const waitDeadline = quietTurnDeadline(agent, view, visible && !!sideOpen && !side?.expired && targetState === 'ready' && !!opened && !openError)
  const showProgress = approvals.length === 0 && !openError && !(running && showCurrentError)
    && (running ? waitDeadline !== undefined || needsTurnProgress(view, visibleFlow)
      : backgroundLabel || hasPendingSubmission(items, !!sendingMessage || sendingQueued))
  const capabilities = AGENT_CAPABILITIES[agent]
  const untrusted = useCwdUntrusted(sideTargetId ?? null, sideCwd)
  const quotaBlocked = useRateLimits((s) => capabilities.nativeReview && !!sideTargetId && codexQuotaBlocked(s.byTarget[sideTargetId]?.snapshot))
  const compactionStarting = useCodex((s) => !!chatKey && !!s.compacting[chatKey])
  const compactionQueued = useCodex((s) => !!chatKey && !!s.pendingSends[chatKey]?.some((item) => item.compact))
  const activeItems = running ? view.turns?.find((turn) => turn.id === view.activeTurnId)?.itemIds : undefined
  const compacting = compactionStarting || items.some((item) => item.kind === 'other' && item.type === 'contextCompaction' &&
    item.status === 'inProgress' && activeItems?.includes(item.id))
  const offline = targetState !== 'ready' || !opened || !!openError || !!side?.expired
  const sendPending = sending || !!side?.busy
  const queued = (queueLength ?? 0) > 0
  const continueUserId = useMemo(() => interruptedContinueUserId(view), [view])
  const canContinue = canSendAfterInterruption(view, queueHead)
  const continueAction = useMemo(() => interrupted && chat ? {
    disabled: offline || sendPending || !!side?.ending || !canContinue || compacting || approvals.length > 0,
    onClick: () => {
      scrollToBottom()
      void send(t('继续'), { ...chat, sideKey: ownerKey })
    },
  } : undefined, [interrupted, chat, offline, sendPending, side?.ending, canContinue, compacting, approvals.length, scrollToBottom, send, ownerKey])
  const revisions = useMemo(() => messageRevisionModes(view, capabilities, !side?.forked), [view, capabilities, side?.forked])
  const messageOptions = useCallback<NonNullable<ComponentProps<typeof ChatTranscript>['messageOptions']>>((item) => {
    const mode = interrupted && item.id === continueUserId && !side?.ending && !side?.restoring ? revisions.get(item.id) : undefined
    return {
      availableSkills: skillList?.items,
      continueAction: item.id === continueUserId ? continueAction : undefined,
      onEdit: mode && chat ? (_text, input) => sendRevision(chat, item.id, input, { mode, sideKey: ownerKey }) : undefined,
      editNote: mode ? messageRevisionNote(mode) : undefined,
      revisionScope: chatKey ?? undefined,
    }
  }, [interrupted, continueUserId, continueAction, side?.ending, side?.restoring, revisions, skillList?.items, chat, chatKey, sendRevision, ownerKey])
  const draftModel = useModels((state) => sideOpen && side && !sideThreadId
    ? side.draftModel ?? prefsFor(state, side.targetId, side.agent, side.parentThreadId) : undefined)
  const { draft, skills, knownSkills, setDraft, setSkills, submit, attach } = useChatDraft({
    draftKey: ownerKey, currentTargetId: sideOpen ? sideTargetId ?? null : null,
    currentThreadId: sideThreadId, currentAgent: agent, currentCwd: side?.cwd ?? null, skillList, targets, sending: sendPending,
    sideDraft: side && { id: side.draftId, model: draftModel, follow: scrollToBottom },
  })
  const commands = useChatCommands({
    draftKey: JSON.stringify([ownerKey, sideThreadId]), currentTargetId: sideTargetId ?? null, currentAgent: agent,
    currentThreadId: sideThreadId, currentCwd: side?.cwd ?? null, sessionId, view, items, running,
    opened: !offline, skillKey, skillRpc: offline ? undefined : rpc, skillList, openingThread: null,
    sending: sendPending, queued, compacting, compactionQueued, hasApprovals: approvals.length > 0,
    sideKey: ownerKey, sideForked: side?.forked,
  })
  const { activeCommand, commandMessage, slashItems, closeCommand, showCommand, runCommand, refreshCommands } = commands
  const accessDefaults = useSetting((settings) => settings.general.globalAccessModes)
  const accessMode = useCodex((state) => {
    if (!side) return undefined
    const source = { targetId: side.targetId, agent, threadId: side.parentThreadId }
    if (sideThreadId) return getAccessSelection(state.access, { ...source, threadId: sideThreadId })
    return side.draftAccess ?? (temporaryForkAvailable ? branchAccessSelection(state.access, source, accessDefaults) : undefined)
  })

  useLayoutEffect(() => {
    // 面板是工作区的直接子元素，按实际可用空间决定并排还是浮层。
    const container = panelRef.current?.parentElement
    if (!visible || !container) return
    const measure = () => {
      const width = container.clientWidth
      // 隐藏或切换布局时可能暂时读到 0，等工作区恢复后再更新。
      if (width > 0) setAvailableWidth(width)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [sideOpen, visible])

  useLayoutEffect(() => {
    setConfirmEnd(false)
    setThreadAction(null)
  }, [ownerKey, sideOpen, sideThreadId])

  if (!sideOpen || !sideTargetId || !sideAgent) return null

  const canFork = side.forked && capabilities.fork
  const pendingBranch = !sideThreadId && usesPersistentSideFork(agent)
  const temporaryBranch = !side.forked && !pendingBranch && (side.inheritedContext ?? temporaryForkAvailable)
  const status = side.ending ? t('正在结束') : side.restoring ? t('正在打开分支')
    : side.expired ? (side.forked ? t('分支已断开') : t('对话已结束'))
    : approvals.length ? (approvals.every((item) => item.questions?.length) ? t('等待回答') : t('等待审批'))
      : running || backgroundLabel ? t('正在运行') : side.busy && !side.initialSend ? t('正在处理') : null
  const showWelcome = timeline.length === 0 && !historyCursor && approvals.length === 0 && !showProgress && !interrupted && !side.expired && !side.busy && !side.restoring && !openError
  const annotationCount = side.annotations.filter((annotation) => annotation.quote.trim()).length
  const endDisabled = side.busy || sendingQueued || !!sendingMessage || compactionStarting
  const promotionBlock = sidePromotionBlock({ ...side, draft, attachments: attach.attachments })
  const hasUnsentContent = !!draft.trim() || attach.attachments.length > 0 || side.annotations.length > 0 || queued
  const closeDescription = running
    ? hasUnsentContent ? t('当前回复会停止，未发送的内容会被丢弃。') : t('当前回复会停止。')
    : hasUnsentContent ? t('未发送的内容会被丢弃。') : ''
  // 持久分支关闭时由用户决定去留，避免每次侧问都在会话列表留下一条会话。
  const branchRemoval = side.forked && sideThreadId
    ? capabilities.delete ? 'delete' as const : capabilities.archive ? 'archive' as const : null
    : null
  const retentionDescription = !side.forked ? ''
    : branchRemoval === 'delete' ? t('可保留分支，之后在会话列表中继续，也可删除这条分支。')
    : branchRemoval === 'archive' ? t('可保留分支，之后在会话列表中继续，也可归档这条分支。')
    : t('分支历史将保留，可在会话列表中继续。')
  const access = sessionAccessOptions(agent).find((option) => option.mode ===
    (untrusted ? 'default' : resolveAccessMode(agent, accessDefaults, accessMode)))
  const reviewBlocked = offline ? t('请先连接当前 Agent') : untrusted ? t('项目未信任')
    : quotaBlocked ? t('当前额度已用完')
    : running || sending || !!queueLength || !!approvals.length || compacting || side.busy || side.ending
      ? t('请先等待当前操作结束') : null

  const header = (
    <header className="flex h-11 shrink-0 items-center gap-2 px-4 @max-[28rem]:gap-1 @max-[28rem]:px-2">
      <MessagesSquare size={16} strokeWidth={1.75} className="shrink-0 text-qn-muted" aria-hidden />
      <div className="min-w-0 flex-1 leading-4">
        <h2 className="truncate text-ui-md font-medium text-qn-text" data-qn-tip={chatTitle || undefined} data-qn-tip-align="start">
          {chatTitle || (side.forked ? t('分支对话') : t('侧边对话'))}
        </h2>
        <div className="flex min-w-0 items-center gap-1.5 text-ui-xs text-qn-muted">
          <span className="shrink-0">{agentLabel(agent)}</span>
          <span aria-hidden>·</span>
          {temporaryBranch && <span className="shrink-0">{t('临时分支')}</span>}
          {temporaryBranch && status && <span aria-hidden>·</span>}
          <span className={approvals.length && !side.ending && !side.expired ? 'truncate text-qn-warn' : 'truncate'} role="status">
            {status ?? (temporaryBranch ? null : side.forked || pendingBranch ? t('分支对话') : t('临时对话'))}
          </span>
        </div>
      </div>
      <div className="qn-toolbar qn-chat-tools flex shrink-0 items-center gap-0.5 rounded-xl bg-qn-panel p-0.5">
        <ChatFindButton />
        {rpc && sideThreadId && !side.expired && (canFork || capabilities.nativeReview || (capabilities.threadGoals && side.forked)) && (
          <Menu>
            <MenuTrigger asChild><IconButton label={t('对话命令')} tooltipSide="bottom"><MoreHorizontal size={16} /></IconButton></MenuTrigger>
            <MenuContent align="end">
              {canFork && <MenuItem icon={<GitBranch size={15} />} disabled={offline || side.busy || side.ending || side.restoring}
                onSelect={() => void useCodex.getState().forkThread(sideThreadId, sideAgent)}>{t('创建分支对话')}</MenuItem>}
              {capabilities.threadGoals && side.forked && <MenuItem icon={<Target size={15} />} disabled={offline}
                onSelect={() => setThreadAction('goal')}>{t('对话目标')}</MenuItem>}
              {capabilities.nativeReview && <MenuItem icon={<ListChecks size={15} />} disabled={!!reviewBlocked}
                onSelect={() => setThreadAction('review')}>{t('Codex 代码评审')}</MenuItem>}
            </MenuContent>
          </Menu>
        )}
        {side.forked && sideThreadId && (
          <IconButton label={t('在主区打开分支')} tooltip={false} data-qn-tip={promotionBlock ?? t('在主区打开分支')}
            aria-disabled={!!promotionBlock} className="aria-disabled:opacity-40"
            onClick={() => { if (!promotionBlock) void useCodex.getState().promoteSideChat() }}>
            <Maximize2 size={15} />
          </IconButton>
        )}
        <IconButton label={t('收起侧边对话')} tooltipSide="bottom" onClick={closeSideChat}>
          <PanelRightClose size={16} />
        </IconButton>
        <IconButton label={side.forked ? t('关闭分支对话') : t('结束侧边对话')} tooltipSide="bottom" danger disabled={endDisabled} onClick={() => setConfirmEnd(true)}>
          <X size={16} />
        </IconButton>
      </div>
    </header>
  )

  return (
    <aside data-chat-find-scope=""
      ref={panelRef}
      aria-label={t('侧边对话')}
      className={`${visible ? 'flex' : 'hidden'} ${docked ? 'relative' : 'absolute inset-y-0 right-0 shadow-[var(--qn-shadow-dialog)]'} qn-side-chat qn-vt-side-chat z-20 min-h-0 max-w-full shrink-0 flex-col border-l border-qn-border bg-qn-bg [container-type:size]`}
      style={{ width }}
    >
      {max > min && (
        <ResizeHandle
          orientation="vertical"
          direction={-1}
          value={width}
          min={min}
          max={max}
          onChange={setPreferredWidth}
          onReset={() => setPreferredWidth(SIDE_CHAT_DEFAULT_WIDTH)}
          label={t('调整侧边对话宽度（双击复位）')}
          className="absolute inset-y-0 -left-[5px]"
        />
      )}
      <ChatFind chatKey={chatKey ?? ownerKey} visible={visible} items={items} entries={timeline} scrollRef={scrollRef}
        header={header} cursor={historyCursor} loadEarlier={() => loadSideHistory(() => {})} onJump={jumpToEntry}>
      {threadAction && rpc && sideThreadId && !side.expired && (
        <CodexThreadActions key={chatKey ?? undefined} action={threadAction} rpc={rpc} threadId={sideThreadId}
          offline={offline} untrusted={untrusted} reviewBlocked={reviewBlocked} onClose={() => setThreadAction(null)} />
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <SelectionLayer
          layoutKey={JSON.stringify([ownerKey, sideThreadId, width, contentWidthClassName])}
          containerRef={scrollRef}
          className={`qn-scroll min-h-0 min-w-0 flex-1 overflow-y-auto pb-6 pt-2 [scrollbar-gutter:stable_both-edges] ${SIDE_CHAT_CONTENT_PADDING_CLASS}${pinned ? ' [overflow-anchor:none]' : ''}`}
          onScroll={onScroll}
          showSideAction={false}
          onSide={() => undefined}
          onAdd={addSideAnnotation}
        >
          <div ref={contentRef} className={`mx-auto flex min-h-full flex-col ${contentWidthClassName}`}>
            {!side.expired && targetState !== 'ready' && <ChatTargetNote key={sideTargetId} targetId={sideTargetId} onConnect={onConnect} />}
            {targetState === 'ready' && openError && !isMissingPiExecutable(openError) && (
              <ErrorNote key={sessionId} className="mb-3" message={openError} />
            )}
            {showWelcome ? (
              <div className="flex flex-1 items-center justify-center">
                <EmptyState>{annotationCount ? t('引用会随追问发送。') : pendingBranch
                  ? t('侧聊会从最近已结束的轮次创建分支，首轮未结束时改用附带摘录的临时对话。') : t('可以在主对话选中文字，引用到这里。')}</EmptyState>
              </div>
            ) : (
              <div className="space-y-4 pt-4">
                {(firstVisible > 0 || historyCursor) && (
                  <ChatHistoryButton disabled={historyLoading} onClick={() => void showEarlier()}>
                    {historyLoading ? t('正在加载更早消息…') : t('查看更早消息')}
                  </ChatHistoryButton>
                )}
                {historyError && <ErrorNote key={`history:${chatKey}`} message={historyError} variant="compact" />}
                <SubagentRpcContext.Provider key={chatKey || undefined} value={rpc ?? null}>
                  <SubagentAvatarsContext.Provider value={avatars}>
                    <MessageFileContext.Provider value={attachmentContext}>
                      <ChatTranscript entries={visibleFlow} items={items} chat={chat} sideKey={ownerKey} streamingId={streamingId}
                        replyDisabled={targetState !== 'ready' || !opened || !!openError || sending || side.busy || side.expired || side.ending}
                        messageKeyPrefix={`${sideThreadId}:`} groupKeyPrefix={`${sideThreadId}:`} anchoredUsers messageOptions={messageOptions} />
                    </MessageFileContext.Provider>
                  </SubagentAvatarsContext.Provider>
                </SubagentRpcContext.Provider>
                {hasNewer && <ChatHistoryButton onClick={showNewer}>{t('查看较新消息')}</ChatHistoryButton>}
                {!hasNewer && interrupted && !latestStoppedEntryKey(timeline, view?.turns) && <TurnStopped durationMs={null} />}
                {!hasNewer && showProgress && <TurnProgress activity={running ? view.activity : undefined}
                  backgroundLabel={running ? undefined : backgroundLabel} waitDeadline={waitDeadline} />}
                {!hasNewer && chat && chatKey && <ChatApprovals chat={chat}
                  chatKey={chatKey} approvals={approvals} view={view} submissions={approvalSubmissions}
                  respondApproval={respondApproval} respondUserInput={respondUserInput} />}
              </div>
            )}
            {showCurrentError && <TurnErrorNote key={chatKey} error={turnError} retrying={running} retry={view?.retry} />}
          </div>
        </SelectionLayer>
        {!pinned && <ChatJumpToBottom onClick={scrollToBottom} />}
      </div>
      </ChatFind>
      <div className="shrink-0">
        {backgroundTasks && (
          <BackgroundTasksPanel state={backgroundTasks} compact contentWidthClassName={contentWidthClassName} />
        )}
        <div className="qn-scroll max-h-[25cqh] space-y-2 overflow-y-auto pb-1 empty:hidden">
          <SendQueue key={chatKey || undefined} targetId={sideTargetId} agent={agent} threadId={sideThreadId} running={running}
            resumeDisabled={side.expired || side.ending} editingId={editing?.id} onEdit={queueEdit.begin} compact
            onSteer={scrollToBottom} contentWidthClassName={contentWidthClassName} />
          {side.expired && !side.restoring && (
            <div className={SIDE_CHAT_CONTENT_PADDING_CLASS}>
              <div className={`mx-auto pb-2 ${contentWidthClassName}`}>
                <button type="button" className="qn-button-subtle text-ui-md" disabled={side.busy || sendingQueued}
                  onClick={() => void useCodex.getState().restartSideChat()}>
                  {side.forked ? t('重新打开分支') : t('重新开始侧聊')}
                </button>
              </div>
            </div>
          )}
        </div>
        {commandMessage && !activeCommand && <div role="status" className={`${SIDE_CHAT_CONTENT_PADDING_CLASS} py-1 text-ui text-qn-muted`}>{commandMessage}</div>}
        <Composer
          key={ownerKey}
          queuedEdit={queueEdit.actions}
          piExtensionUi={view?.piExtensionUi}
          promptSuggestion={editing ? undefined : availablePromptSuggestion(view, !!opened && !!side.forked && !side.expired && !side.ending,
            (queueLength ?? 0) > 0, approvals.length > 0)}
          suggestionBoundaryRef={scrollRef}
          contentWidthClassName={contentWidthClassName}
          compact
          sideScope={{ key: ownerKey, targetId: sideTargetId, cwd: side.cwd, threadId: sideThreadId, draftAccess: accessMode }}
          autoFocus
          annotationCount={editing ? 0 : annotationCount}
          context={!editing && side.annotations.length > 0 && (
            <ul aria-label={t('引用上下文')} className="qn-scroll max-h-[min(8rem,22cqh)] space-y-1.5 overflow-y-auto px-3 pt-3">
              {side.annotations.map((annotation) => (
                <SideQuote
                  key={annotation.id}
                  annotation={annotation}
                  disabled={side.busy}
                  onEdit={(quote) => editSideAnnotation(annotation.id, quote)}
                  onRemove={() => removeSideAnnotation(annotation.id)}
                />
              ))}
            </ul>
          )}
          toolsDisabled={capabilities.ephemeralNoTools && !!sideThreadId && !side.forked}
          onSend={submit}
          continueAction={editing ? undefined : continueAction}
          onInterrupt={interruptSide}
          running={running}
          compacting={compacting}
          compactionStarting={compactionStarting}
          steerBlocked={running && turnSteerBlock(agent, view) !== null}
          sending={sendPending}
          disabled={!editing && (side.expired || side.busy)}
          error={editing ? editing.error : sideError ?? null}
          onClearError={editing ? queueEdit.clearError : clearSideError}
          value={editing?.value ?? draft}
          onChange={editing ? queueEdit.change : setDraft}
          agent={agent}
          shortcuts={editing ? undefined : { entries: shortcuts, sendBlocked: offline, queued }}
          attach={editing ? queueEdit.attach : attach}
          slash={editing ? undefined : {
            items: slashItems, loading: skillList?.loading, skills, knownSkills,
            onSkillsChange: setSkills, onCommand: runCommand, onOpen: refreshCommands,
          }}
          leading={<AgentPicker targetId={sideTargetId} agent={agent} locked />}
          model={<ModelPicker targetId={sideTargetId} agent={agent} threadId={sideThreadId}
            open={activeCommand === 'model'} onOpenChange={(open) => open ? showCommand('model') : closeCommand()}
            draftSelection={draftModel && { prefs: draftModel, onChange: (prefs) =>
              updateSideDraft(ownerKey, side.draftId, (current) => current.busy ? {} : { draftModel: prefs }) }} />}
          trailing={<ChatContextUsage commands={commands} currentAgent={agent} currentThreadId={sideThreadId} compacting={compacting} view={view} />}
        />
      </div>
      <ChatCommandDialogs commands={commands} currentTargetId={sideTargetId} currentAgent={agent} access={access} />
      {confirmEnd && (
        <Modal title={side.forked ? t('关闭分支对话？') : t('结束侧边对话？')} onClose={() => setConfirmEnd(false)}
          description={[closeDescription, retentionDescription].filter(Boolean).join(' ') ||
            (pendingBranch ? undefined : t('结束后将清除这次临时对话。'))}
          width="max-w-md"
          bodyClassName="hidden" children={null}
          footer={(
            <div className="flex justify-end gap-2">
              <button type="button" className="qn-button-subtle" onClick={() => setConfirmEnd(false)}>{t('取消')}</button>
              {branchRemoval && (
                <button type="button" className="qn-button-subtle text-qn-danger" disabled={endDisabled}
                  onClick={() => {
                    setConfirmEnd(false)
                    void endSideChat(true, 'remove')
                  }}>{branchRemoval === 'delete' ? t('删除分支') : t('归档分支')}</button>
              )}
              <button type="button" className={branchRemoval ? 'qn-button' : 'qn-button bg-qn-danger hover:bg-qn-danger'} disabled={endDisabled}
                onClick={() => {
                  setConfirmEnd(false)
                  void endSideChat(true)
                }}>{branchRemoval ? t('保留分支') : side.forked ? t('关闭分支对话') : t('结束对话')}</button>
            </div>
          )} />
      )}
    </aside>
  )
}

function SideQuote({ annotation, disabled, onEdit, onRemove }: {
  annotation: Annotation
  disabled: boolean
  onEdit: (quote: string) => void
  onRemove: () => void
}) {
  const excerpt = annotationExcerpt(annotation) || t('空引用')
  return (
    <li className="relative rounded-lg bg-qn-panel">
      <details className="qn-details group">
        <summary className="group/disclosure flex list-none items-center gap-2 rounded-lg py-2 pl-2.5 pr-9 text-ui-sm text-qn-muted focus-visible:outline-2 focus-visible:outline-qn-outline-hover [&::-webkit-details-marker]:hidden">
          <Quote size={13} className="shrink-0" aria-hidden />
          <span className="shrink-0 font-medium text-qn-text">{t('引用')}</span>
          <span className="flex-1 truncate">{excerpt}</span>
          <ChevronDown size={13} className="ml-auto shrink-0 group-open:rotate-180 group-hover/disclosure:text-qn-text" aria-hidden />
        </summary>
        <div className="border-t border-qn-border p-2">
          <textarea
            aria-label={t('编辑引用文字')}
            className="qn-input qn-scroll block max-h-24 min-h-10 resize-none bg-qn-panel [field-sizing:content]"
            value={annotation.quote}
            disabled={disabled}
            onChange={(event) => onEdit(event.target.value)}
          />
          {annotation.comment && <p className="mt-1.5 whitespace-pre-wrap text-ui text-qn-muted [overflow-wrap:anywhere]">{annotation.comment}</p>}
        </div>
      </details>
      <IconButton label={t('移除引用 {excerpt}', { excerpt })} size="sm" tooltip={false} className="absolute top-1 right-1" disabled={disabled} onClick={onRemove}>
        <X size={13} />
      </IconButton>
    </li>
  )
}
