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

    // 等宽字形只在原有空间内绘制。选区、组字范围和拆行的标签保留原生字形。
    const editing = focused && (
      (input.selectionStart < offset && input.selectionEnd > start) ||
      (composition !== null && composition.start < offset && composition.end > start)
    )
    const boxes = editing ? null : part.getClientRects()
    const width = boxes?.length === 1 ? boxes[0]?.width : 0
    const monoWidth = width ? Number.parseFloat(getComputedStyle(part, '::after').width) : 0
    if (width && monoWidth > 0) {
      // 保持字形比例，圆角底最多向原文字两侧各延伸 2px，避免盖住参数。
      const scale = Math.min(1, width / monoWidth)
      const padding = ((width + 4) / scale - monoWidth) / 2
      part.style.setProperty('--qn-inline-code-scale', String(scale))
      part.style.setProperty('--qn-inline-code-padding', `${padding}px`)
      part.setAttribute('data-fitted', '')
    } else {
      part.removeAttribute('data-fitted')
    }
  }
}
