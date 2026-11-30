import { useCallback, useEffect, useRef, type DragEvent } from 'react'
import { PROJECT_DRAG_TYPE, THREAD_DRAG_TYPE } from './useSidebarSort'

const EDGE_PX = 48
const MAX_SCROLL_PER_FRAME = 12

export function useSidebarDragScroll() {
  const frame = useRef<number | null>(null)
  const step = useRef(0)

  const stop = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
  }, [])

  useEffect(() => stop, [stop])

  function updateScroll(event: DragEvent<HTMLDivElement>) {
    const { types } = event.dataTransfer
    if (!types.includes(PROJECT_DRAG_TYPE) && !types.includes(THREAD_DRAG_TYPE)) return

    const list = event.currentTarget
    const rect = list.getBoundingClientRect()
    const edge = Math.min(EDGE_PX, rect.height / 2)
    const offset = event.clientY - rect.top
    if (edge <= 0 || offset < 0 || offset > rect.height) {
      stop()
      return
    }

    const up = edge - offset
    const down = edge - (rect.height - offset)
    step.current = up > 0 ? -Math.ceil(MAX_SCROLL_PER_FRAME * up / edge)
      : down > 0 ? Math.ceil(MAX_SCROLL_PER_FRAME * down / edge) : 0
    if (!step.current) {
      stop()
      return
    }

    // 原生 dragover 触发较稀疏，指针停在边缘时也要逐帧滚动。
    function scroll() {
      const previous = list.scrollTop
      list.scrollTop += step.current
      frame.current = list.scrollTop === previous ? null : requestAnimationFrame(scroll)
    }

    if (frame.current === null) frame.current = requestAnimationFrame(scroll)
  }

  function onDragLeave(event: DragEvent<HTMLDivElement>) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
    stop()
  }

  return { onDragEnter: updateScroll, onDragOver: updateScroll, onDragLeave, onDragEnd: stop, onDrop: stop }
}
