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

it('逐项填充受控表单，失焦时校验最新值，账号事件替换表单后停止', () => {
  document.body.innerHTML = '<form><input autocomplete="username"><input type="password"></form>'
  const [account, password] = Array.from(document.querySelectorAll('input'))
  const rect = vi.spyOn(HTMLInputElement.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  const validated: string[] = []
  try {
    for (const input of [account!, password!]) {
      let model = ''
      input.addEventListener('input', () => { model = input.value })
      input.addEventListener('blur', () => { validated.push(model) })
    }
    // 模拟账号管理弹窗持有窗口焦点。
    password!.focus = () => {}
    account!.addEventListener('input', () => { password!.value = '' })
    expect(fillBrowserCredential(location.href, 'alice', 'fixture')).toBe(true)
    expect(validated).toEqual(['alice', 'fixture'])
    password!.value = ''
    account!.addEventListener('blur', () => { password!.type = 'text' })
    expect(fillBrowserCredential(location.href, 'bob', 'fixture')).toBe(false)
    expect(password!.value).toBe('')
  } finally {
    rect.mockRestore()
    document.body.replaceChildren()
  }
})
