import mermaid from 'mermaid'

type Palette = { background: string; text: string; line: string; accent: string; slices: string[]; onSlice: string }
const MAX_SOURCE = 32_768
let sequence = 0
let queue = Promise.resolve()

// 来源可能是远程会话或项目文件。禁止图表覆盖全局设置、加载外部资源或注册交互。
export function canRenderMermaid(code: string): boolean {
  return !!code.trim() && code.length <= MAX_SOURCE && code.split('\n').length <= 500 &&
    !/^\s*---\s*(?:\r?\n|$)|%%\s*\{|(?:^|[;\n])\s*click\s|@import|url\s*\(|<\s*(?:img|image|iframe|script|style|object|embed)\b|\bimg\s*:/i.test(code)
}

// 只把静态 SVG 交给 img。移除活动元素及外部引用，保留箭头等内部片段引用。
export function standaloneDiagram(svg: string, background: string): string | null {
  if (svg.length > 2_000_000) return null
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  const root = doc.documentElement
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') return null
  const [, , width, height] = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
  if (!width || !height || width < 0 || height < 0 || width > 16000 || height > 16000 || width * height > 16_000_000) return null
  for (const element of [root, ...root.querySelectorAll('*')]) {
    if (/^(?:script|image|iframe|object|embed|animate.*|set|discard|foreignObject)$/i.test(element.localName)) {
      // 某些图形会生成空的 foreignObject 作为测量占位符。
      if (element.localName === 'foreignObject' && element.textContent?.trim()) return null
      element.remove()
      continue
    }
    for (const attr of [...element.attributes]) {
      if (/^on|^src$/i.test(attr.localName) || (attr.localName === 'href' && !attr.value.startsWith('#'))) {
        element.removeAttributeNode(attr)
      }
    }
  }
  root.style.removeProperty('max-width')
  root.style.backgroundColor = background
  root.setAttribute('width', String(Math.ceil(width)))
  root.setAttribute('height', String(Math.ceil(height)))
  return new XMLSerializer().serializeToString(root)
}

async function draw(code: string, { background, text, line, accent, slices, onSlice }: Palette) {
  mermaid.initialize({
    startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
    htmlLabels: false, maxTextSize: MAX_SOURCE, maxEdges: 200,
    gantt: { useWidth: 1200 },
    theme: 'base', fontFamily: 'system-ui, sans-serif',
    themeVariables: {
      background, primaryColor: background, primaryTextColor: text, primaryBorderColor: accent,
      textColor: text, lineColor: line, edgeLabelBackground: background,
      ...Object.fromEntries(slices.map((color, i) => [`pie${i + 1}`, color])),
      pieStrokeColor: background, pieOuterStrokeColor: line, pieSectionTextColor: onSlice,
      pieLegendTextColor: text, pieTitleTextColor: text, gridColor: line,
      actorBkg: background, actorTextColor: text, actorBorder: accent, signalColor: line, signalTextColor: text,
    },
  })
  // Mermaid 需要浏览器测量文本。脱离消息容器，避免中间 DOM 影响滚动与选区。
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:-100000px;top:0;width:1200px;visibility:hidden;pointer-events:none'
  document.body.appendChild(host)
  try {
    const { svg } = await mermaid.render(`qnDiagram${++sequence}`, code, host)
    return standaloneDiagram(svg, background)
  } finally {
    host.remove()
  }
}

export function renderMermaid(code: string, palette: Palette, current: () => boolean) {
  if (!canRenderMermaid(code)) return Promise.resolve(null)
  // initialize 会修改全局主题，串行处理并跳过已被滚动卸载或替换的消息。
  const result = queue.then(() => current() ? draw(code, palette) : null)
  queue = result.then(() => {}, () => {})
  return result
}
