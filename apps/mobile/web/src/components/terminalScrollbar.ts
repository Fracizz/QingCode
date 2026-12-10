// 终端右侧的触摸滚动条（取自旧版 Android 终端）：滑块加粗、可直接拖动，长输出一下拖到顶或底。
// xterm 自带滚动条太细、手指抓不住，已在样式里隐藏；它在右侧预留的 14px 正好放这根滑块。

export type ScrollMetrics = { total: number; visible: number; offset: number }

/** 滑块最短高度：手指容易按住。 */
export const MIN_THUMB = 48

/** 滑块尺寸与位置（像素）；内容不足一屏时返回 null 表示不显示。 */
export function thumbGeometry({ total, visible, offset }: ScrollMetrics, track: number, minSize = MIN_THUMB) {
  if (!(total > visible) || !(track > 0)) return null
  const size = Math.min(track, Math.max(minSize, track * visible / total))
  const ratio = Math.min(1, Math.max(0, offset / (total - visible)))
  return { size, top: (track - size) * ratio }
}

/** 滑块顶部位置换算回滚动偏移（行）。 */
export function offsetForThumb({ total, visible }: ScrollMetrics, track: number, size: number, top: number) {
  const free = track - size
  if (free <= 0) return 0
  return Math.min(1, Math.max(0, top / free)) * (total - visible)
}

/**
 * 在 host 里挂一根滚动条；metrics 读当前滚动量，scrollTo 按行跳转。
 * visible 由调用方决定（正在翻看历史或刚滑动过才显示），拖动期间始终显示。
 */
export function attachTerminalScrollbar(host: HTMLElement, { metrics, scrollTo, onDragEnd }: {
  metrics: () => ScrollMetrics | null
  scrollTo: (offset: number) => void
  /** 松手后由调用方重新计时收起。 */
  onDragEnd?: () => void
}) {
  const doc = host.ownerDocument
  const bar = doc.createElement('div')
  bar.className = 'qn-terminal-scrollbar'
  bar.hidden = true
  bar.setAttribute('aria-hidden', 'true')
  const thumb = doc.createElement('div')
  thumb.className = 'qn-terminal-scrollbar-thumb'
  bar.append(thumb)
  host.append(bar)
  let drag: { id: number; grab: number } | null = null
  let wanted = false

  const layout = () => {
    const current = metrics()
    // 隐藏时轨道高度为 0，先显示再量，避免用错误的轨道算位置。
    bar.hidden = false
    const geometry = current && thumbGeometry(current, bar.clientHeight)
    if (!current || !geometry) { bar.hidden = true; return null }
    thumb.style.height = `${geometry.size}px`
    thumb.style.transform = `translateY(${geometry.top}px)`
    return { current, geometry }
  }
  const update = (visible = wanted) => {
    wanted = visible
    if (!visible && !drag) { bar.hidden = true; return }
    layout()
  }
  const moveTo = (clientY: number) => {
    const state = layout()
    if (!state || !drag) return
    const rect = bar.getBoundingClientRect()
    scrollTo(Math.round(offsetForThumb(state.current, bar.clientHeight, state.geometry.size, clientY - rect.top - drag.grab)))
  }
  const down = (event: PointerEvent) => {
    if (bar.hidden || !layout()) return
    event.preventDefault()
    event.stopPropagation()
    const rect = thumb.getBoundingClientRect()
    const inside = event.clientY >= rect.top && event.clientY <= rect.bottom
    // 按住滑块保持抓取点；点在轨道上则滑块中心跳到手指处。
    drag = { id: event.pointerId, grab: inside ? event.clientY - rect.top : rect.height / 2 }
    bar.classList.add('dragging')
    try { bar.setPointerCapture(event.pointerId) } catch { /* 合成事件或指针已抬起时无法捕获。 */ }
    if (!inside) moveTo(event.clientY)
  }
  const move = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return
    event.preventDefault()
    moveTo(event.clientY)
  }
  const up = (event: PointerEvent) => {
    if (!drag || event.pointerId !== drag.id) return
    drag = null
    bar.classList.remove('dragging')
    update()
    onDragEnd?.()
  }
  // 滚动条上的触摸不落到终端（xterm 会当成内容滑动）。
  const stop = (event: Event) => event.stopPropagation()
  bar.addEventListener('pointerdown', down)
  bar.addEventListener('pointermove', move)
  bar.addEventListener('pointerup', up)
  bar.addEventListener('pointercancel', up)
  bar.addEventListener('touchstart', stop, { passive: true })
  bar.addEventListener('touchmove', stop, { passive: true })
  return {
    update,
    dragging: () => !!drag,
    dispose: () => bar.remove(),
  }
}
