/** Placement of a menu next to the content it belongs to. Kept free of the DOM so it can be tested. */

export interface PopupAnchor {
  element: Element
  /** Where the finger was. Used when the element is too tall to put the menu beside it. */
  x?: number
  y?: number
  selection?: Pick<Box, 'top' | 'bottom'>
}

interface Box { left: number; top: number; right: number; bottom: number }

const GAP = 6

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max))

/** 文字操作条跟随按住的那一行，长段落也无需滚到段首。顶部空间不足时翻到下方。 */
export function actionBarPosition(point: { x: number; y: number }, panel: { width: number; height: number }, bounds: Box, selection?: PopupAnchor['selection']) {
  const left = clamp(point.x - panel.width / 2, bounds.left, Math.max(bounds.left, bounds.right - panel.width))
  const gap = 26
  const above = (selection ? selection.top - 10 : point.y - gap) - panel.height
  const fitsAbove = above >= bounds.top
  const below = selection ? selection.bottom + 32 : point.y + gap
  const top = clamp(fitsAbove ? above : below, bounds.top, Math.max(bounds.top, bounds.bottom - panel.height))
  const origin = clamp(point.x - left, 0, panel.width)
  return { left, top, origin: `${origin}px ${fitsAbove ? 'bottom' : 'top'}` }
}

/** Below the anchor if it fits, then above, then at the finger. Beside a wide anchor it stays near the finger. Always inside the bounds. */
export function popupPosition(anchor: Box, panel: { width: number; height: number }, bounds: Box, point?: { x: number; y: number }): {
  left: number; top: number; origin: string
} {
  // A long message can run past the screen. Only its visible part can be pointed at.
  const top = clamp(anchor.top, bounds.top, bounds.bottom)
  const bottom = clamp(anchor.bottom, bounds.top, bounds.bottom)
  const alignEnd = (anchor.left + anchor.right) / 2 > (bounds.left + bounds.right) / 2
  const wanted = point && anchor.right - anchor.left > panel.width
    ? clamp(point.x - panel.width / 2, anchor.left, anchor.right - panel.width)
    : alignEnd ? anchor.right - panel.width : anchor.left
  const left = clamp(wanted, bounds.left, Math.max(bounds.left, bounds.right - panel.width))
  const lowest = Math.max(bounds.top, bounds.bottom - panel.height)
  const side = alignEnd ? 'right' : 'left'
  if (bottom + GAP + panel.height <= bounds.bottom) return { left, top: bottom + GAP, origin: `top ${side}` }
  if (top - GAP - panel.height >= bounds.top) return { left, top: top - GAP - panel.height, origin: `bottom ${side}` }
  const y = point?.y ?? top
  return { left, top: clamp(y + GAP, bounds.top, lowest), origin: `top ${side}` }
}
