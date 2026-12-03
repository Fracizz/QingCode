let correctedWidth: number | null = null
const listeners = new Set<() => void>()

export function getCorrectedBrowserWidth(): number | null {
  return correctedWidth
}

export function subscribeToBrowserWidth(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function startBrowserViewport(): () => void {
  const viewport = window.visualViewport
  if (!viewport) return () => undefined

  const root = document.documentElement
  const supportsZoom = window.CSS?.supports('zoom', '2') !== false
  let zoom = 1

  const resize = () => {
    // 布局视口可能被浏览器设为桌面宽度。可视视口宽度乘其缩放率仍是窗口的有效宽度，捏合时也不会变。
    const layoutWidth = root.clientWidth
    const width = Math.round(viewport.width * viewport.scale)
    const touch = navigator.maxTouchPoints > 0 || window.matchMedia?.('(pointer: coarse)').matches
    const nextWidth = supportsZoom && touch && width > 0 && layoutWidth > width * 1.1 ? width : null
    const nextZoom = nextWidth === null ? 1 : layoutWidth / nextWidth

    const zoomChanged = nextZoom !== zoom
    if (zoomChanged) {
      zoom = nextZoom
      root.style.zoom = zoom === 1 ? '' : String(zoom)
    }

    // 在页面的初始缩放下跟随键盘收放。用户主动捏合时保留原布局高度。
    if (Math.abs(viewport.scale * zoom - 1) < 0.02 && viewport.height > 0) {
      root.style.setProperty('--qn-viewport-height', `${viewport.height / zoom}px`)
    } else if (zoomChanged) {
      root.style.setProperty('--qn-viewport-height', `${root.clientHeight / zoom}px`)
    }

    if (correctedWidth !== nextWidth) {
      correctedWidth = nextWidth
      root.toggleAttribute('data-qn-compact-viewport', nextWidth !== null && nextWidth < 720)
      root.toggleAttribute('data-qn-narrow-viewport', nextWidth !== null && nextWidth <= 420)
      for (const listener of listeners) listener()
    }
  }

  viewport.addEventListener('resize', resize)
  window.addEventListener('resize', resize)
  window.addEventListener('pageshow', resize)
  resize()
  return () => {
    viewport.removeEventListener('resize', resize)
    window.removeEventListener('resize', resize)
    window.removeEventListener('pageshow', resize)
    root.style.removeProperty('zoom')
    root.style.removeProperty('--qn-viewport-height')
    root.removeAttribute('data-qn-compact-viewport')
    root.removeAttribute('data-qn-narrow-viewport')
    if (correctedWidth !== null) {
      correctedWidth = null
      for (const listener of listeners) listener()
    }
  }
}
