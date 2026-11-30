import { useLayoutEffect, useRef, useState, type UIEvent } from 'react'
import { includeWorkSummary, t, type ThreadView, type TurnEntry } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { isAtBottom } from '../lib/diff'
import { friendlyError } from '../lib/errors'
import { playEnter, smoothScroll } from '../lib/motion'
import { useCodex } from '../store/codex'

const HISTORY_BATCH_SIZE = 60

export function useChatHistory({ flow, chatKey, currentTargetId, currentAgent, currentThreadId, historyCursor }: {
  flow: readonly TurnEntry[]
  chatKey: string | null
  currentTargetId: string | null
  currentAgent: AgentKind
  currentThreadId: string | null
  historyCursor?: ThreadView['historyCursor']
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const historyScroll = useRef<{ key: string | null; height: number; top: number } | null>(null)
  const turnJump = useRef<{ key: string | null; id: string } | null>(null)
  const [pinned, setPinned] = useState(true)
  const [historyStart, setHistoryStart] = useState<{ key: string | null; index: number } | null>(null)
  const [historyLoad, setHistoryLoad] = useState<{ key: string | null; error?: string } | null>(null)
  const loadEarlierHistory = useCodex((s) => s.loadEarlierHistory)
  const defaultStart = Math.max(0, flow.length - HISTORY_BATCH_SIZE)
  const firstVisible = includeWorkSummary(flow, historyStart?.key === chatKey ? Math.min(historyStart.index, defaultStart) : defaultStart)
  const visibleFlow = flow.slice(firstVisible)
  const historyLoading = historyLoad?.key === chatKey && historyLoad.error === undefined
  const historyError = historyLoad?.key === chatKey ? historyLoad.error : undefined

  const scrollAnimation = useRef<(() => void) | null>(null)
  const previousChat = useRef<{ threadId: string | null } | null>(null)
  const stopScrollAnimation = () => {
    scrollAnimation.current?.()
    scrollAnimation.current = null
  }
  useLayoutEffect(() => stopScrollAnimation, [])

  // 切换会话时回到底部，不沿用上一个会话的滚动位置。
  useLayoutEffect(() => {
    stopScrollAnimation()
    setPinned(true)
    const previous = previousChat.current
    previousChat.current = { threadId: currentThreadId }
    // 切换会话时内容淡入上浮一点；首次挂载和从草稿进入（含发出首条消息建会话）时不播，避免闪动。
    if (previous && previous.threadId !== null) playEnter(contentRef.current, { distance: 6, scale: 1, duration: 220, ease: '--qn-ease-out' })
  }, [currentTargetId, currentAgent, currentThreadId])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!pinned || !scroll || !content) return

    // 图片、折叠工具组和输入框都会改变可见范围，在浏览器绘制前跟随底部。
    const followBottom = () => {
      scroll.scrollTop = scroll.scrollHeight
    }
    followBottom()
    const observer = new ResizeObserver(followBottom)
    observer.observe(scroll)
    observer.observe(content)
    return () => observer.disconnect()
  }, [pinned, currentTargetId, currentAgent, currentThreadId])

  useLayoutEffect(() => {
    const previous = historyScroll.current
    historyScroll.current = null
    const scroll = scrollRef.current
    if (scroll && previous?.key === chatKey) scroll.scrollTop = previous.top + scroll.scrollHeight - previous.height

    const jump = turnJump.current
    turnJump.current = null
    if (!scroll || !jump || jump.key !== chatKey) return
    const anchor = [...scroll.querySelectorAll<HTMLElement>('[data-turn-anchor]')]
      .find((node) => node.dataset.turnAnchor === jump.id)
    if (anchor) {
      // 只滚动消息区，保留外层工作区和其他面板的位置。
      const top = scroll.scrollTop + anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12
      const destination = Math.max(0, Math.min(top, scroll.scrollHeight - scroll.clientHeight))
      setPinned(isAtBottom(destination, scroll.scrollHeight, scroll.clientHeight, 1))
      stopScrollAnimation()
      scrollAnimation.current = smoothScroll(scroll, () => destination, { onDone: () => { scrollAnimation.current = null } })
    }
  }, [chatKey, firstVisible, historyStart, historyCursor])

  const jumpToTurn = (id: string, index: number) => {
    turnJump.current = { key: chatKey, id }
    // 对应轮次可能在本地已读取，却还没渲染。挂载该轮次后再定位。
    setHistoryStart({ key: chatKey, index: Math.min(firstVisible, index) })
  }

  const showEarlier = async () => {
    if (historyLoading) return
    const reveal = () => {
      const scroll = scrollRef.current
      if (scroll) historyScroll.current = { key: chatKey, height: scroll.scrollHeight, top: scroll.scrollTop }
      setPinned(false)
      setHistoryStart({ key: chatKey, index: Math.max(0, firstVisible - HISTORY_BATCH_SIZE) })
    }
    if (firstVisible > 0) {
      reveal()
      return
    }
    const load = { key: chatKey }
    setHistoryLoad(load)
    try {
      await loadEarlierHistory(reveal)
      setHistoryLoad((current) => current === load ? null : current)
    } catch (error) {
      setHistoryLoad((current) => current === load ? { ...load, error: friendlyError(error, t('加载历史失败')) } : current)
    }
  }

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget
    setPinned(isAtBottom(node.scrollTop, node.scrollHeight, node.clientHeight))
  }

  /** 平滑滑到底部，到达后再贴底跟随；不播动画时立即贴底。 */
  const scrollToBottom = () => {
    stopScrollAnimation()
    const scroll = scrollRef.current
    if (!scroll) {
      setPinned(true)
      return
    }
    scrollAnimation.current = smoothScroll(scroll, () => scroll.scrollHeight - scroll.clientHeight, {
      onDone: () => {
        scrollAnimation.current = null
        setPinned(true)
      },
    })
  }

  return { scrollRef, contentRef, pinned, firstVisible, visibleFlow, historyLoading, historyError,
    jumpToTurn, showEarlier, onScroll, scrollToBottom }
}
