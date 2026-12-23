const navigationKeys = new Set([
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Enter', ' ',
])

export function trackPointerFocus(document: Document): void {
  const root = document.documentElement
  // 浏览器可能把键盘焦点提示保留在点按的控件上，按实际输入方式决定是否显示。
  document.addEventListener('pointerdown', () => root.setAttribute('data-qn-pointer-focus', ''), { capture: true, passive: true })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      root.removeAttribute('data-qn-pointer-focus')
      return
    }
    if (!navigationKeys.has(event.key) || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
    // 点按文本输入后，移动光标或输入文字仍沿用编辑态。
    const target = event.target
    if (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea'))) return
    // 点按阅读区后用按键滚动，焦点没有移动，不显示整块区域的焦点框。Tab 进入时仍会显示。
    if (target instanceof HTMLElement && target.matches('[role="region"]')) return
    root.removeAttribute('data-qn-pointer-focus')
  }, true)
}
