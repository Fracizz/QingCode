/** 只在向上滚动时预读，避免贴底、插入历史后的定位和顶部回弹连续触发。 */
export function approachingHistoryStart(previousTop: number, top: number): boolean {
  return top <= 160 && Math.max(0, top) < previousTop
}
