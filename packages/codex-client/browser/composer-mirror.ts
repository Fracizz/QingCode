export function syncComposerMirror(input: HTMLTextAreaElement, mirror: HTMLDivElement | null): void {
  if (!mirror) return
  mirror.style.insetInlineEnd = `${input.offsetWidth - input.clientWidth}px`
  mirror.scrollTop = input.scrollTop

  const focused = input.ownerDocument.activeElement === input
  let offset = 0
  for (const part of mirror.querySelectorAll<HTMLElement>(':scope > span')) {
    const start = offset
    offset += part.textContent?.length ?? 0
    if (part.dataset.skill === undefined) continue

    // 镜像按原生输入框的字宽占位。等宽字形只在原有空间内绘制，选中或拆行时使用原生字形。
    const editing = focused && input.selectionStart < offset && input.selectionEnd > start
    const boxes = editing ? null : part.getClientRects()
    const width = boxes?.length === 1 ? boxes[0]?.width : 0
    const monoWidth = width ? Number.parseFloat(getComputedStyle(part, '::after').width) : 0
    if (width && monoWidth > 0) {
      part.style.setProperty('--qn-skill-scale', String(width / monoWidth))
      part.setAttribute('data-fitted', '')
    } else {
      part.removeAttribute('data-fitted')
    }
  }
}
