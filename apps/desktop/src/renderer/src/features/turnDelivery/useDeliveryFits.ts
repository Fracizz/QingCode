import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react'
import type { ChatWidth } from '../../lib/layout'

/** 以下尺寸均为 rem，正文宽度与 CHAT_CONTENT_WIDTH_CLASS 一致。全屏没有留白，始终放不下卡片。 */
const CONTENT_WIDTH: Record<ChatWidth, number> = { default: 48, wide: 72, full: Infinity }
const CARD_WIDTH = 15
const CARD_MIN_WIDTH = 12
const EDGE_GAP = 1.5
const EDGE_MIN_GAP = 0.75
const CONTENT_GAP = 0.5

/** 留白变窄时先缩小边距，再收窄卡片，始终不压住正文。 */
export function deliveryCardStyle(chatWidth: ChatWidth): CSSProperties & Record<'--qn-delivery-width', string> {
  const side = `(100% - ${CONTENT_WIDTH[chatWidth]}rem) / 2`
  return {
    '--qn-delivery-width': `min(${CARD_WIDTH}rem, ${side} - ${EDGE_MIN_GAP + CONTENT_GAP}rem)`,
    right: `clamp(${EDGE_MIN_GAP}rem, ${side} - ${CARD_WIDTH + CONTENT_GAP}rem, ${EDGE_GAP}rem)`,
  }
}

/** 消息区右侧是否放得下卡片。主聊与终端聊天用同一规则，保留正文宽度和居中位置。 */
export function useDeliveryFits(areaRef: RefObject<HTMLElement | null>, enabled: boolean, chatWidth: ChatWidth): boolean {
  const [fits, setFits] = useState(false)
  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area || !enabled) return
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      // 正文居中，两侧留白相等，右侧至少放得下最窄的卡片和间距。
      const minWidth = (CONTENT_WIDTH[chatWidth] + 2 * (CARD_MIN_WIDTH + EDGE_MIN_GAP + CONTENT_GAP)) * rem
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
