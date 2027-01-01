import { t } from '@qn/codex-client'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { adjacentOffset, dragOffset, selectionAt, selectionRects, type MessageSelection } from '../messageSelection'
import { useMessageHold, type MessageAnchor } from './HoldMenu'

// 仅阻止手柄拖动触发浏览器惯性滚动，否则松手后的第一次点击会被用来停止滚动。
function captureHandleTouch(button: HTMLButtonElement | null) {
  if (!button) return
  const prevent = (event: TouchEvent) => { if (event.cancelable) event.preventDefault() }
  button.addEventListener('touchstart', prevent, { passive: false })
  return () => button.removeEventListener('touchstart', prevent)
}

/** 选区画在弹层内，底下的原文仍由 Markdown 和流式渲染负责。 */
export function useInlineSelection(body: RefObject<HTMLElement | null> | undefined) {
  const [menu, setMenu] = useState<MessageAnchor | null>(null)
  const [selection, setSelection] = useState<MessageSelection>()
  const drag = useRef({ x: 0, y: 0 })
  const open = useCallback((anchor: MessageAnchor | null) => {
    setSelection(body?.current && anchor?.x !== undefined && anchor.y !== undefined
      ? selectionAt(body.current, anchor.x, anchor.y) : undefined)
    setMenu(anchor)
  }, [body])
  useMessageHold(body, open)

  const active = !!selection
  useLayoutEffect(() => {
    if (!active) return
    // 原文被替换或布局移动时，避免在另一行上留下过期的高亮。
    const dismiss = () => open(null)
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(body?.current ?? null)) dismiss()
    }
    const observer = new MutationObserver(dismiss)
    if (body?.current) observer.observe(body.current, { childList: true, characterData: true, subtree: true })
    window.addEventListener('resize', dismiss)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [body, open, active])

  const rects = useMemo(() => selection && selectionRects(selection), [selection])
  const first = rects?.[0]
  const last = rects?.at(-1)
  const anchor = useMemo(() => menu && first && last ? {
    ...menu, x: (first.left + last.right) / 2, selection: { top: first.top, bottom: last.bottom },
  } : menu, [menu, first, last])
  if (!selection || !first || !last) return { anchor, open }

  function handle(range: MessageSelection, edge: 'start' | 'end', rect: DOMRect) {
    const start = edge === 'start'
    const x = start ? rect.left : rect.right
    const move = (offset?: number) => {
      if (offset === undefined || offset === range[edge] || offset < 0 || offset > range.text.length) return
      if (start ? offset < range.end : offset > range.start) setSelection({ ...range, [edge]: offset })
    }
    return <button ref={captureHandleTouch} type="button" className="qn-inline-handle" data-edge={edge}
      aria-label={start ? t('选区起点') : t('选区终点')}
      style={{ left: x, top: rect.bottom }}
      onPointerDown={event => {
        event.preventDefault()
        drag.current = { x: x - event.clientX, y: rect.top + rect.height / 2 - event.clientY }
        event.currentTarget.setPointerCapture(event.pointerId)
      }}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
        move(dragOffset(range, event.clientX + drag.current.x, event.clientY + drag.current.y))
      }}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        move(adjacentOffset(range.text, range[edge], event.key === 'ArrowLeft'))
      }} />
  }

  const overlay = <>
    {rects.map(({ left, top, width, height }, index) =>
      <span aria-hidden key={index} className="qn-inline-highlight" style={{ left, top, width, height }} />)}
    {handle(selection, 'start', first)}
    {handle(selection, 'end', last)}
  </>
  return { anchor, open, overlay, selected: selection.text.slice(selection.start, selection.end) }
}
