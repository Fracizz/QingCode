/**
 * 连接页背景「青墨晕」：一滴墨在水里化开的形状做遮罩，下面几层色调轮流淡入，
 * 每隔几秒换一种颜色。形状和配色都在 CSS 里（surfaces.css），这里只提供图层。
 * 只动 opacity 和 transform，交给合成器处理，不触发重绘。
 */
const TONES = 4

export function InkBloom() {
  return (
    <div className="qn-ink" aria-hidden>
      {Array.from({ length: TONES }, (_, i) => <span key={i} className="qn-ink-tone" />)}
    </div>
  )
}
