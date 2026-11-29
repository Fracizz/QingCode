import { t } from '@qn/codex-client'
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import { CHAT_SIDEBAR_WIDTH, parseChatSidebarWidth, useMobilePreferences } from '../mobilePreferences'

const previewProperty = '--qn-chat-sidebar-preview-width'
const step = 10

export function ChatSidebarResizeHandle({ layout, width }: { layout: RefObject<HTMLDivElement | null>; width: number }) {
  const [preview, setPreview] = useState<number | null>(null)
  const drag = useRef<{ id: number; x: number; width: number; direction: number } | null>(null)
  const directionOf = (element: HTMLElement) => getComputedStyle(element).direction === 'rtl' ? -1 : 1
  const saveWidth = (next: number) => {
    const value = parseChatSidebarWidth(next)
    if (value !== width) useMobilePreferences.getState().update({ chatSidebarWidth: value })
  }

  useEffect(() => {
    const element = layout.current
    return () => { element?.style.removeProperty(previewProperty) }
  }, [layout])

  const start = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || drag.current) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id: event.pointerId, x: event.clientX, width, direction: directionOf(event.currentTarget) }
    setPreview(width)
  }

  const update = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current || current.id !== event.pointerId) return
    const next = parseChatSidebarWidth(current.width + (event.clientX - current.x) * current.direction)
    // 拖动时直接更新列宽，松手后再写偏好，避免消息组件跟着每帧重新渲染。
    layout.current?.style.setProperty(previewProperty, `${next}px`)
    setPreview(next)
  }

  const end = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current || current.id !== event.pointerId) return
    drag.current = null
    layout.current?.style.removeProperty(previewProperty)
    setPreview(null)
    if (event.type === 'pointerup') saveWidth(current.width + (event.clientX - current.x) * current.direction)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (drag.current) return
    let next: number
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
        next = width + (event.key === 'ArrowLeft' ? -1 : 1) * directionOf(event.currentTarget) * step
        break
      case 'Home': next = CHAT_SIDEBAR_WIDTH.min; break
      case 'End': next = CHAT_SIDEBAR_WIDTH.max; break
      case 'Enter': next = CHAT_SIDEBAR_WIDTH.default; break
      default: return
    }
    event.preventDefault()
    saveWidth(next)
  }

  return (
    <div role="separator" tabIndex={0} className="qn-session-resizer" data-dragging={preview !== null}
      aria-label={t('调整侧栏宽度')} aria-orientation="vertical" aria-controls="qn-chat-session-sidebar"
      aria-valuenow={preview ?? width} aria-valuemin={CHAT_SIDEBAR_WIDTH.min} aria-valuemax={CHAT_SIDEBAR_WIDTH.max}
      onPointerDown={start} onPointerMove={update} onPointerUp={end}
      onPointerCancel={end} onLostPointerCapture={end} onKeyDown={onKeyDown} />
  )
}
