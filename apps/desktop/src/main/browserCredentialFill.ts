import { findBrowserLoginFields } from '../shared/browserLoginForm'

// 只填当前主页面中可明确识别的登录表单，提交由用户在网页上完成。
export function fillBrowserCredential(url: string, username: string, password: string, findFields = findBrowserLoginFields): boolean {
  if (location.href !== url) return false
  const fields = findFields()
  if (!fields || fields.password.value) return false
  const { account, password: field } = fields
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (!setValue) return false
  // 受控表单可能在账号更新时重绘密码框，且只在失焦时重新校验必填项。
  const fill = (input: HTMLInputElement, value: string) => {
    input.focus({ preventScroll: true })
    const current = location.href === url && findFields()
    if (!current || current.password !== field || current.account !== account || field.value) return false
    setValue.call(input, value)
    input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    // 从工具栏点选时，原生网页可能没有窗口焦点，Chromium 此时不会派发失焦事件。
    let blurred = false
    const markBlur = () => { blurred = true }
    input.addEventListener('blur', markBlur)
    input.blur()
    input.removeEventListener('blur', markBlur)
    if (!blurred) {
      input.dispatchEvent(new FocusEvent('blur', { composed: true }))
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }))
    }
    return input.value === value
  }
  if (account && username && !fill(account, username)) return false
  return fill(field, password)
}
