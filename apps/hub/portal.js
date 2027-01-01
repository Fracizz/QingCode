'use strict'
const byId = id => document.getElementById(id)
const account = byId('account')
const password = byId('password')
const remember = byId('remember')
const message = byId('message')
const changeForm = byId('changeForm')
const opening = '正在打开工作台…'

function closeChange() {
  changeForm.reset()
  changeForm.hidden = true
}

// The menu in both web clients uses the same browser preference.
const viewKey = 'qn-hub-view'
const params = new URLSearchParams(location.search)
const views = ['auto', 'mobile', 'desktop']
const requestedView = location.pathname.includes('workbench') ? 'desktop' : params.get('view')
let view = requestedView || readPreference(viewKey)
let busy = false

function readPreference(key) {
  try { return localStorage.getItem(key) } catch { return null }
}

function rememberPreference(key, value) {
  try { localStorage.setItem(key, value) } catch { /* Private browsing may disable storage. */ }
}

function setView(value) {
  view = views.includes(value) ? value : 'auto'
  for (const mode of views) byId(mode).setAttribute('aria-pressed', String(mode === view))
}

// A tablet can be as wide as a laptop, so Auto also checks the primary pointer.
// Touch laptops report a fine pointer while their trackpad or mouse is attached.
function useDesktop() {
  return view === 'desktop' || (view === 'auto' && matchMedia('(min-width: 1024px)').matches && !matchMedia('(pointer: coarse)').matches)
}

function showLogin() {
  closeChange()
  byId('chooser').hidden = true
  byId('devices').replaceChildren()
  byId('identity').textContent = ''
  if (byId('login').hidden) remember.checked = remember.defaultChecked
  byId('login').hidden = false
  account.focus()
}

async function api(action, body) {
  const result = await fetch('/web/hub/' + action, {
    cache: 'no-store',
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (result.status === 401) {
    showLogin()
    if (action === 'devices') return
    throw new Error(action === 'login' ? '请检查账号、密码和所属 Hub。' : '请重新登录。')
  }
  if (action === 'password' && result.status === 403) throw new Error('当前密码或登录码不正确。')
  if (action === 'password' && result.status === 400) throw new Error('请输入与当前密码不同的新密码。')
  if (action === 'select' && result.status === 409) throw new Error('请更新这台电脑的 QingCode，然后退出 Hub 重新登录。')
  if (action === 'select' && result.status === 410) throw new Error('这台电脑的登录已失效，请退出 Hub 重新登录。')
  if (!result.ok) throw new Error(action === 'select' ? '这台电脑已离线或不可用，请刷新后重试。' : '请求失败，请稍后重试。')
  return result.json()
}

function show(text, kind) {
  message.dataset.kind = kind
  message.textContent = text
}

// The button that started the task shows the progress.
async function run(task, trigger) {
  if (busy) return
  busy = true
  document.body.setAttribute('aria-busy', 'true')
  document.querySelector('button[aria-busy]')?.removeAttribute('aria-busy')
  trigger?.setAttribute('aria-busy', 'true')
  show('正在连接…', 'busy')
  try {
    const result = await task()
    show(typeof result === 'string' ? result : '', result === opening ? 'busy' : 'ok')
  } catch (error) {
    if (byId('chooser').hidden && changeForm.hidden) showLogin()
    show(error instanceof TypeError ? '连接失败，请检查网络后重试。' : error.message, 'error')
    message.scrollIntoView?.({ block: 'nearest' })
  } finally {
    busy = false
    document.body.removeAttribute('aria-busy')
    // Keep the spinner while the browser leaves for the workspace.
    if (message.textContent !== opening) trigger?.removeAttribute('aria-busy')
  }
}

async function openDevice(id, key) {
  const desktop = useDesktop()
  await api('select', { id, desktop })
  rememberPreference(key, id)
  location.replace(desktop ? '/web/workbench/' : '/web/?open=' + encodeURIComponent(id))
  return opening
}

async function refresh(enter = false) {
  const data = await api('devices')
  if (!data) return
  closeChange()
  byId('change').hidden = !data.account
  byId('member').textContent = data.account + data.suffix
  byId('login').hidden = true
  byId('admin').hidden = data.account !== ''
  byId('identity').textContent = (data.account ? data.account + data.suffix : '管理员') + ' · ' + data.devices.length + ' 台电脑'
  const list = byId('devices')
  list.replaceChildren()
  if (!data.devices.length) list.textContent = '暂无电脑，请在电脑端登录同一账号并开启共享。'
  data.devices.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  const key = 'qn-hub-device:' + data.account
  for (const device of data.devices) {
    const row = byId('device').content.firstElementChild.cloneNode(true)
    row.querySelector('strong').textContent = device.name
    const status = row.querySelector('small')
    status.textContent = device.online ? '在线' : '离线'
    status.className = device.online ? 'online' : ''
    row.disabled = !device.online
    row.onclick = () => run(() => openDevice(device.id, key), row)
    list.append(row)
  }
  // A deliberate switch must never silently open another computer.
  const requested = params.get('device')
  const last = requested || readPreference(key)
  const online = data.devices.filter(device => device.online)
  const target = online.find(device => device.id === last) || (!requested && online[0])
  if (enter && target) {
    byId('chooser').hidden = true
    try {
      return await openDevice(target.id, key)
    } catch (error) {
      if (byId('login').hidden) byId('chooser').hidden = false
      throw error
    }
  }
  byId('chooser').hidden = false
  if (enter && requested) throw new Error('这台电脑已离线或不可用，请选择其他电脑。')
}

function showChange() {
  show('', 'ok')
  byId('chooser').hidden = true
  changeForm.hidden = false
  byId('current').focus()
}
byId('change').onclick = showChange
byId('cancel').onclick = () => {
  if (busy) return
  closeChange()
  show('', 'ok')
  byId('chooser').hidden = false
}
changeForm.onsubmit = event => {
  event.preventDefault()
  run(async () => {
    const next = byId('nextPassword').value
    if (!next.trim()) throw new Error('请输入新密码。')
    if (next !== byId('confirmPassword').value) throw new Error('两次输入的新密码不一致。')
    await api('password', { current: byId('current').value, password: next })
    account.value = byId('member').textContent
    showLogin()
    password.focus()
    return '密码已更新，请使用新密码登录。'
  }, changeForm.querySelector('.primary'))
}

for (const mode of views) {
  byId(mode).onclick = () => {
    setView(mode)
    rememberPreference(viewKey, mode)
  }
}
byId('admin').onclick = () => location.assign('/admin/')
byId('refresh').onclick = () => run(() => refresh(), byId('refresh'))
byId('logout').onclick = () => run(async () => {
  await api('logout', {})
  showLogin()
  return '已退出登录。'
}, byId('logout'))
// Check the destination locally before posting a password. A switch is
// always explicit and never includes form data, cookies or URL credentials.
const switchHub = byId('switchHub')
function checkDestination(value) {
  const mismatch = new Error('该账号属于其他 Hub。密码未发送，请前往对应 Hub 登录。')
  const checkLegacy = (host, port) => {
    const address = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host
    if (address.toLowerCase() !== location.hostname || Number(port) !== Number(location.port || '443')) throw mismatch
  }
  if (value.startsWith('qnhub://login?')) {
    const params = new URLSearchParams(value.slice('qnhub://login?'.length))
    return checkLegacy(params.get('host') || '', params.get('port'))
  }
  if (!value.includes('@')) return
  const suffix = value.split(':', 1)[0].split('@')[1] || ''
  if (suffix.length >= 47) {
    let bytes
    try { bytes = atob(suffix.replaceAll('-', '+').replaceAll('_', '/')) } catch { throw mismatch }
    return checkLegacy(bytes.slice(34), bytes.charCodeAt(0) * 256 + bytes.charCodeAt(1))
  }
  const invalid = new Error('Hub 短账号校验失败，请检查账号。')
  if (!/^2[A-Za-z0-9_-]{9}$/.test(suffix)) throw invalid
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const payload = suffix.slice(1, 9)
  let check = 2
  for (const c of payload) check = (check * 33 + alphabet.indexOf(c)) % 64
  if (suffix[9] !== alphabet[check]) throw invalid
  const bytes = atob(payload.replaceAll('-', '+').replaceAll('_', '/'))
  const ip = Array.from(bytes.slice(0, 4), c => c.charCodeAt(0)).join('.')
  const port = bytes.charCodeAt(4) * 256 + bytes.charCodeAt(5)
  if (!port) throw invalid
  const target = new URL('https://' + ip + ':' + port + '/web/')
  if (target.origin === location.origin) return
  if (view !== 'auto') target.searchParams.set('view', view)
  switchHub.hidden = false
  switchHub.onclick = () => {
    account.value = password.value = ''
    location.replace(target.href)
  }
  throw mismatch
}
account.oninput = () => {
  switchHub.hidden = true
  switchHub.onclick = null
  const full = account.value.includes(':')
  account.type = full ? 'password' : 'text'
  byId('passwordRow').hidden = full
  password.required = !full
  if (full) password.value = ''
}
byId('login').onsubmit = event => {
  event.preventDefault()
  run(async () => {
    checkDestination(account.value.trim())
    await api('login', { account: account.value.trim(), password: password.value, remember: remember.checked })
    account.value = password.value = ''
    account.oninput()
    params.delete('device')
    return refresh(true)
  }, byId('login').querySelector('.primary'))
}
setView(view)
window.addEventListener('pageshow', event => run(async () => {
  const manage = location.pathname === '/web/hub/'
  const status = await refresh(!manage && !event.persisted)
  if (manage && params.has('change') && !byId('chooser').hidden && !byId('change').hidden) {
    showChange()
  }
  return status
}))
