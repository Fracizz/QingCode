import { findBrowserLoginFields } from '../shared/browserLoginForm'

// 只填当前主页面中可明确识别的登录表单，提交由用户在网页上完成。
export function fillBrowserCredential(url: string, username: string, password: string, findFields = findBrowserLoginFields): boolean {
  if (location.href !== url) return false
  const fields = findFields()
  if (!fields || fields.password.value) return false
  const { account, password: field } = fields
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (!setValue) return false
  const fillAccount = account && username ? account : undefined
  if (fillAccount) setValue.call(fillAccount, username)
  setValue.call(field, password)
  for (const input of fillAccount ? [fillAccount, field] : [field]) {
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }
  return true
}
