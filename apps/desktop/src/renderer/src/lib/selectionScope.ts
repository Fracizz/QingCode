// 从一个面板起选的文字只在这个面板内延伸。浏览器按 DOM 顺序扩展选区，
// 鼠标从右侧面板拖到标题栏或窗口外时，会把侧栏、对话和输入框的文字一起选中。

const SCOPE = 'data-qn-select-scope'
const DRAGGING = 'qn-selecting'

const isEditable = (element: Element): boolean =>
  element.closest('input, textarea, [contenteditable]:not([contenteditable="false"])') !== null

const hasOwnText = (element: Element): boolean =>
  [...element.childNodes].some((node) => node.nodeType === 3 && !!node.nodeValue?.trim())

/**
 * 弹窗整体算一处，其余取最外层的纵向滚动区：代码块和命令输出在对话里嵌套滚动，选区仍可延伸到整段对话。
 * 标题、工具栏等不滚动的位置只选指针下的那段文字；落在空白处返回 null。
 */
export function selectionScope(target: Element): Element | null {
  const dialog = target.closest('[role="dialog"], [role="alertdialog"]')
  if (dialog) return dialog
  let scope: Element | null = null
  const { body, defaultView } = target.ownerDocument
  for (let element: Element | null = target; element && element !== body; element = element.parentElement) {
    const overflow = defaultView?.getComputedStyle(element).overflowY
    if (overflow === 'auto' || overflow === 'scroll') scope = element
  }
  return scope ?? (hasOwnText(target) ? target : null)
}

/** 把越界的一端收回到范围内最近的边界；整个选区都在范围内时不改动。 */
export function clampSelection(selection: Selection, scope: Element): void {
  const { anchorNode, focusNode, anchorOffset, focusOffset } = selection
  if (!anchorNode || !focusNode || (scope.contains(anchorNode) && scope.contains(focusNode))) return
  const clamp = (node: Node, offset: number): [Node, number] => {
    if (scope.contains(node)) return [node, offset]
    const range = scope.ownerDocument.createRange()
    range.selectNodeContents(scope)
    return range.comparePoint(node, offset) < 0 ? [scope, 0] : [scope, scope.childNodes.length]
  }
  selection.setBaseAndExtent(...clamp(anchorNode, anchorOffset), ...clamp(focusNode, focusOffset))
}

export function confineTextSelection(document: Document): () => void {
  let pressed: Element | null = null
  let started = false
  let dragging = false
  let scope: Element | null = null
  let pointer = { x: 0, y: 0 }

  // 范围外的文字不可选，浏览器在那里不再更新选区。指针移出后取范围内离它最近的位置，滚动时同样跟随。
  const follow = () => {
    const selection = document.getSelection()
    if (!dragging || !scope?.isConnected || !selection?.rangeCount) return
    const { left, top, width, height } = scope.getBoundingClientRect()
    const minX = left + scope.clientLeft
    const minY = top + scope.clientTop
    // 行内文字没有 clientWidth，滚动区则用它避开滚动条。
    const maxX = minX + (scope.clientWidth || width)
    const maxY = minY + (scope.clientHeight || height)
    if (pointer.x >= minX && pointer.x < maxX && pointer.y >= minY && pointer.y < maxY) return
    // 面板边缘可能压着分隔条的热区，贴边被挡住时再往里取。
    for (const inset of [1, 8]) {
      const x = Math.min(Math.max(pointer.x, minX + inset), maxX - inset)
      const y = Math.min(Math.max(pointer.y, minY + inset), maxY - inset)
      if (!scope.contains(document.elementFromPoint(x, y))) continue
      const caret = document.caretPositionFromPoint(x, y)
      if (caret && scope.contains(caret.offsetNode)) selection.extend(caret.offsetNode, caret.offset)
      return
    }
  }
  const finish = () => {
    pressed = null
    started = false
    const panel = scope
    scope = null
    try {
      if (!dragging) return
      dragging = false
      document.removeEventListener('scroll', follow, true)
      const selection = document.getSelection()
      // 松手前面板可能已经卸载，跨 DOM 树比较会抛错，不能让全局禁选状态残留。
      if (panel?.isConnected && selection) clampSelection(selection, panel)
    } finally {
      panel?.removeAttribute(SCOPE)
      document.body.classList.remove(DRAGGING)
    }
  }
  const onPointerDown = (event: PointerEvent) => {
    finish()
    // 输入框和编辑器自身会限制选区。
    if (event.button !== 0 || event.pointerType !== 'mouse' || !(event.target instanceof Element) || isEditable(event.target)) return
    pressed = event.target
  }
  // 单击也会触发 selectstart，等指针移动后再限定范围。拖动列表项、分隔条等操作没有这个事件，不受影响。
  const onSelectStart = () => {
    if (!pressed || started) return
    // 流式消息可能在按下与首次移动之间换掉正文节点，先记住它所在的面板。
    scope = selectionScope(pressed)
    scope?.setAttribute(SCOPE, '')
    started = true
  }
  const onPointerMove = (event: PointerEvent) => {
    if (!pressed || !started) return
    if (scope && !scope.isConnected) return finish()
    pointer = { x: event.clientX, y: event.clientY }
    if (!dragging) {
      dragging = true
      document.body.classList.add(DRAGGING)
      document.addEventListener('scroll', follow, true)
      // 浏览器处理完首次移动才确定这是选字。提前扩展选区会让起点落在选中文字上，被当成拖放文字。
      requestAnimationFrame(follow)
      return
    }
    follow()
  }

  const window = document.defaultView
  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('selectstart', onSelectStart, true)
  document.addEventListener('pointermove', onPointerMove, true)
  // 捕获阶段先于划词工具条的 mouseup 读取选区。
  document.addEventListener('pointerup', finish, true)
  document.addEventListener('pointercancel', finish, true)
  window?.addEventListener('blur', finish)
  return () => {
    finish()
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('selectstart', onSelectStart, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('pointerup', finish, true)
    document.removeEventListener('pointercancel', finish, true)
    window?.removeEventListener('blur', finish)
  }
}
