import { ipcRenderer } from 'electron'
import { findBrowserLoginFields } from '../shared/browserLoginForm'

// 独立的预览 preload 不向网页暴露任何 IPC。文件预览和子框架不采集表单。
if (process.isMainFrame && (location.protocol === 'http:' || location.protocol === 'https:')) {
  const edited = new WeakSet<HTMLInputElement>()
  window.addEventListener('input', (event) => {
    if (event.isTrusted && event.target instanceof HTMLInputElement && event.target.type === 'password') edited.add(event.target)
  }, true)
  window.addEventListener('submit', (event) => {
    if (!event.isTrusted || !navigator.userActivation.isActive || !(event.target instanceof HTMLFormElement)) return
    const submitter = event.submitter
    if ((submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) && submitter.hasAttribute('formaction') &&
      URL.parse(submitter.formAction)?.origin !== location.origin) return
    const fields = findBrowserLoginFields(event.target)
    if (!fields || !edited.has(fields.password)) return
    const username = fields.account?.value ?? ''
    const password = fields.password.value
    if (username.length <= 512 && password && password.length <= 4096) {
      ipcRenderer.send('browser-preview:login-submitted', { origin: location.origin, username, password })
    }
  }, true)
}
