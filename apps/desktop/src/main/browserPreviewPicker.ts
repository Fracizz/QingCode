import type { BrowserPreviewBounds, BrowserPreviewSelection } from '../shared/browserPreview'

export type BrowserPickerResult = Omit<BrowserPreviewSelection, 'screenshot'> & { bounds: BrowserPreviewBounds }

// 这两个函数作为固定脚本在预览页的隔离世界运行，不能引用主进程模块或变量。
type PickerWorld = typeof globalThis & { qnCancelElementPicker?: () => void }

export function pickBrowserElement(accent: string): Promise<BrowserPickerResult | null> {
  const world = globalThis as PickerWorld
  world.qnCancelElementPicker?.()
  const color = CSS.supports('color', accent) ? accent : 'Highlight'
  const marker = document.createElement('div')
  marker.setAttribute('aria-hidden', 'true')
  const outline = document.createElement('div')
  marker.attachShadow({ mode: 'closed' }).append(outline)
  Object.assign(marker.style, {
    all: 'initial', position: 'fixed', inset: '0', zIndex: '2147483647', pointerEvents: 'auto', cursor: 'default',
  })
  Object.assign(outline.style, {
    display: 'none', position: 'absolute', boxSizing: 'border-box', pointerEvents: 'none',
    border: `2px solid ${color}`, background: `color-mix(in srgb, ${color} 12%, transparent)`,
  })
  document.documentElement.append(marker)
  marker.addEventListener('pointerleave', () => { outline.style.display = 'none' })

  function elementAt(event: MouseEvent): Element | null {
    // 用透明覆盖层接鼠标，点击 iframe 时也不会把操作发送给被预览页面。
    marker.style.pointerEvents = 'none'
    const element = document.elementFromPoint(event.clientX, event.clientY)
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

  function suppress(event: Event): void {
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  function hover(event: PointerEvent): void {
    suppress(event)
    const rect = elementAt(event)?.getBoundingClientRect()
    if (!rect || !rect.width || !rect.height) {
      outline.style.display = 'none'
      return
    }
    Object.assign(outline.style, {
      display: 'block', left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px`,
    })
  }

  return new Promise((resolve) => {
    function finish(result: BrowserPickerResult | null): void {
      window.removeEventListener('pointermove', hover, true)
      window.removeEventListener('pointerdown', suppress, true)
      window.removeEventListener('pointerup', suppress, true)
      window.removeEventListener('click', click, true)
      window.removeEventListener('keydown', keydown, true)
      marker.remove()
      delete world.qnCancelElementPicker
      resolve(result)
    }

    function click(event: MouseEvent): void {
      suppress(event)
      const element = elementAt(event)
      if (!element) return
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
          'font-size': style.fontSize,
          color: style.color,
          'background-color': style.backgroundColor,
        },
        bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      })
    }

    function keydown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return
      suppress(event)
      finish(null)
    }

    world.qnCancelElementPicker = () => finish(null)
    window.addEventListener('pointermove', hover, true)
    window.addEventListener('pointerdown', suppress, true)
    window.addEventListener('pointerup', suppress, true)
    window.addEventListener('click', click, true)
    window.addEventListener('keydown', keydown, true)
  })
}

export function cancelBrowserPicker(): void {
  (globalThis as PickerWorld).qnCancelElementPicker?.()
}
