// @vitest-environment jsdom
import { ipcRenderer } from 'electron'
import { expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ ipcRenderer: { send: vi.fn() } }))

it('从可信的脚本登录按钮和回车识别凭据，并保留原生提交与同源限制', async () => {
  Object.defineProperty(process, 'isMainFrame', { configurable: true, value: true })
  const userActivation = { isActive: true }
  vi.stubGlobal('navigator', { userActivation })
  const listeners = vi.spyOn(window, 'addEventListener')
  const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList)
  const send = vi.mocked(ipcRenderer.send)
  document.body.innerHTML = `<form>
    <input id="account" autocomplete="username" value="test-account">
    <input id="password" type="password" autocomplete="current-password" value="test-password">
    <button type="button" id="toggle">显示密码</button>
    <button type="button" id="login"><span>登 录</span></button>
  </form>`
  const form = document.querySelector('form')!
  const password = form.querySelector<HTMLInputElement>('#password')!
  const account = form.querySelector<HTMLInputElement>('#account')!
  const login = form.querySelector<HTMLButtonElement>('#login')!
  const dispatch = (type: string, target: Element, options: object = {}) => {
    const handlers = listeners.mock.calls.filter(([event]) => event === type)
    expect(handlers.length).toBeGreaterThan(0)
    for (const [, listener] of handlers) {
      if (typeof listener === 'function') listener.call(window, { isTrusted: true, target, ...options } as unknown as Event)
    }
  }
  const clickLogin = () => dispatch('click', login.firstElementChild!)
  const expectOffer = () => {
    expect(send).toHaveBeenCalledExactlyOnceWith('browser-preview:login-submitted', {
      origin: location.origin, username: 'test-account', password: 'test-password',
    })
    send.mockClear()
  }

  try {
    await import('./browserLogin')
    password.value = ''
    dispatch('focusin', account, { isTrusted: false })
    form.action = 'https://other.test/login'
    dispatch('focusin', account)
    form.removeAttribute('action')
    expect(send).not.toHaveBeenCalled()
    dispatch('focusin', account)
    expect(send).toHaveBeenCalledExactlyOnceWith('browser-preview:login-suggestions', true)
    send.mockClear()
    password.value = 'test-password'
    dispatch('input', password, { isTrusted: false })
    expect(send).toHaveBeenCalledExactlyOnceWith('browser-preview:login-suggestions', false)
    send.mockClear()
    dispatch('focusin', password)
    clickLogin()
    expect(send).not.toHaveBeenCalled()

    dispatch('input', password)
    dispatch('click', login, { isTrusted: false })
    dispatch('click', form.querySelector('#toggle')!)
    dispatch('keydown', password, { key: 'Enter', isComposing: true })
    userActivation.isActive = false
    clickLogin()
    userActivation.isActive = true
    form.action = 'https://other.test/login'
    clickLogin()
    dispatch('keydown', password, { key: 'Enter' })
    form.removeAttribute('action')
    password.autocomplete = 'new-password'
    clickLogin()
    dispatch('keydown', password, { key: 'Enter' })
    expect(send).not.toHaveBeenCalled()

    password.autocomplete = 'current-password'
    clickLogin()
    expectOffer()
    dispatch('keydown', account, { key: 'Enter' })
    expectOffer()
    dispatch('keydown', password, { key: 'Enter' })
    expectOffer()

    login.type = 'submit'
    password.removeAttribute('autocomplete')
    dispatch('submit', form, { submitter: login })
    expectOffer()
  } finally {
    for (const [type, listener, options] of listeners.mock.calls) window.removeEventListener(type, listener, options)
    listeners.mockRestore()
    rects.mockRestore()
    document.body.replaceChildren()
    Reflect.deleteProperty(process, 'isMainFrame')
    vi.unstubAllGlobals()
  }
})
