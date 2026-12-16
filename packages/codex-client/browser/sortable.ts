/**
 * 根据被拖项的当前中心位置算出落点序号。
 * slots 为拖动开始时各项的 [top, height]（按顺序）；被拖项的前沿越过相邻项中线即交换，
 * 不必等整行拖过去，手感更跟手。
 */
export function dropIndex(slots: readonly (readonly [number, number])[], from: number, offset: number): number {
  const dragged = slots[from]
  if (!dragged) return from
  const top = dragged[0] + offset
  const bottom = top + dragged[1]
  let index = from
  for (let i = from + 1; i < slots.length; i++) {
    const [slotTop, height] = slots[i]!
    if (bottom > slotTop + height / 2) index = i
    else break
  }
  if (index !== from) return index
  for (let i = from - 1; i >= 0; i--) {
    const [slotTop, height] = slots[i]!
    if (top < slotTop + height / 2) index = i
    else break
  }
  return index
}

/** 拖动过程中其余各项需要让位的位移（被拖项自身由手指位移决定）。 */
export function shiftFor(index: number, from: number, to: number, draggedHeight: number): number {
  if (from < to && index > from && index <= to) return -draggedHeight
  if (from > to && index >= to && index < from) return draggedHeight
  return 0
}

/** 越靠近滚动区域的上下边缘，每帧移动的距离越大。 */
export function edgeScrollDelta(list: DOMRectReadOnly, x: number, y: number): number {
  if (x < list.left || x > list.right || y < list.top || y > list.bottom) return 0
  const edge = Math.min(48, list.height / 2)
  if (y < list.top + edge) return -Math.ceil(12 * (list.top + edge - y) / edge)
  if (y > list.bottom - edge) return Math.ceil(12 * (y - list.bottom + edge) / edge)
  return 0
}
