'use strict'
const byId = id => document.getElementById(id)
const account = byId('account')
const password = byId('password')
const remember = byId('remember')
const message = byId('message')
let desktop = location.pathname.includes('workbench') || new URLSearchParams(location.search).get('view') === 'desktop'
let busy = false

function setView(value) {
  desktop = value
  byId('desktop').setAttribute('aria-pressed', String(value))
  byId('mobile').setAttribute('aria-pressed', String(!value))
}

function showLogin() {
  byId('chooser').hidden = true
  byId('devices').replaceChildren()
  byId('identity').textContent = ''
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
  if (action === 'select' && result.status === 409) throw new Error('请更新这台电脑的 QingCode，然后退出 Hub 重新登录。')
  if (action === 'select' && result.status === 410) throw new Error('这台电脑的登录已失效，请退出 Hub 重新登录。')
  if (!result.ok) throw new Error(action === 'select' ? '这台电脑已离线或不可用，请刷新后重试。' : '请求失败，请稍后重试。')
  return result.json()
}

async function run(task) {
  if (busy) return
  busy = true
  message.textContent = '正在连接…'
  try {
    await task()
    message.textContent = ''
  } catch (error) {
    message.textContent = error instanceof TypeError ? '连接失败，请检查网络后重试。' : error.message
    if (byId('chooser').hidden) showLogin()
  } finally {
    busy = false
  }
}

async function refresh() {
  const data = await api('devices')
  if (!data) return
  byId('login').hidden = true
  byId('chooser').hidden = false
  byId('identity').textContent = (data.account || '管理员') + ' · ' + data.devices.length + ' 台电脑'
  const list = byId('devices')
  list.replaceChildren()
  if (!data.devices.length) list.textContent = '暂无电脑，请在电脑端登录同一账号并开启共享。'
  data.devices.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
  for (const device of data.devices) {
    const row = document.createElement('div')
    row.className = 'row'
    const name = document.createElement('strong')
    name.textContent = device.name
    const status = document.createElement('small')
    status.textContent = device.online ? '在线' : '离线'
    if (device.online) status.className = 'online'
    const button = document.createElement('button')
    button.textContent = '打开'
    button.disabled = !device.online
    button.onclick = () => run(async () => {
      await api('select', { id: device.id, desktop })
      location.assign(desktop ? '/web/workbench/' : '/web/?open=' + device.id)
    })
    row.append(name, status, button)
    list.append(row)
  }
}

byId('desktop').onclick = () => setView(true)
byId('mobile').onclick = () => setView(false)
byId('refresh').onclick = () => run(refresh)
byId('logout').onclick = () => run(async () => {
  await api('logout', {})
  remember.setAttribute('aria-pressed', 'false')
  showLogin()
})
remember.onclick = () => remember.setAttribute('aria-pressed', String(remember.getAttribute('aria-pressed') !== 'true'))
account.oninput = () => {
  const full = account.value.includes(':')
  account.type = full ? 'password' : 'text'
  byId('passwordRow').hidden = full
  password.required = !full
  if (full) password.value = ''
}
byId('login').onsubmit = event => {
  event.preventDefault()
  run(async () => {
    await api('login', { account: account.value.trim(), password: password.value, remember: remember.getAttribute('aria-pressed') === 'true' })
    account.value = password.value = ''
    account.oninput()
    await refresh()
  })
}
setView(desktop)
window.addEventListener('pageshow', () => run(refresh))
