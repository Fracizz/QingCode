import { t } from '@qn/codex-client'
import { watchHistoryEdge } from '@qn/codex-client/browser/historyScroll'
import { useEffect, useEffectEvent, type ComponentProps, type ReactNode } from 'react'
import { ChatFind } from '../../../../desktop/src/renderer/src/components/ChatFind'
import { registerBackHandler } from '../workspace'
import { ChatFloatActions } from './ChatFloatActions'
import { Button, Empty, Note } from './ui'
import type { useChatScroll } from './useChatScroll'

type ReadingProps = Pick<ComponentProps<typeof ChatFind>, 'searchKey' | 'openRef' | 'visible' | 'items' | 'cursor' | 'loadEarlier' | 'children'> & {
  chatKey: string
  entries: readonly { key: string }[]
  scroll: ReturnType<typeof useChatScroll>
  onQuote: (text: string) => void
  label?: string
  empty: boolean
  hasEarlier?: boolean
  offline?: boolean
  refresh?: { refreshing: boolean; indicator: ReactNode }
  notice?: ReactNode
  status?: ReactNode
}

/** 对话和终端共用滚动窗口。保留内容容器的直接子节点，翻页及查找都依赖这些锚点。 */
export function ChatReadingArea({
  chatKey, entries, scroll, onQuote, label, empty, hasEarlier, offline, refresh, notice, status, visible = true, children, ...find
}: ReadingProps) {
  const { scrollRef, contentRef, firstVisible, lastVisible, historyLoading, historyError, awayFromBottom,
    updateScroll, showEarlier, showNewer, jumpToLatest, jumpToEntry } = scroll
  const canLoadEarlier = visible && !refresh?.refreshing && (firstVisible > 0 || (!!hasEarlier && !offline))
  // 断线时普通滚动仍能展开本地消息，已经到顶后的下拉留给重连。
  const watchEdge = canLoadEarlier && !historyError && !(refresh && offline)
  const onHistoryEdge = useEffectEvent(() => {
    if (watchEdge) void showEarlier()
  })
  useEffect(() => {
    const node = scrollRef.current
    if (node && watchEdge) return watchHistoryEdge(node, onHistoryEdge)
  }, [scrollRef, chatKey, watchEdge])
  return (
    <ChatFind {...find} registerBackHandler={registerBackHandler} chatKey={chatKey} visible={visible}
      entries={entries} scrollRef={scrollRef} onJump={jumpToEntry}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={scrollRef} className={refresh ? 'qn-body qn-scroll qn-pull-scroll' : 'qn-body qn-scroll'}
          onScroll={() => updateScroll(canLoadEarlier)} aria-label={label} aria-busy={refresh?.refreshing}>
          {notice}
          {empty && <Empty>{t('发送消息开始对话。')}</Empty>}
          <div ref={contentRef} className="space-y-4">
            {(firstVisible > 0 || hasEarlier) && (
              <Button variant="ghost" className="mx-auto flex" disabled={historyLoading || (offline && firstVisible === 0)}
                onClick={() => void showEarlier()}>
                {historyLoading ? t('正在加载更早消息…') : t('查看更早消息')}
              </Button>
            )}
            {historyError && <Note key={chatKey} message={historyError} tone="error" />}
            {children}
            {lastVisible < entries.length && (
              <Button variant="ghost" className="mx-auto flex" onClick={showNewer}>{t('查看较新消息')}</Button>
            )}
          </div>
        </div>
        {refresh?.indicator}
        {visible && status}
        {visible && <ChatFloatActions key={chatKey} scrollRef={scrollRef} awayFromBottom={awayFromBottom}
          jumpToLatest={jumpToLatest} onQuote={onQuote} />}
      </div>
    </ChatFind>
  )
}
