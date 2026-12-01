import { memo, useLayoutEffect, useMemo, useRef, type ComponentProps, type ReactNode } from 'react'
import { ArrowDown } from 'lucide-react'
import { AGENT_CAPABILITIES, asyncQuestionAnswerState, asyncQuestionReply, isEmptyReasoning, planApproval, t, type ApprovalView, type ItemView, type ThreadView, type TurnEntry } from '@qn/codex-client'
import { SIDE_CHAT_CONTENT_PADDING_CLASS } from '../lib/layout'
import { approvalAttentionKey } from '../features/turnDelivery/turnDeliveryModel'
import { playEnter } from '../lib/motion'
import { pendingSendKey, useCodex } from '../store/codex'
import type { ChatAddress } from '../store/codexState'
import { ApprovalCard } from './ApprovalCard'
import { MessageItem, ToolGroup, TurnStopped, WorkGroup } from './MessageItem'
import { UserInputCard } from './UserInputCard'

type MessageOptions = Omit<ComponentProps<typeof MessageItem>, 'item' | 'showStreamingDots' | 'replyTimeInSummary'>

const ENTER_SETTLE_MS = 400

const TranscriptMessage = memo(function TranscriptMessage({ item, anchored, streaming, replyTimeInSummary, onFork, messageOptions, enterSince }: {
  item: ItemView
  anchored: boolean
  streaming: boolean
  replyTimeInSummary: boolean
  onFork?: MessageOptions['onFork']
  messageOptions?: (item: ItemView) => MessageOptions
  enterSince?: number
}) {
  const ref = useRef<HTMLDivElement>(null)
  // 只看挂载那一刻：气泡从右下角上浮淡入，之后状态变化不重播。
  useLayoutEffect(() => {
    if (anchored && item.kind === 'user' && item.pending && enterSince !== undefined && performance.now() - enterSince > ENTER_SETTLE_MS) {
      playEnter(ref.current, { distance: 10, scale: 0.96, origin: 'right bottom' })
    }
  }, [])
  if (isEmptyReasoning(item)) return null
  return <div ref={ref} data-chat-entry={item.id} data-turn-anchor={anchored ? item.id : undefined}>
    <MessageItem item={item} showStreamingDots={streaming} replyTimeInSummary={replyTimeInSummary} onFork={onFork} {...messageOptions?.(item)} />
  </div>
})

export function ChatHistoryButton({ children, disabled, onClick }: { children: ReactNode; disabled?: boolean; onClick: () => void }) {
  return <button type="button" className="mx-auto block rounded-lg px-3 py-1.5 text-ui-md text-qn-muted hover:bg-qn-hover"
    disabled={disabled} onClick={onClick}>{children}</button>
}

export function ChatJumpToBottom({ onClick, contentWidthClassName, compact }: {
  onClick: () => void
  contentWidthClassName: string
  compact?: boolean
}) {
  return (
    <div className={`pointer-events-none absolute inset-x-0 bottom-3 ${compact ? SIDE_CHAT_CONTENT_PADDING_CLASS : 'px-6'}`}>
      <div className={`mx-auto flex justify-end ${contentWidthClassName}`}>
        <button type="button" onClick={onClick}
          className="qn-appear qn-surface-float qn-chat-float pointer-events-auto flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-ui-sm hover:bg-qn-hover">
          <ArrowDown size={14} aria-hidden /> {t('回到底部')}
        </button>
      </div>
    </div>
  )
}

export function ChatTranscript({
  entries, streamingId, messageKeyPrefix, groupKeyPrefix = '', anchoredUsers = false, onFork, messageOptions,
  currentStopKey, continueAction, enterSince, items, chat, sideKey, replyDisabled,
}: {
  entries: readonly TurnEntry[]
  items: readonly ItemView[]
  chat?: ChatAddress | null
  sideKey?: string
  replyDisabled?: boolean
  streamingId?: string
  messageKeyPrefix: string
  groupKeyPrefix?: string
  anchoredUsers?: boolean
  onFork?: MessageOptions['onFork']
  messageOptions?: (item: ItemView) => MessageOptions
  currentStopKey?: string
  continueAction?: ComponentProps<typeof TurnStopped>['continueAction']
  /** 进入当前对话的时刻（performance.now）；传入后新发出的用户消息播放入场动画。 */
  enterSince?: number
}) {
  const replyKey = chat && AGENT_CAPABILITIES[chat.agent].asyncQuestions ? pendingSendKey(chat) : null
  const queue = useCodex((state) => replyKey ? state.pendingSends[replyKey] : undefined)
  const send = useCodex((state) => state.send)
  // 回显可能在可见消息范围之外，按整段已加载的历史判断问题是否已经回答。
  const answerState = useMemo(() => replyKey ? asyncQuestionAnswerState(items, queue) : null, [replyKey, items, queue])
  return entries.map((entry, index) => {
    const groupKey = groupKeyPrefix + entry.key
    switch (entry.kind) {
      case 'tools': return <div key={groupKey} data-chat-entry={entry.key}><ToolGroup items={entry.items} /></div>
      case 'work': return <div key={groupKey} data-chat-entry={entry.key}><WorkGroup durationMs={entry.durationMs} entries={entry.entries}
        replyCompletedAtMs={entry.reply?.completedAtMs} onFork={onFork} /></div>
      case 'stopped': return <div key={groupKey} data-chat-entry={entry.key}><TurnStopped durationMs={entry.durationMs}
        continueAction={entry.key === currentStopKey ? continueAction : undefined} /></div>
      case 'item': {
        const key = messageKeyPrefix + entry.key
        if (chat && answerState && entry.item.kind === 'agent') {
          const questions = entry.item.asyncQuestions?.filter(({ id }) => !answerState.answered.has(id))
          if (questions?.length) return <div key={key} data-chat-entry={entry.key} tabIndex={anchoredUsers ? -1 : undefined}><UserInputCard
            approval={{ title: t('Agent 需要你的回答'), questions }} submitting={questions.some(({ id }) => answerState.pending.has(id))}
            offline={replyDisabled} allowSkip={false} onSubmit={(answers) => {
              const reply = asyncQuestionReply(questions, answers)
              if (reply) void send(reply, { ...chat, sideKey, mode: 'steer' })
            }} /></div>
        }
        const previous = entries[index - 1]
        return <TranscriptMessage key={key} item={entry.item} anchored={anchoredUsers && entry.item.kind === 'user'}
          streaming={entry.item.id === streamingId} enterSince={enterSince}
          replyTimeInSummary={previous?.kind === 'work' && previous.reply?.id === entry.item.id}
          onFork={onFork} messageOptions={messageOptions} />
      }
    }
  })
}

type ChatActions = ReturnType<typeof useCodex.getState>

export function ChatApprovals({ chat, chatKey, approvals, view, submissions, respondApproval, respondUserInput, anchored }: {
  chat: Parameters<ChatActions['respondApproval']>[0]
  chatKey: string
  approvals: readonly ApprovalView[]
  view?: ThreadView
  submissions?: ReadonlyMap<ApprovalView['requestId'], unknown>
  respondApproval: ChatActions['respondApproval']
  respondUserInput: ChatActions['respondUserInput']
  anchored?: boolean
}) {
  return approvals.map((approval) => {
    const key = JSON.stringify([chatKey, approval.requestId])
    const card = <ApprovalCard key={key} approval={approval} plan={planApproval(view, approval)?.plan}
      submitting={submissions?.has(approval.requestId)}
      onDecide={(decision) => respondApproval(chat, approval.requestId, decision)}
      onAnswer={(answers) => respondUserInput(chat, approval.requestId, answers)} />
    return anchored ? <div key={key} data-chat-attention={approvalAttentionKey(approval.requestId)} tabIndex={-1}>{card}</div> : card
  })
}
