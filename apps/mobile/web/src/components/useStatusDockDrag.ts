import { useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import { LONG_PRESS_MS, LONG_PRESS_SLOP } from '../sortable'

const RIGHT_SNAP_DISTANCE = 18
// 给右下角的「回到最新消息」和划词操作留出空间。
const BOTTOM_CLEARANCE = 56

type Position = { top: number; right: number }
type Bounds = { minTop: number; maxTop: number; maxRight: number }
type Press = {
  id: number
  x: number
  y: number
  origin: Position
  previous: Position | null
  dragging: boolean
}

function boundsFor(dock: HTMLDivElement): Bounds {
  const surface = dock.parentElement!
  const lastTop = Math.max(0, surface.clientHeight - dock.offsetHeight)
  const topInset = Number.parseFloat(getComputedStyle(dock).getPropertyValue('--qn-status-dock-top')) || 0
  const minTop = Math.min(lastTop, topInset)
  return {
    minTop,
    maxTop: Math.max(minTop, lastTop - BOTTOM_CLEARANCE),
    maxRight: Math.max(0, surface.clientWidth - dock.offsetWidth),
  }
}

function clampPosition({ top, right }: Position, bounds: Bounds): Position {
  return {
    top: Math.min(bounds.maxTop, Math.max(bounds.minTop, top)),
    right: Math.min(bounds.maxRight, Math.max(0, right)),
  }
}

export function useStatusDockDrag(visible: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const press = useRef<Press | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const suppressClick = useRef(false)
  const [position, setPosition] = useState<Position | null>(null)
  const [bounds, setBounds] = useState<Bounds | null>(null)
  const [dragging, setDragging] = useState(false)

  useLayoutEffect(() => {
    const node = ref.current
    if (!visible || !node?.parentElement) {
      if (press.current?.dragging) {
        setPosition(press.current.previous)
        setDragging(false)
      }
      press.current = null
      return
    }
    const measure = () => {
      const next = boundsFor(node)
      setBounds(current => current?.minTop === next.minTop && current.maxTop === next.maxTop && current.maxRight === next.maxRight
        ? current : next)
    }
    measure()
    // 键盘、旋转和胶囊展开都会改变可放置范围，保留原落点供空间恢复后使用。
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(node.parentElement)
    observer?.observe(node)
    return () => {
      clearTimeout(timer.current)
      observer?.disconnect()
    }
  }, [visible])

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (!visible || !event.isPrimary || event.button !== 0 || press.current) return
    const dock = event.currentTarget
    suppressClick.current = false
    const next: Press = {
      id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false, previous: position,
      origin: { top: dock.offsetTop, right: boundsFor(dock).maxRight - dock.offsetLeft },
    }
    press.current = next
    timer.current = setTimeout(() => {
      next.dragging = true
      suppressClick.current = true
      dock.setPointerCapture?.(next.id)
      setDragging(true)
      navigator.vibrate?.(12)
    }, LONG_PRESS_MS)
  }

  function positionAt(event: PointerEvent<HTMLDivElement>, start: Press) {
    return clampPosition({
      top: start.origin.top + event.clientY - start.y,
      right: start.origin.right - event.clientX + start.x,
    }, boundsFor(event.currentTarget))
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const start = press.current
    if (start?.id !== event.pointerId) return
    if (start.dragging) {
      setPosition(positionAt(event, start))
    } else if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_SLOP) {
      clearTimeout(timer.current)
      press.current = null
      suppressClick.current = true
    }
  }

  function finish(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
    const start = press.current
    if (start?.id !== event.pointerId) return
    clearTimeout(timer.current)
    press.current = null
    if (!start.dragging) return
    setDragging(false)
    if (cancelled || (event.clientX === start.x && event.clientY === start.y)) {
      setPosition(start.previous)
      return
    }
    const next = positionAt(event, start)
    setPosition({ ...next, right: next.right <= RIGHT_SNAP_DISTANCE ? 0 : next.right })
  }

  function onClickCapture(event: MouseEvent<HTMLDivElement>) {
    // 长按松手可能合成一次点击，键盘触发的点击则应照常打开详情。
    if (!suppressClick.current || event.detail === 0) return
    suppressClick.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  return {
    dragging, position: position && bounds ? clampPosition(position, bounds) : position,
    handlers: {
      ref, onPointerDown, onPointerMove, onClickCapture,
      onPointerUp: (event: PointerEvent<HTMLDivElement>) => finish(event, false),
      onPointerCancel: (event: PointerEvent<HTMLDivElement>) => finish(event, true),
      onPointerLeave: (event: PointerEvent<HTMLDivElement>) => {
        if (!press.current?.dragging) finish(event, true)
      },
      onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => {
        if (event.target === event.currentTarget) finish(event, true)
      },
      onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
        if (press.current) event.preventDefault()
      },
    },
  }
}
