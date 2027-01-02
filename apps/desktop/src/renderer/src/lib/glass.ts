// 玻璃材质的开关和布局计算，手机版也使用：正文滚到顶栏和输入框后面时，定位要扣掉被盖住的部分。

import type { SettingsMaterial } from '../../../shared/backendApi'

/** 透明度为 0 时与标准材质外观一致，直接用实色，省去模糊开销。拖动滑块时也用它预览。 */
export function applyMaterial(material: SettingsMaterial, transparency: number): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.setAttribute('data-material', material === 'glass' && transparency > 0 ? 'glass' : 'standard')
  root.style.setProperty('--qn-glass-t', String(transparency / 100))
}

/** 输入框上方最多允许的空隙；超过说明有快捷指令、队列或提示，正文不从这些没有底色的行下面穿过。 */
const MAX_GAP = 8
/** 与电脑版输入框的 --radius-xl 一致，正文止于圆角起点，不从输入框下角露出来。 */
const CORNER = 12

type Edges = { top: number; bottom: number }

/** 正文可以伸到输入区下面的高度（px），输入框上方有其他内容时为 0。 */
export function composerUnderlap(area: Edges, surface: Edges, corner = CORNER): number {
  if (surface.top - area.top > MAX_GAP) return 0
  return Math.max(0, Math.round(surface.bottom - area.top - corner))
}

/** 把可以伸入的高度和是否伸入（0 或 1）写到对话容器，由玻璃样式决定是否使用。返回清理函数。 */
export function watchComposerUnderlap(area: HTMLElement, chat: HTMLElement, surfaceSelector: string, corner?: number): (() => void) | undefined {
  if (typeof ResizeObserver === 'undefined') return
  let last: number | undefined
  const observer = new ResizeObserver(() => {
    const surface = area.querySelector(surfaceSelector)
    const height = surface ? composerUnderlap(area.getBoundingClientRect(), surface.getBoundingClientRect(), corner) : 0
    if (height === last) return
    last = height
    chat.style.setProperty('--qn-composer-under', `${height}px`)
    chat.style.setProperty('--qn-composer-overlaps', height ? '1' : '0')
  })
  observer.observe(area)
  return () => {
    observer.disconnect()
    chat.style.removeProperty('--qn-composer-under')
    chat.style.removeProperty('--qn-composer-overlaps')
  }
}

/** 滚动容器顶部被顶栏盖住的高度，标准材质为 0。 */
export function coveredTop(scroll: Element): number {
  return Number.parseFloat(getComputedStyle(scroll).scrollPaddingTop) || 0
}

/** 滚动容器底部被输入框盖住的高度，标准材质为 0。 */
export function coveredBottom(scroll: Element): number {
  return Number.parseFloat(getComputedStyle(scroll).scrollPaddingBottom) || 0
}
