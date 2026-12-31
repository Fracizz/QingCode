import { memo, useLayoutEffect, type ReactNode, useRef, type ComponentProps } from 'react'
import { approvalChanges, isEmptyReasoning, planApproval, type ApprovalView, type ItemView, type ThreadView, type TurnEntry } from '@qn/codex-client'
import { approvalAttentionKey } from '../features/turnDelivery/turnDeliveryModel'
import { playEnter } from '../lib/motion'
import type { useCodex } from '../store/codex'
import { ApprovalCard } from './ApprovalCard'
import { MessageItem, messageSpacing, ToolGroup, TurnStopped, WorkGroup } from './MessageItem'
import type { ContinueAction } from './UserMessage'
import { TurnErrorNote } from './TurnErrorNote'

type MessageOptions = Omit<ComponentProps<typeof MessageItem>, 'item'>

const ENTER_SETTLE_MS = 400

const TranscriptMessage = memo(function TranscriptMessage({ item, anchored, onReply, onFork, messageOptions, enterSince }: {
  item: ItemView
  anchored: boolean
  onReply?: MessageOptions['onReply']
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
  return <div ref={ref} className={messageSpacing(item)} data-chat-entry={item.id} data-turn-anchor={anchored ? item.id : undefined}>
    <MessageItem item={item} onReply={onReply} onFork={onFork} {...messageOptions?.(item)} />
  </div>
})

export function ChatTranscript({
  entries, messageKeyPrefix, groupKeyPrefix = messageKeyPrefix, anchoredUsers = false, onReply, onFork, messageOptions,
  enterSince, questionRecord, attentionErrorKey, continueAction,
}: {
  entries: readonly TurnEntry[]
  questionRecord?: (id: string) => ReactNode
  attentionErrorKey?: string
  continueAction?: ContinueAction
  messageKeyPrefix: string
  groupKeyPrefix?: string
  anchoredUsers?: boolean
  onReply?: MessageOptions['onReply']
  onFork?: MessageOptions['onFork']
  messageOptions?: (item: ItemView) => MessageOptions
  /** 进入当前对话的时刻（performance.now）；传入后新发出的用户消息播放入场动画。 */
  enterSince?: number
}) {
  return entries.map((entry) => {
    const groupKey = groupKeyPrefix + entry.key
    switch (entry.kind) {
      case 'tools': return <div key={groupKey} data-chat-entry={entry.key}><ToolGroup items={entry.items} /></div>
      case 'work': return <div key={groupKey} className="@container" data-chat-entry={entry.key}><WorkGroup tokenSpeed={entry.tokenSpeed} durationMs={entry.durationMs} time={entry.time} timeline={entry.timeline} entries={entry.entries} onReply={onReply} onFork={onFork} /></div>
      case 'stopped': return <div key={groupKey} data-chat-entry={entry.key}><TurnStopped durationMs={entry.durationMs} /></div>
      case 'turnError': return <TurnErrorNote key={messageKeyPrefix + entry.key} entryKey={entry.key}
        continueAction={entry.key === attentionErrorKey ? continueAction : undefined}
        attention={entry.key === attentionErrorKey} error={entry.error} interrupted={entry.interrupted} />
      case 'item': {
        const key = messageKeyPrefix + entry.key
        if (entry.item.kind === 'agent' && entry.item.asyncQuestions?.length) {
          const record = questionRecord?.(entry.item.id)
          if (record) return <div key={key} data-chat-entry={entry.key} tabIndex={-1}>{record}</div>
        }
        return <TranscriptMessage key={key} item={entry.item} anchored={anchoredUsers && entry.item.kind === 'user'}
          enterSince={enterSince}
          onReply={onReply} onFork={onFork} messageOptions={messageOptions} />
      }
    }
  })
}

type ChatActions = ReturnType<typeof useCodex.getState>

export function ChatApprovals({ chat, chatKey, approvals, view, submissions, respondApproval, questionRecord, anchored }: {
  chat: Parameters<ChatActions['respondApproval']>[0]
  chatKey: string
  approvals: readonly ApprovalView[]
  view?: ThreadView
  submissions?: ReadonlyMap<ApprovalView['requestId'], unknown>
  respondApproval: ChatActions['respondApproval']
  questionRecord: (id: ApprovalView['requestId']) => ReactNode
  anchored?: boolean
}) {
  return approvals.map((approval) => {
    const key = JSON.stringify([chatKey, approval.requestId])
    const card = questionRecord(approval.requestId) ?? <ApprovalCard key={key} approval={approval} plan={planApproval(view, approval)?.plan}
      changes={approvalChanges(view, approval)} submitting={submissions?.has(approval.requestId)}
      onDecide={(decision) => respondApproval(chat, approval.requestId, decision)} />
    return anchored ? <div key={key} data-chat-attention={approvalAttentionKey(approval.requestId)} tabIndex={-1}>{card}</div> : card
  })
}
