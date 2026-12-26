import { approachingHistoryStart, includeWorkSummary, t, type ThreadView } from '@qn/codex-client'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { nearBottom } from '../composerLogic'
import type { ReadingPosition } from '../offlineHistory'
import { friendlyError } from '../state'

const HISTORY_BATCH_SIZE = 60
const MAX_MOUNTED_HISTORY = 3 * HISTORY_BATCH_SIZE

function findAnchor(content: HTMLElement | null, top: number): HTMLElement | undefined {
  const entries = content?.querySelectorAll<HTMLElement>(':scope > [data-chat-entry]')
  if (!entries?.length) return
  let low = 0
  let high = entries.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (entries[middle]!.getBoundingClientRect().bottom <= top) low = middle + 1
    else high = middle
  }
  return entries[low]
}

function isAwayFromBottom(node: HTMLElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight > node.clientHeight / 2
}

type ChatScrollOptions = {
  chatKey: string
  timeline: Parameters<typeof includeWorkSummary>[0]
  historyCursor: ThreadView['historyCursor']
  approvalCount: number
  progress: string | null
  interrupted: boolean
  turnError: string | undefined
  pendingSteerCount: number
  loadEarlierHistory: (beforeApply: () => void) => Promise<void>
  readingPosition?: ReadingPosition
  saveReadingPosition?: (position: ReadingPosition | undefined) => void
}

export function useChatScroll({
  chatKey, timeline, historyCursor, approvalCount, progress, interrupted, turnError, pendingSteerCount, loadEarlierHistory,
  readingPosition, saveReadingPosition,
}: ChatScrollOptions) {
  const [historyStart, setHistoryStart] = useState<{ key: string; index: number; entry?: string; offset?: number } | null>(null)
  const [historyLoad, setHistoryLoad] = useState<{ key: string; error?: string } | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const historyScroll = useRef<{ key: string; anchor?: ReadingPosition['anchor'] } | null>(null)
  const following = useRef(true)
  const contentRef = useRef<HTMLDivElement>(null)
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const previousTop = useRef(0)
  const loadingPage = useRef<{ key: string | null } | null>(null)
  const navigationRevision = useRef(0)
  const previousChat = useRef(chatKey)
  const readingPositions = useRef(new Map<string, ReadingPosition>())
  const positionedChats = useRef(new Set<string>())
  const unsavedPosition = useRef<{ timer: ReturnType<typeof setTimeout>; save: () => void } | null>(null)

  function savePositionNow() {
    const pending = unsavedPosition.current
    if (!pending) return
    clearTimeout(pending.timer)
    unsavedPosition.current = null
    pending.save()
  }

  function rememberPosition(position: ReadingPosition | undefined) {
    positionedChats.current.add(chatKey)
    if (!saveReadingPosition) return
    clearTimeout(unsavedPosition.current?.timer)
    unsavedPosition.current = { timer: setTimeout(savePositionNow, 250), save: () => saveReadingPosition(position) }
  }

  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') savePositionNow() }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      savePositionNow()
    }
  }, [chatKey])

  const defaultStart = Math.max(0, timeline.length - HISTORY_BATCH_SIZE)
  const storedPosition = readingPosition && !positionedChats.current.has(chatKey) ? readingPosition : undefined
  const saved = readingPositions.current.get(chatKey) ?? storedPosition
  const savedFirst = saved ? timeline.findIndex((entry) => entry.key === saved.firstKey) : -1
  const savedAnchor = saved?.anchor ? timeline.findIndex((entry) => entry.key === saved.anchor?.key) : -1
  const savedStart = savedFirst >= 0 ? savedFirst : savedAnchor >= 0 ? Math.max(0, savedAnchor - HISTORY_BATCH_SIZE / 2) : -1
  // 搜索会继续向前载入历史，用起始消息 ID 保持结果所在的窗口。
  const startEntry = historyStart?.key === chatKey ? historyStart.entry : undefined
  const anchoredStart = startEntry ? timeline.findIndex((entry) => entry.key === startEntry) : -1
  const revealedStart = anchoredStart >= 0 ? Math.max(0, anchoredStart + (historyStart?.offset ?? 0))
    : historyStart?.key === chatKey ? historyStart.index : defaultStart
  const requestedStart = Math.min(defaultStart, revealedStart, savedStart < 0 ? defaultStart : savedStart)
  // 翻阅过旧页再回到末尾后，实时增长的时间线仍必须把最新消息留在挂载范围里。
  const followingTail = following.current && previousChat.current === chatKey && savedStart < 0
  const firstVisible = includeWorkSummary(timeline, followingTail
    ? Math.max(requestedStart, timeline.length - MAX_MOUNTED_HISTORY) : requestedStart)
  const end = followingTail ? timeline.length : Math.min(timeline.length, firstVisible + MAX_MOUNTED_HISTORY)
  const lastVisible = includeWorkSummary(timeline, end) < end ? end + 1 : end
  const hasNewer = lastVisible < timeline.length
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
    if (previousChat.current !== chatKey || (storedPosition && savedStart >= 0)) {
      navigationRevision.current++
      previousChat.current = chatKey
      following.current = true
      if (node && saved && savedStart >= 0) {
        // 窗口宽度变化后消息高度可能不同，优先对齐同一条消息，再用像素位置兜底。
        node.scrollTop = saved.top
        alignPosition(node, saved.anchor)
        following.current = !hasNewer && nearBottom(node)
        if (storedPosition) {
          readingPositions.current.set(chatKey, storedPosition)
          positionedChats.current.add(chatKey)
        }
      }
      setAwayFromBottom(node ? (hasNewer || isAwayFromBottom(node)) && !following.current : false)
    } else if (node && !following.current && !historyScroll.current) {
      // 断线补齐替换时间线后，仍对齐原来正在看的条目。
      alignPosition(node, saved?.anchor)
    }
    if (node && following.current && !hasNewer) node.scrollTop = node.scrollHeight
    if (node) previousTop.current = node.scrollTop
    if (node && !following.current) setAwayFromBottom(hasNewer || isAwayFromBottom(node))
  }, [chatKey, timeline, firstVisible, lastVisible, approvalCount, progress, interrupted, turnError, pendingSteerCount, storedPosition])

  useLayoutEffect(() => {
    const previous = historyScroll.current
    historyScroll.current = null
    const scroll = scrollRef.current
    if (scroll && previous?.key === chatKey) {
      if (!alignPosition(scroll, previous.anchor)) scroll.scrollTop = 0
      previousTop.current = scroll.scrollTop
    }
  }, [chatKey, firstVisible, historyCursor, historyStart])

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

  function alignPosition(node: HTMLElement, position: ReadingPosition['anchor']): boolean {
    if (!position) return false
    const entries = contentRef.current?.querySelectorAll<HTMLElement>(':scope > [data-chat-entry]')
    const anchor = Array.from(entries ?? []).find((entry) => entry.dataset.chatEntry === position.key)
    if (!anchor) return false
    node.scrollTop += anchor.getBoundingClientRect().top - node.getBoundingClientRect().top - position.offset
    return true
  }

  function updateScroll(canLoadEarlier = false) {
    const node = scrollRef.current
    if (!node) return
    const atLatest = !hasNewer && nearBottom(node)
    if (!following.current && atLatest) navigationRevision.current++
    following.current = atLatest
    const firstKey = timeline[firstVisible]?.key
    const positions = readingPositions.current
    positions.delete(chatKey)
    if (!following.current && firstKey) {
      const top = node.getBoundingClientRect().top
      const entry = findAnchor(contentRef.current, top)
      const key = entry?.dataset.chatEntry
      positions.set(chatKey, { firstKey, top: node.scrollTop,
        anchor: entry && key !== undefined ? { key, offset: entry.getBoundingClientRect().top - top } : undefined })
      if (positions.size > 50) positions.delete(positions.keys().next().value!)
    }
    rememberPosition(positions.get(chatKey))
    // 离底部超过约半屏才显示回到底部，贴底附近的小幅滚动不闪按钮。
    const away = hasNewer || isAwayFromBottom(node)
    setAwayFromBottom((current) => current === away ? current : away)
    const approaching = approachingHistoryStart(previousTop.current, node.scrollTop, atLatest)
    previousTop.current = node.scrollTop
    if (approaching && canLoadEarlier && !historyError) void showEarlier()
  }

  async function showEarlier() {
    if (historyLoading || loadingPage.current?.key === chatKey) return
    const revision = navigationRevision.current
    const reveal = () => {
      if (previousChat.current !== chatKey || revision !== navigationRevision.current) return
      const node = scrollRef.current
      const top = node?.getBoundingClientRect().top ?? 0
      const anchor = findAnchor(contentRef.current, top)
      const key = anchor?.dataset.chatEntry
      historyScroll.current = { key: chatKey,
        ...(anchor && key !== undefined ? { anchor: { key, offset: anchor.getBoundingClientRect().top - top } } : {}) }
      following.current = false
      // 一页可能超过整个挂载窗口。从原首条往前展示一批，保留正在阅读的消息。
      setHistoryStart({ key: chatKey, index: Math.max(0, firstVisible - HISTORY_BATCH_SIZE),
        entry: timeline[firstVisible]?.key, offset: -HISTORY_BATCH_SIZE })
    }
    if (firstVisible > 0) {
      reveal()
      return
    }
    const load = { key: chatKey }
    loadingPage.current = load
    setHistoryLoad(load)
    try {
      await loadEarlierHistory(reveal)
      setHistoryLoad((current) => current === load ? null : current)
    } catch (error) {
      setHistoryLoad((current) => current === load ? { ...load, error: friendlyError(error, t('加载历史失败')) } : current)
    } finally {
      if (loadingPage.current === load) loadingPage.current = null
    }
  }

  function showNewer() {
    navigationRevision.current++
    readingPositions.current.delete(chatKey)
    rememberPosition(undefined)
    historyScroll.current = { key: chatKey }
    setHistoryStart({ key: chatKey, index: Math.min(defaultStart, firstVisible + HISTORY_BATCH_SIZE) })
  }

  function jumpToEntry(key: string) {
    const index = timeline.findIndex((entry) => entry.key === key)
    if (index < 0 || previousChat.current !== chatKey) return
    navigationRevision.current++
    following.current = false
    readingPositions.current.delete(chatKey)
    positionedChats.current.add(chatKey)
    historyScroll.current = { key: chatKey, anchor: { key, offset: 12 } }
    const start = Math.max(0, index - HISTORY_BATCH_SIZE / 2)
    setHistoryStart({ key: chatKey, index: start, entry: timeline[start]?.key })
  }

  function jumpToLatest() {
    const node = scrollRef.current
    if (!node || previousChat.current !== chatKey) return
    navigationRevision.current++
    following.current = true
    historyScroll.current = null
    readingPositions.current.delete(chatKey)
    rememberPosition(undefined)
    setHistoryStart(null)
    node.scrollTop = node.scrollHeight
    setAwayFromBottom(false)
  }

  return {
    scrollRef, contentRef, firstVisible, lastVisible, historyLoading, historyError, awayFromBottom,
    enterFrom: baseline.current.key === chatKey ? baseline.current.count : Infinity,
    updateScroll, showEarlier, showNewer, jumpToLatest, jumpToEntry,
  }
}
