/** 长按拖动排序的纯逻辑：与 DOM/触摸事件分离，便于单测。 */

export const LONG_PRESS_MS = 450
/** 长按判定前手指移动超过这个距离，视为滚动而不是拖动。 */
export const LONG_PRESS_SLOP = 8

export function reorder<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items]
  if (from < 0 || from >= next.length || to < 0 || to >= next.length || from === to) return next
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved as T)
  return next
}

export { dropIndex, edgeScrollDelta, shiftFor } from '@qn/codex-client/browser/sortable'
