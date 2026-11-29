import type { ComponentProps } from 'react'
import { planApproval, type ApprovalView, type ItemView, type ThreadView, type TurnEntry } from '@qn/codex-client'
import type { useCodex } from '../store/codex'
import { ApprovalCard } from './ApprovalCard'
import { MessageItem, ToolGroup, TurnStopped, WorkGroup } from './MessageItem'

type MessageOptions = Omit<ComponentProps<typeof MessageItem>, 'item' | 'showStreamingDots' | 'replyTimeInSummary'>

export function ChatTranscript({
  entries, streamingId, messageKeyPrefix, groupKeyPrefix = '', anchoredUsers = false, onFork, messageOptions,
  currentStopKey, continueAction,
}: {
  entries: readonly TurnEntry[]
  streamingId?: string
  messageKeyPrefix: string
  groupKeyPrefix?: string
  anchoredUsers?: boolean
  onFork?: MessageOptions['onFork']
  messageOptions?: (item: ItemView) => MessageOptions
  currentStopKey?: string
  continueAction?: ComponentProps<typeof TurnStopped>['continueAction']
}) {
  return entries.map((entry, index) => {
    const groupKey = groupKeyPrefix + entry.key
    switch (entry.kind) {
      case 'tools': return <ToolGroup key={groupKey} items={entry.items} />
      case 'work': return <WorkGroup key={groupKey} durationMs={entry.durationMs} entries={entry.entries}
        replyCompletedAtMs={entry.reply?.completedAtMs} onFork={onFork} />
      case 'stopped': return <TurnStopped key={groupKey} durationMs={entry.durationMs}
        continueAction={entry.key === currentStopKey ? continueAction : undefined} />
      case 'item': {
        const key = messageKeyPrefix + entry.key
        const previous = entries[index - 1]
        const message = <MessageItem key={key} item={entry.item} showStreamingDots={entry.item.id === streamingId}
          replyTimeInSummary={previous?.kind === 'work' && previous.reply?.id === entry.item.id}
          onFork={onFork} {...messageOptions?.(entry.item)} />
        return anchoredUsers && entry.item.kind === 'user'
          ? <div key={key} data-turn-anchor={entry.key}>{message}</div>
          : message
      }
    }
  })
}

type ChatActions = ReturnType<typeof useCodex.getState>

export function ChatApprovals({ chat, chatKey, approvals, view, submissions, respondApproval, respondUserInput }: {
  chat: Parameters<ChatActions['respondApproval']>[0]
  chatKey: string
  approvals: readonly ApprovalView[]
  view?: ThreadView
  submissions?: ReadonlyMap<ApprovalView['requestId'], unknown>
  respondApproval: ChatActions['respondApproval']
  respondUserInput: ChatActions['respondUserInput']
}) {
  return approvals.map((approval) => <ApprovalCard
    key={JSON.stringify([chatKey, approval.requestId])}
    approval={approval}
    plan={planApproval(view, approval)?.plan}
    submitting={submissions?.has(approval.requestId)}
    onDecide={(decision) => respondApproval(chat, approval.requestId, decision)}
    onAnswer={(answers) => respondUserInput(chat, approval.requestId, answers)}
  />)
}
