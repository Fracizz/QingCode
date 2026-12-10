export function findBrowserLoginFields(form?: HTMLFormElement) {
  const visible = (input: HTMLInputElement) => !input.matches(':disabled,[readonly]') &&
    input.getClientRects().length > 0 && getComputedStyle(input).visibility === 'visible'
  const passwords = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'))
    .filter((input) => (!form || input.form === form) && visible(input))
  if (passwords.length !== 1) return null
  const password = passwords[0]!
  if (password.autocomplete.split(/\s+/).includes('new-password')) return null
  form = password.form ?? undefined
  if (!form || URL.parse(form.action)?.origin !== location.origin) return null
  const fields = Array.from(form.elements).filter((element): element is HTMLInputElement =>
    element instanceof HTMLInputElement && (element.type === 'text' || element.type === 'email') && visible(element))
  const named = fields.filter((input) => input.autocomplete.split(/\s+/).includes('username'))
  if (named.length > 1 || (!named.length && fields.length > 1)) return null
  return { account: named[0] ?? fields[0], password }
}
