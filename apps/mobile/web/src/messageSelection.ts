const words = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null
const characters = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null

export function wordAt(text: string, index: number) {
  const word = words?.segment(text).containing(index)
  const start = word?.index ?? index
  return { start, end: start + (word?.segment.length ?? 1) }
}

export function adjacentOffset(text: string, offset: number, left: boolean) {
  const length = characters?.segment(text).containing(left ? offset - 1 : offset)?.segment.length ?? 1
  return offset + (left ? -length : length)
}

interface Run {
  node: Text
  start: number
  end: number
  rects: DOMRect[]
}

export interface MessageSelection {
  text: string
  runs: Run[]
  start: number
  end: number
}

function boxes(node: Text, from = 0, to = node.length) {
  const range = document.createRange()
  range.setStart(node, from)
  range.setEnd(node, to)
  return Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0)
}

function distance(rect: DOMRect, x: number, y: number) {
  return Math.hypot(Math.max(rect.left - x, 0, x - rect.right), Math.max(rect.top - y, 0, y - rect.bottom))
}

// 操作条是模态弹窗，浏览器命中测试只会返回遮罩。用原文的行矩形二分定位，不修改 Markdown DOM 或系统选区。
function hitTest(runs: Run[], x: number, y: number) {
  let nearest: Run | undefined
  let best = Infinity
  for (const run of runs) {
    for (const rect of run.rects) {
      const d = distance(rect, x, y)
      if (d < best) {
        best = d
        nearest = run
      }
    }
  }
  if (!nearest || !nearest.node.isConnected) return
  const { node, start } = nearest
  let lo = 0
  let hi = node.length
  const gap = (from: number, to: number) => boxes(node, from, to).reduce((d, rect) => Math.min(d, distance(rect, x, y)), Infinity)
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (gap(lo, mid) <= gap(mid, hi)) hi = mid
    else lo = mid
  }
  const char = characters?.segment(node.data).containing(lo)
  const first = char?.index ?? lo
  const last = first + (char?.segment.length ?? 1)
  const rect = boxes(node, first, last)[0]
  if (!rect) return
  return { run: nearest, index: first, offset: start + (x < rect.left + rect.width / 2 ? first : last), distance: best }
}

/** 仅长按时记录可见文字的位置。行内强调和代码保持连续，分段时保留换行。 */
export function selectionAt(body: HTMLElement, x: number, y: number): MessageSelection | undefined {
  if (!Range.prototype.getClientRects) return
  const runs: Run[] = []
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  let text = ''
  let block: Element | null = null
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement
    if (!parent || parent.closest('button, dialog, [hidden], [aria-hidden="true"], .qn-sent-label, .qn-code-block-head')) continue
    const rects = boxes(node).filter(rect => rect.bottom > 0 && rect.top < window.innerHeight)
    if (!rects.length) continue
    const current = parent.closest('p, pre, li, td, th, h1, h2, h3, h4, h5, h6, .qn-sent-text, .qn-sent-response, blockquote')
    if (runs.length && (current !== block || node.previousSibling instanceof HTMLBRElement) && !text.endsWith('\n')) text += '\n'
    block = current
    runs.push({ node, rects, start: text.length, end: text.length + node.length })
    text += node.data
  }
  const hit = hitTest(runs, x, y)
  if (!hit || hit.distance > 12) return
  // 长按落在两个词之间的空格时，也要给出可拖动的起止位置。
  const value = hit.run.node.data
  let index = hit.index
  if (!value[index]?.trim()) {
    const next = value.slice(index).search(/\S/)
    const previous = value.slice(0, index).trimEnd().length - 1
    index = next >= 0 && (previous < 0 || next <= index - previous) ? index + next : previous
    if (index < 0) return
  }
  const word = wordAt(value, index)
  const start = hit.run.start + word.start
  const end = hit.run.start + word.end
  if (!text.slice(start, end).trim()) return
  return { text, runs, start, end }
}

export function selectionRects({ runs, start, end }: MessageSelection) {
  return runs.flatMap(run => run.start >= end || run.end <= start || !run.node.isConnected ? [] :
    boxes(run.node, Math.max(0, start - run.start), Math.min(end - run.start, run.node.length)))
}

export function dragOffset(selection: MessageSelection, x: number, y: number) {
  return hitTest(selection.runs, x, y)?.offset
}
