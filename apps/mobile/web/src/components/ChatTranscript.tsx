import { AGENT_CAPABILITIES, asyncQuestionAnswerState, asyncQuestionReply, interruptedContinueUserId, parseAsyncQuestionReply, planApproval, t, turnErrorPreview, turnRetryLabel, type terminalChatTimeline, type ItemView, type ThreadView, type TurnRetry, type UserInput } from '@qn/codex-client'
import { useId, useMemo, useState, type ComponentProps, type ReactNode } from 'react'
import { agentLabel } from '../agents'
import { streamingReplyId, type chatTimeline } from '../chatGroups'
import { copyWithFeedback } from '../clipboard'
import { formatTurnError } from '../state'
import { selectedQueuedSends, useApp } from '../store'
import type { AgentKind } from '../types'
import { ApprovalCard } from './ApprovalCard'
import { FileActionsContext, MessageItem, ToolGroup, WorkGroup, type FileActions } from './MessageItem'
import { UserInputCard } from './UserInputCard'
import { NoteClose, ReplyProgress, useNoticeDismissal } from './ui'

type TimelineEntry = ReturnType<typeof chatTimeline>[number]

type ChatTranscriptProps = {
  chatKey: string
  timeline: readonly TimelineEntry[]
  firstVisible: number
  lastVisible: number
  enterFrom: number
  view: ThreadView | undefined
  items: ItemView[]
  selectedAgent: AgentKind
  activeItemIds: readonly string[] | undefined
  fileActions: FileActions
  currentStopKey: string | undefined
  canContinue: boolean
  continueTurn: () => Promise<void>
  interrupted: boolean
  progress: string | null
  /** 本轮计时起点，进度行据此显示已用时。 */
  progressStartedAtMs?: number
  submittingId?: string
  onCancelSubmit?: () => void
  turnError: string | undefined
  retry?: TurnRetry
  requestsOffline: boolean
  replyOffline: boolean
  onQuote: (text: string) => void
  revisionFor: (itemId: string) => { onResend?: (text: string, attachments: UserInput[]) => Promise<boolean>; resendNote?: string; revisionScope?: string }
  forkAction: (itemId: string) => (() => void) | undefined
}

export function ChatTranscript({
  chatKey, timeline, firstVisible, lastVisible, enterFrom, view, items, selectedAgent, activeItemIds, fileActions,
  currentStopKey, canContinue, continueTurn, interrupted, progress, progressStartedAtMs, submittingId, onCancelSubmit, turnError, retry, requestsOffline,
  replyOffline, onQuote, revisionFor, forkAction,
}: ChatTranscriptProps) {
  const queuedSends = useApp(selectedQueuedSends)
  const send = useApp((s) => s.send)
  const respondApproval = useApp((s) => s.respondApproval)
  const respondUserInput = useApp((s) => s.respondUserInput)
  const approvalSubmitting = useApp((s) => s.approvalSubmitting)
  const supportsAsyncQuestions = AGENT_CAPABILITIES[selectedAgent].asyncQuestions
  const answerState = useMemo(() => supportsAsyncQuestions ? asyncQuestionAnswerState(items, queuedSends) : null,
    [supportsAsyncQuestions, items, queuedSends])
  const retainedAnswers = useMemo(() => new Set(supportsAsyncQuestions ? queuedSends?.flatMap((item) => item.error
    ? parseAsyncQuestionReply(item.text)?.map(({ questionItemId }) => questionItemId) ?? [] : []) : undefined),
  [supportsAsyncQuestions, queuedSends])
  const streamingId = streamingReplyId(view)
  const approvals = view?.pendingApprovals ?? []
  const active = useMemo(() => new Set(activeItemIds), [activeItemIds])
  const continueUserId = useMemo(() => interruptedContinueUserId(view), [view])

  return <>
    <TranscriptRows chatKey={chatKey} fileActions={fileActions} timeline={timeline} firstVisible={firstVisible}
      lastVisible={lastVisible} enterFrom={enterFrom} currentStopKey={currentStopKey} agentName={agentLabel(selectedAgent)}
      onQuote={onQuote} messageOptions={(item, finalReply) => ({
        active: active.has(item.id),
        showStreamingDots: item.id === streamingId,
        showActions: finalReply,
        ...(item.kind === 'user' ? revisionFor(item.id) : {}),
        submission: item.kind === 'user' && item.id === submittingId ? { onCancel: onCancelSubmit } : undefined,
        continueAction: item.id === continueUserId ? { disabled: !canContinue, onClick: () => void continueTurn() } : undefined,
        onFork: finalReply ? forkAction(item.id) : undefined,
      })}
      renderQuestion={(item) => {
        const questions = answerState && item.asyncQuestions?.filter(({ id }) => !answerState.answered.has(id))
        if (!answerState || !questions?.length) return null
        return <UserInputCard key={questions.map(({ id }) => id).join('\n')}
          approval={{ title: t('Agent 需要你的回答'), questions }}
          submitting={questions.some(({ id }) => answerState.pending.has(id))}
          retained={questions.some(({ id }) => retainedAnswers.has(id))}
          offline={replyOffline}
          allowSkip={false}
          onSubmit={(answers) => {
            const reply = asyncQuestionReply(questions, answers)
            if (reply) void send(reply, [], false, 'steer', { keepDraft: true })
          }} />
      }} />
    {progress && <ReplyProgress text={progress} startedAtMs={progressStartedAtMs} />}
    {/* 刚停掉的一轮没留下任何内容时补一条提示；末尾已经是停止提示就不再重复。 */}
    {interrupted && !currentStopKey && <TurnInterrupted current />}
    {(turnError || retry) && <TurnErrorCard key={`error:${chatKey}`} message={turnError} retrying={view?.status === 'running'} retry={retry} />}
    {approvals.length > 0 && (
      <div data-pending-card="" className="space-y-3">
        {approvals.map((approval) => approval.questions?.length ? (
          <UserInputCard key={String(approval.requestId)} approval={approval}
            submitting={Boolean(approvalSubmitting[String(approval.requestId)])}
            offline={requestsOffline}
            onSubmit={(answers) => void respondUserInput(approval.requestId, answers)} />
        ) : (
          <ApprovalCard key={String(approval.requestId)} approval={approval}
            agent={selectedAgent} plan={planApproval(view, approval)?.plan}
            submitting={Boolean(approvalSubmitting[String(approval.requestId)])}
            offline={requestsOffline}
            onDecide={(decision) => void respondApproval(approval.requestId, decision)} />
        ))}
      </div>
    )}
  </>
}

/** 两种聊天共用消息行、工具分组、时间、文件操作和进场动画。各自决定可用的消息操作。 */
export function TranscriptRows({
  chatKey, timeline, firstVisible, lastVisible, enterFrom, currentStopKey, fileActions, agentName, onQuote, messageOptions, renderQuestion, children,
}: Pick<ChatTranscriptProps, 'chatKey' | 'firstVisible' | 'lastVisible' | 'enterFrom' | 'fileActions' | 'onQuote'> & {
  timeline: readonly (TimelineEntry | ReturnType<typeof terminalChatTimeline>[number])[]
  currentStopKey?: string
  agentName?: string
  messageOptions: (item: ItemView, finalReply: boolean) => Omit<ComponentProps<typeof MessageItem>, 'item' | 'onQuote' | 'agentName' | 'replyTimeInSummary'>
  renderQuestion?: (item: Extract<ItemView, { kind: 'agent' }>) => ReactNode
  children?: ReactNode
}) {
  const visible = timeline.slice(firstVisible, lastVisible)
  return (
    <FileActionsContext.Provider key={chatKey} value={fileActions}>
      {visible.map((entry, offset) => {
        const index = firstVisible + offset
        if (entry.kind === 'work') return <div key={entry.key} data-chat-entry={entry.key}><WorkGroup work={entry} onQuote={onQuote} /></div>
        if (entry.kind === 'stopped') return <TurnInterrupted key={entry.key} entryKey={entry.key}
          current={entry.key === currentStopKey} />
        if (entry.kind === 'turnError') return <div key={entry.key} data-chat-entry={entry.key} className="empty:hidden">
          <TurnErrorCard message={entry.error} interrupted={entry.interrupted} />
        </div>
        const block = entry.kind === 'visible' ? entry.block : entry
        const trail = entry.kind === 'visible' ? entry.trail : undefined
        const user = block.kind === 'item' && block.item.kind === 'user'
        const question = block.kind === 'item' && block.item.kind === 'agent' && renderQuestion?.(block.item)
        const previous = offset > 0 ? timeline[index - 1] : undefined
        return (
          <div key={entry.key} data-chat-entry={entry.key} data-pending-card={question ? '' : undefined}
            className={!user && index >= enterFrom ? 'qn-message-enter' : undefined}>
            {question || (block.kind === 'item'
              ? <MessageItem item={block.item} onQuote={onQuote} agentName={agentName}
                replyTimeInSummary={previous?.kind === 'work' && previous.reply?.id === block.item.id}
                {...messageOptions(block.item, entry.kind === 'visible' ? entry.finalReply : true)} />
              : <ToolGroup items={block.items} onQuote={onQuote} />)}
            {trail && <ToolGroup trail items={trail} onQuote={onQuote} />}
          </div>
        )
      })}
      {children}
    </FileActionsContext.Provider>
  )
}

function TurnInterrupted({ current, entryKey }: { current: boolean; entryKey?: string }) {
  return (
    <div className="qn-turn-interrupted" data-chat-entry={entryKey}>
      <span className="inline-flex items-center gap-2" role={current ? 'status' : undefined}>
        <span className="qn-turn-interrupted-icon" aria-hidden />{t('本轮已中断')}
      </span>
    </div>
  )
}

function TurnErrorCard({ message, retrying, retry, interrupted }: {
  message?: string; retrying?: boolean; retry?: TurnRetry; interrupted?: boolean
}) {
  const title = retrying ? turnRetryLabel(retry) : interrupted ? t('中断前的错误') : formatTurnError(message ?? '').title
  const [expandedError, setExpandedError] = useState<string>()
  const contentId = useId()
  const { hidden, dismiss } = useNoticeDismissal((retrying ? 'retry:' : 'error:') + (message ?? ''))
  if (hidden) return null
  const preview = message ? turnErrorPreview(message) : undefined
  const expanded = expandedError === message
  const collapsed = preview !== undefined && !expanded
  return (
    <div className={`qn-note qn-turn-error ${retrying ? 'qn-note-warn' : 'qn-note-error'}`} role={retrying ? 'status' : 'alert'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold">{title}</div>
        <div className="flex flex-wrap items-center gap-2">
          {preview !== undefined && (
            <button type="button" className="qn-note-action" aria-expanded={expanded} aria-controls={contentId}
              onClick={() => setExpandedError(expanded ? undefined : message)}>
              {expanded ? t('收起') : t('展开全文')}
            </button>
          )}
          {message && <button type="button" className="qn-note-action" onClick={() => void copyWithFeedback(message)}>{t('复制错误')}</button>}
          <NoteClose onClose={dismiss} />
        </div>
      </div>
      {message && <pre id={contentId} aria-label={t('原始错误')}
        className={`mt-2 whitespace-pre-wrap wrap-anywhere text-xs text-qn-text ${collapsed ? 'line-clamp-4' : 'max-h-40 overflow-auto'}`}>
        {collapsed ? preview : message}
      </pre>}
    </div>
  )
}
