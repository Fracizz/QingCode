/** 剪贴板属于 IO，单独收口；沙箱里 navigator.clipboard 可能不可用。 */
export async function copyText(text: string, from?: HTMLElement): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 继续尝试 execCommand 兜底。
  }
  if (typeof document === 'undefined') return false
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  // 模态框会限制焦点，临时文本框必须放到当前模态框内。
  const dialog = from?.closest('dialog[open], [role="dialog"]')
  const container = dialog ?? document.body
  container.appendChild(area)
  try {
    if (dialog) area.focus({ preventScroll: true })
    area.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
    if (dialog) from?.focus({ preventScroll: true })
  }
}
