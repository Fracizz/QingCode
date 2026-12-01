import { useLayoutEffect, useRef, type DOMAttributes } from 'react'
import { flushSync } from 'react-dom'
import { dropIndex, shiftFor } from '@qn/codex-client/browser/sortable'
import type { ListPlacement } from '../../lib/listOrder'

type Row = { id: string; group: number }
type Move = (id: string, anchorId: string, placement: ListPlacement) => void
export type SidebarSortProps = Pick<DOMAttributes<HTMLElement>, 'onPointerDown' | 'onClickCapture' | 'onKeyDown'>

function edgeScroll(list: DOMRect, x: number, y: number) {
  if (x < list.left || x > list.right || y < list.top || y > list.bottom) return 0
  const edge = Math.min(48, list.height / 2)
  if (y < list.top + edge) return -Math.ceil(12 * (list.top + edge - y) / edge)
  if (y > list.bottom - edge) return Math.ceil(12 * (y - list.bottom + edge) / edge)
  return 0
}

function compactProjectRows(list: HTMLElement, source: HTMLElement, scroller: HTMLElement) {
  const { paddingTop, minHeight } = list.style
  const { overflowAnchor } = scroller.style
  const top = source.getBoundingClientRect().top
  const height = list.getBoundingClientRect().height
  // 显式补偿收起对话造成的位移，避免浏览器的滚动锚定再补偿一次。
  scroller.style.overflowAnchor = 'none'
  list.dataset.sortCompact = 'true'
  const compactTop = source.getBoundingClientRect().top
  const scrollTop = scroller.scrollTop + compactTop - top
  if (scrollTop < 0) {
    // 已到顶部时保留必要的空间，让项目标题和排序落点一起留在鼠标附近。
    const padding = parseFloat(getComputedStyle(list).paddingTop) || 0
    list.style.paddingTop = `${padding - scrollTop}px`
  } else if (scrollTop > scroller.scrollHeight - scroller.clientHeight) {
    // 收起后内容可能短于视口，临时保留原列表高度供滚动定位。
    list.style.minHeight = `${height}px`
  }
  scroller.scrollTop = Math.max(0, scrollTop)

  return () => {
    const compactTop = source.getBoundingClientRect().top
    delete list.dataset.sortCompact
    list.style.paddingTop = paddingTop
    list.style.minHeight = minHeight
    const expandedTop = source.getBoundingClientRect().top
    scroller.scrollTop += expandedTop - compactTop
    scroller.style.overflowAnchor = overflowAnchor
  }
}

function trackSort(
  event: React.PointerEvent<HTMLElement>, source: HTMLElement, list: HTMLElement, scroller: HTMLElement,
  rows: readonly Row[], index: number, { onStart, onEnd, move }: { onStart: () => void; onEnd: () => void; move: Move },
) {
  const button = event.currentTarget
  const { pointerId, clientY: startY } = event
  let x = event.clientX
  let y = startY
  let startScroll = scroller.scrollTop
  let frame = 0
  let items: HTMLElement[] = []
  let slots: [number, number][] = []
  let target = index
  let expandProjectRows: (() => void) | undefined
  const group = rows[index]!.group
  const compact = list.classList.contains('qn-project-tree')

  function update() {
    const offset = y - startY + scroller.scrollTop - startScroll
    const candidate = dropIndex(slots, index, offset)
    target = candidate
    while (rows[target]!.group !== group) target += candidate > index ? -1 : 1
    const gap = slots.length > 1 ? slots[1]![0] - slots[0]![0] - slots[0]![1] : 0
    items.forEach((item, i) => {
      const shift = i === index ? offset : shiftFor(i, index, target, slots[index]![1] + gap)
      item.style.transform = shift ? `translateY(${shift}px)` : ''
    })
  }

  function scroll() {
    frame = 0
    const delta = edgeScroll(scroller.getBoundingClientRect(), x, y)
    const before = scroller.scrollTop
    scroller.scrollTop += delta
    if (before === scroller.scrollTop) return
    update()
    frame = requestAnimationFrame(scroll)
  }

  function track(e: PointerEvent) {
    if (e.pointerId !== pointerId) return
    x = e.clientX
    y = e.clientY
    if (!items.length) {
      if (Math.abs(y - startY) < 4) return
      const children = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-sort-row]'))
      if (children[index] !== source) return stop()
      items = children
      button.setPointerCapture?.(pointerId)
      onStart()
      if (compact) expandProjectRows = compactProjectRows(list, source, scroller)
      startScroll = scroller.scrollTop
      slots = items.map((item) => {
        const rect = item.getBoundingClientRect()
        return [rect.top, rect.height]
      })
      list.dataset.sorting = 'true'
      source.dataset.dragging = 'true'
    }
    update()
    if (!frame) frame = requestAnimationFrame(scroll)
  }

  function stop() {
    cancelAnimationFrame(frame)
    window.removeEventListener('pointermove', track)
    window.removeEventListener('pointerup', finish)
    window.removeEventListener('pointercancel', cancel)
    window.removeEventListener('blur', stop)
    window.removeEventListener('keydown', escape)
    button.removeEventListener('lostpointercapture', cancel)
    if (button.hasPointerCapture?.(pointerId)) button.releasePointerCapture(pointerId)
    delete list.dataset.sorting
    delete source.dataset.dragging
    for (const item of items) item.style.transform = ''
    expandProjectRows?.()
    onEnd()
  }
  function cancel(e: PointerEvent) { if (e.pointerId === pointerId) stop() }
  function escape(e: KeyboardEvent) { if (e.key === 'Escape') stop() }
  function finish(e: PointerEvent) {
    if (e.pointerId !== pointerId) return
    if (!items.length) return stop()
    const bounds = scroller.getBoundingClientRect()
    const inside = e.clientX >= bounds.left && e.clientX <= bounds.right && e.clientY >= bounds.top && e.clientY <= bounds.bottom
    y = e.clientY
    update()
    const position = y + scroller.scrollTop - startScroll
    const [lastTop, lastHeight] = slots[slots.length - 1]!
    const valid = inside && position >= slots[0]![0] && position <= lastTop + lastHeight
      && !slots.some(([top, height], i) => rows[i]!.group !== group && position >= top && position < top + height)
    const released = source.getBoundingClientRect().top
    stop()
    if (valid && index !== target) {
      flushSync(() => move(rows[index]!.id, rows[target]!.id, index < target ? 'after' : 'before'))
      if (compact) scroller.scrollTop += source.getBoundingClientRect().top - released
    }
  }
  window.addEventListener('pointermove', track)
  window.addEventListener('pointerup', finish)
  window.addEventListener('pointercancel', cancel)
  window.addEventListener('blur', stop)
  window.addEventListener('keydown', escape)
  button.addEventListener('lostpointercapture', cancel)
  return stop
}

export function useSidebarSort(rows: readonly Row[], move: Move) {
  const cleanup = useRef<(() => void) | null>(null)
  const suppressClick = useRef(false)
  const latestMove = useRef(move)
  latestMove.current = move
  // 后台状态刷新可能改变优先级；已经变动的列表不能沿用旧落点。
  const layout = JSON.stringify(rows)
  useLayoutEffect(() => () => cleanup.current?.(), [layout])

  function handle(index: number): SidebarSortProps | undefined {
    const { id, group } = rows[index]!
    const previous = rows[index - 1]
    const next = rows[index + 1]
    if (previous?.group !== group && next?.group !== group) return undefined
    return {
      onPointerDown(event) {
        if (event.button !== 0 || event.isPrimary === false) return
        cleanup.current?.()
        suppressClick.current = false
        if ((event.target as Element).closest('[data-sort-actions]')) return
        const source = event.currentTarget.closest<HTMLElement>('[data-sort-row]')
        const list = source?.parentElement
        const scroller = list?.closest<HTMLElement>('.qn-scroll')
        if (!source || !list || !scroller) return
        cleanup.current = trackSort(event, source, list, scroller, rows, index, {
          onStart: () => { suppressClick.current = true },
          onEnd: () => { cleanup.current = null },
          move: (...args) => latestMove.current(...args),
        })
      },
      onClickCapture(event) {
        if (!suppressClick.current || event.detail === 0) return
        suppressClick.current = false
        event.preventDefault()
        event.stopPropagation()
      },
      onKeyDown(event) {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key === 'ArrowUp' && previous?.group === group) {
          event.preventDefault()
          move(id, previous.id, 'before')
        } else if (event.key === 'ArrowDown' && next?.group === group) {
          event.preventDefault()
          move(id, next.id, 'after')
        }
      },
    }
  }
  return { handle }
}
