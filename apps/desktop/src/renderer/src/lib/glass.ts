// 玻璃材质的布局计算：正文滚到顶栏和输入框后面时，定位要扣掉被盖住的部分。

/** 输入框上方最多允许的空隙；超过说明有快捷指令、队列或提示，正文不从这些没有底色的行下面穿过。 */
const MAX_GAP = 8
/** 与 --radius-xl 一致，正文止于圆角起点，不从输入框下角露出来。 */
const CORNER = 12

type Edges = { top: number; bottom: number }

/** 正文可以伸到输入区下面的高度（px），输入框上方有其他内容时为 0。 */
export function composerUnderlap(area: Edges, surface: Edges): number {
  if (surface.top - area.top > MAX_GAP) return 0
  return Math.max(0, Math.round(surface.bottom - area.top - CORNER))
}

/** 滚动容器顶部被顶栏盖住的高度，标准材质为 0。 */
export function coveredTop(scroll: Element): number {
  return Number.parseFloat(getComputedStyle(scroll).scrollPaddingTop) || 0
}

/** 滚动容器底部被输入框盖住的高度，标准材质为 0。 */
export function coveredBottom(scroll: Element): number {
  return Number.parseFloat(getComputedStyle(scroll).scrollPaddingBottom) || 0
}
