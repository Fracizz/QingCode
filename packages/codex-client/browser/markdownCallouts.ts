import { t } from '../../protocol/src/i18n'
import { calloutEndCount, calloutKind, parseCalloutStart, type CalloutKind, type CalloutMarker } from '../src/markdownCallouts'

type MarkdownNode = {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: MarkdownNode[]
  position?: { start: { line: number }; end: { line: number } }
}

const ALERT = /^\s*\[!(note|tip|important|warning|caution)\][ \t]*([^\r\n]*)(?:\r?\n|$)/i

function defaultTitle(kind: CalloutKind): string {
  switch (kind) {
    case 'note': return t('说明')
    case 'tip': return t('提示')
    case 'important': return t('重要')
    case 'warning': return t('警告')
    case 'danger': return t('危险')
    case 'details': return t('详情')
  }
}

function callout({ kind, title, open }: CalloutMarker, position: MarkdownNode['position']): MarkdownNode {
  const details = kind === 'details'
  const start = position && { start: position.start, end: position.start }
  return {
    type: 'element', tagName: details ? 'details' : 'div', position: position && { ...position },
    properties: { className: ['qn-callout'], dataKind: kind, ...(open ? { open: true } : {}) },
    children: [{
      type: 'element', tagName: details ? 'summary' : 'p', position: start, properties: { className: ['qn-callout-title'] },
      children: [{ type: 'text', value: title || defaultTitle(kind), position: start }],
    }],
  }
}

/** GitHub 的 `> [!WARNING]`：标记写在引用首段的第一行。 */
function alertFrom(quote: MarkdownNode): MarkdownNode | null {
  const index = quote.children?.findIndex((child) => child.type === 'element') ?? -1
  const paragraph = quote.children?.[index]
  const first = paragraph?.children?.[0]
  if (paragraph?.tagName !== 'p' || first?.type !== 'text') return null
  const match = ALERT.exec(first.value ?? '')
  const kind = match && calloutKind(match[1]!)
  if (!kind) return null
  const body = paragraph.children!.slice(1)
  const text = first.value!.slice(match[0].length)
  // 标记行末尾有两个空格时会多出一个换行标签。
  if (!text && body[0]?.tagName === 'br') body.shift()
  if (text) body.unshift({ ...first, value: text })
  const result = callout({ kind, title: match[2]!.trim(), open: false }, quote.position)
  if (body.length) result.children!.push({ ...paragraph, children: body })
  result.children!.push(...quote.children!.slice(index + 1))
  return result
}

/** 把 markCallouts 留下的标记和 GitHub 提示引用转成提示框。须在 markdownFileHtml 之前运行。 */
export function markdownCallouts() {
  function visit(parent: MarkdownNode): void {
    if (!parent.children) return
    const result: MarkdownNode[] = []
    const stack: MarkdownNode[] = []
    const add = (node: MarkdownNode) => { (stack.at(-1)?.children ?? result).push(node) }
    for (const child of parent.children) {
      visit(child)
      for (const open of stack) {
        if (open.position && child.position) open.position.end = child.position.end
      }
      const html = child.type === 'raw' ? child.value ?? '' : ''
      const marker = html && parseCalloutStart(html)
      if (marker) {
        const node = callout(marker, child.position)
        add(node)
        stack.push(node)
        continue
      }
      const ends = html ? calloutEndCount(html) : 0
      if (ends) {
        stack.splice(Math.max(0, stack.length - ends))
        continue
      }
      add((child.tagName === 'blockquote' && alertFrom(child)) || child)
    }
    parent.children = result
  }
  return visit
}
