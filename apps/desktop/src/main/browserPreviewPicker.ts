import type { BrowserPickerMode, BrowserPreviewBounds, BrowserPreviewMarker, BrowserPreviewSelection } from '../shared/browserPreview'

export type BrowserPickerResult = BrowserPreviewSelection & { bounds: BrowserPreviewBounds }

// 以下函数作为固定脚本在预览页的隔离世界运行，不能引用主进程模块或变量。
type PickerWorld = typeof globalThis & {
  qnCancelElementPicker?: () => void
  qnClearElementMarkers?: () => void
  qnHideElementMarkers?: (hidden: boolean) => void
}

export function pickBrowserElement(accent: string, hint: string, mode: BrowserPickerMode): Promise<BrowserPickerResult | null> {
  const world = globalThis as PickerWorld
  world.qnCancelElementPicker?.()
  const color = CSS.supports('color', accent) ? accent : 'Highlight'
  const marker = document.createElement('div')
  marker.setAttribute('aria-hidden', 'true')
  const outline = document.createElement('div')
  const badge = document.createElement('div')
  const guide = document.createElement('div')
  marker.attachShadow({ mode: 'closed' }).append(outline, badge, guide)
  Object.assign(marker.style, {
    all: 'initial', position: 'fixed', inset: '0', zIndex: '2147483647', pointerEvents: 'auto',
    cursor: mode === 'region' ? 'crosshair' : 'default', touchAction: mode === 'region' ? 'none' : 'auto',
  })
  // 高亮框画在元素外侧并带白色描边，元素本身是强调色时也能看清。
  Object.assign(outline.style, {
    display: 'none', position: 'absolute', boxSizing: 'border-box', pointerEvents: 'none', borderRadius: '3px',
    border: `2px solid ${color}`, background: `color-mix(in srgb, ${color} 12%, transparent)`,
    boxShadow: '0 0 0 1px rgba(255, 255, 255, 0.9), inset 0 0 0 1px rgba(255, 255, 255, 0.9)',
  })
  // 被预览页的配色不可控，标签和操作提示统一用深底白字，保证在任意页面上都清晰可读。
  const chip = {
    position: 'absolute', boxSizing: 'border-box', pointerEvents: 'none', whiteSpace: 'nowrap', overflow: 'hidden',
    textOverflow: 'ellipsis', maxWidth: 'calc(100vw - 8px)', font: '500 11px/18px system-ui, sans-serif',
    color: '#fff', background: 'rgba(24, 24, 27, 0.92)', borderRadius: '4px', padding: '0 6px',
    boxShadow: '0 1px 4px rgba(0, 0, 0, 0.3)',
  }
  Object.assign(badge.style, chip, { display: 'none' })
  Object.assign(guide.style, chip, {
    left: '50%', bottom: '12px', transform: 'translateX(-50%)', padding: '3px 10px',
    width: 'max-content', whiteSpace: 'normal', textAlign: 'center',
  })
  guide.textContent = hint
  guide.style.display = hint ? 'block' : 'none'
  document.documentElement.append(marker)

  // base 是指针下的元素，current 是当前高亮的元素，trail 记录按 ↑ 走过的子元素以便 ↓ 返回。
  let base: Element | null = null
  let current: Element | null = null
  let trail: Element[] = []
  // 页面缩放会改变 CSS 像素大小，按设备像素保留指针位置以便重新命中元素。
  let pointer: { x: number; y: number } | null = null

  function elementAt(x: number, y: number): Element | null {
    // 用透明覆盖层接鼠标，点击 iframe 时也不会把操作发送给被预览页面。
    marker.style.pointerEvents = 'none'
    const element = document.elementFromPoint(x, y)
    marker.style.pointerEvents = 'auto'
    return element
  }

  function selector(element: Element): string {
    const parts: string[] = []
    for (let node: Element | null = element; node && parts.length < 10; node = node.parentElement) {
      if (node.id && node.id.length <= 80) {
        const id = `#${CSS.escape(node.id)}`
        if (document.querySelectorAll(id).length === 1) {
          parts.unshift(id)
          break
        }
      }
      let index = 1
      for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (sibling.localName === node.localName) index += 1
      }
      const tag = CSS.escape(node.localName)
      parts.unshift(node.parentElement ? `${tag}:nth-of-type(${index})` : tag)
    }
    return parts.join(' > ')
  }

  function describe(element: Element, rect: DOMRect): string {
    const id = element.id && element.id.length <= 40 ? `#${element.id}` : ''
    const first = element.classList.item(0)
    const className = first && first.length <= 40 ? first : ''
    return `${element.localName}${id}${className ? `.${className}` : ''}  ${Math.round(rect.width)} × ${Math.round(rect.height)}`
  }

  function hide(): void {
    outline.style.display = 'none'
    badge.style.display = 'none'
  }

  function draw(): void {
    const rect = current?.isConnected ? current.getBoundingClientRect() : null
    if (!current || !rect || !rect.width || !rect.height) {
      hide()
      return
    }
    drawBox(rect, describe(current, rect))
  }

  function drawBox(rect: DOMRect, label: string): void {
    Object.assign(outline.style, {
      display: 'block', left: `${rect.x - 2}px`, top: `${rect.y - 2}px`, width: `${rect.width + 4}px`, height: `${rect.height + 4}px`,
    })
    badge.textContent = label
    badge.style.display = 'block'
    // 标签优先放在元素上方，放不下时放到下方，再不行就贴在元素内部顶端；用 clientWidth 扣除滚动条宽度。
    const { clientWidth: viewWidth, clientHeight: viewHeight } = document.documentElement
    const { offsetWidth: width, offsetHeight: height } = badge
    const top = rect.top - height - 6 >= 0
      ? rect.top - height - 6
      : rect.bottom + height + 6 <= viewHeight ? rect.bottom + 6 : Math.max(rect.top, 0) + 4
    const left = Math.min(Math.max(rect.left, 4), Math.max(viewWidth - width - 4, 4))
    Object.assign(badge.style, { left: `${left}px`, top: `${top}px` })
  }

  function track(x: number, y: number): void {
    pointer = { x: x * devicePixelRatio, y: y * devicePixelRatio }
    // 指针靠近底部时把操作提示移到顶部，避免挡住要选的元素。
    const nearBottom = y > document.documentElement.clientHeight - 56
    Object.assign(guide.style, nearBottom ? { top: '12px', bottom: 'auto' } : { top: 'auto', bottom: '12px' })
    const element = elementAt(x, y)
    if (element !== base) {
      base = element
      current = element
      trail = []
    }
    draw()
  }

  function suppress(event: Event): void {
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  let drag: { id: number; x: number; y: number } | null = null

  function regionRect(event: PointerEvent): DOMRect | null {
    if (!drag || drag.id !== event.pointerId) return null
    const x = Math.max(0, Math.min(innerWidth, Math.round(event.clientX)))
    const y = Math.max(0, Math.min(innerHeight, Math.round(event.clientY)))
    return new DOMRect(Math.min(x, drag.x), Math.min(y, drag.y), Math.abs(x - drag.x), Math.abs(y - drag.y))
  }

  function resetDrag(): void {
    drag = null
    hide()
    guide.style.display = hint ? 'block' : 'none'
  }

  function down(event: PointerEvent): void {
    suppress(event)
    if (mode !== 'region' || event.button !== 0 || drag) return
    marker.setPointerCapture(event.pointerId)
    drag = { id: event.pointerId, x: Math.round(event.clientX), y: Math.round(event.clientY) }
    guide.style.display = 'none'
  }

  function hover(event: PointerEvent): void {
    suppress(event)
    if (mode === 'region') {
      const rect = regionRect(event)
      if (rect) drawBox(rect, `${rect.width} × ${rect.height}`)
      return
    }
    track(event.clientX, event.clientY)
  }

  function scrolled(): void {
    // 页面位置或缩放变化时，原来的起点已不再对应同一块内容。
    if (drag) resetDrag()
    if (pointer) track(pointer.x / devicePixelRatio, pointer.y / devicePixelRatio)
    else draw()
  }

  function scrollable(node: Element, delta: number, vertical: boolean): boolean {
    if (!delta) return false
    const overflow = getComputedStyle(node)[vertical ? 'overflowY' : 'overflowX']
    if (!/^(auto|scroll|overlay)$/.test(overflow)) return false
    const position = vertical ? node.scrollTop : node.scrollLeft
    const room = vertical ? node.scrollHeight - node.clientHeight : node.scrollWidth - node.clientWidth
    return room > 0 && (delta < 0 ? position > 0 : position < room - 1)
  }

  function wheel(event: WheelEvent): void {
    if (drag) return suppress(event)
    // 覆盖层挡住了滚轮的命中目标，手动滚动指针下可滚动的容器；页面本身的滚动交给浏览器。
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? innerHeight : 1
    const dx = event.deltaX * unit
    const dy = event.deltaY * unit
    for (let node = elementAt(event.clientX, event.clientY); node; node = node.parentElement) {
      if (node === document.scrollingElement || node === document.body) break
      if (scrollable(node, dy, true) || scrollable(node, dx, false)) {
        suppress(event)
        node.scrollBy({ left: dx, top: dy })
        return
      }
    }
  }

  return new Promise((resolve) => {
    function finish(result: BrowserPickerResult | null): void {
      window.removeEventListener('pointermove', hover, true)
      window.removeEventListener('pointerdown', down, true)
      window.removeEventListener('pointerup', up, true)
      marker.removeEventListener('lostpointercapture', resetDrag)
      window.removeEventListener('click', click, true)
      window.removeEventListener('contextmenu', suppress, true)
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('wheel', wheel, true)
      window.removeEventListener('scroll', scrolled, true)
      window.removeEventListener('resize', scrolled)
      marker.remove()
      delete world.qnCancelElementPicker
      resolve(result)
    }

    function up(event: PointerEvent): void {
      suppress(event)
      const rect = regionRect(event)
      if (!rect) return
      // 普通单击和轻微抖动不生成空截图，保留框选模式供用户重画。
      if (rect.width < 3 || rect.height < 3) return resetDrag()
      world.qnHideElementMarkers?.(true)
      const { x, y, width, height } = rect
      finish({
        url: `${location.origin}${location.pathname}`.slice(0, 2048),
        region: { x: Math.round(x + scrollX), y: Math.round(y + scrollY) },
        width, height, bounds: { x, y, width, height },
      })
    }

    function select(element: Element): void {
      // 截图前先藏起已批注元素的编号标记，主进程截完图再恢复。
      world.qnHideElementMarkers?.(true)
      const rect = element.getBoundingClientRect()
      const url = new URL(location.href)
      const style = getComputedStyle(element)
      const readable = element instanceof HTMLElement && !element.closest('input,textarea,select,[contenteditable]')
      finish({
        url: `${url.origin}${url.pathname}`.slice(0, 2048),
        selector: selector(element).slice(0, 500),
        text: readable ? element.innerText.trim().replace(/\s+/g, ' ').slice(0, 200) : '',
        tag: element.localName.slice(0, 80),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        styles: {
          display: style.display,
          padding: style.padding,
          gap: style.gap,
          'border-radius': style.borderRadius,
          'font-family': style.fontFamily.slice(0, 200),
          'font-size': style.fontSize,
          'font-weight': style.fontWeight,
          'line-height': style.lineHeight,
          color: style.color,
          'background-color': style.backgroundColor,
        },
        bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      })
    }

    function click(event: MouseEvent): void {
      suppress(event)
      if (mode === 'region') return
      // 按 ↑ 选中父元素后直接点击，确认的是高亮的父元素而不是指针下的子元素。
      if (!current?.isConnected || base !== elementAt(event.clientX, event.clientY)) track(event.clientX, event.clientY)
      if (current) select(current)
    }

    function keydown(event: KeyboardEvent): void {
      if (event.isComposing) return
      if (event.key === 'Escape') {
        suppress(event)
        finish(null)
      } else if (event.key === 'ArrowUp' && current) {
        suppress(event)
        const parent = current.parentElement
        if (!parent || parent === document.documentElement) return
        trail.push(current)
        current = parent
        draw()
      } else if (event.key === 'ArrowDown' && current) {
        suppress(event)
        const child = trail.pop()
        if (!child) return
        current = child
        draw()
      } else if (event.key === 'Enter' && current?.isConnected) {
        suppress(event)
        select(current)
      }
    }

    world.qnCancelElementPicker = () => finish(null)
    window.addEventListener('pointermove', hover, true)
    window.addEventListener('pointerdown', down, true)
    window.addEventListener('pointerup', up, true)
    marker.addEventListener('lostpointercapture', resetDrag)
    window.addEventListener('click', click, true)
    window.addEventListener('contextmenu', suppress, true)
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('wheel', wheel, { capture: true, passive: false })
    window.addEventListener('scroll', scrolled, true)
    window.addEventListener('resize', scrolled)
  })
}

export function cancelBrowserPicker(): void {
  (globalThis as PickerWorld).qnCancelElementPicker?.()
}

export function showBrowserMarkers(items: BrowserPreviewMarker[], accent: string): void {
  const world = globalThis as PickerWorld
  world.qnClearElementMarkers?.()
  if (!items.length) return
  const color = CSS.supports('color', accent) ? accent : 'Highlight'
  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  const root = host.attachShadow({ mode: 'closed' })
  // 层级略低于点选覆盖层，选取下一处时仍能看到已批注的位置。
  Object.assign(host.style, { all: 'initial', position: 'fixed', inset: '0', zIndex: '2147483646', pointerEvents: 'none' })
  const marks = items.map((item) => {
    const box = document.createElement('div')
    const tag = document.createElement('div')
    Object.assign(box.style, {
      display: 'none', position: 'absolute', boxSizing: 'border-box', borderRadius: '3px', border: `2px dashed ${color}`,
      boxShadow: '0 0 0 1px rgba(255, 255, 255, 0.9), inset 0 0 0 1px rgba(255, 255, 255, 0.9)',
    })
    // 与点选标签一致用深底白字，不受被预览页配色影响。
    Object.assign(tag.style, {
      display: 'none', position: 'absolute', boxSizing: 'border-box', minWidth: '18px', height: '18px', padding: '0 5px',
      font: '600 11px/14px system-ui, sans-serif', textAlign: 'center', color: '#fff', background: 'rgba(24, 24, 27, 0.92)',
      border: `2px solid ${color}`, borderRadius: '9px', boxShadow: '0 1px 4px rgba(0, 0, 0, 0.3)',
    })
    tag.textContent = item.label
    root.append(box, tag)
    return { item, box, tag }
  })

  function layout(): void {
    const { clientWidth: viewWidth, clientHeight: viewHeight } = document.documentElement
    for (const { item, box, tag } of marks) {
      let rect: DOMRect | undefined
      if ('region' in item) {
        const { x, y, width, height } = item.region
        rect = new DOMRect(x - scrollX, y - scrollY, width, height)
      } else {
        try {
          rect = document.querySelector(item.selector)?.getBoundingClientRect()
        } catch {
          rect = undefined
        }
      }
      // 元素滚出视口时不显示编号，避免编号钉在边缘指错位置。
      if (!rect || !rect.width || !rect.height || rect.bottom < 0 || rect.right < 0 || rect.top > viewHeight || rect.left > viewWidth) {
        box.style.display = 'none'
        tag.style.display = 'none'
        continue
      }
      Object.assign(box.style, {
        display: 'block', left: `${rect.left - 2}px`, top: `${rect.top - 2}px`, width: `${rect.width + 4}px`, height: `${rect.height + 4}px`,
      })
      tag.style.display = 'block'
      Object.assign(tag.style, {
        left: `${Math.min(Math.max(rect.left - 11, 2), Math.max(viewWidth - tag.offsetWidth - 2, 2))}px`,
        top: `${Math.min(Math.max(rect.top - 11, 2), Math.max(viewHeight - 20, 2))}px`,
      })
    }
  }

  let frame = 0
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; layout() })
  }
  // 开发服务器热更新或页面动画会改动布局，没有对应事件，低频轮询兜底。
  const timer = setInterval(schedule, 500)
  window.addEventListener('scroll', schedule, true)
  window.addEventListener('resize', schedule)
  document.documentElement.append(host)
  layout()
  world.qnHideElementMarkers = (hidden) => { host.style.display = hidden ? 'none' : 'block' }
  world.qnClearElementMarkers = () => {
    clearInterval(timer)
    cancelAnimationFrame(frame)
    window.removeEventListener('scroll', schedule, true)
    window.removeEventListener('resize', schedule)
    host.remove()
    delete world.qnClearElementMarkers
    delete world.qnHideElementMarkers
  }
}

export function restoreBrowserMarkers(): void {
  (globalThis as PickerWorld).qnHideElementMarkers?.(false)
}
