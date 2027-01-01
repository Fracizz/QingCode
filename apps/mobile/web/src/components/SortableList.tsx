import { useEffect, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { dropIndex, edgeScrollDelta, LONG_PRESS_MS, LONG_PRESS_SLOP, shiftFor } from '../sortable'
import { HOLD_MENU } from './HoldMenu'
import { DetachedDialogs } from './ui'

type Drag = { from: number; to: number; offset: number; height: number }

/**
 * 长按某一行后上下拖动排序（手机端没有悬停与拖拽手柄，长按是最自然的入口）。
 * Releasing a held row without moving it opens the row's `data-hold-menu` button menu. When the list
 * cannot be sorted there is no lift to show, so the menu opens as soon as the hold is recognized.
 * 触摸事件用原生非 passive 监听：拖动中要阻止页面滚动，React 的 touchmove 是 passive 的。
 */
export function SortableList<T>({ items, itemKey, onMove, disabled = false, label, className = 'qn-list-group', handle, collapse = false, clamp, children }: {
  items: readonly T[]
  itemKey: (item: T) => string
  onMove: (from: number, to: number) => void
  disabled?: boolean
  label: string
  className?: string
  /** 只有按在匹配该选择器的元素上才能开始排序；缺省整行可按。 */
  handle?: string
  /** 行很高时（如整个分组），拖动期间由样式按 data-collapsed 收起内容，松手后展开。 */
  collapse?: boolean
  /** 限制落点范围，例如置顶项与普通项不能互换。 */
  clamp?: (from: number, to: number) => number
  children: (item: T) => ReactNode
}) {
  const list = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const options = { onMove, sortable: !disabled && items.length > 1, handle, collapse, clamp }
  const latest = useRef(options)
  latest.current = options

  useEffect(() => {
    const root = list.current
    if (!root) return
    const scroller = root.closest<HTMLElement>('.qn-scroll')
    let timer: number | undefined
    let frame: number | undefined
    let start: { x: number; y: number; index: number; row: HTMLElement } | null = null
    let x = 0
    let y = 0
    let startScroll = 0
    let maxScroll = 0
    let slots: [number, number][] = []
    let active: Drag | null = null
    let moved = false
    /** The row whose menu opened while the finger is still down. */
    let held: HTMLElement | null = null
    let suppressClick = false

    const point = (event: TouchEvent | PointerEvent) =>
      'touches' in event ? event.touches[0] ?? event.changedTouches[0] : event
    const menuOf = (row: HTMLElement) => row.querySelector<HTMLButtonElement>(HOLD_MENU)
    const expand = () => {
      delete root.dataset.collapsed
      root.style.minHeight = ''
      root.style.paddingTop = ''
    }
    const reset = () => {
      window.clearTimeout(timer)
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      frame = undefined
      expand()
      if (held) delete held.dataset.held
      held = null
      start = null
      active = null
      moved = false
      setDrag(null)
    }
    // Measure and collapse only once the row really moves, so opening a menu does not fold the list.
    const pickUp = (index: number, row: HTMLElement) => {
      moved = true
      if (latest.current.collapse) {
        // 先锁住总高度再收起，滚动位置不会被浏览器挪动；用上内边距让被按住的行留在手指下。
        const top = row.getBoundingClientRect().top
        root.style.minHeight = `${root.offsetHeight}px`
        root.dataset.collapsed = 'true'
        root.style.paddingTop = `${Math.max(0, top - row.getBoundingClientRect().top)}px`
      }
      slots = [...root.querySelectorAll<HTMLElement>(':scope > [data-sort-index]')]
        .map((el) => { const rect = el.getBoundingClientRect(); return [rect.top, rect.height] })
      startScroll = scroller?.scrollTop ?? 0
      // 浮起的行可能撑大滚动区域，只滚动到拖动开始时的列表末尾。
      maxScroll = scroller ? scroller.scrollHeight - scroller.clientHeight : 0
      active = { from: index, to: index, offset: 0, height: slots[index]?.[1] ?? 0 }
    }
    const updateDrag = () => {
      if (!start || !active) return
      // 列表滚动时补上滚动位移，让拖动行留在手指下，同时按新位置计算落点。
      const offset = y - start.y + ((scroller?.scrollTop ?? 0) - startScroll)
      const candidate = dropIndex(slots, active.from, offset)
      const to = latest.current.clamp?.(active.from, candidate) ?? candidate
      if (active.offset === offset && active.to === to) return
      active = { ...active, offset, to }
      setDrag(active)
    }
    const scrollAtEdge = () => {
      frame = undefined
      if (!scroller || !active) return
      const bounds = scroller.getBoundingClientRect()
      // 手指越过列表边缘进入顶栏或底栏时，仍按同一方向滚动。
      const edgeY = Math.max(bounds.top, Math.min(bounds.bottom, y))
      const delta = edgeScrollDelta(bounds, x, edgeY)
      if (!delta) return
      const before = scroller.scrollTop
      const next = Math.max(0, Math.min(maxScroll, before + delta))
      if (next === before) return
      scroller.scrollTop = next
      if (scroller.scrollTop === before) return
      updateDrag()
      frame = window.requestAnimationFrame(scrollAtEdge)
    }
    const begin = (event: TouchEvent | PointerEvent) => {
      // 长按松手后不一定合成 click，新的一次按下不能再被吞掉。
      suppressClick = false
      if (start) reset()
      const { handle } = latest.current
      const target = event.target as Element | null
      if (handle && !target?.closest(handle)) return
      const row = target?.closest<HTMLElement>('[data-sort-index]')
      const p = point(event)
      if (!row || !p || !root.contains(row)) return
      if (!latest.current.sortable && !menuOf(row)) return
      start = { x: p.clientX, y: p.clientY, index: Number(row.dataset.sortIndex), row }
      timer = window.setTimeout(() => {
        if (!start) return
        navigator.vibrate?.(12)
        if (latest.current.sortable) {
          active = { from: start.index, to: start.index, offset: 0, height: 0 }
          setDrag(active)
        } else {
          held = row
          row.dataset.held = ''
          menuOf(row)?.click()
        }
      }, LONG_PRESS_MS)
    }
    const move = (event: TouchEvent | PointerEvent) => {
      const p = point(event)
      if (!start || !p) return
      const beyondSlop = Math.hypot(p.clientX - start.x, p.clientY - start.y) > LONG_PRESS_SLOP
      if (!active && !held) {
        // 长按判定前就移动了：交给浏览器滚动。
        if (beyondSlop) reset()
        return
      }
      if (event.cancelable) event.preventDefault()
      if (held || (!moved && !beyondSlop)) return
      if (!moved) pickUp(start.index, start.row)
      x = p.clientX
      y = p.clientY
      updateDrag()
      if (scroller && frame === undefined) frame = window.requestAnimationFrame(scrollAtEdge)
    }
    const end = (event: TouchEvent | PointerEvent) => {
      // A touch that opened a menu must not also produce a click on whatever now lies under the finger.
      if ((held || (active && !moved)) && event.type === 'touchend' && event.cancelable) event.preventDefault()
      if (!active) return reset()
      if (!moved) {
        const row = start?.row
        flushSync(reset)
        if (row) menuOf(row)?.click()
        suppressClick = true
        return
      }
      const { from, to } = active
      suppressClick = true
      const row = root.dataset.collapsed ? root.querySelector<HTMLElement>(`:scope > [data-sort-index="${from}"]`) : null
      const released = row?.getBoundingClientRect().top
      // 先让新顺序和复位后的位移落到 DOM，再展开内容并把移动的行滚回松手处。
      // 测量时关掉过渡，否则读到的是复位动画起点的位置。
      if (row) root.dataset.dropping = 'true'
      flushSync(() => {
        if (to !== from) latest.current.onMove(from, to)
        setDrag(null)
      })
      reset()
      if (row && released !== undefined && scroller) scroller.scrollTop += row.getBoundingClientRect().top - released
      delete root.dataset.dropping
    }
    // 拖完松手会在行内按钮上合成一次 click，吞掉它以免误打开项目。
    const click = (event: MouseEvent) => {
      if (!suppressClick) return
      suppressClick = false
      event.preventDefault()
      event.stopPropagation()
    }
    const contextMenu = (event: Event) => { if (start) event.preventDefault() }
    const pointerDown = (event: PointerEvent) => { if (event.pointerType === 'mouse' && event.button === 0) begin(event) }
    const pointerMove = (event: PointerEvent) => { if (event.pointerType === 'mouse') move(event) }
    const pointerUp = (event: PointerEvent) => { if (event.pointerType === 'mouse') end(event) }

    root.addEventListener('touchstart', begin, { passive: true })
    root.addEventListener('touchmove', move, { passive: false })
    root.addEventListener('touchend', end)
    root.addEventListener('touchcancel', reset)
    root.addEventListener('pointerdown', pointerDown)
    window.addEventListener('pointermove', pointerMove)
    window.addEventListener('pointerup', pointerUp)
    window.addEventListener('blur', reset)
    root.addEventListener('click', click, true)
    root.addEventListener('contextmenu', contextMenu)
    return () => {
      reset()
      root.removeEventListener('touchstart', begin)
      root.removeEventListener('touchmove', move)
      root.removeEventListener('touchend', end)
      root.removeEventListener('touchcancel', reset)
      root.removeEventListener('pointerdown', pointerDown)
      window.removeEventListener('pointermove', pointerMove)
      window.removeEventListener('pointerup', pointerUp)
      window.removeEventListener('blur', reset)
      root.removeEventListener('click', click, true)
      root.removeEventListener('contextmenu', contextMenu)
    }
  }, [disabled])

  return (
    <div ref={list} className={`${className} qn-sortable`} data-sorting={drag !== null} aria-label={label}>
      {items.map((item, index) => {
        const dragging = drag?.from === index
        const shift = drag && !dragging ? shiftFor(index, drag.from, drag.to, drag.height) : 0
        return (
          <div key={itemKey(item)} data-sort-index={index} className="qn-sortable-item" data-dragging={dragging || undefined}
            style={dragging ? { transform: `translateY(${drag.offset}px)` } : shift ? { transform: `translateY(${shift}px)` } : undefined}>
            <DetachedDialogs value>{children(item)}</DetachedDialogs>
          </div>
        )
      })}
    </div>
  )
}
