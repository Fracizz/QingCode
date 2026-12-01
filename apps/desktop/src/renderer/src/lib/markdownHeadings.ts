type MarkdownNode = {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: MarkdownNode[]
}

function headingText(node: MarkdownNode): string {
  if (node.type === 'text') return node.value ?? ''
  if (node.tagName === 'img' && typeof node.properties?.alt === 'string') return node.properties.alt
  return (node.children ?? []).map(headingText).join('')
}

export function addHeadingIds() {
  return (root: MarkdownNode) => {
    const headings: MarkdownNode[] = []
    const used = new Set<string>()
    function collect(node: MarkdownNode): void {
      if (typeof node.properties?.id === 'string') used.add(node.properties.id)
      if (node.tagName && /^h[1-6]$/.test(node.tagName) && node.properties?.id === undefined) headings.push(node)
      node.children?.forEach(collect)
    }
    collect(root)
    const suffixes = new Map<string, number>()
    for (const heading of headings) {
      const base = headingText(heading).trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, '').replaceAll(' ', '-') || 'section'
      let id = base
      let suffix = suffixes.get(base) ?? 0
      while (used.has(id)) id = `${base}-${++suffix}`
      used.add(id)
      suffixes.set(base, suffix)
      heading.properties = { ...heading.properties, id, tabIndex: -1 }
    }
  }
}
