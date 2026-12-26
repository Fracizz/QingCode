/** 已在顶部时继续上翻不会产生 scroll 事件，尤其是整页只剩几条折叠消息时。 */
export function watchHistoryEdge(node: HTMLElement, load: () => void) {
  let start: Touch | undefined

  function atEdge(event: Event) {
    if (node.scrollTop > 0 || event.defaultPrevented) return false
    // 代码、命令输出等内层滚动区仍能上翻时，先让它们滚动。
    for (let el = event.target; el instanceof Element && el !== node; el = el.parentElement) {
      if (el.scrollTop > 0 || el.matches('textarea, input, select, [contenteditable="true"], dialog')) return false
    }
    return true
  }

  function wheel(event: WheelEvent) {
    if (!event.ctrlKey && !event.shiftKey && -event.deltaY > Math.abs(event.deltaX) && atEdge(event)) load()
  }

  function begin(event: TouchEvent) {
    start = event.touches.length === 1 && atEdge(event) ? event.touches[0] : undefined
  }

  function move(event: TouchEvent) {
    if (!start) return
    const touch = event.touches[0]
    if (event.touches.length !== 1 || !touch || touch.identifier !== start.identifier || !atEdge(event)) {
      start = undefined
      return
    }
    const dx = Math.abs(touch.clientX - start.clientX)
    const dy = touch.clientY - start.clientY
    if (Math.max(dx, Math.abs(dy)) < 12) return
    start = undefined
    if (dy > dx) load()
  }

  node.addEventListener('wheel', wheel, { passive: true })
  node.addEventListener('touchstart', begin, { passive: true })
  node.addEventListener('touchmove', move, { passive: true })
  return () => {
    node.removeEventListener('wheel', wheel)
    node.removeEventListener('touchstart', begin)
    node.removeEventListener('touchmove', move)
  }
}
