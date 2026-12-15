import { useLayoutEffect, useState, type RefObject } from 'react'
import type { ChatWidth } from '../../lib/layout'

/** 消息区右侧是否放得下卡片。主聊与终端聊天用同一规则，保留正文宽度和居中位置。 */
export function useDeliveryFits(areaRef: RefObject<HTMLElement | null>, enabled: boolean, chatWidth: ChatWidth): boolean {
  const [fits, setFits] = useState(false)
  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area || !enabled) return
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      // 正文最大宽度加两侧各 18rem，右侧可放 15rem 卡片和各 1.5rem 的间距。
      const minWidth = (chatWidth === 'wide' ? 108 : 92) * rem
      setFits(area.clientWidth >= minWidth && area.clientHeight >= 9 * rem)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(area)
    return () => observer.disconnect()
  }, [areaRef, enabled, chatWidth])
  return enabled && fits
}
