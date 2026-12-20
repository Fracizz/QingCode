export const FLOAT_SIZE = 44
/** 聊天顶栏高 56px，终端工具栏高 44px；两种视图共用同一条上边界，切换时按钮不跳动。 */
const HEADER_CLEARANCE = 60
/** 终端右侧 24px 是滚动条触摸区，再留 4px 间隙。 */
const SCROLLBAR_CLEARANCE = 28
const SNAP_DISTANCE = 18
const REGION_HEIGHT = 0.4

/** right 从屏幕右边缘量起，聊天和终端的页边距不同时仍落在同一处。 */
export type FloatPosition = { top: number; right: number }
export type FloatBounds = { minTop: number; maxTop: number; minRight: number; maxRight: number }

/** 可放置范围是右上区域：右半屏、顶栏以下、页面上方 40% 以内。contentTop 让按钮避开顶部的提示条和搜索栏。 */
export function floatBounds({ width, height, contentTop, terminal }: {
  width: number; height: number; contentTop: number; terminal: boolean
}): FloatBounds {
  const minTop = Math.max(HEADER_CLEARANCE, contentTop + 8)
  const minRight = terminal ? SCROLLBAR_CLEARANCE : 0
  return {
    minTop,
    maxTop: Math.max(minTop, height * REGION_HEIGHT - FLOAT_SIZE),
    minRight,
    maxRight: Math.max(minRight, width / 2 - FLOAT_SIZE),
  }
}

export function clampFloat({ top, right }: FloatPosition, bounds: FloatBounds): FloatPosition {
  return {
    top: Math.min(bounds.maxTop, Math.max(bounds.minTop, top)),
    right: Math.min(bounds.maxRight, Math.max(bounds.minRight, right)),
  }
}

/** 松手时靠近右边缘就吸附，记 0，切回聊天后仍能完全贴边。 */
export function snapFloat(position: FloatPosition, bounds: FloatBounds): FloatPosition {
  const next = clampFloat(position, bounds)
  return next.right <= bounds.minRight + SNAP_DISTANCE ? { ...next, right: 0 } : next
}
