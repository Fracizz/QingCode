import { useLayoutEffect, useRef, type DOMAttributes } from 'react'
import { flushSync } from 'react-dom'
import { dropIndex, edgeScrollDelta, shiftFor } from '@qn/codex-client/browser/sortable'
import type { ListPlacement } from '../../lib/listOrder'

type Row = { id: string; group: number }
/** contained：被拖行不越出列表首尾，在列表外松手也按预览落位，适合只有几行高的列表。 */
type Options = { contained?: boolean }
type Move = (id: string, anchorId: string, placement: ListPlacement) => void
export type SidebarSortProps = Pick<DOMAttributes<HTMLElement>, 'onPointerDown' | 'onClickCapture' | 'onKeyDown'>

const dragThreshold = 4

function compactRows(list: HTMLElement, source: HTMLElement, scroller: HTMLElement) {
  const { overflowAnchor } = scroller.style
  const top = source.getBoundingClientRect().top
  // 显式补偿收起次级内容造成的位移，避免浏览器的滚动锚定再补偿一次。
  scroller.style.overflowAnchor = 'none'
  list.dataset.sortCompact = 'true'
  const compactTop = source.getBoundingClientRect().top
  scroller.scrollTop = Math.max(0, scroller.scrollTop + compactTop - top)
  // 滚到边界时，只移动被拖行以补足位移，让列表保持紧凑。
  const offset = top - source.getBoundingClientRect().top

  return {
    offset,
    restore() {
      const compactTop = source.getBoundingClientRect().top
      delete list.dataset.sortCompact
      const expandedTop = source.getBoundingClientRect().top
      scroller.scrollTop = Math.max(0, scroller.scrollTop + expandedTop - compactTop - offset)
      scroller.style.overflowAnchor = overflowAnchor
    },
  }
}

function trackSort(
  event: React.PointerEvent<HTMLElement>, source: HTMLElement, list: HTMLElement, scroller: HTMLElement,
  rows: readonly Row[], index: number,
  { onStart, onEnd, move, contained }: { onStart: () => void; onEnd: () => void; move: Move } & Options,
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
  let compacted: ReturnType<typeof compactRows> | undefined
  let activationY = startY
  let awaitingMovement = false
  const group = rows[index]!.group
  const compact = list.matches('.qn-project-tree, .qn-workspace-project-list')

  function update() {
    const scrollOffset = scroller.scrollTop - startScroll
    let offset = y - startY + scrollOffset + (compacted?.offset ?? 0)
    if (contained) {
      // 被拖行越出末尾会撑大滚动区域，短列表会因此不停滚动。
      const [top, height] = slots[index]!
      const [lastTop, lastHeight] = slots.at(-1)!
      offset = Math.max(slots[0]![0] - top, Math.min(lastTop + lastHeight - top - height, offset))
    }
    // 收起导致的位移不触发换位，等鼠标或自动滚动继续移动后再计算落点。
    if (awaitingMovement && Math.abs(y - activationY + scrollOffset) >= dragThreshold) awaitingMovement = false
    const candidate = awaitingMovement ? index : dropIndex(slots, index, offset)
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
    const bounds = scroller.getBoundingClientRect()
    const delta = contained
      ? edgeScrollDelta(bounds, bounds.left, Math.max(bounds.top, Math.min(bounds.bottom, y)))
      : edgeScrollDelta(bounds, x, y)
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
      if (Math.abs(y - startY) < dragThreshold) return
      const children = Array.from(list.querySelectorAll<HTMLElement>(':scope > [data-sort-row]'))
      if (children[index] !== source) return stop()
      items = children
      button.setPointerCapture?.(pointerId)
      onStart()
      if (compact) {
        compacted = compactRows(list, source, scroller)
        awaitingMovement = Math.abs(compacted.offset) >= 1
        activationY = y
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
    button.removeEventListener('lostpointercapture', lostCapture)
    if (button.hasPointerCapture?.(pointerId)) button.releasePointerCapture(pointerId)
    delete list.dataset.sorting
    delete source.dataset.dragging
    for (const item of items) item.style.transform = ''
    compacted?.restore()
    onEnd()
  }
  function cancel(e: PointerEvent) { if (e.pointerId === pointerId) stop() }
  // 触屏按下时图标会先隐式捕获指针，改由按钮捕获时图标的失去事件冒泡上来，不能当作取消。
  function lostCapture(e: PointerEvent) { if (e.target === button) cancel(e) }
  function escape(e: KeyboardEvent) { if (e.key === 'Escape') stop() }
  function finish(e: PointerEvent) {
    if (e.pointerId !== pointerId) return
    if (!items.length) return stop()
    const bounds = scroller.getBoundingClientRect()
    const inside = contained || e.clientX >= bounds.left && e.clientX <= bounds.right && e.clientY >= bounds.top && e.clientY <= bounds.bottom
    y = e.clientY
    update()
    const released = source.getBoundingClientRect().top
    stop()
    // 落点以预览为准：拖过列表首尾或其他分组时，预览停在可放的边界，松手也落在那里。
    if (inside && index !== target) {
      flushSync(() => move(rows[index]!.id, rows[target]!.id, index < target ? 'after' : 'before'))
      if (compact) scroller.scrollTop += source.getBoundingClientRect().top - released
    }
  }
  window.addEventListener('pointermove', track)
  window.addEventListener('pointerup', finish)
  window.addEventListener('pointercancel', cancel)
  window.addEventListener('blur', stop)
  window.addEventListener('keydown', escape)
  button.addEventListener('lostpointercapture', lostCapture)
  return stop
}

export function useSidebarSort(rows: readonly Row[], move: Move, { contained }: Options = {}) {
  const cleanup = useRef<(() => void) | null>(null)
  const suppressClick = useRef(false)
  const latestMove = useRef(move)
  latestMove.current = move
  // 后台状态刷新可能改变优先级；已经变动的列表不能沿用旧落点。
  const layout = JSON.stringify(rows)
  useLayoutEffect(() => () => cleanup.current?.(), [layout])
  // 列表布局不变时沿用同一份事件属性：行组件用 memo，每次渲染都换新对象会让整列行跟着重绘，
  // Agent 终端运行时侧栏定期刷新，整列重绘会占住主线程，终端输入随之卡顿。
  const cache = useRef<{ layout: string; props: Map<number, SidebarSortProps | undefined> }>({ layout, props: new Map() })
  if (cache.current.layout !== layout) cache.current = { layout, props: new Map() }

  function handle(index: number): SidebarSortProps | undefined {
    const props = cache.current.props
    if (!props.has(index)) props.set(index, createHandle(index))
    return props.get(index)
  }

  function createHandle(index: number): SidebarSortProps | undefined {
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
          contained,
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
          latestMove.current(id, previous.id, 'before')
        } else if (event.key === 'ArrowDown' && next?.group === group) {
          event.preventDefault()
          latestMove.current(id, next.id, 'after')
        }
      },
    }
  }
  return { handle }
}
