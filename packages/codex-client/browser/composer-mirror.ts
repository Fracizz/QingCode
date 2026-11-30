export type ComposerComposition = { start: number; end: number }

export function syncComposerMirror(
  input: HTMLTextAreaElement,
  mirror: HTMLDivElement | null,
  composition: ComposerComposition | null,
): void {
  if (!mirror) return
  mirror.style.insetInlineEnd = `${input.offsetWidth - input.clientWidth}px`
  mirror.scrollTop = input.scrollTop

  const focused = input.ownerDocument.activeElement === input
  let offset = 0
  for (const part of mirror.querySelectorAll<HTMLElement>(':scope > span')) {
    const start = offset
    offset += part.textContent?.length ?? 0
    if (part.dataset.inlineCode === undefined) continue

    // 标签只在原有空间内绘制。选区、组字范围和拆行的标签保留原生字形。
    const editing = focused && (
      (input.selectionStart < offset && input.selectionEnd > start) ||
      (composition !== null && composition.start < offset && composition.end > start)
    )
    const boxes = editing ? null : part.getClientRects()
    const box = boxes?.length === 1 ? boxes[0] : undefined
    const style = box && getComputedStyle(part, '::after')
    // 原生光标可能贴在文字框边缘，默认两侧各留 1px。
    const inset = Number.parseFloat(style?.getPropertyValue('--qn-inline-code-inset') ?? '') || 1
    const width = (box?.width ?? 0) - inset * 2
    const textWidth = Number.parseFloat(style?.width ?? '')
    if (width > 0 && textWidth > 0) {
      // 把标签内边距也算入缩放，避免较窄的草稿字体让文字贴近圆角底边缘。
      const fitPadding = Number.parseFloat(style?.getPropertyValue('--qn-inline-code-fit-padding') ?? '') || 2
      const scale = Math.min(1, width / (textWidth + fitPadding * 2))
      const padding = (width / scale - textWidth) / 2
      part.style.setProperty('--qn-inline-code-scale', String(scale))
      part.style.setProperty('--qn-inline-code-padding', `${padding}px`)
      part.setAttribute('data-fitted', '')
    } else {
      part.removeAttribute('data-fitted')
    }
  }
}
