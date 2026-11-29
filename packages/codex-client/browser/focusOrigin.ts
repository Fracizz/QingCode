export function trackPointerFocus(document: Document): void {
  const root = document.documentElement
  // 文本框被点按时也会匹配 :focus-visible，用 Tab 恢复键盘导航提示。
  document.addEventListener('pointerdown', () => root.setAttribute('data-qn-pointer-focus', ''), { capture: true, passive: true })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Tab') root.removeAttribute('data-qn-pointer-focus')
  }, true)
}
