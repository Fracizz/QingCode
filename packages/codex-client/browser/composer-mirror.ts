export type ComposerComposition = { start: number; end: number }

export function syncComposerMirror(
  input: HTMLTextAreaElement,
  mirror: HTMLDivElement | null,
  composition: ComposerComposition | null,
): void {
  if (!mirror || input.parentElement?.hasAttribute('data-atomic-composer')) return
  mirror.style.insetInlineEnd = `${input.offsetWidth - input.clientWidth}px`
  mirror.scrollTop = input.scrollTop

  const focused = input.ownerDocument.activeElement === input
  let offset = 0
  for (const part of mirror.querySelectorAll<HTMLElement>(':scope > span')) {
    const start = offset
    offset += part.textContent?.length ?? 0
    if (part.dataset.inlineCode === undefined) continue

    const label = part.querySelector<HTMLElement>('[data-label]')
    if (label) {
      const rects = part.getClientRects()
      const first = rects[0]
      const singleLine = rects.length === 1
      const text = part.firstChild
      const wrappedAttachment = rects.length > 1 && label.firstElementChild && text?.nodeType === 3
      const token = part.dataset.inlineCode
      const attachment = part.classList.contains('qn-composer-attachment-reference')
      let visibleText = attachment ? token.slice(1, -1) : token
      if (wrappedAttachment && text) {
        // 找到原生输入框首行的断点，让图标与首行文字共用原有宽度。
        const range = part.ownerDocument.createRange()
        range.setStart(text, 0)
        let low = 0
        let high = text.textContent?.length ?? 0
        while (low < high) {
          const mid = Math.ceil((low + high) / 2)
          range.setEnd(text, mid)
          if (range.getClientRects().length <= 1) low = mid
          else high = mid - 1
        }
        visibleText = visibleText.slice(0, attachment ? Math.max(0, low - 1) : low)
      }
      label.dataset.label = visibleText
      const labelWidth = label.offsetWidth
      part.toggleAttribute('data-fitted', singleLine && labelWidth > 0)
      part.toggleAttribute('data-first-line', Boolean(wrappedAttachment && labelWidth))
      if (first && labelWidth) {
        part.style.setProperty('--qn-token-width', `${first.width}px`)
        part.style.setProperty('--qn-token-scale', String(Math.min(1, first.width / labelWidth)))
      }
    }

    // 标签只在原有空间内绘制。组字范围由输入框绘制。
    const editing = focused && (
      (input.selectionStart < offset && input.selectionEnd > start) ||
      (composition !== null && composition.start < offset && composition.end > start)
    )
    part.toggleAttribute('data-native-edit', editing)
  }
}
