import { t, type TurnEntry } from '@qn/codex-client'
import { ArrowDown } from 'lucide-react'
import type { ComponentProps, ReactNode, RefObject } from 'react'
import { cn } from '../lib/cn'
import { SIDE_CHAT_CONTENT_PADDING_CLASS } from '../lib/layout'
import { BackgroundTasksPanel } from './BackgroundTasksPanel'
import type { BackgroundTasksState } from './backgroundTasksState'
import { SelectionLayer } from './SelectionLayer'
import { TurnNavigation } from './TurnNavigation'
import { ErrorNote } from './ui'
import type { useChatHistory } from './useChatHistory'

type History = ReturnType<typeof useChatHistory>
type Selection = Pick<ComponentProps<typeof SelectionLayer>, 'label' | 'layoutKey' | 'onAdd' | 'onSend' | 'onSide'>

const jumpClass = 'qn-appear qn-surface-float qn-chat-float pointer-events-auto flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-ui-sm hover:bg-qn-hover'

/** 主聊、侧聊和终端聊天共用阅读区。仅侧聊不显示轮次栏，已加载的轮次都可以定位。 */
export function ChatReadingArea({ history, turns, areaRef, contentWidthClassName, queued, pending, overlay, floatingTasks, children, ...selection }: Selection & {
  history: History
  turns?: TurnEntry[]
  areaRef?: RefObject<HTMLDivElement | null>
  contentWidthClassName: string
  queued?: boolean
  pending?: { key: string; label: string }
  overlay?: ReactNode
  floatingTasks?: BackgroundTasksState | null
  children: ReactNode
}) {
  const { scrollRef, contentRef, pinned } = history
  return (
    <div ref={areaRef} className={cn('qn-chat-area relative flex flex-1', turns ? 'min-h-12' : 'min-h-0 flex-col')}>
      <SelectionLayer {...selection} showSideAction={!!selection.onSide}
        containerRef={scrollRef} onScroll={history.onScroll}
        className={cn('qn-scroll min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges]',
          // 首条用户消息靠右，给收起的任务卡片留出一行。
          floatingTasks ? 'pt-[calc(var(--qn-under-top,0px)+var(--spacing)*10)]' : 'pt-[calc(var(--qn-under-top,0px)+var(--spacing)*2)]',
          turns ? 'px-6 [container-type:size]' : ['min-h-0', SIDE_CHAT_CONTENT_PADDING_CLASS],
          pinned && queued ? 'pb-[calc(var(--qn-under-bottom,0px)+var(--spacing)*3)]' : 'pb-[calc(var(--qn-under-bottom,0px)+var(--spacing)*6)]', pinned && '[overflow-anchor:none]')}>
        <div ref={contentRef} className={cn('mx-auto flex min-h-full min-w-0 flex-col', contentWidthClassName)}>
          {children}
        </div>
      </SelectionLayer>
      {/* 主聊换对话时保留轮次栏节点，避免合成层残影。 */}
      {turns && <TurnNavigation chatKey={history.chatKey} flow={turns} firstVisible={history.firstVisible}
        hasNewer={history.hasNewer} scrollRef={scrollRef} contentRef={contentRef} onJump={history.jumpToTurn} />}
      {overlay}
      {floatingTasks && <BackgroundTasksPanel key={floatingTasks.scope} state={floatingTasks} floating />}
      {!pinned && <div className="qn-chat-jump pointer-events-none absolute inset-x-0 bottom-3 flex flex-wrap justify-center gap-1.5">
        {pending && <button type="button" className={jumpClass} onClick={() => history.jumpToAttention(pending.key)}>
          {pending.label}
        </button>}
        <button type="button" className={jumpClass} onClick={history.scrollToBottom}>
          <ArrowDown size={14} aria-hidden /> {t('回到底部')}
        </button>
      </div>}
    </div>
  )
}

const pageClass = 'mx-auto block rounded-lg px-3 py-1.5 text-ui-md text-qn-muted hover:bg-qn-hover'

/** 后续内容尚未挂载时，不把最新轮的审批和进度显示在旧消息下方。 */
export function ChatHistoryWindow({ history, disabled, children, latest }: {
  history: History
  disabled?: boolean
  children: ReactNode
  latest: ReactNode
}) {
  return (
    // A user message after other content opens a new turn: 40px instead of the 24px used within a turn.
    <div className="space-y-6 pt-4 [&>:not([data-turn-anchor])+[data-turn-anchor]]:mt-10">
      {history.hasEarlier && <button ref={history.earlierButtonRef} type="button" className={pageClass} disabled={history.historyLoading || disabled}
        onClick={() => void history.showEarlier()}>
        {history.historyLoading ? t('正在加载更早消息…') : t('查看更早消息')}
      </button>}
      {history.historyError && <ErrorNote key={history.chatKey} message={history.historyError} variant="compact" />}
      {children}
      {history.hasNewer
        ? <button type="button" className={pageClass} onClick={history.showNewer}>{t('查看较新消息')}</button>
        : latest}
    </div>
  )
}
