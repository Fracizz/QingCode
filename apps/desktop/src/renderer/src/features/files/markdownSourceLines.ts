import { markdownSourceStart as startAttribute, markdownSourceEnd as endAttribute } from '@qn/codex-client/browser/markdownSourceLines'

function lineBreaks(value: string): number {
  return value.match(/\r\n|[\r\n]/g)?.length ?? 0
}

export function markdownSelectionLines(range: Range): { start: number; end: number } | null {
  let start = Infinity
  let end = 0
  const include = (node: Text) => {
    const from = node === range.startContainer ? range.startOffset : 0
    const to = node === range.endContainer ? range.endOffset : node.length
    const selected = node.data.slice(from, to)
    if (!selected.trim()) return
    const source = node.parentElement?.closest(`[${startAttribute}]`)
    if (!source) return
    const first = Number(source.getAttribute(startAttribute))
    const last = Number(source.getAttribute(endAttribute))
    // 换行与源码一致时细化到选中的行，代码围栏等转换后的内容沿用所属块的范围。
    if (source.tagName === 'SPAN' && lineBreaks(node.data) === last - first) {
      const firstOffset = to - selected.trimStart().length
      const lastOffset = from + selected.trimEnd().length
      start = Math.min(start, first + lineBreaks(node.data.slice(0, firstOffset)))
      end = Math.max(end, first + lineBreaks(node.data.slice(0, lastOffset)))
    } else {
      start = Math.min(start, first)
      end = Math.max(end, last)
    }
  }
  const root = range.commonAncestorContainer
  if (root.nodeType === Node.TEXT_NODE) {
    include(root as Text)
  } else {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
      if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT
      return node.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    })
    for (let node = walker.nextNode(); node; node = walker.nextNode()) include(node as Text)
  }
  return end ? { start, end } : null
}
