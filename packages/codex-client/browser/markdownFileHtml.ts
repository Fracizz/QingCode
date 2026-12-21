type MarkdownNode = {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: MarkdownNode[]
  position?: { start: { line: number }; end: { line: number } }
}

const tags = new Set((
  'a b blockquote br caption code dd del details div dl dt em figure figcaption h1 h2 h3 h4 h5 h6 hr i img ' +
  'kbd li mark ol p pre s small span strong sub summary sup table tbody td tfoot th thead tr u ul'
).split(' '))
const voidTags = new Set(['br', 'hr', 'img'])

function propertiesFor(element: Element): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const align = element.getAttribute('align')?.toLowerCase()
  if (align && /^(left|center|right)$/.test(align)) properties.align = align
  // 地址仍交给 react-markdown 的 urlTransform 和应用内的链接、图片组件。
  if (element.localName === 'a') properties.href = element.getAttribute('href')?.trim()
  if (element.localName === 'img') {
    properties.src = element.getAttribute('src')?.trim()
    properties.alt = element.getAttribute('alt') ?? ''
    const width = Number(element.getAttribute('width'))
    if (Number.isInteger(width) && width > 0 && width <= 4096) properties.width = width
  }
  if (element.localName === 'details' && element.hasAttribute('open')) properties.open = true
  if (element.localName === 'td' || element.localName === 'th') {
    for (const [name, property] of [['colspan', 'colSpan'], ['rowspan', 'rowSpan']] as const) {
      const span = Number(element.getAttribute(name))
      if (Number.isInteger(span) && span > 1 && span <= 100) properties[property] = span
    }
  }
  return properties
}

// template 的内容不会挂载到文档。仅重建允许的节点，不复制原 DOM、样式、事件或其他属性。
function readChildren(parent: ParentNode, position: MarkdownNode['position'], depth = 0): MarkdownNode[] {
  if (depth >= 48) return []
  const result: MarkdownNode[] = []
  for (const child of parent.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      result.push({ type: 'text', value: child.textContent ?? '', position })
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const element = child as Element
      const tagName = element.localName
      if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !tags.has(tagName)) continue
      result.push({ type: 'element', tagName, properties: propertiesFor(element), position,
        children: readChildren(element, position, depth + 1) })
    }
  }
  return result
}

/** 只转换文件预览的 raw 节点，代码示例和普通 Markdown 仍由原解析器处理。 */
export function markdownFileHtml() {
  const template = document.createElement('template')
  function visit(parent: MarkdownNode): void {
    if (!parent.children) return
    parent.children.forEach(visit)
    if (!parent.children.some((child) => child.type === 'raw')) return
    // 行内标签的开闭标记是独立的 raw 节点，中间可能夹着 Markdown 链接或强调。
    const result: MarkdownNode[] = []
    const stack: MarkdownNode[] = []
    for (const child of parent.children) {
      const output = stack.at(-1)?.children ?? result
      if (child.type !== 'raw') {
        output.push(child)
        continue
      }
      const raw = child.value ?? ''
      const end = /^<\/([a-z0-9]+)\s*>$/i.exec(raw)
      if (end) {
        if (end[1]?.toLowerCase() === stack.at(-1)?.tagName) stack.pop()
        continue
      }
      template.innerHTML = raw
      const nodes = readChildren(template.content, child.position)
      for (const node of nodes) output.push(node)
      const first = nodes[0]
      if (nodes.length === 1 && first?.tagName && !voidTags.has(first.tagName) && !first.children?.length &&
        !raw.includes('</') && !raw.endsWith('/>') && stack.length < 48) stack.push(first)
    }
    parent.children = result
  }
  return visit
}
