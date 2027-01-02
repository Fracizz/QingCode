import { ReplyTranslationScope } from './ReplyTranslationScope'
import { SlowSendNotice, useSlowSend } from './SlowSendNotice'
import { useQuestionPanel } from './QuestionPanel'
import { dismissQuestions, useAttention, useDismissedQuestions } from '../store/threadAttention'
import { ChatFind } from './ChatFind'
import { ChatFindButton } from './ChatFindButton'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import { GitBranch, Maximize2, MoreHorizontal, PanelRightClose, Plus, Target, X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { ItemView } from '@qn/codex-client'
import { AGENT_CAPABILITIES, availablePromptSuggestion, subagentProgressLabel, canSendAfterInterruption, collectSubagents, currentTurnError, currentTurnErrorEntryKey, interruptedContinueUserId, interruptedResend, isMissingPiExecutable, latestStoppedEntryKey, messageRevisionModes, messageRevisionNote, quietRetryAvailable, quietTurnDeadline, resolveAccessMode, runningCommand, sessionAccessOptions, t, turnStartMs, turnSteerBlock } from '@qn/codex-client'
import { branchAccessSelection, getAccessSelection } from '../features/access/accessModel'
import { useComposerShortcuts } from '../features/composer/shortcuts'
import { useSetting } from '../features/settings/settingsStore'
import { ChatSchedule, type ScheduleSendAction } from '../features/schedule/ChatSchedule'
import { isSamePath, toWorkspaceRoot } from '../features/explorer/treeModel'
import { agentLabel, DEFAULT_AGENT, sessionKey } from '../lib/agents'
import { stripAttachmentPlaceholders } from '../lib/attachments'
import { useTurnStall } from '../lib/useTurnStall'
import { CHAT_CONTENT_WIDTH_CLASS, SIDE_CHAT_CONTENT_PADDING_CLASS, SIDE_CHAT_DEFAULT_WIDTH, sideChatLayout } from '../lib/layout'
import { threadKey, type ThreadSummary } from '../lib/threads'
import { needsTurnProgress, showsRunningCommand } from '../lib/turnGroups'
import { currentChatKey, currentSideApprovals, currentSideChat, currentSideKey, currentThreads, pendingSendKey, sideChatStatus, sideKeysOf, threadListFor, useCodex } from '../store/codex'
import { chatTitle as savedChatTitle, sideChatQuestionTitle } from '../store/chatTitle'
import { sidePromotionBlock, type CodexState, type SideChatState } from '../store/codexState'
import { supportsTemporarySideFork, usesPersistentSideFork } from '../store/codexSideChats'
import { prefsFor, useModels } from '../store/models'
import { useProjects } from '../store/projects'
import { useCwdUntrusted } from '../store/projectTrust'
import { skillsKey, useSkills } from '../store/skills'
import { useTargets } from '../store/targets'
import { useThreadPrefs } from '../store/threadPrefs'
import { useUi } from '../store/ui'
import { AgentPicker } from './AgentPicker'
import { BackgroundTaskList, useBackgroundTasks } from './BackgroundTaskList'
import { ChatCommandDialogs, ChatContextUsage, useChatCommands } from './ChatCommands'
import { ChatApprovals, ChatTranscript } from './ChatTranscript'
import { ChatTargetNote } from './ChatTargetNote'
import { CodexThreadActions } from './CodexThreadActions'
import { Composer } from './Composer'
import { TurnProgress, TurnStopped } from './MessageItem'
import { TurnStartContext } from './TurnElapsed'
import { ModelPicker } from './ModelPicker'
import { Menu, MenuContent, MenuItem, MenuTrigger } from './primitives'
import { ResizeHandle } from './ResizeHandle'
import { ChatHistoryWindow, ChatReadingArea } from './ChatReadingArea'
import { SendQueue } from './SendQueue'
import { ChatInputArea, ChatSideHeader } from './ChatLayout'
import { ChatServiceButton } from './LocalServiceButton'
import { SubagentAvatarsProvider, SubagentRpcContext } from './SubagentDetails'
import { TurnErrorNote } from './TurnErrorNote'
import { SideChatTabs, type SideChatCloseTarget, type SideChatTab } from './SideChatTabs'
import { DraftQuotes } from './DraftQuotes'
import { useReply } from './ReplyDraft'
import { EmptyState, ErrorNote, IconButton, Modal } from './ui'
import { useChatDraft } from './useChatDraft'
import { useChatHistory, useChatTimeline, useVisibleChatState } from './useChatHistory'
import { MessageFileContext } from './useMessageFileContext'
import { useQueuedMessageEdit } from './useQueuedMessageEdit'

const noItems: ItemView[] = []

function endDisabled(state: CodexState, side: SideChatState) {
  if (side.busy || side.ending) return true
  if (!side.threadId) return false
  const key = pendingSendKey({ ...side, threadId: side.threadId })
  return !!state.pendingSends[key]?.[0]?.sending || state.sendingMessage?.key === key || !!state.compacting[key]
}

export function SideChat({ visible = true, onConnect }: { visible?: boolean; onConnect?: (id: string) => void }) {
  // 同一主聊可以有多个侧聊，这里始终是当前选中的那个。
  const ownerKey = useCodex(currentSideKey)
  const side = useCodex(currentSideChat)
  const sideOpen = side?.open
  const sideTargetId = side?.targetId
  const targetState = useTargets((s) => sideTargetId ? s.states[sideTargetId]?.state : undefined)
  const targets = useTargets((s) => s.targets)
  const shortcuts = useComposerShortcuts((s) => s.shortcuts)
  const sideCwd = side?.cwd ?? ''
  const sideAgent = side?.agent
  const sideThreadId = side?.threadId ?? null
  const attachmentContext = useMemo(() => sideTargetId ? { targetId: sideTargetId, cwd: sideCwd, agent: sideAgent, threadId: sideThreadId ?? undefined } : undefined,
    [sideTargetId, sideCwd, sideAgent, sideThreadId])
  const scheduleProject = useProjects((state) => state.projects.find((project) => project.targetId === sideTargetId &&
    project.trusted && !!sideCwd && isSamePath(toWorkspaceRoot(project.path), toWorkspaceRoot(sideCwd))))
  const sideError = side?.error
  const cannotEnd = useCodex((s) => !!side && endDisabled(s, side))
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
  const [confirmEnd, setConfirmEnd] = useState<SideChatCloseTarget>()
  const [goalOpen, setGoalOpen] = useState(false)
  const { docked, min, max, width } = sideChatLayout(preferredWidth, availableWidth)
  const contentWidthClassName = useUi((state) => CHAT_CONTENT_WIDTH_CLASS[state.chatWidth])

  // 只订阅侧聊所在会话里用到的字段，其他会话和无关字段的流式增量不触发重渲染。
  const sessionId = sideOpen && sideTargetId && sideAgent ? sessionKey(sideTargetId, sideAgent) : null
  const { opened, threadRecovery, openError, rpc, directory, approvalSubmissions, temporaryForkAvailable } = useCodex(useShallow((s) => {
    const session = sessionId ? s.sessions[sessionId] : undefined
    return { opened: session?.opened, threadRecovery: session?.openedConfig?.threadRecovery, openError: session?.openError, rpc: session?.rpc, directory: session?.openedConfig?.directory,
      approvalSubmissions: session?.approvalSubmissions, temporaryForkAvailable: !!sideAgent && supportsTemporarySideFork(sideAgent, session) }
  }))
  const chat = useMemo(() => sideTargetId && sideAgent && sideThreadId
    ? { targetId: sideTargetId, agent: sideAgent, threadId: sideThreadId } : null, [sideTargetId, sideAgent, sideThreadId])
  const chatKey = chat && pendingSendKey(chat)
  const view = useVisibleChatState(chatKey, visible, (s) => sessionId && sideThreadId ? s.sessions[sessionId]?.state.threads[sideThreadId] : undefined)
  const backgroundTasks = useBackgroundTasks(sideOpen && !side?.expired ? chat : null, view)
  const subagentLabel = useVisibleChatState(chatKey, visible, (s) =>
    side?.expired ? undefined : subagentProgressLabel(sessionId ? s.sessions[sessionId]?.state.threads : undefined, sideThreadId))
  const skillKey = sideTargetId && sideAgent ? skillsKey(sideTargetId, sideAgent, sideCwd || null, directory) : null
  const skillList = useSkills((s) => skillKey ? s.lists[skillKey] : undefined)
  const [scheduleAction, setScheduleAction] = useState<ScheduleSendAction>()
  const composerInput = useRef<HTMLTextAreaElement>(null)
  const composerSubmit = useRef<(() => void) | null>(null)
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
  // 序列化后订阅，流式输出不改变标题和状态时不重渲染。
  const savedTabs = useCodex((state) => {
    const keys = sideOpen ? sideKeysOf(state, currentChatKey(state)) : []
    return keys.length < 2 ? '[]' : JSON.stringify(keys.map((key): SideChatTab => {
      const item = state.sideChats[key]!
      return {
        key, status: sideChatStatus(state, item), closeDisabled: endDisabled(state, item),
        title: (item.threadId && savedChatTitle(state, { ...item, threadId: item.threadId })) ||
          sideChatQuestionTitle(item.firstMessage || item.initialSend?.text || item.draft) || null,
      }
    }))
  })
  const tabs = useMemo(() => JSON.parse(savedTabs) as SideChatTab[], [savedTabs])
  const subagents = useMemo(() => collectSubagents(items, sideThreadId ?? undefined), [items, sideThreadId])
  const approvals = useCodex(currentSideApprovals)
  const running = !side?.expired && view?.status === 'running'
  const timeline = useChatTimeline(items, view?.turns, running, true)
  const historyCursor = side?.expired ? undefined : view?.historyCursor
  const loadEarlierHistory = useCodex((state) => state.loadEarlierHistory)
  const loadSideHistory = useCallback((beforeApply: () => void) => loadEarlierHistory(beforeApply, ownerKey), [loadEarlierHistory, ownerKey])
  const history = useChatHistory({
    flow: timeline, chatKey: chatKey ?? ownerKey, active: !!sideOpen, visible, hasEarlier: !!historyCursor, loadEarlierHistory: loadSideHistory,
  })
  const { scrollRef, visibleFlow, jumpToEntry, scrollToBottom } = history
  const interrupted = !side?.expired && !running && view?.activity === 'interrupted'
  const turnError = currentTurnError(view)
  const agent = sideAgent ?? DEFAULT_AGENT
  const errorEntryKey = currentTurnErrorEntryKey(view)
  const showCurrentError = (turnError || (running && view.retry)) && (!errorEntryKey || !timeline.some((entry) => entry.key === errorEntryKey))
  const waitDeadline = quietTurnDeadline(agent, view, visible && !!sideOpen && !side?.expired && targetState === 'ready' && !!opened && !openError)
  const stalled = useTurnStall(view, visible && !!sideOpen && !side?.expired && targetState === 'ready' && !!opened && !openError)
  const showProgress = approvals.length === 0 && !openError && !(running && showCurrentError)
    && (running ? stalled !== null || waitDeadline !== undefined || needsTurnProgress(view, visibleFlow)
      : subagentLabel)
  const capabilities = AGENT_CAPABILITIES[agent]
  const untrusted = useCwdUntrusted(sideTargetId ?? null, sideCwd)
  const compactionStarting = useCodex((s) => !!chatKey && !!s.compacting[chatKey])
  const compactionQueued = useCodex((s) => !!chatKey && !!s.pendingSends[chatKey]?.some((item) => item.compact))
  const activeTurn = running ? view.turns?.find((turn) => turn.id === view.activeTurnId) : undefined
  const activeItems = activeTurn?.itemIds
  const command = useMemo(() => runningCommand(items, activeItems), [items, activeItems])
  const turnStart = visible && sideOpen ? turnStartMs(activeTurn) : undefined
  const compacting = compactionStarting || items.some((item) => item.kind === 'other' && item.type === 'contextCompaction' &&
    item.status === 'inProgress' && activeItems?.includes(item.id))
  const offline = targetState !== 'ready' || !opened || !!openError || !!side?.expired
  const sendPending = sending || !!side?.busy
  const queued = (queueLength ?? 0) > 0
  const removePendingSend = useCodex((s) => s.removePendingSend)
  const questionQueue = useCodex((s) => chatKey ? s.pendingSends[chatKey] : undefined)
  const reported = useAttention((snapshot) => chat ? snapshot[chat.targetId]
    ?.find((entry) => entry.agent === chat.agent && entry.threadId === chat.threadId)?.questions ?? 0 : 0)
  const dismissed = useDismissedQuestions(chat)
  const questions = useQuestionPanel({
    dismissed, dismiss: async (ids) => { if (chat) await dismissQuestions(chat, ids) },
    scope: chatKey ?? '', width: contentWidthClassName, items, approvals, queue: questionQueue, reported,
    asyncEnabled: !!chat && AGENT_CAPABILITIES[chat.agent].asyncQuestions,
    submitting: (id) => !!approvalSubmissions?.has(id),
    respond: (id, answers) => chat && respondUserInput(chat, id, answers),
    jump: jumpToEntry, latest: scrollToBottom,
    cursor: visible && sideOpen ? historyCursor : null, loadEarlier: loadSideHistory,
    offline: !visible || !view || offline || !!side?.ending || !!side?.restoring, sending: sendPending,
    reply: (text, replaced) => {
      if (!chat) return
      for (const id of replaced) removePendingSend(chat, Number(id))
      void send(text, { ...chat, sideKey: ownerKey, mode: 'steer' })
    },
    withdraw: (id) => chat && removePendingSend(chat, Number(id)),
  })
  const continueUserId = useMemo(() => interruptedContinueUserId(view), [view])
  const canContinue = canSendAfterInterruption(view, queueHead)
  const resendAgent = chat?.agent
  const resend = useMemo(() => resendAgent && interruptedResend(resendAgent, view), [resendAgent, view])
  const continueAction = useMemo(() => interrupted && chat ? {
    disabled: offline || sendPending || !!side?.ending || !canContinue || compacting || approvals.length > 0,
    onClick: () => void questions.guard(() => {
      scrollToBottom()
      return resend ? send(resend.text, { ...chat, sideKey: ownerKey, input: resend.input })
        : send(t('继续'), { ...chat, sideKey: ownerKey, continuation: true })
    }),
  } : undefined, [interrupted, chat, offline, sendPending, side?.ending, canContinue, compacting, approvals.length, scrollToBottom, send, ownerKey, questions.guard, resend])
  const revisions = useMemo(() => messageRevisionModes(view, capabilities, !side?.forked), [view, capabilities, side?.forked])
  const draftModel = useModels((state) => sideOpen && side && !sideThreadId
    ? side.draftModel ?? prefsFor(state, side.targetId, side.agent, side.parentThreadId) : undefined)
  const { draft, skills, knownSkills, setDraft, setSkills, submit, attach } = useChatDraft({
    draftKey: ownerKey, currentTargetId: sideOpen ? sideTargetId ?? null : null,
    currentThreadId: sideThreadId, currentAgent: agent, currentCwd: side?.cwd ?? null, skillList, targets, sending: sendPending,
    sideDraft: side && { id: side.draftId, model: draftModel, follow: scrollToBottom },
  })
  const queueEdit = useQueuedMessageEdit(sideOpen ? chatKey : null, targets, attach.imageSupport, skillList?.items)
  const editing = queueEdit.active
  const reply = useReply(addSideAnnotation, composerInput, !editing && !side?.expired && !side?.ending)
  const { allowed: imagesAllowed, reason: imagesReason } = attach.imageSupport
  const imageSupport = useMemo(() => ({ allowed: imagesAllowed, reason: imagesReason }), [imagesAllowed, imagesReason])
  const { waitingId, stopWaiting } = useSlowSend(chatKey, items)
  const messageOptions = useCallback<NonNullable<ComponentProps<typeof ChatTranscript>['messageOptions']>>((item) => {
    const mode = interrupted && item.id === continueUserId && !side?.ending && !side?.restoring ? revisions.get(item.id) : undefined
    return {
      stopWaiting: item.id === waitingId ? stopWaiting : undefined,
      availableSkills: skillList?.items,
      continueAction: item.id === continueUserId ? continueAction : undefined,
      onEdit: mode && chat ? (_text, input) => sendRevision(chat, item.id, input, { mode, sideKey: ownerKey }) : undefined,
      imageSupport: mode ? imageSupport : undefined,
      editNote: mode ? messageRevisionNote(mode) : undefined,
      revisionScope: chatKey ?? undefined,
    }
  }, [waitingId, stopWaiting, interrupted, continueUserId, continueAction, side?.ending, side?.restoring, revisions, skillList?.items, chat, chatKey, sendRevision, ownerKey, imageSupport])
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
    setConfirmEnd(undefined)
    setGoalOpen(false)
  }, [ownerKey, sideOpen, sideThreadId])

  if (!sideOpen || !sideTargetId || !sideAgent) return null

  const canFork = side.forked && capabilities.fork
  const pendingBranch = !sideThreadId && usesPersistentSideFork(agent)
  const temporaryBranch = !side.forked && !pendingBranch && (side.inheritedContext ?? temporaryForkAvailable)
  const status = side.ending ? t('正在结束') : side.restoring ? t('正在打开分支')
    : side.expired ? (side.forked ? t('分支已断开') : t('对话已结束'))
    : approvals.length ? (approvals.every((item) => item.questions?.length) ? t('等待回答') : t('等待审批'))
      : running || subagentLabel || backgroundTasks?.tasks.length ? t('正在运行') : side.busy && !side.initialSend ? t('正在处理') : null
  const showWelcome = timeline.length === 0 && !historyCursor && approvals.length === 0 && !showProgress && !backgroundTasks && !interrupted && !side.expired && !side.busy && !side.restoring && !openError
  const annotationCount = side.annotations.filter((annotation) => annotation.quote.trim()).length
  const promotionBlock = sidePromotionBlock({ ...side, draft, attachments: attach.attachments })
  const access = sessionAccessOptions(agent).find((option) => option.mode ===
    (untrusted ? 'default' : resolveAccessMode(agent, accessDefaults, accessMode)))

  const header = (
    <ChatSideHeader title={chatTitle || (side.forked ? t('分支对话') : t('侧边对话'))} subtitle={<>
          <span className="shrink-0">{agentLabel(agent)}</span>
          <span aria-hidden>·</span>
          {temporaryBranch && <span className="shrink-0">{t('临时分支')}</span>}
          {temporaryBranch && status && <span aria-hidden>·</span>}
          <span className={approvals.length && !side.ending && !side.expired ? 'truncate text-qn-warn' : 'truncate'} role="status">
            {status ?? (temporaryBranch ? null : side.forked || pendingBranch ? t('分支对话') : t('临时对话'))}
          </span>
      </>} tools={<>
        {visible && !side.expired && <ChatServiceButton items={items} source={{ targetId: side.targetId, cwd: sideCwd }} size="icon" />}
        <ChatFindButton />
        {rpc && sideThreadId && !side.expired && (canFork || (capabilities.threadGoals && side.forked)) && (
          <Menu>
            <MenuTrigger asChild><IconButton label={t('对话命令')} tooltipSide="bottom"><MoreHorizontal size={16} /></IconButton></MenuTrigger>
            <MenuContent align="end">
              {canFork && <MenuItem icon={<GitBranch size={14} />} disabled={offline || side.busy || side.ending || side.restoring}
                onSelect={() => void useCodex.getState().forkThread(sideThreadId, sideAgent)}>{t('创建分支对话')}</MenuItem>}
              {capabilities.threadGoals && side.forked && <MenuItem icon={<Target size={14} />} disabled={offline}
                onSelect={() => setGoalOpen(true)}>{t('对话目标')}</MenuItem>}
            </MenuContent>
          </Menu>
        )}
        {side.forked && sideThreadId && (
          <IconButton label={t('在主区打开分支')} tooltip={false} data-qn-tip={promotionBlock ?? t('在主区打开分支')}
            aria-disabled={!!promotionBlock} className="aria-disabled:opacity-40"
            onClick={() => { if (!promotionBlock) void useCodex.getState().promoteSideChat() }}>
            <Maximize2 size={16} />
          </IconButton>
        )}
        <IconButton label={t('新建侧边对话')} tooltipSide="bottom" onClick={() => useCodex.getState().addSideChat()}>
          <Plus size={16} />
        </IconButton>
        <IconButton label={t('收起侧边对话')} tooltipSide="bottom" onClick={closeSideChat}>
          <PanelRightClose size={16} />
        </IconButton>
        {!tabs.length && <IconButton label={side.forked ? t('关闭分支对话') : t('结束侧边对话')} tooltipSide="bottom"
          danger disabled={cannotEnd} onClick={() => setConfirmEnd({ key: ownerKey })}>
          <X size={16} />
        </IconButton>}
      </>} />
  )

  return (
    <ReplyTranslationScope view={view}>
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
      <SideChatTabs tabs={tabs} activeKey={ownerKey} onClose={setConfirmEnd} onSelect={(key) => useCodex.getState().selectSideChat(key)} />
      {goalOpen && rpc && sideThreadId && !side.expired && (
        <CodexThreadActions key={chatKey ?? undefined} rpc={rpc} threadId={sideThreadId}
          offline={offline} untrusted={untrusted} onClose={() => setGoalOpen(false)} />
      )}
      <ChatReadingArea history={history} contentWidthClassName={contentWidthClassName}
        layoutKey={JSON.stringify([ownerKey, sideThreadId, width, contentWidthClassName])} onAdd={(quote, comment) => {
          addSideAnnotation(quote, comment)
          composerInput.current?.focus()
        }}
        onSend={editing || side.expired || side.ending ? undefined : () => composerSubmit.current?.()}>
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
          <ChatHistoryWindow history={history} latest={<>
            {interrupted && !latestStoppedEntryKey(timeline, view?.turns) && <TurnStopped durationMs={null} />}
            {showProgress && <TurnProgress activity={running ? view.activity : undefined}
              onRetry={threadRecovery && waitDeadline && side.forked && chat && activeTurn && !sendPending && !side.ending && !side.expired && quietRetryAvailable(view)
                ? mode => void useCodex.getState().retryQuietTurn(chat, activeTurn.id, mode, ownerKey) : undefined}
              subagentLabel={running ? undefined : subagentLabel} waitDeadline={waitDeadline} stalled={stalled}
              command={showsRunningCommand(visibleFlow) ? undefined : command} since={turnStart} />}
            {backgroundTasks && <BackgroundTaskList key={backgroundTasks.scope} state={backgroundTasks} visible={visible} />}
            {chat && chatKey && <MessageFileContext.Provider value={attachmentContext}><ChatApprovals chat={chat}
              chatKey={chatKey} approvals={approvals} view={view} submissions={approvalSubmissions}
              respondApproval={respondApproval} questionRecord={questions.request} /></MessageFileContext.Provider>}
          </>}>
            <SubagentRpcContext.Provider key={chatKey || undefined} value={rpc ?? null}>
              <SubagentAvatarsProvider entries={subagents}>
                <MessageFileContext.Provider value={attachmentContext}>
                  <TurnStartContext.Provider value={turnStart}>
                    <ChatTranscript entries={visibleFlow} questionRecord={questions.record}
                      messageKeyPrefix={`${sideThreadId}:`} groupKeyPrefix={`${sideThreadId}:`} anchoredUsers onReply={reply} messageOptions={messageOptions}
                      attentionErrorKey={errorEntryKey} continueAction={editing ? undefined : continueAction} />
                  </TurnStartContext.Provider>
                </MessageFileContext.Provider>
              </SubagentAvatarsProvider>
            </SubagentRpcContext.Provider>
          </ChatHistoryWindow>
        )}
        {showCurrentError && <TurnErrorNote key={chatKey} error={turnError} continueAction={editing ? undefined : continueAction} retrying={running} retry={view?.retry} />}
      </ChatReadingArea>
      </ChatFind>
      {stopWaiting && !waitingId && <div className="flex justify-end"><SlowSendNotice stop={stopWaiting} /></div>}
      <ChatInputArea questions={questions.panel} composer={<Composer
          key={ownerKey}
          queuedEdit={queueEdit.actions}
          onScheduleSend={scheduleAction?.open}
          piExtensionUi={view?.piExtensionUi}
          promptSuggestion={editing ? undefined : availablePromptSuggestion(view, !!opened && !!side.forked && !side.expired && !side.ending,
            (queueLength ?? 0) > 0, approvals.length > 0)}
          suggestionBoundaryRef={scrollRef}
          contentWidthClassName={contentWidthClassName}
          compact
          sideScope={{ key: ownerKey, targetId: sideTargetId, cwd: side.cwd, threadId: sideThreadId, draftAccess: accessMode }}
          autoFocus
          inputRef={composerInput}
          submitRef={composerSubmit}
          annotationCount={editing ? 0 : annotationCount}
          context={!editing && <DraftQuotes annotations={side.annotations} disabled={side.busy} onEdit={editSideAnnotation} onRemove={removeSideAnnotation} />}
          toolsDisabled={capabilities.ephemeralNoTools && !!sideThreadId && !side.forked}
          onSend={(text, mode) => questions.guard(() => submit(text, mode), running && mode === 'queue')}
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
          value={editing?.text ?? draft}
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
          trailing={<ChatContextUsage commands={commands} currentAgent={agent} currentThreadId={sideThreadId} compacting={compacting} view={view}
            rpc={opened ? rpc : undefined} />}
        />}>
        {visible && side.forked && !side.expired && sideThreadId && targetState === 'ready' &&
          <ChatSchedule key={`schedule:${chatKey}`} targetId={sideTargetId} agent={agent} threadId={sideThreadId} title={chatTitle}
            onActionChange={setScheduleAction}
            project={scheduleProject ? { ...scheduleProject, targetName: targets.find(({ id }) => id === sideTargetId)?.name ?? '' } : undefined}
            draft={editing ? undefined : stripAttachmentPlaceholders(draft, attach.attachments)} skills={skills} access={resolveAccessMode(agent, accessDefaults, accessMode)}
            compact contentWidthClassName={contentWidthClassName} />}
          <SendQueue items={items} key={chatKey || undefined} targetId={sideTargetId} agent={agent} threadId={sideThreadId} running={running}
            resumeDisabled={side.expired || side.ending} editingId={editing?.id} onEdit={queueEdit.begin} compact
            onSteer={scrollToBottom} contentWidthClassName={contentWidthClassName} />
          {side.expired && !side.restoring && (
            <div className={SIDE_CHAT_CONTENT_PADDING_CLASS}>
              <div className={`mx-auto pb-2 ${contentWidthClassName}`}>
                <button type="button" className="qn-button-subtle" disabled={side.busy || sendingQueued}
                  onClick={() => void useCodex.getState().restartSideChat()}>
                  {side.forked ? t('重新打开分支') : t('重新开始侧聊')}
                </button>
              </div>
            </div>
          )}
        {commandMessage && !activeCommand && <div role="status" className={`${SIDE_CHAT_CONTENT_PADDING_CLASS} py-1 text-ui text-qn-muted`}>{commandMessage}</div>}
      </ChatInputArea>
      <ChatCommandDialogs commands={commands} currentTargetId={sideTargetId} currentAgent={agent} access={access} />
      {confirmEnd && <EndSideChatDialog target={confirmEnd} onClose={() => setConfirmEnd(undefined)} />}
    </aside>
    </ReplyTranslationScope>
  )
}

/** 关闭后台标签时不切换侧聊，确认文案、排队状态和实际操作都取自同一个目标。 */
function EndSideChatDialog({ target, onClose }: { target: SideChatCloseTarget; onClose: () => void }) {
  const side = useCodex((s) => s.sideChats[target.key])
  const disabled = useCodex((s) => !side || endDisabled(s, side))
  const running = useCodex((s) => !!side?.threadId && !side.expired &&
    s.sessions[sessionKey(side.targetId, side.agent)]?.state.threads[side.threadId]?.status === 'running')
  const queued = useCodex((s) => !!side?.threadId && !!s.pendingSends[pendingSendKey({ ...side, threadId: side.threadId })]?.length)
  if (!side) return null
  const capabilities = AGENT_CAPABILITIES[side.agent]
  const pendingBranch = !side.threadId && usesPersistentSideFork(side.agent)
  const hasUnsentContent = !!side.draft.trim() || !!side.attachments?.length || side.annotations.length > 0 || queued
  const closeDescription = running
    ? hasUnsentContent ? t('当前回复会停止，未发送的内容会被丢弃。') : t('当前回复会停止。')
    : hasUnsentContent ? t('未发送的内容会被丢弃。') : ''
  // 持久分支关闭时由用户决定去留，避免每次侧问都在会话列表留下一条会话。
  const branchRemoval = side.forked && side.threadId
    ? capabilities.delete ? 'delete' as const : capabilities.archive ? 'archive' as const : null
    : null
  const retentionDescription = !side.forked ? ''
    : branchRemoval === 'delete' ? t('可保留分支，之后在对话列表中继续，也可删除这条分支。')
    : branchRemoval === 'archive' ? t('可保留分支，之后在对话列表中继续，也可归档这条分支。')
    : t('分支历史将保留，可在对话列表中继续。')
  const description = [closeDescription, retentionDescription].filter(Boolean).join(' ') ||
    (pendingBranch ? undefined : t('结束后将清除这次临时对话。'))
  const end = (branch: 'keep' | 'remove') => {
    onClose()
    void useCodex.getState().endSideChat(true, branch, target.key)
  }
  return (
    <Modal title={side.forked ? t('关闭分支对话？') : t('结束侧边对话？')} onClose={onClose}
      description={<>{target.name && <span className="block truncate">{target.name}</span>}{description}</>}
      width="max-w-md" bodyClassName="hidden" children={null}
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" className="qn-button-subtle" onClick={onClose}>{t('取消')}</button>
          {branchRemoval && (
            <button type="button" className="qn-button-subtle text-qn-danger" disabled={disabled}
              onClick={() => end('remove')}>{branchRemoval === 'delete' ? t('删除分支') : t('归档分支')}</button>
          )}
          <button type="button" className={branchRemoval ? 'qn-button' : 'qn-button qn-button-danger'} disabled={disabled}
            onClick={() => end('keep')}>{branchRemoval ? t('保留分支') : side.forked ? t('关闭分支对话') : t('结束对话')}</button>
        </div>
      )} />
  )
}
