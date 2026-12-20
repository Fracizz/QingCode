import { useEffect, useState, type RefObject } from 'react'

/** 松手后保留收起状态的时间，让惯性滚动走完再滑回。 */
const TUCK_RELEASE_MS = 700

/** 手指滑动内容时让浮层让位；只认触摸，流式输出的自动滚动不会让它来回躲。浮层内的滑动由 ignore 排除。 */
export function useTuckedWhileScrolling(ref: RefObject<HTMLElement | null>, onScroll?: () => void, ignore?: string): boolean {
  const [tucked, setTucked] = useState(false)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const move = (event: Event) => {
      if (ignore && (event.target as Element).closest(ignore)) return
      clearTimeout(timer)
      setTucked(true)
      onScroll?.()
    }
    const release = () => { clearTimeout(timer); timer = setTimeout(() => setTucked(false), TUCK_RELEASE_MS) }
    // 终端会自行处理并拦下触摸事件，捕获阶段才能稳定收到。
    const options = { passive: true, capture: true }
    node.addEventListener('touchmove', move, options)
    node.addEventListener('touchend', release, options)
    node.addEventListener('touchcancel', release, options)
    return () => {
      clearTimeout(timer)
      node.removeEventListener('touchmove', move, options)
      node.removeEventListener('touchend', release, options)
      node.removeEventListener('touchcancel', release, options)
    }
  }, [ref, onScroll, ignore])
  return tucked
}
