// 只填当前主页面中可明确识别的登录表单，提交由用户在网页上完成。
export function fillBrowserCredential(url: string, username: string, password: string): boolean {
  if (location.href !== url) return false
  const visible = (input: HTMLInputElement) => !input.matches(':disabled,[readonly]') &&
    input.getClientRects().length > 0 && getComputedStyle(input).visibility === 'visible'
  const passwords = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]')).filter(visible)
  if (passwords.length !== 1) return false
  const field = passwords[0]!
  if (field.value || field.autocomplete.split(/\s+/).includes('new-password')) return false
  const form = field.form
  if (!form || new URL(form.action).origin !== location.origin) return false
  const fields = Array.from(form.elements).filter((element): element is HTMLInputElement =>
    element instanceof HTMLInputElement && (element.type === 'text' || element.type === 'email') && visible(element))
  const named = fields.filter((input) => input.autocomplete.split(/\s+/).includes('username'))
  if (named.length > 1 || (!named.length && fields.length > 1)) return false
  const account = named[0] ?? fields[0]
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
