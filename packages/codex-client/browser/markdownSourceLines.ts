type SourceNode = {
  type: string
  value?: string
  tagName?: string
  position?: { start: { line: number }; end: { line: number } }
  properties?: Record<string, unknown>
  children?: SourceNode[]
}

export const markdownSourceStart = 'data-qn-source-start'
export const markdownSourceEnd = 'data-qn-source-end'

export function addMarkdownSourceLines({ wrapText = false } = {}) {
  function mark(node: SourceNode): SourceNode {
    if (node.children) node.children = node.children.map(mark)
    if (!node.position) return node
    const properties = {
      [markdownSourceStart]: node.position.start.line,
      [markdownSourceEnd]: node.position.end.line,
    }
    if (node.type === 'element') node.properties = { ...node.properties, ...properties }
    // 桌面划词引用需要记录段落内的原始文本位置。空白不包裹，否则 HTML 表格的行间换行会变成表格里的 span。
    if (wrapText && node.type === 'text' && node.value?.trim()) return { type: 'element', tagName: 'span', properties, children: [node] }
    return node
  }
  return (root: SourceNode) => { mark(root) }
}

export function scrollToMarkdownLine(preview: HTMLElement | null, line: number): boolean {
  if (!preview) return false
  const blocks = preview.querySelectorAll<HTMLElement>(
    `:is(h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,table,tr,hr,div)[${markdownSourceStart}][${markdownSourceEnd}]`,
  )
  let match: HTMLElement | undefined
  let size = Infinity
  for (const block of blocks) {
    const start = Number(block.getAttribute(markdownSourceStart))
    const end = Number(block.getAttribute(markdownSourceEnd))
    // 列表和表格可能嵌套，优先定位范围最小的可见块。
    if (start <= line && line <= end && end - start <= size) {
      match = block
      size = end - start
    }
  }
  if (!match) return false
  match.scrollIntoView({ block: 'center' })
  return true
}
