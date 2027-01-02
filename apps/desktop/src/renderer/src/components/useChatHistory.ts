import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react'
import { watchHistoryEdge } from '@qn/codex-client/browser/historyScroll'
import { approachingHistoryStart, changedStreamingReply, includeWorkSummary, t, type ItemView, type ThreadView, type TurnEntry } from '@qn/codex-client'
import { isAtBottom } from '../lib/diff'
import { friendlyError } from '../lib/errors'
import { coveredTop } from '../lib/glass'
import { MOTION_LONG, playEnter, smoothScroll } from '../lib/motion'
import { groupTurns } from '../lib/turnGroups'
import { useCodex } from '../store/codex'
import type { CodexState } from '../store/codexState'
import { flushReadingPositions, readingPosition, rememberReadingPosition, type ChatReadingPosition } from '../lib/chatReadingPositions'

const HISTORY_BATCH_SIZE = 60
const MAX_MOUNTED_HISTORY = 3 * HISTORY_BATCH_SIZE

/** 隐藏时保留已显示的内容和滚动节点，返回时直接使用最新状态。 */
export function useVisibleChatState<T>(key: string | null, visible: boolean, select: (state: CodexState) => T | undefined) {
  const last = useRef<{ key: string | null; value: T | undefined }>(undefined)
  const value = useCodex((state) => visible ? select(state) : last.current?.key === key ? last.current.value : undefined)
  useLayoutEffect(() => {
    if (visible) last.current = { key, value }
  }, [key, value, visible])
  return value
}

export function useChatTimeline(
  items: readonly ItemView[], turns: ThreadView['turns'], running: boolean, includeSubagents = false,
) {
  const previousFlow = useRef<{ items: readonly ItemView[]; turns: ThreadView['turns']; running: boolean; entries: TurnEntry[] }>(undefined)
  return useMemo(() => {
    const previous = previousFlow.current
    const tail = running && previous?.running && previous.turns === turns ? changedStreamingReply(items, previous.items) : undefined
    const last = previous?.entries.at(-1)
    const entries = tail && last?.kind === 'item' && last.key === tail.id
      ? [...previous!.entries.slice(0, -1), { ...last, item: tail }]
      : groupTurns(items, turns, running, { includeSubagents })
    previousFlow.current = { items, turns, running, entries }
    return entries
  }, [items, turns, running, includeSubagents])
}

type WindowStart = { chatKey: string | null; index: number; key?: string; offset?: number }
type ReadingPosition = { chatKey: string | null; key?: string; offset?: number }
type ChatJump = { id: string; anchor: 'turnAnchor' | 'chatEntry' | 'chatAttention' }

function positionOf(flow: readonly TurnEntry[], start: WindowStart): number {
  const { key, index, offset = 0 } = start
  if (key === undefined || flow[index]?.key === key) return index + offset
  const current = flow.findIndex((entry) => entry.key === key)
  return (current < 0 ? index : current) + offset
}

function bottomOf(scroll: HTMLElement): number {
  return Math.max(0, scroll.scrollHeight - scroll.clientHeight)
}

function chatAnchorTop(scroll: HTMLElement, anchor: HTMLElement): number {
  const offset = anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - coveredTop(scroll) - 12
  return Math.max(0, Math.min(scroll.scrollTop + offset, bottomOf(scroll)))
}

function pauseAutoScroll(scroll: HTMLElement): boolean {
  // 拖选、复制和写批注时让正文留在鼠标下方，其他面板的选区不影响本对话。
  if (scroll.hasAttribute('data-qn-select-scope')) return true
  const document = scroll.ownerDocument
  const selection = document.getSelection()
  if (selection && !selection.isCollapsed && scroll.contains(selection.anchorNode)) return true
  const editor = document.activeElement?.closest('[data-chat-revision], [data-qn-selection]')
  return !!editor && scroll.contains(editor)
}

/** 按可见条目的下沿二分，滚动时无需测量整页。 */
function visibleAnchor(scroll: HTMLElement, content: HTMLElement | null): ChatReadingPosition | undefined {
  const entries = content?.querySelectorAll<HTMLElement>('[data-chat-entry]')
  if (!entries?.length) return
  const top = scroll.getBoundingClientRect().top
  const visibleTop = top + coveredTop(scroll)
  let low = 0
  let high = entries.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (entries[middle]!.getBoundingClientRect().bottom <= visibleTop) low = middle + 1
    else high = middle
  }
  const entry = entries[low]
  const key = entry?.dataset.chatEntry
  if (entry && key !== undefined) return { key, offset: entry.getBoundingClientRect().top - top }
}

export function useChatHistory({ flow, chatKey, readingKey, active = true, visible = true, animateFromThread, hasEarlier, loadEarlierHistory }: {
  flow: readonly TurnEntry[]
  chatKey: string | null
  /** 仅有持久会话标识的主聊记住阅读位置。 */
  readingKey?: string | null
  active?: boolean
  visible?: boolean
  animateFromThread?: string | null
  hasEarlier?: boolean
  loadEarlierHistory: (beforeApply: () => void) => Promise<void>
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const earlierButtonRef = useRef<HTMLButtonElement>(null)
  const previousTop = useRef(0)
  const loadingPage = useRef<{ key: string | null } | null>(null)
  const historyScroll = useRef<ReadingPosition | null>(null)
  const pendingJump = useRef<ChatJump | null>(null)
  const jumpToBottom = useRef(false)
  const navigationRevision = useRef(0)
  const following = useRef(true)
  const [pinned, setPinned] = useState(true)
  const [historyStart, setHistoryStart] = useState<WindowStart | null>(null)
  const [historyLoad, setHistoryLoad] = useState<{ key: string | null; error?: string } | null>(null)
  const defaultStart = Math.max(0, flow.length - HISTORY_BATCH_SIZE)
  const positioned = useRef<string | null>(null)
  // 等到会话可见且首批消息已收到，直接挂载锚点所在窗口，避免先解析并挂载末页。
  const restoreKey = visible && active && flow.length && readingKey && positioned.current !== readingKey ? readingKey : null
  const saved = restoreKey ? readingPosition(restoreKey) : undefined
  const savedIndex = saved ? flow.findIndex((entry) => entry.key === saved.key) : -1
  const requested = historyStart?.chatKey === chatKey ? positionOf(flow, historyStart) : defaultStart
  const minimum = pinned ? flow.length - MAX_MOUNTED_HISTORY : 0
  const start = savedIndex < 0 ? Math.min(defaultStart, Math.max(0, minimum, requested))
    : savedIndex >= defaultStart ? defaultStart : Math.max(0, savedIndex - HISTORY_BATCH_SIZE / 2)
  const firstVisible = includeWorkSummary(flow, start)
  const end = pinned && savedIndex < 0 ? flow.length : Math.min(flow.length, firstVisible + MAX_MOUNTED_HISTORY)
  const lastVisible = includeWorkSummary(flow, end) < end ? end + 1 : end
  const hasNewer = lastVisible < flow.length
  const visibleFlow = useMemo(() => flow.slice(firstVisible, lastVisible), [flow, firstVisible, lastVisible])
  const historyLoading = historyLoad?.key === chatKey && historyLoad.error === undefined
  const historyError = historyLoad?.key === chatKey ? historyLoad.error : undefined

  const scrollAnimation = useRef<(() => void) | null>(null)
  const previousChat = useRef<{ key: string | null; active: boolean; threadId?: string | null }>(undefined)
  const stopScrollAnimation = useCallback(() => {
    scrollAnimation.current?.()
    scrollAnimation.current = null
  }, [])
  const follow = useCallback((next: boolean) => {
    following.current = next
    setPinned(next)
  }, [])

  const remember = !!readingKey
  useEffect(() => {
    if (!remember) return
    window.addEventListener('pagehide', flushReadingPositions)
    return () => {
      window.removeEventListener('pagehide', flushReadingPositions)
      flushReadingPositions()
    }
  }, [remember])

  useLayoutEffect(() => {
    const previous = previousChat.current
    if (previous?.key === chatKey && previous.active === active && previous.threadId === animateFromThread) return stopScrollAnimation
    previousChat.current = { key: chatKey, active, threadId: animateFromThread }
    previousTop.current = 0
    positioned.current = null
    follow(true)
    setHistoryStart(null)
    setHistoryLoad(null)
    historyScroll.current = null
    pendingJump.current = null
    jumpToBottom.current = false
    navigationRevision.current++
    // 草稿进入正式会话时不播，避免首条消息闪动。
    if (savedIndex < 0 && active && visible && previous?.threadId && previous.active && previous.key !== chatKey) {
      playEnter(contentRef.current, { distance: 6, scale: 1, duration: MOTION_LONG, ease: '--qn-ease-out' })
    }
    return stopScrollAnimation
  }, [chatKey, active, visible, animateFromThread, follow, stopScrollAnimation])

  useLayoutEffect(() => {
    if (!restoreKey) return
    positioned.current = restoreKey
    if (!saved) return
    // 回退、归档或重启后只收到最近一页：锚点已不在时沿用默认贴底，不按旧索引猜测。
    if (savedIndex < 0) {
      rememberReadingPosition(restoreKey)
      return
    }
    follow(false)
    setHistoryStart({ chatKey, index: firstVisible, key: flow[firstVisible]?.key })
    historyScroll.current = { chatKey, ...saved }
  }, [restoreKey, saved, savedIndex, chatKey, firstVisible, flow, follow])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!visible || !scroll || !content || typeof ResizeObserver === 'undefined') return
    // 图片、折叠工具组和输入框都能改变视口，只有正在跟随最新消息时才自动贴底。
    const observer = new ResizeObserver(() => {
      if (following.current && !pauseAutoScroll(scroll)) {
        scroll.scrollTop = bottomOf(scroll)
        previousTop.current = scroll.scrollTop
      }
    })
    observer.observe(scroll)
    observer.observe(content)
    return () => {
      observer.disconnect()
      stopScrollAnimation()
    }
  }, [active, visible, stopScrollAnimation])

  const bottom = useCallback((scroll: HTMLElement) => {
    stopScrollAnimation()
    scrollAnimation.current = smoothScroll(scroll, () => bottomOf(scroll), {
      onDone: () => {
        scrollAnimation.current = null
        follow(true)
      },
    })
  }, [follow, stopScrollAnimation])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (!visible || !scroll) return
    if (jumpToBottom.current) {
      jumpToBottom.current = false
      bottom(scroll)
      return
    }

    const previous = historyScroll.current
    historyScroll.current = null
    if (previous?.chatKey === chatKey) {
      const anchor = Array.from(contentRef.current?.querySelectorAll<HTMLElement>('[data-chat-entry]') ?? [])
        .find((entry) => entry.dataset.chatEntry === previous.key)
      if (anchor && previous.offset !== undefined) {
        const bounds = anchor.getBoundingClientRect()
        // 切回后工具组可能已收起、窗口也可能变宽，不把短消息滚出视口。
        const offset = restoreKey && bounds.height + previous.offset <= 0 ? 0 : previous.offset
        const delta = bounds.top - scroll.getBoundingClientRect().top - offset
        scroll.scrollTop += delta
      } else scroll.scrollTop = 0
      previousTop.current = scroll.scrollTop
      if (restoreKey && !hasNewer && isAtBottom(scroll.scrollTop, scroll.scrollHeight, scroll.clientHeight)) {
        rememberReadingPosition(restoreKey)
        follow(true)
      }
    }

    const jump = pendingJump.current
    pendingJump.current = null
    if (jump) {
      const selector = { turnAnchor: '[data-turn-anchor]', chatEntry: '[data-chat-entry]', chatAttention: '[data-chat-attention]' }[jump.anchor]
      const anchor = Array.from(contentRef.current?.querySelectorAll<HTMLElement>(selector) ?? [])
        .find((node) => node.dataset[jump.anchor] === jump.id)
      if (anchor) {
        if (jump.anchor !== 'turnAnchor') anchor.focus({ preventScroll: true })
        const destination = chatAnchorTop(scroll, anchor)
        stopScrollAnimation()
        scrollAnimation.current = smoothScroll(scroll, () => destination, {
          // 搜索和刻度跳转经过顶部时不触发翻页。
          onStep: () => { previousTop.current = scroll.scrollTop },
          onDone: () => {
            scrollAnimation.current = null
            follow(!hasNewer && isAtBottom(destination, scroll.scrollHeight, scroll.clientHeight, 1))
          },
        })
      }
    } else if (following.current && !hasNewer && !pauseAutoScroll(scroll)) {
      scroll.scrollTop = bottomOf(scroll)
      previousTop.current = scroll.scrollTop
    }
  }, [flow, chatKey, active, visible, historyStart, hasEarlier, hasNewer, bottom, follow, stopScrollAnimation])

  const setStart = (index: number, offset = 0) => {
    setHistoryStart({ chatKey, index, key: flow[index]?.key, offset })
  }

  const rememberPosition = () => {
    const scroll = scrollRef.current
    historyScroll.current = { chatKey, ...(scroll && visibleAnchor(scroll, contentRef.current)) }
  }

  const jumpTo = (jump: ChatJump, index: number) => {
    navigationRevision.current++
    follow(false)
    pendingJump.current = jump
    if (index < firstVisible || index >= lastVisible) {
      historyScroll.current = { chatKey }
      setStart(Math.max(0, index - Math.floor(HISTORY_BATCH_SIZE / 2)))
    } else setStart(firstVisible)
  }

  const jumpToTurn = (id: string, index: number) => jumpTo({ id, anchor: 'turnAnchor' }, index)
  const jumpToEntry = (id: string) => {
    const index = flow.findIndex((entry) => entry.key === id)
    if (index >= 0) jumpTo({ id, anchor: 'chatEntry' }, index)
  }
  const jumpToAttention = (id: string) => jumpTo({ id, anchor: 'chatAttention' }, flow.length - 1)

  const showEarlier = async () => {
    if (historyLoading || loadingPage.current?.key === chatKey) return
    const revision = ++navigationRevision.current
    const reveal = () => {
      if (navigationRevision.current !== revision) return
      stopScrollAnimation()
      rememberPosition()
      follow(false)
      // 按旧首条消息定位。服务端补来的整页可能正好改变这条消息的索引。
      setStart(firstVisible, -HISTORY_BATCH_SIZE)
    }
    if (firstVisible > 0) {
      reveal()
      return
    }
    if (!hasEarlier) return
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

  const showNewer = () => {
    navigationRevision.current++
    stopScrollAnimation()
    rememberPosition()
    follow(false)
    setStart(Math.min(defaultStart, firstVisible + HISTORY_BATCH_SIZE))
  }

  const autoLoadEarlier = () => {
    if (visible && active && !historyError && earlierButtonRef.current?.disabled === false) void showEarlier()
  }
  const onHistoryEdge = useEffectEvent(autoLoadEarlier)
  useEffect(() => {
    const node = scrollRef.current
    if (visible && active && node) return watchHistoryEdge(node, onHistoryEdge)
  }, [chatKey, active, visible])

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (!visible) return
    const node = event.currentTarget
    const atLatest = !hasNewer && isAtBottom(node.scrollTop, node.scrollHeight, node.clientHeight)
    // 贴底触发的 scroll 可能晚于图片或 Markdown 排版，此时高度已变，滚动位置却没动。
    // 留给 ResizeObserver 继续贴底，避免把这次事件误记成用户上翻。
    if (following.current && !atLatest && node.scrollTop === previousTop.current) return
    if (readingKey && positioned.current === readingKey && flow.length) {
      rememberReadingPosition(readingKey, atLatest ? undefined : visibleAnchor(node, contentRef.current))
    }
    if (following.current && !atLatest) setStart(firstVisible)
    if (!following.current && atLatest) navigationRevision.current++
    follow(atLatest)
    const approaching = approachingHistoryStart(previousTop.current, node.scrollTop, atLatest)
    previousTop.current = node.scrollTop
    if (approaching) autoLoadEarlier()
  }

  /** 从历史窗口回到最新消息时先挂载末尾，再平滑滚动。 */
  const scrollToBottom = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    if (readingKey) rememberReadingPosition(readingKey)
    navigationRevision.current++
    if (hasNewer) {
      stopScrollAnimation()
      follow(false)
      jumpToBottom.current = true
      setHistoryStart(null)
    } else bottom(scroll)
  }, [hasNewer, bottom, follow, stopScrollAnimation, readingKey])

  return {
    chatKey, scrollRef, contentRef, earlierButtonRef, pinned, firstVisible, visibleFlow, hasEarlier: firstVisible > 0 || hasEarlier,
    hasNewer, historyLoading, historyError, stopScrollAnimation,
    jumpToTurn, jumpToEntry, jumpToAttention, showEarlier, showNewer, onScroll, scrollToBottom,
  }
}
