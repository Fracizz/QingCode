// 动效公共判断与 Web Animations 封装。档位与 styles.css 的 --qn-motion-* / --qn-ease-* 一致。

/** 测试环境（无 matchMedia）和系统开启减少动效时都不播放动画，状态同步切换。 */
export function motionEnabled(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

const FALLBACK_EASE: Record<string, string> = {
  '--qn-ease-out': 'cubic-bezier(0.22, 1, 0.36, 1)',
  '--qn-ease-sheet': 'cubic-bezier(0.32, 0.72, 0, 1)',
  '--qn-ease-spring': 'cubic-bezier(0.22, 1, 0.36, 1)',
}

/** Web Animations 的 easing 不能写 var()，从根元素读取同名变量，保证与 CSS 档位一致。 */
export function cssEase(name: '--qn-ease-out' | '--qn-ease-sheet' | '--qn-ease-spring'): string {
  const value = typeof document === 'undefined' ? '' : getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || FALLBACK_EASE[name]!
}

export const MOTION_EXIT = 120
export const MOTION_SHORT = 150
export const MOTION_MEDIUM = 200
export const MOTION_LONG = 220
export const MOTION_PAGE = 300

/** 元素入场：淡入并轻微上浮回弹。用独立的 translate/scale 属性，不覆盖元素自身的 transform。 */
export function playEnter(element: Element | null, {
  distance = 8, scale = 0.98, origin = 'center', duration = MOTION_MEDIUM, ease = '--qn-ease-spring',
}: {
  distance?: number
  scale?: number
  origin?: string
  duration?: number
  ease?: Parameters<typeof cssEase>[0]
} = {}): void {
  if (!element || !motionEnabled() || typeof element.animate !== 'function') return
  element.animate([
    { opacity: 0, translate: `0 ${distance}px`, scale: String(scale), transformOrigin: origin },
    { opacity: 1, translate: '0 0', scale: '1', transformOrigin: origin },
  ], { duration, easing: cssEase(ease) })
}

/**
 * 打开着的对话框被直接卸载时，用不可交互的静态副本播完退出动画（styles.css 的 data-state="closed"）。
 * 在布局副作用的清理阶段调用，此时原节点还在文档里；已在播退出动画的不重复。
 */
export function playExitCopy(overlay: HTMLElement | null): void {
  if (!overlay?.isConnected || overlay.dataset.state !== 'open' || !motionEnabled()) return
  const copy = overlay.cloneNode(true) as HTMLElement
  const originals = overlay.querySelectorAll('*')
  const scrolled = [...copy.querySelectorAll('*')].map((node, index) => [node, originals[index]!.scrollTop] as const).filter(([, top]) => top > 0)
  // StrictMode 会空跑一次清理，原节点仍在时不需要副本。
  queueMicrotask(() => {
    if (overlay.isConnected) return
    copy.inert = true
    copy.setAttribute('aria-hidden', 'true')
    copy.style.pointerEvents = 'none'
    for (const node of copy.querySelectorAll('[id]')) node.removeAttribute('id')
    for (const node of [copy, ...copy.querySelectorAll<HTMLElement>('.qn-dialog')]) node.dataset.state = 'closed'
    document.body.append(copy)
    for (const [node, top] of scrolled) node.scrollTop = top
    setTimeout(() => copy.remove(), MOTION_SHORT)
  })
}

/**
 * 平滑滚动到目标位置，target 每帧重新计算（流式输出时底部仍在增长）。
 * 距离超过 1.5 屏先跳到目标附近再滑动，长对话也只滑一小段；用户滚轮、按下或按键时立即停止。
 * 返回取消函数；不播放动画时直接定位并同步回调 onDone。
 */
export function smoothScroll(
  element: HTMLElement,
  target: () => number,
  { duration = MOTION_PAGE, onDone, onStep }: { duration?: number; onDone?: () => void; onStep?: () => void } = {},
): () => void {
  if (!motionEnabled() || typeof requestAnimationFrame !== 'function') {
    element.scrollTop = target()
    onStep?.()
    onDone?.()
    return () => {}
  }
  const limit = element.clientHeight * 1.5
  const first = target()
  let from = element.scrollTop
  if (Math.abs(first - from) > limit) {
    from = first - Math.sign(first - from) * limit
    element.scrollTop = from
    onStep?.()
  }
  const startedAt = performance.now()
  let frame = 0
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    cancelAnimationFrame(frame)
    for (const type of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) element.removeEventListener(type, stop)
  }
  const step = (now: number) => {
    if (stopped) return
    const progress = Math.min(1, (now - startedAt) / duration)
    // 三次缓出：起步快、尾段柔和，接近 iOS 滚动减速。
    const eased = 1 - (1 - progress) ** 3
    element.scrollTop = from + (target() - from) * eased
    onStep?.()
    if (progress < 1) {
      frame = requestAnimationFrame(step)
      return
    }
    stop()
    onDone?.()
  }
  for (const type of ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const) element.addEventListener(type, stop, { passive: true })
  frame = requestAnimationFrame(step)
  return stop
}
