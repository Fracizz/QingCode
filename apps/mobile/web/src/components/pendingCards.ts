import { useEffect, useState, type RefObject } from 'react'

/** 消息流里待回答、待审批卡片的标记（ChatTranscript 写入），悬浮入口按它判断可见性并定位。 */
const PENDING_CARD_SELECTOR = '[data-pending-card]'

type Span = { top: number; bottom: number }

/** 卡片露出至少 MIN_VISIBLE 像素才算用户看得到；只露一条边时仍提示。 */
const MIN_VISIBLE = 48

export function anyCardInView(viewport: Span, cards: readonly Span[]): boolean {
  return cards.some((card) => Math.min(card.bottom, viewport.bottom) - Math.max(card.top, viewport.top)
    >= Math.min(MIN_VISIBLE, card.bottom - card.top))
}

function pendingCards(scroll: HTMLElement): HTMLElement[] {
  return [...scroll.querySelectorAll<HTMLElement>(PENDING_CARD_SELECTOR)]
}

/**
 * 跟踪待处理卡片是否已在对话区内可见。卡片不在当前渲染窗口里（历史分页）时视为不可见。
 * 滚动、尺寸变化和卡片增减都会重新判断。
 */
export function usePendingCardsInView(scrollRef: RefObject<HTMLElement | null>, count: number): boolean {
  const [inView, setInView] = useState(false)
  useEffect(() => {
    const scroll = scrollRef.current
    if (!scroll || count === 0) {
      setInView(false)
      return
    }
    let frame = 0
    const check = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const viewport = scroll.getBoundingClientRect()
        setInView(anyCardInView(viewport, pendingCards(scroll).map((card) => card.getBoundingClientRect())))
      })
    }
    check()
    scroll.addEventListener('scroll', check, { passive: true })
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check)
    resize?.observe(scroll)
    // 卡片随流式输出、翻页挂载或卸载，节点变化后再判断一次。
    const mutation = typeof MutationObserver === 'undefined' ? null : new MutationObserver(check)
    mutation?.observe(scroll, { childList: true, subtree: true })
    return () => {
      cancelAnimationFrame(frame)
      scroll.removeEventListener('scroll', check)
      resize?.disconnect()
      mutation?.disconnect()
    }
  }, [scrollRef, count])
  return inView
}

/** 滚到最早一张待处理卡片；不在渲染窗口时先回到最新，再在下一帧定位（待处理项都在最新一轮）。 */
export function scrollToPendingCard(scroll: HTMLElement | null, jumpToLatest: () => void) {
  const reveal = () => {
    const card = scroll && pendingCards(scroll)[0]
    card?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    return !!card
  }
  if (reveal()) return
  jumpToLatest()
  requestAnimationFrame(() => { reveal() })
}

/** 只在卡片离屏时给出入口，由用户决定是否离开正在阅读的消息。 */
export function usePendingAttention(scrollRef: RefObject<HTMLElement | null>, jumpToLatest: () => void, count: number, questions: boolean) {
  const inView = usePendingCardsInView(scrollRef, count)
  return count > 0 && !inView ? {
    kind: questions ? 'answer' as const : 'approval' as const,
    count,
    onClick: () => scrollToPendingCard(scrollRef.current, jumpToLatest),
  } : null
}
