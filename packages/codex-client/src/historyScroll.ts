/** 只在向上滚动时预读，避免贴底、插入历史后的定位和顶部回弹连续触发。 */
export function approachingHistoryStart(previousTop: number, top: number, nearBottom = false): boolean {
  // 页面只比视口高几十像素时，滚到顶仍处于贴底范围。
  return (!nearBottom || top <= 0) && top <= 160 && Math.max(0, top) < previousTop
}
