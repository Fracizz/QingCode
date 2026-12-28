import { ipcRenderer } from 'electron'
import { findBrowserLoginFields } from '../shared/browserLoginForm'
import { browserPreviewZoomShortcut, type BrowserPreviewZoomAction } from '../shared/browserPreview'

if (process.isMainFrame) {
  // 部分滚轮和键盘事件直接送入 Chromium 渲染进程，原生视图的输入事件收不到。
  const zoom = (event: Event, action: BrowserPreviewZoomAction) => {
    event.preventDefault()
    event.stopImmediatePropagation()
    ipcRenderer.send('browser-preview:page-zoom', action)
  }
  const hasModifier = (event: MouseEvent | KeyboardEvent) => event.ctrlKey || (process.platform === 'darwin' && event.metaKey)
  window.addEventListener('wheel', (event) => {
    if (!event.isTrusted || !hasModifier(event) || event.altKey || event.shiftKey || !event.deltaY) return
    zoom(event, event.deltaY < 0 ? 'in' : 'out')
  }, { capture: true, passive: false })
  window.addEventListener('keydown', (event) => {
    if (!event.isTrusted || !hasModifier(event) || event.altKey || event.isComposing) return
    const action = browserPreviewZoomShortcut(event.key)
    if (action) zoom(event, action)
  }, true)
}

function isScriptLoginButton(element: Element | null): element is HTMLButtonElement | HTMLInputElement {
  if (!(element instanceof HTMLButtonElement || element instanceof HTMLInputElement) || element.type !== 'button' ||
    element.matches(':disabled,[aria-disabled="true"]') || !element.getClientRects().length ||
    getComputedStyle(element).visibility !== 'visible') return false
  if (element.hasAttribute('formaction') && URL.parse(element.formAction)?.origin !== location.origin) return false
  const label = element.getAttribute('aria-label') || (element instanceof HTMLInputElement ? element.value : element.textContent)
  return /^(?:login|logon|signin|登录|登入|登錄)$/i.test(label?.replace(/\s+/g, '') ?? '')
}

function scriptLoginFields(form: HTMLFormElement) {
  const fields = findBrowserLoginFields(form)
  // 脚本按钮没有原生提交事件，只匹配明确声明账号和当前密码的登录表单。
  return fields?.account?.value.trim() && fields.account.autocomplete.split(/\s+/).includes('username') &&
    fields.password.autocomplete.split(/\s+/).includes('current-password') ? fields : null
}

// 独立的预览 preload 不向网页暴露任何 IPC。文件预览和子框架不采集表单。
if (process.isMainFrame && (location.protocol === 'http:' || location.protocol === 'https:')) {
  let suggesting = false
  const suggest = (show: boolean) => {
    if (!show && !suggesting) return
    suggesting = show
    ipcRenderer.send('browser-preview:login-suggestions', show)
  }
  const checkLoginField = (event: Event) => {
    if (!event.isTrusted) return
    const input = event.target
    const fields = input instanceof HTMLInputElement && findBrowserLoginFields()
    suggest(!!fields && !fields.password.value && (input === fields.account || input === fields.password))
  }
  window.addEventListener('focusin', checkLoginField, true)
  window.addEventListener('click', checkLoginField, true)
  const edited = new WeakSet<HTMLInputElement>()
  const report = (fields: ReturnType<typeof findBrowserLoginFields>) => {
    if (!fields || !edited.has(fields.password)) return
    const username = fields.account?.value ?? ''
    const password = fields.password.value
    if (username.length <= 512 && password && password.length <= 4096) {
      ipcRenderer.send('browser-preview:login-submitted', { origin: location.origin, username, password })
    }
  }
  window.addEventListener('input', (event) => {
    if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'password') return
    if (event.target.value) suggest(false)
    if (event.isTrusted) edited.add(event.target)
  }, true)
  window.addEventListener('submit', (event) => {
    if (!event.isTrusted || !navigator.userActivation.isActive || !(event.target instanceof HTMLFormElement)) return
    const submitter = event.submitter
    if ((submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) && submitter.hasAttribute('formaction') &&
      URL.parse(submitter.formAction)?.origin !== location.origin) return
    report(findBrowserLoginFields(event.target))
  }, true)
  window.addEventListener('click', (event) => {
    if (!event.isTrusted || !navigator.userActivation.isActive || !(event.target instanceof Element)) return
    const button = event.target.closest('button,input[type="button"]')
    if (isScriptLoginButton(button) && button.form) report(scriptLoginFields(button.form))
  }, true)
  window.addEventListener('keydown', (event) => {
    if (!event.isTrusted || !navigator.userActivation.isActive || event.key !== 'Enter' || event.isComposing || event.repeat ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(event.target instanceof HTMLInputElement)) return
    const input = event.target
    const form = input.form
    if (!form || !Array.from(form.elements).some(isScriptLoginButton)) return
    const fields = scriptLoginFields(form)
    if (fields && (input === fields.account || input === fields.password)) report(fields)
  }, true)
}
