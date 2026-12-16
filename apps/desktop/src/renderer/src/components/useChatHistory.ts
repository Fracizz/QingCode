import { useCallback, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react'
import { changedStreamingReply, includeWorkSummary, t, type ItemView, type ThreadView, type TurnEntry } from '@qn/codex-client'
import { isAtBottom } from '../lib/diff'
import { friendlyError } from '../lib/errors'
import { playEnter, smoothScroll } from '../lib/motion'
import { groupTurns } from '../lib/turnGroups'
import { useCodex } from '../store/codex'
import type { CodexState } from '../store/codexState'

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
  const offset = anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12
  return Math.max(0, Math.min(scroll.scrollTop + offset, bottomOf(scroll)))
}

function editingMessage(scroll: HTMLElement): boolean {
  const editor = scroll.ownerDocument.activeElement?.closest('[data-chat-revision]')
  return !!editor && scroll.contains(editor)
}

export function useChatHistory({ flow, chatKey, active = true, visible = true, animateFromThread, hasEarlier, loadEarlierHistory }: {
  flow: readonly TurnEntry[]
  chatKey: string | null
  active?: boolean
  visible?: boolean
  animateFromThread?: string | null
  hasEarlier?: boolean
  loadEarlierHistory: (beforeApply: () => void) => Promise<void>
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const historyScroll = useRef<ReadingPosition | null>(null)
  const pendingJump = useRef<ChatJump | null>(null)
  const jumpToBottom = useRef(false)
  const navigationRevision = useRef(0)
  const following = useRef(true)
  const [pinned, setPinned] = useState(true)
  const [historyStart, setHistoryStart] = useState<WindowStart | null>(null)
  const [historyLoad, setHistoryLoad] = useState<{ key: string | null; error?: string } | null>(null)
  const defaultStart = Math.max(0, flow.length - HISTORY_BATCH_SIZE)
  const requested = historyStart?.chatKey === chatKey ? positionOf(flow, historyStart) : defaultStart
  const minimum = pinned ? flow.length - MAX_MOUNTED_HISTORY : 0
  const start = Math.min(defaultStart, Math.max(0, minimum, requested))
  const firstVisible = includeWorkSummary(flow, start)
  const end = pinned ? flow.length : Math.min(flow.length, firstVisible + MAX_MOUNTED_HISTORY)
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

  useLayoutEffect(() => {
    const previous = previousChat.current
    if (previous?.key === chatKey && previous.active === active && previous.threadId === animateFromThread) return stopScrollAnimation
    previousChat.current = { key: chatKey, active, threadId: animateFromThread }
    follow(true)
    setHistoryStart(null)
    setHistoryLoad(null)
    historyScroll.current = null
    pendingJump.current = null
    jumpToBottom.current = false
    navigationRevision.current++
    // 草稿进入正式会话时不播，避免首条消息闪动。
    if (active && visible && previous?.threadId && previous.active && previous.key !== chatKey) {
      playEnter(contentRef.current, { distance: 6, scale: 1, duration: 220, ease: '--qn-ease-out' })
    }
    return stopScrollAnimation
  }, [chatKey, active, visible, animateFromThread, follow, stopScrollAnimation])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!visible || !scroll || !content || typeof ResizeObserver === 'undefined') return
    // 图片、折叠工具组和输入框都能改变视口，只有正在跟随最新消息时才自动贴底。
    const observer = new ResizeObserver(() => {
      if (following.current && !editingMessage(scroll)) scroll.scrollTop = bottomOf(scroll)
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
        const delta = anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - previous.offset
        scroll.scrollTop += delta
      } else scroll.scrollTop = 0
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
          onDone: () => {
            scrollAnimation.current = null
            follow(!hasNewer && isAtBottom(destination, scroll.scrollHeight, scroll.clientHeight, 1))
          },
        })
      }
    } else if (following.current && !hasNewer && !editingMessage(scroll)) scroll.scrollTop = bottomOf(scroll)
  }, [flow, chatKey, active, visible, historyStart, hasEarlier, hasNewer, bottom, follow, stopScrollAnimation])

  const setStart = (index: number, offset = 0) => {
    setHistoryStart({ chatKey, index, key: flow[index]?.key, offset })
  }

  const rememberPosition = () => {
    const scroll = scrollRef.current
    const top = scroll?.getBoundingClientRect().top ?? 0
    const anchor = Array.from(contentRef.current?.querySelectorAll<HTMLElement>('[data-chat-entry]') ?? [])
      .find((entry) => entry.getBoundingClientRect().bottom >= top)
    historyScroll.current = { chatKey, key: anchor?.dataset.chatEntry, offset: anchor && anchor.getBoundingClientRect().top - top }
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
    if (historyLoading) return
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
    setHistoryLoad(load)
    try {
      await loadEarlierHistory(reveal)
      setHistoryLoad((current) => current === load ? null : current)
    } catch (error) {
      setHistoryLoad((current) => current === load ? { ...load, error: friendlyError(error, t('加载历史失败')) } : current)
    }
  }

  const showNewer = () => {
    navigationRevision.current++
    stopScrollAnimation()
    rememberPosition()
    follow(false)
    setStart(Math.min(defaultStart, firstVisible + HISTORY_BATCH_SIZE))
  }

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (!visible) return
    const node = event.currentTarget
    const atLatest = !hasNewer && isAtBottom(node.scrollTop, node.scrollHeight, node.clientHeight)
    if (following.current && !atLatest) setStart(firstVisible)
    if (!following.current && atLatest) navigationRevision.current++
    follow(atLatest)
  }

  /** 从历史窗口回到最新消息时先挂载末尾，再平滑滚动。 */
  const scrollToBottom = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    navigationRevision.current++
    if (hasNewer) {
      stopScrollAnimation()
      follow(false)
      jumpToBottom.current = true
      setHistoryStart(null)
    } else bottom(scroll)
  }, [hasNewer, bottom, follow, stopScrollAnimation])

  return {
    chatKey, scrollRef, contentRef, pinned, firstVisible, visibleFlow, hasEarlier: firstVisible > 0 || hasEarlier,
    hasNewer, historyLoading, historyError, stopScrollAnimation,
    jumpToTurn, jumpToEntry, jumpToAttention, showEarlier, showNewer, onScroll, scrollToBottom,
  }
}
