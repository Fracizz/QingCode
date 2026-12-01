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
  // 收起后滚动无法完全补偿时，被拖项目需额外位移才能留在鼠标下。
  let bias = 0
  const group = rows[index]!.group
  const compact = list.classList.contains('qn-project-tree')

  function update() {
    const offset = y - startY + bias + scroller.scrollTop - startScroll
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
      items = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-sort-row]'))
      if (items[index] !== source) return stop()
      button.setPointerCapture?.(pointerId)
      onStart()
      if (compact) {
        // 收起项目内容后列表紧凑排列，不留空白；先滚动补偿上方收起的高度，
        // 滚到边界补不足的部分再由拖动偏移补上，让被按住的项目标题留在鼠标下。
        const top = source.getBoundingClientRect().top
        list.dataset.sortCompact = 'true'
        scroller.scrollTop += source.getBoundingClientRect().top - top
        bias = top - source.getBoundingClientRect().top
      }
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
    if (compact && items.length) {
      // 展开收起的内容时同样做滚动补偿，取消拖动后项目标题停在原处。
      const top = source.getBoundingClientRect().top
      delete list.dataset.sortCompact
      scroller.scrollTop += source.getBoundingClientRect().top - top
    }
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
