// 原生 textarea 负责编辑和撤销，只把图片占位符内部的选区端点移到边界。
export function bindImageSelection(input: HTMLTextAreaElement, pattern: RegExp) {
  const matches = () => input.value.matchAll(new RegExp(pattern, 'g'))
  const normalize = () => {
    let start = input.selectionStart
    let end = input.selectionEnd
    for (const match of matches()) {
      const left = match.index
      const right = left + match[0].length
      if (start === end && start > left && start < right) {
        start = end = start - left < right - start ? left : right
        break
      }
      if (start > left && start < right) start = left
      if (end > left && end < right) end = right
    }
    if (start !== input.selectionStart || end !== input.selectionEnd) {
      input.setSelectionRange(start, end, input.selectionDirection)
    }
  }

  const keydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const { selectionStart: start, selectionEnd: end, selectionDirection } = input
    if (!event.shiftKey && start !== end) return
    const backward = selectionDirection === 'backward'
    const focus = backward ? start : end
    const leftward = event.key === 'ArrowLeft'
    for (const match of matches()) {
      const left = match.index
      const right = left + match[0].length
      if (leftward ? focus <= left || focus > right : focus < left || focus >= right) continue
      const next = leftward ? left : right
      const anchor = event.shiftKey ? (backward ? end : start) : next
      event.preventDefault()
      input.setSelectionRange(Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward')
      return
    }
  }

  const beforeInput = (event: InputEvent) => {
    normalize()
    if (input.selectionStart !== input.selectionEnd) return
    const caret = input.selectionStart
    for (const match of matches()) {
      const end = match.index + match[0].length
      if ((event.inputType === 'deleteContentBackward' && end === caret) ||
          (event.inputType === 'deleteContentForward' && match.index === caret)) {
        input.setSelectionRange(match.index, end)
        return
      }
    }
  }

  input.addEventListener('keydown', keydown)
  input.addEventListener('selectionchange', normalize)
  input.addEventListener('focus', normalize)
  input.addEventListener('compositionstart', normalize)
  input.addEventListener('beforeinput', beforeInput)
  normalize()
  return () => {
    input.removeEventListener('keydown', keydown)
    input.removeEventListener('selectionchange', normalize)
    input.removeEventListener('focus', normalize)
    input.removeEventListener('compositionstart', normalize)
    input.removeEventListener('beforeinput', beforeInput)
  }
}
