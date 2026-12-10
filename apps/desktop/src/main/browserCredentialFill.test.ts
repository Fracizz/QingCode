// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { fillBrowserCredential } from './browserCredentialFill'

it('填充当前同源登录表单，拒绝其他页面、跨站提交及密码修改表单', () => {
  document.body.innerHTML = '<form><input autocomplete="username"><input type="password" autocomplete="current-password"></form>'
  const [account, password] = Array.from(document.querySelectorAll<HTMLInputElement>('input'))
  const form = document.querySelector('form')!
  const submit = vi.fn()
  form.addEventListener('submit', submit)
  const rect = vi.spyOn(HTMLInputElement.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  try {
    expect(fillBrowserCredential(`${location.origin}/other`, 'test-account', 'fixture-password')).toBe(false)
    form.action = 'https://other.test/login'
    expect(fillBrowserCredential(location.href, 'test-account', 'fixture-password')).toBe(false)
    form.removeAttribute('action')
    password!.autocomplete = 'new-password'
    expect(fillBrowserCredential(location.href, 'test-account', 'fixture-password')).toBe(false)
    password!.autocomplete = 'current-password'
    expect(fillBrowserCredential(location.href, 'test-account', 'fixture-password')).toBe(true)
    expect(account!.value).toBe('test-account')
    expect(password!.value).toBe('fixture-password')
    expect(submit).not.toHaveBeenCalled()
    password!.value = ''
    expect(fillBrowserCredential(location.href, '', 'fixture-password-only')).toBe(true)
    expect(account!.value).toBe('test-account')
    expect(password!.value).toBe('fixture-password-only')
  } finally {
    rect.mockRestore()
    document.body.replaceChildren()
  }
})
