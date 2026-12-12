import { useEffect, useRef, useState, type FocusEvent, type MouseEvent, type PointerEvent } from 'react'
import { ARCHIVE_ACTION_WIDTH, threadSwipeAxis, threadSwipeOffset } from '../threadSwipe'

// 操作回包可能早于浏览器合成的 click。原按钮移除后，这次点击会落到补位的下一行。
function guardTouchClick(button: HTMLButtonElement) {
  const clear = () => {
    document.removeEventListener('click', guard, true)
    document.removeEventListener('pointerdown', clear, true)
    window.clearTimeout(timer)
  }
  const guard = (event: globalThis.MouseEvent) => {
    clear()
    if (button.isConnected || !event.detail) return
    event.preventDefault()
    event.stopPropagation()
  }
  const timer = window.setTimeout(clear, 400)
  document.addEventListener('click', guard, true)
  document.addEventListener('pointerdown', clear, true)
}

/** 对话归档和终端关闭共用手势。切换列表或操作对象时收起，避免误触新行。 */
export function useSwipeAction(scope: string | null, onOpen: () => void, onAction: () => void) {
  const row = useRef<HTMLDivElement>(null)
  const gesture = useRef<{ id: number; x: number; y: number; axis: ReturnType<typeof threadSwipeAxis> } | null>(null)
  const suppressClick = useRef(false)
  const touchTap = useRef<number | undefined>(undefined)
  const actionTouch = useRef<{ id: number; x: number; y: number; cancelled: boolean } | null>(null)
  const [revealedScope, setRevealedScope] = useState<string | null>(null)
  const [dragOffset, setDragOffset] = useState<number | null>(null)
  const revealed = scope !== null && revealedScope === scope
  useEffect(() => () => window.clearTimeout(touchTap.current), [scope])
  const offset = dragOffset ?? (revealed ? -ARCHIVE_ACTION_WIDTH : 0)

  useEffect(() => {
    if (!revealed) return
    const closeOutside = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !row.current?.contains(event.target)) setRevealedScope(null)
    }
    document.addEventListener('pointerdown', closeOutside, true)
    return () => document.removeEventListener('pointerdown', closeOutside, true)
  }, [revealed])

  function startSwipe(event: PointerEvent<HTMLButtonElement>) {
    if (scope === null || !event.isPrimary || event.button !== 0) return
    window.clearTimeout(touchTap.current)
    suppressClick.current = false
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, axis: null }
  }

  /** 长按进入拖动排序后，本次触摸只用于排序，不再左滑或打开该行。 */
  const sorting = () => row.current?.closest('[data-sorting="true"]') != null

  function moveSwipe(event: PointerEvent<HTMLButtonElement>) {
    const start = gesture.current
    if (!start || start.id !== event.pointerId) return
    if (sorting()) {
      start.axis = 'vertical'
      suppressClick.current = true
      setDragOffset(null)
      return
    }
    const dx = event.clientX - start.x
    if (!start.axis) {
      start.axis = threadSwipeAxis(dx, event.clientY - start.y)
      if (start.axis) suppressClick.current = true
      if (start.axis === 'horizontal' && event.pointerType === 'mouse') {
        event.currentTarget.setPointerCapture(event.pointerId)
      }
    }
    if (start.axis === 'horizontal') setDragOffset(threadSwipeOffset(revealed, dx))
  }

  function finishSwipe(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
    const start = gesture.current
    if (!start || start.id !== event.pointerId) return
    gesture.current = null
    setDragOffset(null)
    if (cancelled || sorting()) {
      suppressClick.current = true
      return
    }
    const dx = event.clientX - start.x
    const axis = start.axis ?? threadSwipeAxis(dx, event.clientY - start.y)
    if (axis === 'horizontal') {
      const end = threadSwipeOffset(revealed, dx)
      setRevealedScope(end <= -ARCHIVE_ACTION_WIDTH / 2 ? scope : null)
    }
    if (axis) {
      suppressClick.current = true
    } else if (event.pointerType === 'touch') {
      const { currentTarget: button, clientX, clientY } = event
      // 横滑后的首次轻点可能没有合成 click，留出原生点击的派发时间再补一次。
      touchTap.current = window.setTimeout(() => {
        if (!button.isConnected || !button.contains(document.elementFromPoint(clientX, clientY))) return
        suppressClick.current = true
        activate()
      }, 48)
    }
  }

  function activate() {
    if (revealed) setRevealedScope(null)
    else onOpen()
  }

  function startActionTouch(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return
    actionTouch.current = event.pointerType === 'touch'
      ? { id: event.pointerId, x: event.clientX, y: event.clientY, cancelled: false }
      : null
    // WebView 的触摸轻点可能没有合成 click，直接处理手指抬起。
    if (actionTouch.current) event.preventDefault()
  }

  function trackActionTouch(event: PointerEvent<HTMLButtonElement>, cancelled = false) {
    const touch = actionTouch.current
    if (!touch || touch.id !== event.pointerId || touch.cancelled) return
    if (cancelled || threadSwipeAxis(event.clientX - touch.x, event.clientY - touch.y)) {
      touch.cancelled = true
    }
  }

  function finishActionTouch(event: PointerEvent<HTMLButtonElement>) {
    trackActionTouch(event)
    const touch = actionTouch.current
    if (!touch || touch.id !== event.pointerId || touch.cancelled) return
    touch.cancelled = true
    if (revealed && event.currentTarget.contains(document.elementFromPoint(event.clientX, event.clientY))) {
      guardTouchClick(event.currentTarget)
      onAction()
    }
  }

  return {
    revealed,
    offset,
    rowProps: {
      ref: row,
      onBlur(event: FocusEvent<HTMLDivElement>) {
        // 触摸按钮时焦点可能暂时为空，点击行外由 pointerdown 处理。
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setRevealedScope(null)
      },
    },
    contentProps: {
      'data-dragging': dragOffset !== null,
      style: { transform: offset ? `translateX(${offset}px)` : undefined },
      onPointerDown: startSwipe,
      onPointerMove: moveSwipe,
      onPointerUp: finishSwipe,
      onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => finishSwipe(event, true),
      onLostPointerCapture(event: PointerEvent<HTMLButtonElement>) {
        if (event.target === event.currentTarget) finishSwipe(event, true)
      },
      onClick(event: MouseEvent<HTMLButtonElement>) {
        window.clearTimeout(touchTap.current)
        if (event.detail !== 0 && suppressClick.current) {
          suppressClick.current = false
          return
        }
        activate()
      },
    },
    actionProps: {
      style: { width: ARCHIVE_ACTION_WIDTH },
      onFocus: () => setRevealedScope(scope),
      onPointerDown: startActionTouch,
      onPointerMove: trackActionTouch,
      onPointerUp: finishActionTouch,
      onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => trackActionTouch(event, true),
      onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => trackActionTouch(event, true),
      onClick(event: MouseEvent<HTMLButtonElement>) {
        if (!actionTouch.current || event.detail === 0) onAction()
      },
    },
  }
}
