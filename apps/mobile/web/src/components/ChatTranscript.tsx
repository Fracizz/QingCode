import { type ApprovalView, currentTurnErrorEntryKey, interruptedContinueUserId, interruptedErrorTitle, t, turnErrorPreview, turnRetryLabel, type terminalChatTimeline, type ItemView, type MessageRevisionNote, type ThreadView, type TurnRetry } from '@qn/codex-client'
import { useId, useMemo, useState, type ComponentProps, type ReactNode } from 'react'
import type { ContinueAction } from './UserMessage'
import { agentLabel } from '../agents'
import type { chatTimeline } from '../chatGroups'
import { copyWithFeedback } from '../clipboard'
import { formatTurnError } from '../state'
import type { AgentKind } from '../types'
import type { ImageSupport } from '../../../../desktop/src/renderer/src/features/composer/images'
import type { Resend } from './UserMessage'
import { FileActionsContext, MessageItem, ToolGroup, WorkGroup, type FileActions } from './MessageItem'
import { TurnSummary } from './TurnSummary'
import { NoteClose, useNoticeDismissal } from './ui'

type TimelineEntry = ReturnType<typeof chatTimeline>[number]

type ChatTranscriptProps = {
  chatKey: string
  timeline: readonly TimelineEntry[]
  firstVisible: number
  lastVisible: number
  enterFrom: number
  view: ThreadView | undefined
  questionRecord: (id: string) => ReactNode
  requestRecord: (id: ApprovalView['requestId']) => ReactNode
  selectedAgent: AgentKind
  activeItemIds: readonly string[] | undefined
  fileActions: FileActions
  currentStopKey: string | undefined
  canContinue: boolean
  continueTurn: () => Promise<void>
  interrupted: boolean
  submittingId?: string
  stopWaiting?: () => void
  onCancelSubmit?: () => void
  turnError: string | undefined
  retry?: TurnRetry
  onQuote: (text: string) => void
  onReply?: (quote: string) => void
  revisionFor: (itemId: string) => { onResend?: Resend; imageSupport?: ImageSupport; resendNote?: MessageRevisionNote; revisionScope?: string }
  forkAction: (itemId: string) => (() => void) | undefined
}

export function ChatTranscript({
  chatKey, timeline, firstVisible, lastVisible, enterFrom, view, questionRecord, requestRecord, selectedAgent, activeItemIds, fileActions,
  currentStopKey, canContinue, continueTurn, interrupted, submittingId, stopWaiting, onCancelSubmit, turnError, retry,
  onQuote, onReply, revisionFor, forkAction,
}: ChatTranscriptProps) {
  const questionRequests = view?.pendingApprovals.filter((approval) => approval.questions?.length) ?? []
  const active = useMemo(() => new Set(activeItemIds), [activeItemIds])
  const continueAction = interrupted ? { disabled: !canContinue, onClick: () => void continueTurn() } : undefined
  const continueUserId = useMemo(() => interruptedContinueUserId(view), [view])

  return <>
    <TranscriptRows errorKey={currentTurnErrorEntryKey(view)} continueAction={continueAction} chatKey={chatKey} fileActions={fileActions} timeline={timeline} firstVisible={firstVisible}
      lastVisible={lastVisible} enterFrom={enterFrom} currentStopKey={currentStopKey} agentName={agentLabel(selectedAgent)}
      onQuote={onQuote} onReply={onReply} messageOptions={(item, finalReply) => ({
        active: active.has(item.id),
        showActions: finalReply,
        ...(item.kind === 'user' ? revisionFor(item.id) : {}),
        submission: item.kind === 'user' && item.id === submittingId ? { onCancel: onCancelSubmit, stopWaiting } : undefined,
        continueAction: item.id === continueUserId ? continueAction : undefined,
        onFork: finalReply ? forkAction(item.id) : undefined,
      })}
      renderQuestion={(item) => item.asyncQuestions?.length ? questionRecord(item.id) : null} />
    {view?.status === 'idle' && lastVisible === timeline.length && <TurnSummary view={view} actions={fileActions} />}
    {/* 刚停掉的一轮没留下任何内容时补一条提示；末尾已经是停止提示就不再重复。 */}
    {interrupted && !currentStopKey && <TurnInterrupted current />}
    {(turnError || retry) && <TurnErrorCard key={`error:${chatKey}`} message={turnError} continueAction={continueAction} retrying={view?.status === 'running'} retry={retry} />}
    {questionRequests.map((approval) => <div key={String(approval.requestId)}>{requestRecord(approval.requestId)}</div>)}
  </>
}

type RowEntry = TimelineEntry | ReturnType<typeof terminalChatTimeline>[number]

/** 用户消息后面紧跟工作过程时，复制、编辑和工作过程合在同一行；消息带命令摘要时摘要夹在中间，仍分两行。 */
function joinsWork(entry: RowEntry | undefined, next: RowEntry | undefined): boolean {
  if (!entry || next?.kind !== 'work' || (entry.kind === 'visible' && entry.trail)) return false
  const block = entry.kind === 'visible' ? entry.block : entry
  return block.kind === 'item' && block.item.kind === 'user'
}

/** 两种聊天共用消息行、工具分组、时间、文件操作和进场动画。各自决定可用的消息操作。 */
export function TranscriptRows({
  errorKey, continueAction, chatKey, timeline, firstVisible, lastVisible, enterFrom, currentStopKey, fileActions, agentName, onQuote, onReply, messageOptions, renderQuestion, children,
}: Pick<ChatTranscriptProps, 'chatKey' | 'firstVisible' | 'lastVisible' | 'enterFrom' | 'fileActions' | 'onQuote' | 'onReply'> & {
  errorKey?: string
  continueAction?: ContinueAction
  timeline: readonly RowEntry[]
  currentStopKey?: string
  agentName?: string
  messageOptions: (item: ItemView, finalReply: boolean) => Omit<ComponentProps<typeof MessageItem>, 'item' | 'onQuote' | 'onReply' | 'agentName' | 'replyTimeInSummary'>
  renderQuestion?: (item: Extract<ItemView, { kind: 'agent' }>) => ReactNode
  children?: ReactNode
}) {
  const visible = timeline.slice(firstVisible, lastVisible)
  return (
    <FileActionsContext.Provider key={chatKey} value={fileActions}>
      {visible.map((entry, offset) => {
        const index = firstVisible + offset
        if (entry.kind === 'work') return <div key={entry.key} data-chat-entry={entry.key}
          data-joined={joinsWork(visible[offset - 1], entry) || undefined}><WorkGroup work={entry} onQuote={onQuote} /></div>
        if (entry.kind === 'stopped') return <TurnInterrupted key={entry.key} entryKey={entry.key}
          current={entry.key === currentStopKey} />
        if (entry.kind === 'turnError') return <div key={entry.key} data-chat-entry={entry.key} className="empty:hidden">
          <TurnErrorCard continueAction={entry.key === errorKey ? continueAction : undefined} message={entry.error} interrupted={entry.interrupted} />
        </div>
        const block = entry.kind === 'visible' ? entry.block : entry
        const trail = entry.kind === 'visible' ? entry.trail : undefined
        const user = block.kind === 'item' && block.item.kind === 'user'
        const question = block.kind === 'item' && block.item.kind === 'agent' && renderQuestion?.(block.item)
        const joined = joinsWork(entry, visible[offset + 1])
        const previous = offset > 0 ? timeline[index - 1] : undefined
        return (
          <div key={entry.key} data-chat-entry={entry.key} data-joined={joined || undefined}
            className={joined ? 'mb-0!' : !user && index >= enterFrom ? 'qn-message-enter' : undefined}>
            {question || (block.kind === 'item'
              ? <MessageItem item={block.item} onQuote={onQuote} onReply={onReply} agentName={agentName}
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

function TurnErrorCard({ message, retrying, retry, interrupted, continueAction }: {
  continueAction?: ContinueAction
  message?: string; retrying?: boolean; retry?: TurnRetry; interrupted?: boolean
}) {
  const title = retrying ? turnRetryLabel(retry) : interrupted || continueAction ? interruptedErrorTitle(message) : formatTurnError(message ?? '').title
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
          {continueAction && <button type="button" className="qn-note-action" {...continueAction}>{t('继续')}</button>}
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
