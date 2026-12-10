const SETTLE_MS = 3000
const USER_SCROLL_EVENTS = ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const

/**
 * 把定位到的项目行滚到列表中间，并在列表内容稳定前持续保持居中。
 * 搜索结果收起后项目树刚从隐藏变为可见，上方各项目的会话列表会在随后几帧里重新测量、加载或收起，
 * 只滚一次会被这些高度变化顶出可视区。用户在列表里滚动、点击或按键，行被移除，或超时后停止跟随。
 */
export function revealRowCentered(row: HTMLElement): () => void {
  row.scrollIntoView({ block: 'center', inline: 'nearest' })
  const list = row.closest<HTMLElement>('.qn-workspace-project-list')
  if (!list || typeof ResizeObserver === 'undefined') return () => {}

  let frame = 0
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    if (frame) cancelAnimationFrame(frame)
    observer.disconnect()
    mutations.disconnect()
    clearTimeout(timer)
    for (const type of USER_SCROLL_EVENTS) list.removeEventListener(type, stop, true)
  }
  const recenter = () => {
    frame = 0
    if (!row.isConnected) {
      stop()
      return
    }
    row.scrollIntoView({ block: 'center', inline: 'nearest' })
  }
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(recenter)
  }
  // 高度变化与项目重新排序（节点移动不改变总高度）都要重新居中。
  const observer = new ResizeObserver(schedule)
  for (const child of list.children) observer.observe(child)
  const mutations = new MutationObserver(schedule)
  mutations.observe(list, { childList: true, subtree: true })
  const timer = setTimeout(stop, SETTLE_MS)
  for (const type of USER_SCROLL_EVENTS) list.addEventListener(type, stop, { capture: true, passive: true })
  return stop
}
