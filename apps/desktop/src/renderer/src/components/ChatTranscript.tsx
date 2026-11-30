import { useLayoutEffect, useMemo, useRef, type ComponentProps, type ReactNode } from 'react'
import { AGENT_CAPABILITIES, asyncQuestionAnswerState, asyncQuestionReply, planApproval, t, type ApprovalView, type ItemView, type ThreadView, type TurnEntry } from '@qn/codex-client'
import { playEnter } from '../lib/motion'
import { pendingSendKey, useCodex } from '../store/codex'
import type { ChatAddress } from '../store/codexState'
import { ApprovalCard } from './ApprovalCard'
import { MessageItem, ToolGroup, TurnStopped, WorkGroup } from './MessageItem'
import { UserInputCard } from './UserInputCard'

type MessageOptions = Omit<ComponentProps<typeof MessageItem>, 'item' | 'showStreamingDots' | 'replyTimeInSummary'>

const ENTER_SETTLE_MS = 400

function UserAnchor({ anchor, enter, children }: { anchor: string; enter: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  // 只看挂载那一刻：气泡从右下角上浮淡入，之后状态变化不重播。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => { if (enter) playEnter(ref.current, { distance: 10, scale: 0.96, origin: 'right bottom' }) }, [])
  return <div ref={ref} data-turn-anchor={anchor}>{children}</div>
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
      case 'tools': return <ToolGroup key={groupKey} items={entry.items} />
      case 'work': return <WorkGroup key={groupKey} durationMs={entry.durationMs} entries={entry.entries}
        replyCompletedAtMs={entry.reply?.completedAtMs} onFork={onFork} />
      case 'stopped': return <TurnStopped key={groupKey} durationMs={entry.durationMs}
        continueAction={entry.key === currentStopKey ? continueAction : undefined} />
      case 'item': {
        const key = messageKeyPrefix + entry.key
        if (chat && answerState && entry.item.kind === 'agent') {
          const questions = entry.item.asyncQuestions?.filter(({ id }) => !answerState.answered.has(id))
          if (questions?.length) return <UserInputCard key={key}
            approval={{ title: t('Agent 需要你的回答'), questions }} submitting={questions.some(({ id }) => answerState.pending.has(id))}
            offline={replyDisabled} allowSkip={false} onSubmit={(answers) => {
              const reply = asyncQuestionReply(questions, answers)
              if (reply) void send(reply, { ...chat, sideKey, mode: 'steer' })
            }} />
        }
        const previous = entries[index - 1]
        const message = <MessageItem key={key} item={entry.item} showStreamingDots={entry.item.id === streamingId}
          replyTimeInSummary={previous?.kind === 'work' && previous.reply?.id === entry.item.id}
          onFork={onFork} {...messageOptions?.(entry.item)} />
        if (!anchoredUsers || entry.item.kind !== 'user') return message
        // 只有刚发出的本地占位气泡入场；历史、其他设备发来的消息和刚切换对话时不播。
        const enter = enterSince !== undefined && entry.item.pending === true && performance.now() - enterSince > ENTER_SETTLE_MS
        return <UserAnchor key={key} anchor={entry.key} enter={enter}>{message}</UserAnchor>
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
