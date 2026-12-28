import { Component, type ReactNode, type RefObject } from 'react'
import type { SelectionSnapshot } from '../lib/selection'

type Props = {
  rootRef: RefObject<HTMLElement | null>
  snapshot?: SelectionSnapshot
  commenting: boolean
  children: ReactNode
}

function remember({ rootRef, snapshot, commenting }: Props) {
  const root = rootRef.current
  const selection = root?.ownerDocument.getSelection()
  if (!root || !selection) return
  const range = commenting ? snapshot?.range : selection.rangeCount ? selection.getRangeAt(0) : null
  // 鼠标按下、尚未移动时只有起点。普通单击松手后不再恢复光标。
  if (!range || (range.collapsed && !root.hasAttribute('data-qn-select-scope'))) return
  const node = range.commonAncestorContainer
  const reply = (node instanceof Element ? node : node.parentElement)?.closest('.qn-markdown')
  if (!reply || !root.contains(reply)) return
  const prefix = range.cloneRange()
  prefix.selectNodeContents(reply)
  prefix.setEnd(range.startContainer, range.startOffset)
  const backwards = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset
  const before = prefix.toString()
  return { reply, range, start: before.length, text: range.toString(), backwards, caretPrefix: range.collapsed ? before : null }
}

function findRange(reply: Element, start: number, text: string): Range | null {
  const document = reply.ownerDocument
  const walker = document.createTreeWalker(reply, NodeFilter.SHOW_TEXT)
  const end = start + text.length
  const range = document.createRange()
  let offset = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node.nodeValue?.length ?? 0)
    if (offset <= start && start < next) range.setStart(node, start - offset)
    if (end <= next) {
      range.setEnd(node, end - offset)
      if (!text) range.collapse(false)
      return range.toString() === text ? range : null
    }
    offset = next
  }
  return null
}

// 流式追加会重写文本节点，收尾格式化还会替换整段 DOM。提交前记录同一条回复内的字符位置，
// 提交后只在原位置文字仍相同时恢复。批注框有焦点时只修复高亮范围，不抢走输入焦点。
export class PreserveReplySelection extends Component<Props> {
  override getSnapshotBeforeUpdate(previous: Props) {
    if (previous.children !== this.props.children) return remember(this.props) ?? null
    return null
  }

  override componentDidUpdate(_previous: Props, _state: unknown, saved: ReturnType<typeof remember> | null) {
    if (!saved) return
    const { reply, range, start, text, backwards } = saved
    if (!reply.isConnected) return
    if (saved.caretPrefix !== null) {
      if (!reply.textContent.startsWith(saved.caretPrefix)) return
    } else if (!text || range.toString() === text) return
    const restored = findRange(reply, start, text)
    if (!restored) return
    const from = [restored.startContainer, restored.startOffset] as const
    const to = [restored.endContainer, restored.endOffset] as const
    if (!this.props.commenting) {
      const selection = reply.ownerDocument.getSelection()
      if (backwards) selection?.setBaseAndExtent(...to, ...from)
      else selection?.setBaseAndExtent(...from, ...to)
    }
    // 工具条与 CSS 高亮共用已克隆的 Range，需同步更新它的端点。
    const snapshot = this.props.snapshot
    if (snapshot?.rangeText === text) {
      snapshot.range.setStart(...from)
      snapshot.range.setEnd(...to)
    }
  }

  override render() {
    return this.props.children
  }
}
