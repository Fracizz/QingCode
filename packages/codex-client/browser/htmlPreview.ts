import { MOBILE_HTML_CSP } from '../src/htmlRead'
import { inlineHtmlResources, type ReadHtmlResource } from './htmlResources'

const HTML_TAGS = new Set((
  'a abbr article aside b blockquote br button caption code col colgroup dd del details div dl dt em ' +
  'fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr i img input label legend li main ' +
  'mark meter nav ol option p pre progress s section select small span strong style sub summary sup ' +
  'table tbody td textarea tfoot th thead tr ul'
).split(' '))
const SVG_TAGS = new Set((
  'svg g defs title desc path rect circle ellipse line polyline polygon text tspan clipPath mask ' +
  'linearGradient radialGradient stop'
).split(' '))
const ATTRIBUTES = new Set((
  'id class style role dir lang hidden open alt title src width height colspan rowspan scope start ' +
  'type name value checked selected disabled multiple for min max step rows cols placeholder ' +
  'viewBox preserveAspectRatio x y x1 y1 x2 y2 cx cy r rx ry d points transform dx dy ' +
  'fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray ' +
  'stroke-opacity opacity clip-path mask text-anchor dominant-baseline font-size font-family ' +
  'gradientUnits gradientTransform offset stop-color stop-opacity'
).split(' '))

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
// 内嵌 SVG 仅作为 img 的图片源，不把其中的标记插入预览文档。
const IMAGE_DATA = /^data:image\/(?:png|jpe?g|webp|gif|svg\+xml);base64,[a-z0-9+/=\s]+$/i

const PREVIEW_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"
const PREVIEW_STYLE = `
  :root {
    color-scheme: light dark;
    --background: Canvas;
    --foreground: CanvasText;
    --card: Field;
    --card-foreground: FieldText;
    --muted: color-mix(in srgb, Canvas 94%, CanvasText);
    --muted-foreground: color-mix(in srgb, CanvasText 75%, Canvas);
    --border: color-mix(in srgb, Canvas 72%, CanvasText);
    --font-size-base: 14px;
    font: var(--font-size-base) system-ui, sans-serif;
  }
  body { margin: 0; background: var(--background); color: var(--foreground); }
  img, svg { max-width: 100%; }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .viz-carousel > [data-variant]::before {
    display: block;
    content: attr(data-variant);
    color: var(--muted-foreground);
    font-weight: 500;
  }
`

// 根元素只保留影响样式的属性，页面常把主题 class 或变量写在 html/body 上。
const ROOT_ATTRIBUTES = new Set(['class', 'style', 'lang', 'dir'])

export type HtmlPreview = {
  /** 交给禁用脚本的隔离 iframe 的 srcdoc。 */
  document: string
  /** 原文含脚本或事件处理属性，静态预览已停用，交互和脚本生成的内容不会出现。 */
  scriptsRemoved: boolean
}

function keepAttribute(name: string, allowed: Set<string>): boolean {
  return allowed.has(name) || /^(?:data|aria)-/.test(name)
}

function rootAttributes(element: Element): string {
  const holder = document.createElement('div')
  for (const { name, value } of Array.from(element.attributes)) {
    if (keepAttribute(name, ROOT_ATTRIBUTES)) holder.setAttribute(name, value)
  }
  // 借 div 序列化属性，取 `<div` 与 `>` 之间的部分，转义交给浏览器。
  return holder.outerHTML.slice(4, -'></div>'.length)
}

/**
 * 在惰性文档里清理标记。DOMParser 产生的文档不执行脚本、不加载资源。
 * 保留 html/body 的主题 class 和 head 里的样式；预览默认样式放进最低优先级的层，页面自己的样式总能覆盖。
 */
export function prepareHtmlPreview(html: string): HtmlPreview {
  return sanitizePreview(new DOMParser().parseFromString(html, 'text/html'))
}

function interactiveDocument(parsed: Document, extras: readonly Element[] = []): string {
  for (const node of parsed.querySelectorAll('base, meta[http-equiv], link, iframe, frame, object, embed, script[src], input[type=file]')) {
    node.remove()
  }
  // 不让 srcset 抢占已经内嵌的本地图片。
  for (const node of parsed.querySelectorAll('[srcset]')) node.removeAttribute('srcset')
  for (const node of parsed.querySelectorAll('a, area')) {
    if (!node.getAttribute('href')?.startsWith('#')) node.removeAttribute('href')
    node.removeAttribute('ping')
    node.removeAttribute('target')
  }
  const policy = parsed.createElement('meta')
  policy.httpEquiv = 'Content-Security-Policy'
  policy.content = MOBILE_HTML_CSP
  const viewport = parsed.createElement('meta')
  viewport.name = 'viewport'
  viewport.content = 'width=device-width, initial-scale=1'
  const style = parsed.createElement('style')
  style.textContent = `@layer qn-preview {${PREVIEW_STYLE}}`
  parsed.head.prepend(policy, viewport, style, ...extras)
  return '<!doctype html>' + parsed.documentElement.outerHTML
}

export async function prepareMobileHtmlPreview(
  html: string, path: string, read: ReadHtmlResource, signal: AbortSignal,
) {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const incomplete = await inlineHtmlResources(parsed, path, read, signal)
  signal.throwIfAborted()
  const externalScript = !!parsed.querySelector('script[src]')
  const interactive = !!parsed.querySelector('script:not([src])') ||
    Array.from(parsed.querySelectorAll('*')).some((node) => node.getAttributeNames().some((name) => name.startsWith('on')))
  if (interactive) return { interactive: true, document: interactiveDocument(parsed), incomplete, externalScript }
  return { interactive: false, document: sanitizePreview(parsed).document, incomplete, externalScript }
}

export const INLINE_HTML_SIZE = 'qn-inline-html-size'
export const INLINE_HTML_THEME = 'qn-inline-html-theme'

// 在页面自己的脚本之前运行：上报内容高度，并接收应用主题。
const INLINE_BRIDGE = `(() => {
  const theme = document.getElementById('${INLINE_HTML_THEME}')
  let last = 0
  const measure = () => {
    const root = document.documentElement
    const box = root.getBoundingClientRect().height
    const height = Math.ceil(root.scrollHeight > root.clientHeight ? Math.max(root.scrollHeight, box) : box)
    if (height === last) return
    last = height
    parent.postMessage({ type: '${INLINE_HTML_SIZE}', height }, '*')
  }
  const observer = new ResizeObserver(measure)
  observer.observe(document.documentElement)
  addEventListener('DOMContentLoaded', () => { observer.observe(document.body); measure() })
  addEventListener('load', measure)
  addEventListener('resize', measure)
  addEventListener('message', ({ source, data }) => {
    if (source === parent && data?.type === '${INLINE_HTML_THEME}') theme.textContent = data.css
  })
})()`

/** 对话里直接显示的页面：运行内联脚本，不能联网。同目录的图片和样式表由 read 读取后内嵌。 */
export async function prepareInlineHtml(
  html: string, path: string, read: ReadHtmlResource, themeCss: string, signal: AbortSignal,
): Promise<string> {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  await inlineHtmlResources(parsed, path, read, signal)
  signal.throwIfAborted()
  const theme = parsed.createElement('style')
  theme.id = INLINE_HTML_THEME
  theme.textContent = themeCss
  const bridge = parsed.createElement('script')
  bridge.textContent = INLINE_BRIDGE
  return interactiveDocument(parsed, [theme, bridge])
}

/** 与预览默认样式同层且排在后面，页面自己的样式仍可覆盖。 */
export function inlineHtmlThemeCss(scheme: 'dark' | 'light', variables: Readonly<Record<string, string>>): string {
  const declarations = Object.entries(variables)
    .map(([name, value]) => `${name}:${value.replace(/[;{}<>]/g, '')};`).join('')
  return `@layer qn-preview{:root{color-scheme:${scheme};${declarations}font-family:var(--font-sans)}body{background:transparent}}`
}

function sanitizePreview(parsed: Document): HtmlPreview {
  let scriptsRemoved = false
  for (const element of parsed.querySelectorAll('head *, body *')) {
    if (element.localName === 'script') scriptsRemoved = true
    const allowed = (element.namespaceURI === HTML_NAMESPACE && HTML_TAGS.has(element.localName)) ||
      (element.namespaceURI === SVG_NAMESPACE && SVG_TAGS.has(element.localName))
    if (!allowed) {
      element.remove()
      continue
    }
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name.startsWith('on')) scriptsRemoved = true
      if (element.localName === 'style' && attribute.name === 'media') continue
      if (!keepAttribute(attribute.name, ATTRIBUTES)) element.removeAttributeNode(attribute)
    }
    const src = element.getAttribute('src')
    if (src !== null && (element.localName !== 'img' || !IMAGE_DATA.test(src))) element.removeAttribute('src')
    if (element.localName === 'input' && /^(?:file|image)$/i.test(element.getAttribute('type') ?? '')) element.remove()
    if (element.hasAttribute('data-variant') && element.parentElement?.classList.contains('viz-carousel')) {
      element.removeAttribute('hidden')
    }
  }
  for (const root of [parsed.documentElement, parsed.body]) {
    if (Array.from(root.attributes).some(({ name }) => name.startsWith('on'))) scriptsRemoved = true
  }
  // head 清理后只剩 style 等允许的元素。
  const headStyles = Array.from(parsed.head.children, (element) => element.outerHTML).join('')
  const srcdoc = `<!doctype html><html${rootAttributes(parsed.documentElement)}><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>@layer qn-preview {${PREVIEW_STYLE}}</style>${headStyles}</head><body${rootAttributes(parsed.body)}>${parsed.body.innerHTML}</body></html>`
  return { document: srcdoc, scriptsRemoved }
}

export function htmlPreviewDocument(html: string): string {
  return prepareHtmlPreview(html).document
}
