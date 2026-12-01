import { memo, useMemo, useRef, useState } from 'react'
import { ArrowDown, Folder, ImagePlus, Monitor, Server } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { CodexRpcLike, ItemView, ThreadView } from '@qn/codex-client'
import { AGENT_CAPABILITIES, availablePromptSuggestion, branchPoint, collectSubagents, DRAFT_THREAD_ID,
  interruptedTurnUserId, latestStoppedEntryKey, sessionAccessOptions, t, translateMessage,
  canReviseMessage, changedStreamingReply, turnOpeningMessages, turnSteerBlock, withoutContinuePrompts } from '@qn/codex-client'
import { sideChatExcerpt } from '../lib/annotations'
import { agentLabel, sessionKey } from '../lib/agents'
import { getAccessMode } from '../features/access/accessModel'
import { appendProjectFileReference } from '../features/composer/projectMention'
import { useCwdUntrusted } from '../store/projectTrust'
import { useComposerShortcuts } from '../features/composer/shortcuts'
import { GitBranchBadge } from '../features/git'
import { useSetting } from '../features/settings/settingsStore'
import { CHAT_CONTENT_WIDTH_CLASS } from '../lib/layout'
import { targetDotClass, targetStateLabel } from '../lib/targetStatus'
import { groupTurns, hasPendingSubmission, needsTurnProgress, streamingReplyId } from '../lib/turnGroups'
import { composerDraftKey, currentThreadApprovals, pendingSendKey, useCodex } from '../store/codex'
import { useProjects } from '../store/projects'
import { skillsKey, useSkills } from '../store/skills'
import { useTargets } from '../store/targets'
import { useUi } from '../store/ui'
import { AgentPicker } from './AgentPicker'
import { AnnotationBar } from './AnnotationBar'
import { ChatApprovals, ChatTranscript } from './ChatTranscript'
import { ChatCommandDialogs, ChatContextUsage, useChatCommands } from './ChatCommands'
import { BackgroundTasksPanel } from './BackgroundTasksPanel'
import { Composer } from './Composer'
import { LoadingIcon } from './LoadingIcon'
import { MessageItem, ReplyMarkdown, TurnProgress, TurnStopped } from './MessageItem'
import { MissingThreadNote } from './MissingThreadNote'
import { ModelPicker } from './ModelPicker'
import { PlanPanel } from './PlanPanel'
import { RewindDialog } from './RewindDialog'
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
import { EmptyState, ErrorNote } from './ui'
import { useChatDraft } from './useChatDraft'
import { useChatHistory } from './useChatHistory'
import { useQueuedMessageEdit } from './useQueuedMessageEdit'

const noItems: ItemView[] = []
const noTurnOpeners = new Map<string, string>()

const ChatSubagents = memo(function ChatSubagents({ sessionId, threadId, items, rpc }: {
  sessionId: string
  threadId: string
  items: readonly ItemView[]
  rpc: CodexRpcLike | null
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
  const threads = useCodex(useShallow((s) => {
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
  if (!entries.length) return null
  return <SubagentLauncher entries={entries} threads={threads} rpc={rpc} Markdown={ReplyMarkdown}
    renderItem={(item, showStreamingDots) => <MessageItem key={item.id} item={item} showStreamingDots={showStreamingDots} />} />
})

export function ChatPanel({ visible = true, onConnect, onAddTarget }: {
  visible?: boolean
  onConnect: (id: string) => void
  onAddTarget: () => void
}) {
  const targets = useTargets((s) => s.targets)
  const currentTargetId = useCodex((s) => s.currentTargetId)
  const targetState = useTargets((s) => s.states[currentTargetId ?? '']?.state ?? 'idle')
  const currentThreadId = useCodex((s) => s.currentThreadId)
  const currentAgent = useCodex((s) => s.currentAgent)
  const openingThread = useCodex((s) => s.openingThread)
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
  const shortcuts = useComposerShortcuts((s) => s.shortcuts)
  const contentWidthClassName = CHAT_CONTENT_WIDTH_CLASS[chatWidth]

  const draftKey = useCodex(composerDraftKey)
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
  const sendingQueued = useCodex((s) => !!(chatKey && s.pendingSends[chatKey]?.[0]?.sending))
  const queued = useCodex((s) => !!(chatKey && s.pendingSends[chatKey]?.length))
  const compactionStarting = useCodex((s) => !!(chatKey && s.compacting[chatKey]))
  const compactionQueued = useCodex((s) => !!(chatKey && s.pendingSends[chatKey]?.some((item) => item.compact)))
  const view = useCodex((s) => sessionId ? s.sessions[sessionId]?.state.threads[visibleThreadId] : undefined)
  const preview = sendingMessage?.preview
  const items: ItemView[] = useMemo(() => preview ? [...(view?.items ?? noItems), preview] : view?.items ?? noItems, [preview, view?.items])
  const revisionCaps = AGENT_CAPABILITIES[currentAgent]
  const { rewindFiles } = revisionCaps
  const messageChat = currentTargetId && currentThreadId
    ? { targetId: currentTargetId, agent: currentAgent, threadId: currentThreadId } : null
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
  // 停止后补发的"继续"不显示气泡，续跑内容接在停止提示之后。
  const flowItems = useMemo(() => withoutContinuePrompts(items, view?.turns), [items, view?.turns])
  const previousFlow = useRef<{ items: readonly ItemView[]; turns: ThreadView['turns']; running: boolean; entries: ReturnType<typeof groupTurns> }>(undefined)
  const flow = useMemo(() => {
    const previous = previousFlow.current
    const tail = running && previous?.running && previous.turns === view?.turns ? changedStreamingReply(flowItems, previous.items) : undefined
    const last = previous?.entries.at(-1)
    const entries = tail && last?.kind === 'item' && last.key === tail.id
      ? [...previous!.entries.slice(0, -1), { ...last, item: tail }]
      : groupTurns(flowItems, view?.turns, running)
    previousFlow.current = { items: flowItems, turns: view?.turns, running, entries }
    return entries
  }, [flowItems, view?.turns, running])
  const { scrollRef, contentRef, pinned, firstVisible, visibleFlow, historyLoading, historyError,
    jumpToTurn, showEarlier, onScroll, scrollToBottom } = useChatHistory({
    flow, chatKey, currentTargetId, currentAgent, currentThreadId, historyCursor: view?.historyCursor,
  })
  // 进入当前对话的时刻：刚切换（含草稿建成会话、占位气泡换新 key）时不播新消息入场。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const chatShownAt = useMemo(() => performance.now(), [chatKey])
  const showProgress = approvals.length === 0 && !openError
    && (running ? needsTurnProgress(view, visibleFlow) : hasPendingSubmission(items, !!sendingMessage || sendingQueued))
  const currentStopKey = interrupted ? latestStoppedEntryKey(flow, view?.turns) : undefined
  const empty = items.length === 0 && flow.length === 0 && approvals.length === 0 && !running && !showProgress && !interrupted
  const sendAndFollow: typeof send = (text, options) => {
    scrollToBottom()
    return send(text, options)
  }
  const continueAction = interrupted && messageChat ? {
    disabled: targetState !== 'ready' || !opened || !!openError || !!openingThread || sending || queued || compacting || approvals.length > 0,
    onClick: () => void sendAndFollow(t('继续'), messageChat),
  } : undefined
  const actionInMessage = !!interruptedUserId && visibleFlow.some((entry) => entry.kind === 'item' && entry.key === interruptedUserId)
  const stopContinueAction = actionInMessage ? undefined : continueAction

  const { draft, annotations, skills, knownSkills, highlightRanges, setDraft, setSkills, addAnnotation, removeAnnotation,
    submit, attach, dragging, hasFiles, onDragEnter, onDragLeave, onDrop } = useChatDraft({
    draftKey, currentTargetId, currentThreadId, currentAgent, currentCwd, skillList, targets, sending, sendAndFollow,
  })
  const queueEdit = useQueuedMessageEdit(visible ? chatKey : null, skillList?.items)
  const editing = queueEdit.active

  const forkThread = useCodex((s) => s.forkThread)
  const forkFromMessage = (itemId: string) => {
    const turn = view?.turns?.find((candidate) => candidate.itemIds.includes(itemId))
    if (!currentThreadId || !turn || turn.id === view?.activeTurnId) return
    return () => void forkThread(currentThreadId, currentAgent, turn.id)
  }

  const target = targets.find((item) => item.id === currentTargetId)
  const project = projects.find((item) => item.id === selectedProjectId)
  const TargetIcon = target && target.kind !== 'local' ? Server : Monitor
  const isDraft = !currentThreadId

  const skillRpc = opened ? rpc : undefined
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

  const agentStatus = opening
    ? t('{agent} 启动中…', { agent: agentLabel(currentAgent) })
    : openError && !opened
      ? t('{agent} 不可用', { agent: agentLabel(currentAgent) })
      : null

  return (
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
      <MainHeader subagents={currentThreadId && sessionId && (
        <ChatSubagents key={chatKey} sessionId={sessionId} threadId={currentThreadId} items={view?.items ?? noItems} rpc={skillRpc ?? null} />
      )} />

      {openingThread && (
        <div className="flex items-center gap-2 border-b border-qn-border px-6 py-2 text-ui-md text-qn-muted" role="status">
          <LoadingIcon size={14} aria-hidden /> {t('正在加载对话历史…')}
        </div>
      )}

      <div className="relative flex min-h-12 flex-1">
        <SelectionLayer
          containerRef={scrollRef}
          layoutKey={JSON.stringify([chatWidth, draftKey])}
          className={`qn-scroll min-w-0 flex-1 overflow-y-auto px-6 ${pinned && queued ? 'pb-3' : 'pb-6'} pt-2 [scrollbar-gutter:stable_both-edges]${pinned ? ' [overflow-anchor:none]' : ''}`}
          onScroll={onScroll}
          highlights={highlightRanges}
          onAdd={addAnnotation}
          showSideAction={!!currentThreadId}
          onSide={(text, itemId) => openSideChat(sideChatExcerpt(items, { text, itemId }))}
        >
          <div ref={contentRef} className={`mx-auto flex min-h-full flex-col ${contentWidthClassName}`}>
            {openError && (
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
            {!running && !interrupted && view?.error && (
              <div className="mb-3">
                <TurnErrorNote error={view.error} />
              </div>
            )}

            {isDraft && empty ? (
              <div className="flex flex-1 flex-col">
                <WelcomePane onConnect={onConnect} onAddTarget={onAddTarget} />
              </div>
            ) : empty && !view?.historyCursor ? (
              <div className="flex flex-1 items-center justify-center">
                <EmptyState>{t('对话暂无消息，发送一条开始对话。')}</EmptyState>
              </div>
            ) : (
              <div className="space-y-4 pt-4">
                {(firstVisible > 0 || view?.historyCursor) && (
                  <button type="button" className="mx-auto block rounded-lg px-3 py-1.5 text-ui-md text-qn-muted hover:bg-qn-hover" disabled={historyLoading} onClick={() => void showEarlier()}>
                    {historyLoading ? t('正在加载更早消息…') : t('查看更早消息')}
                  </button>
                )}
                {historyError && <div role="alert" className="text-center text-ui-md text-qn-danger">{translateMessage(historyError)}</div>}
                <ChatTranscript entries={visibleFlow} items={items} chat={messageChat} streamingId={streamingId} enterSince={chatShownAt}
                  replyDisabled={targetState !== 'ready' || !opened || !!openError || !!openingThread || sending}
                  messageKeyPrefix={`${currentTargetId}:${currentAgent}:${currentThreadId}:`} anchoredUsers onFork={forkFromMessage}
                  currentStopKey={currentStopKey} continueAction={stopContinueAction}
                  messageOptions={(item) => {
                    const turnId = turnOpeners.get(item.id)
                    const stoppedUser = item.id === interruptedUserId
                    const editable = !!messageChat && item.kind === 'user' &&
                      (revisionCaps.revertFirstTurn || item.id !== startingMessage) &&
                      (stoppedUser ? revisionCaps.revert
                        : !item.pending && canReviseMessage(revisionCaps, running, item.id, turnOpeners))
                    return {
                      availableSkills: skillList?.items,
                      continueAction: stoppedUser ? continueAction : undefined,
                      onEdit: editable && messageChat ? (_text, input) => sendRevision(messageChat, item.id, input) : undefined,
                      editNote: editable ? t('这条消息及之后的旧对话将被替换。') : undefined,
                      onRewind: rewindFiles && !running && turnId && item.kind === 'user'
                        ? () => setRewinding({ key: chatKey, turnId })
                        : undefined,
                    }
                  }} />
                {interrupted && !currentStopKey && <TurnStopped durationMs={null} continueAction={stopContinueAction} />}
                {showProgress && <TurnProgress activity={running ? view.activity : undefined} />}
                {messageChat && chatKey && <ChatApprovals chat={messageChat} chatKey={chatKey} approvals={approvals} view={view}
                  submissions={approvalSubmissions} respondApproval={respondApproval} respondUserInput={respondUserInput} />}
              </div>
            )}
          </div>
        </SelectionLayer>
        {currentThreadId && (
          <TurnNavigation key={chatKey} flow={flow} firstVisible={firstVisible} scrollRef={scrollRef}
            contentRef={contentRef} onJump={jumpToTurn} />
        )}
        {!pinned && (
          <button
            type="button"
            className="qn-appear qn-surface-float qn-chat-float absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-lg px-3 py-1.5 text-ui-sm hover:bg-qn-hover"
            onClick={scrollToBottom}
          >
            <ArrowDown size={14} /> {t('回到底部')}
          </button>
        )}
      </div>

      {/* 队列和注释在剩余空间内滚动，避免把消息列表或输入框挤出窗口。 */}
      <div className="qn-scroll min-h-0 overflow-y-auto">
        <PlanPanel key={`plan:${chatKey}`} plan={view?.plan} running={running} contentWidthClassName={contentWidthClassName} />
        {currentTargetId && currentThreadId && (
          <BackgroundTasksPanel key={`tasks:${chatKey}`} targetId={currentTargetId} agent={currentAgent}
            threadId={currentThreadId} contentWidthClassName={contentWidthClassName} />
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
        disabled={!currentTargetId}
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
        attach={editing ? undefined : attach}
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
  )
}
