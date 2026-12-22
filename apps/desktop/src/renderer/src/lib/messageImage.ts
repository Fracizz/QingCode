import { t } from '@qn/codex-client'
import { DRAW_MERMAID_EVENT } from '@qn/codex-client/browser/mermaidPreview'
// 正式包从 file:// 加载样式表，脚本读不到 cssRules，所以把同一份样式作为文本打进来。
import appStyles from '../styles.css?inline'

const XHTML = 'http://www.w3.org/1999/xhtml'
const SVG = 'http://www.w3.org/2000/svg'
const PADDING = 24
const MIN_WIDTH = 480
const TEXT_WIDTH = 760
/** 表格和长代码行可以把图片撑到这个宽度，再宽就换行，避免正文行过长。 */
const MAX_WIDTH = 1080
const MAX_SCALE = 2
const WIDE_BLOCKS = '.qn-pre, .qn-message-table-scroll'
/** 限制像素总量，避免长回复占用过多内存和剪贴板空间。 */
const MAX_PIXELS = 24_000_000
const MAX_SIDE = 32_767
const STRIP_HEIGHT = 1024
const PREVIEW_TIMEOUT_MS = 5000

/** 图片里没有滚动条和按钮：滚动区全部展开，装不下的代码和单元格改为换行。 */
const IMAGE_STYLES = `
.qn-message-image { box-sizing: border-box; padding: ${PADDING}px; background: var(--color-qn-bg); }
.qn-message-image *, .qn-message-image *::before, .qn-message-image *::after { animation: none !important; transition: none !important; }
.qn-message-image :is(.qn-pre, .qn-message-table-scroll) { overflow: visible; }
.qn-message-image .qn-message-table-scroll th { position: static; }
.qn-message-image[data-wrap] .qn-table-chart-axes > svg { min-width: 0 !important; }
.qn-message-image[data-wrap] .qn-pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.qn-message-image[data-wrap] :is(th, td) { white-space: normal; overflow-wrap: anywhere; }
`

export class MessageImageTooLongError extends Error {}

/** 默认 2 倍清晰度，长回复逐步降到 1 倍；1 倍仍超限时返回 null。 */
export function messageImageScale(width: number, height: number): number | null {
  const scale = Math.min(MAX_SCALE, Math.sqrt(MAX_PIXELS / (width * height)), MAX_SIDE / Math.max(width, height))
  return scale >= 1 ? scale : null
}

/** SVG 按 XML 解析，终端输出里常见的控制字符和孤立代理项会让整张图加载失败。 */
export function xmlSafe(text: string): string {
  return text.toWellFormed().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]/g, '')
}

const COLOR_STEP = 8
const COLOR_LEVELS = Uint8Array.from({ length: 256 }, (_, value) => Math.min(255, Math.round(value / COLOR_STEP) * COLOR_STEP))
/** 同色像素横向连续达到这个长度就算底色或边框，文字笔画到不了。 */
const FILL_RUN = 64

/**
 * 把文字和抗锯齿边缘的颜色归并到较少的色阶，肉眼看不出差别，PNG 明显变小。
 * 底色和边框保持原色，否则深色主题里相近的底色会混成一片。
 */
export function reduceTextColors(data: Uint8ClampedArray<ArrayBuffer>, width: number): void {
  const pixels = new Uint32Array(data.buffer, data.byteOffset, data.length / 4)
  const fills = new Set<number>()
  for (let index = 0, start = 0; index < pixels.length; index++) {
    if (index % width === 0 || pixels[index] !== pixels[start]) start = index
    if (index - start + 1 === FILL_RUN) fills.add(pixels[index]!)
  }
  let previous = -1
  let keep = false
  for (let index = 0; index < pixels.length; index++) {
    const pixel = pixels[index]!
    if (pixel !== previous) {
      previous = pixel
      keep = fills.has(pixel)
    }
    if (keep) continue
    const offset = index * 4
    data[offset] = COLOR_LEVELS[data[offset]!]!
    data[offset + 1] = COLOR_LEVELS[data[offset + 1]!]!
    data[offset + 2] = COLOR_LEVELS[data[offset + 2]!]!
  }
}

/** 等 Markdown 就绪，导出时也绘制未滚动到的图和代码高亮，超时后按源码输出。 */
export async function prepareMessageImage(source: HTMLElement): Promise<void> {
  const pending = () => source.querySelectorAll('[data-mermaid-pending], [data-code-pending]')
  const parsing = () => source.querySelector('[data-markdown-pending]')
  if (!parsing() && !pending().length) return
  await new Promise<void>((resolve) => {
    let requested = false
    const finish = () => {
      observer.disconnect()
      window.clearTimeout(timer)
      resolve()
    }
    const update = () => {
      if (parsing()) return
      const blocks = pending()
      if (!blocks.length) return finish()
      if (requested) return
      requested = true
      blocks.forEach((element) => element.dispatchEvent(new Event(
        element.hasAttribute('data-code-pending') ? 'qn-highlight-code' : DRAW_MERMAID_EVENT,
      )))
    }
    const observer = new MutationObserver(update)
    const timer = window.setTimeout(finish, PREVIEW_TIMEOUT_MS)
    observer.observe(source, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['data-markdown-pending', 'data-mermaid-pending', 'data-code-pending'],
    })
    update()
  })
}

function cloneMessage(source: HTMLElement): HTMLElement {
  const root = document.createElement('div')
  root.className = 'qn-message-image'
  const content = source.cloneNode(true) as HTMLElement
  content.querySelectorAll('[data-image-skip]').forEach((element) => element.remove())
  root.append(content)
  return root
}

/** 在页面外按真实样式排版，量出图片尺寸。 */
function layout(root: HTMLElement, sourceWidth: number): { width: number; height: number } {
  const host = document.createElement('div')
  host.inert = true
  host.style.cssText = 'position:fixed;top:0;left:-20000px;visibility:hidden;pointer-events:none'
  const style = document.createElement('style')
  style.textContent = IMAGE_STYLES
  host.append(style, root)
  document.body.append(host)
  try {
    const base = Math.round(Math.min(TEXT_WIDTH, Math.max(MIN_WIDTH, sourceWidth))) + PADDING * 2
    if (!root.querySelector(WIDE_BLOCKS)) {
      // 纯文字按内容收窄，短回复不留大片空白。
      root.style.cssText = `width:fit-content;max-width:${base}px`
      const width = Math.ceil(root.getBoundingClientRect().width)
      root.style.cssText = `width:${width}px`
      return { width, height: Math.ceil(root.getBoundingClientRect().height) }
    }
    root.style.width = `${base}px`
    const overflow = () => Math.max(0, ...Array.from(root.querySelectorAll(WIDE_BLOCKS),
      (element) => element.scrollWidth - element.clientWidth))
    const width = Math.min(MAX_WIDTH, base + overflow())
    root.style.width = `${width}px`
    if (overflow() > 0) root.dataset.wrap = ''
    return { width, height: Math.ceil(root.getBoundingClientRect().height) }
  } finally {
    host.remove()
  }
}

function toSvg(root: HTMLElement, width: number, height: number): string {
  const page = document.documentElement
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('width', String(width))
  svg.setAttribute('height', String(height))
  const frame = document.createElementNS(SVG, 'foreignObject')
  frame.setAttribute('width', '100%')
  frame.setAttribute('height', '100%')
  // 保留 html 元素，按主题区分的选择器才能命中。
  const html = document.createElementNS(XHTML, 'html') as HTMLElement
  for (const { name, value } of Array.from(page.attributes)) {
    if (name === 'lang' || name.startsWith('data-')) html.setAttribute(name, value)
  }
  // SVG 里的 :root 是 svg 元素，由主题或用户设置推导的变量要取页面上的计算结果。
  const computed = getComputedStyle(page)
  for (const [name] of page.computedStyleMap()) {
    if (name.startsWith('--') && !name.startsWith('--tw-')) html.style.setProperty(name, computed.getPropertyValue(name))
  }
  html.style.colorScheme = computed.colorScheme
  html.style.fontFamily = computed.fontFamily
  // 高度向上取整后可能多出不足 1px 的底边，底色要与正文一致。
  html.style.background = 'var(--color-qn-bg)'
  const style = document.createElementNS(XHTML, 'style')
  style.textContent = appStyles + IMAGE_STYLES
  html.append(style, root)
  frame.append(html)
  svg.append(frame)
  return xmlSafe(new XMLSerializer().serializeToString(svg))
}

/** 把已渲染的回复重新排版成 PNG，沿用当前主题和字体。全程在内存里完成，不写临时文件。 */
export async function renderMessageImage(source: HTMLElement): Promise<Blob> {
  await prepareMessageImage(source)
  const root = cloneMessage(source)
  const { width, height } = layout(root, source.clientWidth)
  const scale = messageImageScale(width, height)
  if (scale === null) throw new MessageImageTooLongError(t('回复过长，无法生成图片'))
  const background = getComputedStyle(document.documentElement).getPropertyValue('--color-qn-bg')
  const image = new Image()
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(toSvg(root, width, height))}`
  await image.decode()

  const canvas = document.createElement('canvas')
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  // GPU 画布的边长上限较低，长图固定用内存画布。
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error(t('无法绘制图片'))
  try {
    // 先铺不透明底色，抗锯齿边缘不带透明度，PNG 更小，粘贴到浅色窗口也不会变样。
    context.fillStyle = background
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    // 照片和截图归并色阶会出现色带，含位图的回复保持原样。
    if (!root.querySelector('img:not([src^="data:image/svg+xml"])')) {
      for (let top = 0; top < canvas.height; top += STRIP_HEIGHT) {
        const strip = context.getImageData(0, top, canvas.width, Math.min(STRIP_HEIGHT, canvas.height - top))
        reduceTextColors(strip.data, strip.width)
        context.putImageData(strip, 0, top)
      }
    }
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error(t('无法生成 PNG')))
    }, 'image/png'))
  } finally {
    // 立即释放位图，不等垃圾回收。
    canvas.width = 0
    canvas.height = 0
  }
}
