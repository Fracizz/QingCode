export const isMermaidPath = (path: string) => /\.(?:mmd|mermaid)$/i.test(path)

/** 在图所在元素上派发，未进入可视区也立即绘制，供导出图片使用。 */
export const DRAW_MERMAID_EVENT = 'qn-draw-mermaid'

/** 只在进入可视区时加载绘图代码。主题变化后重新生成独立图片，旧异步结果不能覆盖新图。 */
export function observeMermaid(element: HTMLElement, code: string, update: (src: string | null) => void) {
  const root = element.ownerDocument.documentElement
  let revision = 0
  const draw = async () => {
    const current = ++revision
    try {
      const { renderMermaid } = await import('./mermaidRenderer')
      if (current !== revision) return
      const styles = getComputedStyle(root)
      const color = (name: string) => styles.getPropertyValue('--color-qn-' + name).trim()
      const svg = await renderMermaid(code, {
        background: color('panel'), text: color('text'), line: color('muted'), accent: color('accent'),
        slices: Array.from({ length: 12 }, (_, i) => color(`avatar-${i + 1}`) || color('accent')),
        onSlice: color('archive-text'),
      }, () => current === revision)
      if (current === revision) update(svg ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) : null)
    } catch {
      if (current === revision) update(null)
    }
  }
  const theme = new MutationObserver(draw)
  const start = () => {
    observer?.disconnect()
    element.removeEventListener(DRAW_MERMAID_EVENT, start)
    theme.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    void draw()
  }
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
    if (entries.some(entry => entry.isIntersecting)) start()
  }, { rootMargin: '200px' })
  if (observer) {
    observer.observe(element)
    element.addEventListener(DRAW_MERMAID_EVENT, start)
  } else start()
  return () => {
    revision++
    theme.disconnect()
    observer?.disconnect()
    element.removeEventListener(DRAW_MERMAID_EVENT, start)
  }
}
