import { Play } from 'lucide-react'
import { asyncQuestionReply, interruptedTurnUserId, parseAsyncQuestionReply, planApproval, t, translateMessage, type ItemView, type ThreadView, type UserInput } from '@qn/codex-client'
import { useMemo, type RefObject } from 'react'
import { agentLabel } from '../agents'
import { streamingReplyId, type chatTimeline } from '../chatGroups'
import { formatTurnError } from '../state'
import { selectedPendingSteers, selectedQueuedSends, useApp } from '../store'
import type { AgentKind } from '../types'
import { ApprovalCard } from './ApprovalCard'
import { FileActionsContext, MessageItem, ToolGroup, WorkGroup, type FileActions } from './MessageItem'
import { PendingSteers } from './PendingSteers'
import { UserInputCard } from './UserInputCard'
import { Button, LoadingIcon } from './ui'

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
  running: boolean
  interrupted: boolean
  progress: string | null
  turnError: string | undefined
  eventsConnected: boolean
  replyOffline: boolean
  approvalsRef: RefObject<HTMLDivElement | null>
  onQuote: (text: string) => void
  revisionFor: (itemId: string) => { onResend?: (text: string, attachments: UserInput[]) => Promise<boolean>; resendNote?: string }
  forkAction: (itemId: string) => (() => void) | undefined
}

export function ChatTranscript({
  chatKey, timeline, firstVisible, lastVisible, enterFrom, view, items, selectedAgent, activeItemIds, fileActions,
  currentStopKey, canContinue, continueTurn, running, interrupted, progress, turnError, eventsConnected,
  replyOffline, approvalsRef, onQuote, revisionFor, forkAction,
}: ChatTranscriptProps) {
  const queuedSends = useApp(selectedQueuedSends)
  const pendingSteers = useApp(selectedPendingSteers)
  const send = useApp((s) => s.send)
  const setDraftText = useApp((s) => s.setDraftText)
  const respondApproval = useApp((s) => s.respondApproval)
  const respondUserInput = useApp((s) => s.respondUserInput)
  const approvalSubmitting = useApp((s) => s.approvalSubmitting)
  const answeredQuestions = useMemo(() => new Set(items.flatMap((item) =>
    item.kind === 'user' ? item.answeredQuestionIds ?? [] : [])), [items])
  const pendingAnswers = useMemo(() => new Set([...(queuedSends ?? []), ...(pendingSteers ?? [])].flatMap(({ text }) =>
    parseAsyncQuestionReply(text)?.map(({ questionItemId }) => questionItemId) ?? [])), [queuedSends, pendingSteers])
  const streamingId = streamingReplyId(view)
  const approvals = view?.pendingApprovals ?? []
  const active = useMemo(() => new Set(activeItemIds), [activeItemIds])
  const visible = timeline.slice(firstVisible, lastVisible)
  const interruptedUserId = interruptedTurnUserId(view)
  const actionInMessage = !!interruptedUserId && visible.some((entry) => entry.kind === 'visible' && entry.key === interruptedUserId)

  return <>
    <FileActionsContext.Provider key={chatKey} value={fileActions}>
      {visible.map((entry, offset) => {
        const index = firstVisible + offset
        if (entry.kind === 'work') return <div key={entry.key} data-chat-entry={entry.key}><WorkGroup work={entry} onQuote={onQuote} /></div>
        if (entry.kind === 'stopped') return <TurnInterrupted key={entry.key} entryKey={entry.key}
          current={entry.key === currentStopKey}
          onContinue={!actionInMessage && entry.key === currentStopKey ? continueTurn : undefined} disabled={!canContinue} />
        const { block, trail, finalReply } = entry
        const questions = block.kind === 'item' && block.item.kind === 'agent'
          ? block.item.asyncQuestions?.filter(({ id }) => !answeredQuestions.has(id))
          : undefined
        const previous = offset > 0 ? timeline[index - 1] : undefined
        return (
          <div key={entry.key} data-chat-entry={entry.key}
            className={index >= enterFrom ? 'qn-message-enter' : undefined}>
            {questions?.length
              ? <UserInputCard key={questions.map(({ id }) => id).join('\n')}
                approval={{ title: t('Agent 需要你的回答'), questions }}
                submitting={questions.some(({ id }) => pendingAnswers.has(id))}
                offline={replyOffline}
                allowSkip={false}
                onSubmit={(answers) => {
                  const reply = asyncQuestionReply(questions, answers)
                  if (reply) void send(reply, [], false, 'steer', { keepDraft: true })
                }} />
              : block.kind === 'item'
              ? <MessageItem item={block.item} onQuote={onQuote} agentName={agentLabel(selectedAgent)}
                active={active.has(block.item.id)}
                showStreamingDots={block.item.id === streamingId}
                showActions={finalReply}
                replyTimeInSummary={previous?.kind === 'work' && previous.reply?.id === block.item.id}
                {...(block.item.kind === 'user' ? revisionFor(block.item.id) : {})}
                continueAction={block.item.id === interruptedUserId ? { disabled: !canContinue, onClick: () => void continueTurn() } : undefined}
                onFork={finalReply ? forkAction(block.item.id) : undefined} />
              : <ToolGroup items={block.items} onQuote={onQuote} />}
            {trail && <ToolGroup trail items={trail} onQuote={onQuote} />}
          </div>
        )
      })}
    </FileActionsContext.Provider>
    <PendingSteers key={`steer:${chatKey}`} items={items} running={running} agentName={agentLabel(selectedAgent)}
      onRestore={(text) => {
        // 输入框已有内容时追加在后面，不覆盖用户正在写的草稿。
        const current = useApp.getState().draftText
        setDraftText(current.trim() ? `${current}
${text}` : text)
      }} />
    {progress && (
      <div className="qn-thinking qn-replying" role="status"><LoadingIcon aria-hidden />{progress}</div>
    )}
    {/* 刚停掉的一轮没留下任何内容时补一条提示；末尾已经是停止提示就不再重复。 */}
    {interrupted && !currentStopKey && <TurnInterrupted current onContinue={actionInMessage ? undefined : continueTurn} disabled={!canContinue} />}
    {turnError && <TurnErrorCard message={turnError} />}
    {approvals.length > 0 && (
      <div ref={approvalsRef} className="space-y-3">
        {approvals.map((approval) => approval.questions?.length ? (
          <UserInputCard key={String(approval.requestId)} approval={approval}
            submitting={Boolean(approvalSubmitting[String(approval.requestId)])}
            offline={!eventsConnected}
            onSubmit={(answers) => void respondUserInput(approval.requestId, answers)} />
        ) : (
          <ApprovalCard key={String(approval.requestId)} approval={approval}
            agent={selectedAgent} plan={planApproval(view, approval)?.plan}
            submitting={Boolean(approvalSubmitting[String(approval.requestId)])}
            offline={!eventsConnected}
            onDecide={(decision) => void respondApproval(approval.requestId, decision)} />
        ))}
      </div>
    )}
  </>
}

function TurnInterrupted({ current, onContinue, disabled, entryKey }: {
  current: boolean; onContinue?: () => Promise<void>; disabled: boolean; entryKey?: string
}) {
  return (
    <div className="qn-turn-interrupted" data-chat-entry={entryKey}>
      <span className="inline-flex items-center gap-2" role={current ? 'status' : undefined}>
        <span className="qn-turn-interrupted-icon" aria-hidden />{t('本轮已中断')}
      </span>
      {onContinue && (
        <Button className="qn-turn-continue" aria-label={t('继续')} disabled={disabled} onClick={() => void onContinue()}>
          <Play size={14} aria-hidden />{t('继续')}
        </Button>
      )}
    </div>
  )
}

function TurnErrorCard({ message }: { message: string }) {
  const { title, detail } = formatTurnError(message)
  return (
    <div className="qn-note qn-note-error qn-turn-error" role="alert">
      <div className="font-semibold">{title}</div>
      {detail && <div className="mt-1 text-xs whitespace-pre-wrap">{translateMessage(detail)}</div>}
    </div>
  )
}
