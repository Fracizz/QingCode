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

    // 标签只在原有空间内绘制。组字范围由输入框绘制。
    const editing = focused && (
      (input.selectionStart < offset && input.selectionEnd > start) ||
      (composition !== null && composition.start < offset && composition.end > start)
    )
    part.toggleAttribute('data-native-edit', editing)
  }
}
