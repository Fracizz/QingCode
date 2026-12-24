export type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'danger' | 'details'
export type CalloutMarker = { kind: CalloutKind; title: string; open: boolean }

/** 各文档工具的类型名对应到同一组样式。caution 在 GitHub 上等同于 danger。 */
const KINDS: Record<string, CalloutKind> = {
  note: 'note', info: 'note', tip: 'tip', important: 'important', warning: 'warning',
  danger: 'danger', caution: 'danger', details: 'details',
}
const MARKER = /^( {0,3})(:{3,})[ \t]*([\w-]*)(.*)$/
const FENCE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?!.*`)|~{3,})/
const START = /^<!--qn-callout:([a-z]+):([01]):(.*)-->$/
const END = '<!--qn-callout-end-->'

export function calloutKind(name: string): CalloutKind | undefined {
  const key = name.toLowerCase()
  return Object.hasOwn(KINDS, key) ? KINDS[key] : undefined
}

/**
 * 把 VitePress 的 `::: warning 标题 … :::` 首尾行换成 HTML 注释，供 markdownCallouts 插件成组。
 * 注释能打断段落和列表，正文按普通 Markdown 解析；逐行替换，源码行号不变。
 */
export function markCallouts(content: string): string {
  if (!content.includes(':::')) return content
  const stack: { size: number; known: boolean }[] = []
  let fence = ''
  return content.split('\n').map((raw) => {
    const newline = raw.endsWith('\r') ? '\r' : ''
    const line = newline ? raw.slice(0, -1) : raw
    if (fence) {
      const text = line.trim()
      if (text.length >= fence.length && text === fence[0]!.repeat(text.length)) fence = ''
      return raw
    }
    fence = FENCE.exec(line)?.[1] ?? ''
    if (fence) return raw
    const [, indent = '', colons = '', name = '', rest = ''] = MARKER.exec(line) ?? []
    if (!colons) return raw
    if (!name) {
      if (rest.trim()) return raw
      // 优先匹配等长的开始标记，内层漏写结尾时仍能结束外层。
      let index = stack.findLastIndex((item) => item.size === colons.length)
      if (index < 0) index = stack.findLastIndex((item) => item.size < colons.length)
      if (index < 0) return raw
      const closed = stack.splice(index)
      return closed[0]!.known ? `${indent}${END.repeat(closed.filter((item) => item.known).length)}${newline}` : raw
    }
    if (rest && !/^\s/.test(rest)) return raw
    const kind = calloutKind(name)
    // 不支持的类型保留原文，但要记住它，避免它的结尾误关外层提示框。
    stack.push({ size: colons.length, known: !!kind })
    if (!kind) return raw
    const attributes = /\s*\{([^{}]*)\}\s*$/.exec(rest)
    const title = (attributes ? rest.slice(0, attributes.index) : rest).trim()
    const open = !!attributes && /(?:^|\s)open(?:\s|$)/.test(attributes[1]!)
    return `${indent}<!--qn-callout:${kind}:${open ? 1 : 0}:${title.replace(/[%>]/g, encodeURIComponent)}-->${newline}`
  }).join('\n')
}

export function parseCalloutStart(html: string): CalloutMarker | null {
  const match = START.exec(html.trim())
  const kind = match && calloutKind(match[1]!)
  if (!kind) return null
  try {
    return { kind, title: decodeURIComponent(match[3]!), open: match[2] === '1' }
  } catch {
    return null
  }
}

/** 一行可能同时结束多层，返回结束的层数。 */
export function calloutEndCount(html: string): number {
  const text = html.trim()
  const count = text.length / END.length
  return Number.isInteger(count) && text === END.repeat(count) ? count : 0
}
