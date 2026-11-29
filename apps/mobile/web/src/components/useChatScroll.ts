import { includeWorkSummary, t, type ThreadView } from '@qn/codex-client'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { chatTimeline } from '../chatGroups'
import { nearBottom } from '../composerLogic'
import { friendlyError } from '../state'

const HISTORY_BATCH_SIZE = 60

type ReadingPosition = {
  firstKey: string
  top: number
  anchor?: { key: string; offset: number }
}

function isAwayFromBottom(node: HTMLElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight > node.clientHeight / 2
}

type ChatScrollOptions = {
  chatKey: string
  timeline: ReturnType<typeof chatTimeline>
  historyCursor: ThreadView['historyCursor']
  approvalCount: number
  progress: string | null
  interrupted: boolean
  turnError: string | undefined
  pendingSteerCount: number
  loadEarlierHistory: (beforeApply: () => void) => Promise<void>
}

export function useChatScroll({
  chatKey, timeline, historyCursor, approvalCount, progress, interrupted, turnError, pendingSteerCount, loadEarlierHistory,
}: ChatScrollOptions) {
  const [historyStart, setHistoryStart] = useState<{ key: string; index: number } | null>(null)
  const [historyLoad, setHistoryLoad] = useState<{ key: string; error?: string } | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const historyScroll = useRef<{ key: string; height: number; top: number } | null>(null)
  const following = useRef(true)
  const contentRef = useRef<HTMLDivElement>(null)
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const previousChat = useRef(chatKey)
  const readingPositions = useRef(new Map<string, ReadingPosition>())

  const defaultStart = Math.max(0, timeline.length - HISTORY_BATCH_SIZE)
  const saved = readingPositions.current.get(chatKey)
  const savedStart = saved ? timeline.findIndex((entry) => entry.key === saved.firstKey) : -1
  const revealedStart = historyStart?.key === chatKey ? historyStart.index : defaultStart
  const firstVisible = includeWorkSummary(timeline, Math.min(defaultStart, revealedStart, savedStart < 0 ? defaultStart : savedStart))
  const historyLoading = historyLoad?.key === chatKey && historyLoad.error === undefined
  const historyError = historyLoad?.key === chatKey ? historyLoad.error : undefined
  // 打开会话时已有的历史直接显示，之后新到的消息才播放入场动画。
  const baseline = useRef({ key: '', count: 0, firstId: '' })
  const firstId = timeline[0]?.key
  if (firstId && baseline.current.key !== chatKey) {
    baseline.current = { key: chatKey, count: timeline.length, firstId }
  } else if (firstId && baseline.current.firstId !== firstId) {
    const inserted = timeline.findIndex((entry) => entry.key === baseline.current.firstId)
    baseline.current = { key: chatKey, count: inserted < 0 ? timeline.length : baseline.current.count + inserted, firstId }
  }

  useLayoutEffect(() => {
    const node = scrollRef.current
    if (previousChat.current !== chatKey) {
      previousChat.current = chatKey
      following.current = true
      if (node && saved && savedStart >= 0) {
        // 窗口宽度变化后消息高度可能不同，优先对齐同一条消息，再用像素位置兜底。
        const entries = contentRef.current?.querySelectorAll<HTMLElement>(':scope > [data-chat-entry]')
        const anchor = Array.from(entries ?? []).find((entry) => entry.dataset.chatEntry === saved.anchor?.key)
        node.scrollTop = saved.top
        if (anchor && saved.anchor) {
          node.scrollTop += anchor.getBoundingClientRect().top - node.getBoundingClientRect().top - saved.anchor.offset
        }
        following.current = nearBottom(node)
      }
      setAwayFromBottom(node ? isAwayFromBottom(node) && !following.current : false)
    }
    if (node && following.current) node.scrollTop = node.scrollHeight
  }, [chatKey, timeline, approvalCount, progress, interrupted, turnError, pendingSteerCount])

  useLayoutEffect(() => {
    const previous = historyScroll.current
    historyScroll.current = null
    const scroll = scrollRef.current
    if (scroll && previous?.key === chatKey) scroll.scrollTop = previous.top + scroll.scrollHeight - previous.height
  }, [chatKey, firstVisible, historyCursor])

  useLayoutEffect(() => {
    const node = scrollRef.current
    if (!node) return
    const observer = new ResizeObserver(() => {
      if (following.current) node.scrollTop = node.scrollHeight
    })
    observer.observe(node)
    // 内容自己变高（引导说明出现、卡片展开、图片加载）时也贴底，不只在条目变化时。
    if (contentRef.current) observer.observe(contentRef.current)
    return () => observer.disconnect()
  }, [])

  // 新发出的引导排在对话末尾：发出时直接滚到最新，确保能看到它和等待说明。
  const steerCount = useRef({ key: chatKey, count: pendingSteerCount })
  useEffect(() => {
    const grew = steerCount.current.key === chatKey && pendingSteerCount > steerCount.current.count
    steerCount.current = { key: chatKey, count: pendingSteerCount }
    if (grew) jumpToLatest()
  })

  function updateScroll() {
    const node = scrollRef.current
    if (!node) return
    following.current = nearBottom(node)
    const firstKey = timeline[firstVisible]?.key
    const positions = readingPositions.current
    positions.delete(chatKey)
    if (!following.current && firstKey) {
      const top = node.getBoundingClientRect().top
      const entries = contentRef.current?.querySelectorAll<HTMLElement>(':scope > [data-chat-entry]')
      const entry = Array.from(entries ?? []).find((child) => child.getBoundingClientRect().bottom > top)
      const key = entry?.dataset.chatEntry
      positions.set(chatKey, { firstKey, top: node.scrollTop,
        anchor: entry && key !== undefined ? { key, offset: entry.getBoundingClientRect().top - top } : undefined })
      if (positions.size > 50) positions.delete(positions.keys().next().value!)
    }
    // 离底部超过约半屏才显示回到底部，贴底附近的小幅滚动不闪按钮。
    const away = isAwayFromBottom(node)
    setAwayFromBottom((current) => current === away ? current : away)
  }

  async function showEarlier() {
    if (historyLoading) return
    const reveal = () => {
      if (previousChat.current !== chatKey) return
      const node = scrollRef.current
      if (node) historyScroll.current = { key: chatKey, height: node.scrollHeight, top: node.scrollTop }
      following.current = false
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

  function jumpToLatest() {
    const node = scrollRef.current
    if (!node || previousChat.current !== chatKey) return
    following.current = true
    readingPositions.current.delete(chatKey)
    node.scrollTop = node.scrollHeight
    setAwayFromBottom(false)
  }

  return {
    scrollRef, contentRef, firstVisible, historyLoading, historyError, awayFromBottom,
    enterFrom: baseline.current.key === chatKey ? baseline.current.count : Infinity,
    updateScroll, showEarlier, jumpToLatest,
  }
}
