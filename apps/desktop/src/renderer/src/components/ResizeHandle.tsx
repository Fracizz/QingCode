import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { cn } from '../lib/cn'

type Drag = {
  pointerId: number
  start: number
  startValue: number
  pending: number
  displayed: number
  frame?: number
}

/**
 * 全局统一的拖拽分隔条（沿用旧版 QingCode 的 PanelResizer 外观与手感）：
 * - 光标用 ew-resize / ns-resize 双向箭头，拖动期间锁定到整个页面，划过其它元素也不变；
 * - 平时不可见，悬停显示细线 + 三点握把，拖动/键盘聚焦时变青色；
 * - 双击或聚焦后按 Enter 复位；方向键调整（Shift 五倍步长），Home/End 到最小/最大。
 * orientation 指分隔条本身的走向：vertical = 竖条、左右拖改宽度；horizontal = 横条、上下拖改高度。
 */
export function ResizeHandle({
  orientation,
  value,
  min,
  max,
  onChange,
  onDragPreview,
  onReset,
  label,
  direction = 1,
  centered = false,
  showGrip = true,
  step = 10,
  className,
}: {
  orientation: 'vertical' | 'horizontal'
  value: number
  min: number
  max: number
  onChange: (value: number) => void
  /** 提供时，拖动中按帧预览尺寸，结束时才调用 onChange。键盘仍直接提交。 */
  onDragPreview?: (value: number) => void
  onReset?: () => void
  /** 同一面板对边已有键盘入口时，可省略标签来提供仅指针可操作的区域。 */
  label?: string
  /** 1：向右/向下拖变大（左侧/顶部面板）；-1：向左/向上拖变大（右侧/底部面板）。 */
  direction?: 1 | -1
  /** 居中面板同时移动两侧边缘，尺寸变化是指针位移的两倍。 */
  centered?: boolean
  showGrip?: boolean
  step?: number
  className?: string
}) {
  const [active, setActive] = useState(false)
  const drag = useRef<Drag | null>(null)
  const vertical = orientation === 'vertical'

  useLayoutEffect(() => () => {
    if (drag.current?.frame !== undefined) cancelAnimationFrame(drag.current.frame)
  }, [])

  // 拖动期间给 body 打标，全局锁定光标并禁止选中文字。
  useEffect(() => {
    if (!active) return
    const body = document.body
    body.classList.add('qn-resizing')
    body.dataset.qnResize = orientation
    return () => {
      body.classList.remove('qn-resizing')
      delete body.dataset.qnResize
    }
  }, [active, orientation])

  const clamp = (next: number): number => Math.min(max, Math.max(min, next))

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || drag.current) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      pointerId: event.pointerId, start: vertical ? event.clientX : event.clientY,
      startValue: value, pending: value, displayed: value,
    }
    setActive(true)
  }
  const dragValue = (gesture: Drag, event: ReactPointerEvent<HTMLDivElement>): number => {
    const delta = (vertical ? event.clientX : event.clientY) - gesture.start
    return clamp(gesture.startValue + delta * direction * (centered ? 2 : 1))
  }
  const preview = (gesture: Drag, handle: HTMLDivElement) => {
    gesture.frame = undefined
    if (gesture.displayed === gesture.pending) return
    gesture.displayed = gesture.pending
    onDragPreview?.(gesture.displayed)
    if (label) handle.setAttribute('aria-valuenow', String(Math.round(gesture.displayed)))
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const gesture = drag.current
    if (gesture?.pointerId !== event.pointerId) return
    const next = dragValue(gesture, event)
    if (!onDragPreview) return onChange(next)
    gesture.pending = Math.round(next)
    if (gesture.frame !== undefined || gesture.pending === gesture.displayed) return
    const handle = event.currentTarget
    gesture.frame = requestAnimationFrame(() => preview(gesture, handle))
  }
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const gesture = drag.current
    if (gesture?.pointerId !== event.pointerId) return
    drag.current = null
    if (onDragPreview) {
      if (gesture.frame !== undefined) cancelAnimationFrame(gesture.frame)
      // 取消或丢失捕获时事件坐标可能为零，沿用最后一次移动的位置。
      gesture.pending = Math.round(event.type === 'pointerup' ? dragValue(gesture, event) : clamp(gesture.pending))
      preview(gesture, event.currentTarget)
      if (gesture.pending !== value) onChange(gesture.pending)
    }
    setActive(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Enter' && onReset) {
      event.preventDefault()
      onReset()
      return
    }
    const decrease = vertical ? 'ArrowLeft' : 'ArrowUp'
    const increase = vertical ? 'ArrowRight' : 'ArrowDown'
    let next: number
    if (event.key === 'Home') next = min
    else if (event.key === 'End') next = max
    else if (event.key === decrease || event.key === increase) {
      next = value + (event.key === decrease ? -1 : 1) * direction * step * (event.shiftKey ? 5 : 1)
    } else return
    event.preventDefault()
    onChange(clamp(next))
  }

  return (
    <div
      role={label ? 'separator' : undefined}
      tabIndex={label ? 0 : undefined}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      aria-orientation={label ? orientation : undefined}
      aria-valuenow={label ? Math.round(value) : undefined}
      aria-valuemin={label ? min : undefined}
      aria-valuemax={label ? max : undefined}
      data-orientation={orientation}
      data-active={active}
      className={cn('qn-resizer', className ?? 'relative')}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    >
      {showGrip && (
        <>
          <span className="qn-resizer-line" aria-hidden />
          <span className="qn-resizer-grip" aria-hidden>
            <span />
            <span />
            <span />
          </span>
        </>
      )}
    </div>
  )
}
