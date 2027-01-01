const el = id => document.getElementById(id)
const loginForm = el('login')
const loginCode = el('code')
const loginError = el('loginError')
const adminUsername = el('adminUsername')
const modal = el('modal')
const pageSize = 10
const columns = {
  users: ['账号', '显示名', '设备', '备注', '操作'],
  devices: ['设备名称', '所属账号', '状态', '最近在线', '中继流量', '操作'],
}
let session = ''
let data
let view = 'users'
let page = 1
let status = 'all'
let query = ''
let owner = ''
let busy = false

for (const host of document.querySelectorAll('.host span')) host.textContent = location.host

function node(tag, text, className) {
  const item = document.createElement(tag)
  item.textContent = text
  if (className) item.className = className
  return item
}

function action(label, handler, danger = false) {
  const button = node('button', label, danger ? 'link danger' : 'link')
  button.type = 'button'
  button.onclick = handler
  return button
}

function signedOut() {
  modal.close()
  session = ''
  data = null
  el('rows').replaceChildren()
  el('keyword').value = ''
  for (const value of document.querySelectorAll('.metrics strong, #listTitle, #notice')) value.textContent = ''
  el('console').hidden = true
  loginCode.value = ''
  if (!loginForm.isConnected) el('welcome').append(loginForm)
  el('welcome').hidden = false
  loginError.className = loginError.textContent = ''
  loginCode.focus()
}

async function api(path, body = {}) {
  const response = await fetch('/admin/api/' + path, {
    method: 'POST', credentials: 'omit', redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(session && { Authorization: 'Bearer ' + session }) },
    body: JSON.stringify(body),
  })
  if (response.status === 401) {
    signedOut()
    throw new Error(path === 'login' ? '管理员密码或登录码不正确。' : '登录已过期，请重新登录。')
  }
  if (response.status === 403) throw new Error('当前密码或管理员登录码不正确。')
  if (response.status === 409) throw new Error(path === 'users/create' ? '登录名已存在。' : '账号已变更，请刷新列表。')
  if (response.status === 404) throw new Error('设备已移除，请刷新列表。')
  if (response.status === 429) throw new Error('操作频繁，请稍后重试。')
  if (response.status === 400 && path === 'users/password') throw new Error('请输入与当前密码不同的新密码。')
  if (response.status === 400) throw new Error('请检查输入内容和长度。')
  if (!response.ok) throw new Error('操作失败，请检查 Hub 服务和数据目录。')
  return response.json()
}

// The button that started the task shows the progress.
async function run(task, trigger) {
  if (busy) return
  busy = true
  trigger?.setAttribute('aria-busy', 'true')
  el('modalError').textContent = el('notice').textContent = loginError.textContent = ''
  el('notice').className = loginError.className = ''
  document.body.setAttribute('aria-busy', 'true')
  try {
    await task()
  } catch (error) {
    const output = modal.open ? el('modalError') : el('console').hidden ? loginError : el('notice')
    output.className = 'danger'
    output.textContent = error instanceof TypeError ? '网络异常，请核对操作结果后重试。' : error.message
  } finally {
    busy = false
    trigger?.removeAttribute('aria-busy')
    document.body.removeAttribute('aria-busy')
  }
}

function traffic(value) {
  let unit = 0
  while (value >= 1024 && unit < 5) {
    value /= 1024
    unit++
  }
  return Number(value.toFixed(2)) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][unit]
}

function updatedAt(value) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '从未连接'
}

async function refresh() {
  data = await api('overview')
  data.users.sort((a, b) => a.user.localeCompare(b.user))
  data.devices.sort((a, b) => b.online - a.online || b.lastSeenAt - a.lastSeenAt || a.name.localeCompare(b.name))
  const members = new Map(data.users.map(m => [m.user, { ...m, total: 0, online: 0 }]))
  for (const d of data.devices) {
    const user = members.get(d.user)
    if (user) {
      user.total++
      if (d.online) user.online++
    }
  }
  data.users = [...members.values()]
  el('userCount').textContent = data.users.length
  el('deviceCount').textContent = data.devices.length
  el('onlineCount').textContent = data.devices.filter(d => d.online).length
  el('trafficCount').textContent = traffic(data.totalBytes)
  el('updated').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false })
  render()
}

function account(user) {
  return user ? user + data.suffix : '管理员'
}

// The suffix is the same for every member, so keep it quiet.
function accountNode(user, tag = 'span') {
  const wrap = node('span', '')
  wrap.append(node(tag, user || '管理员'), node('span', user ? data.suffix : '', 'suffix'))
  return wrap
}

function userCells(m) {
  const devices = m.total ? node('span', m.total + ' 台 · ' + m.online + ' 在线', m.online ? 'badge online' : 'badge') : '—'
  return [
    accountNode(m.user, 'b'), m.displayName || '—', devices, m.note || '—',
    [action('编辑', () => editUser(m)), action('修改密码', () => changePassword(m)), action('设备', () => switchView('devices', m.user)),
      action('删除', () => remove(m), true)],
  ]
}

function deviceCells(d) {
  return [
    node('b', d.name), accountNode(d.user), node('span', d.online ? '在线' : '离线', d.online ? 'badge online' : 'badge'),
    updatedAt(d.lastSeenAt), traffic(d.bytes),
    [action('详情', () => details(d)), action('重命名', () => rename(d)), action('撤销', () => remove(d), true)],
  ]
}

function render() {
  const users = view === 'users'
  const items = data[view].filter(item => {
    if (owner && item.user !== owner) return false
    if (status !== 'all' && Boolean(item.online) !== (status === 'online')) return false
    const fields = users ? [account(item.user), item.displayName, item.note] : [item.name, account(item.user), item.id]
    return fields.some(value => value.toLowerCase().includes(query))
  })
  const pages = Math.max(1, Math.ceil(items.length / pageSize))
  page = Math.max(1, Math.min(page, pages))
  el('page').textContent = page + ' / ' + pages
  for (const id of ['prev', 'page', 'next']) el(id).hidden = pages === 1
  el('prev').disabled = page === 1
  el('next').disabled = page === pages
  el('count').textContent = '共 ' + items.length + ' 条'
  el('listTitle').textContent = users ? '普通用户' : owner ? account(owner) + ' 的设备' : '全部设备'
  el('empty').textContent = items.length ? '' : query || status !== 'all' ? '没有匹配的记录' :
    users ? '暂无普通用户，点击「新增用户」创建账号。' : '暂无注册设备'
  for (const button of el('filters').children) button.setAttribute('aria-pressed', button.dataset.status === status)
  el('rows').replaceChildren()
  for (const item of items.slice((page - 1) * pageSize, page * pageSize)) {
    const row = document.createElement('tr')
    const cells = users ? userCells(item) : deviceCells(item)
    cells.forEach((content, index) => {
      const cell = row.insertCell()
      cell.dataset.label = columns[view][index]
      if (content === '—') cell.className = 'blank'
      if (Array.isArray(content)) cell.append(...content)
      else cell.append(content)
    })
    el('rows').append(row)
  }
}

function switchView(next, user = '') {
  view = next
  owner = user
  page = 1
  query = el('keyword').value = ''
  status = 'all'
  el('notice').textContent = ''
  el('columns').closest('table').dataset.view = view
  el('add').hidden = view !== 'users'
  el('filters').hidden = view === 'users'
  el('reset').hidden = !user
  for (const id of Object.keys(columns)) el(id).setAttribute('aria-pressed', id === view)
  el('keyword').placeholder = view === 'users' ? '账号、显示名或备注' : '设备名称、所属账号或设备 ID'
  el('columns').replaceChildren(...columns[view].map(name => node('th', name)))
  render()
}

function dialog(title, children, submit, handler, danger = false) {
  el('title').textContent = title
  el('fields').replaceChildren(...children)
  el('modalError').textContent = ''
  el('submit').textContent = submit
  el('submit').className = danger ? 'destructive' : 'primary'
  el('cancel').hidden = !handler
  el('editor').onsubmit = event => {
    event.preventDefault()
    if (handler) run(handler, el('submit'))
    else modal.close()
  }
  if (!modal.open) modal.showModal()
  if (danger) el('cancel').focus()
}

function field(label, value, limit, required = false) {
  const wrap = node('label', label)
  const input = document.createElement('input')
  input.value = value
  input.maxLength = limit
  input.required = required
  input.autocomplete = 'off'
  wrap.append(input)
  return wrap
}

function editUser(m) {
  const user = field(m ? '账号' : '用户名', m ? account(m.user) : '', m ? 512 : 40, true)
  user.lastChild.readOnly = Boolean(m)
  const display = field('显示名', m?.displayName || '', 60)
  const note = field('备注', m?.note || '', 200)
  const initial = passwordField('初始密码（留空自动生成）', false)
  const tip = m ? '账号固定，编辑资料不会变更密码。' : '小写字母开头，可含数字、下划线和短横线，最长 40 位。自动添加后缀 ' + data.suffix
  dialog(m ? '编辑用户' : '新增用户', [user, node('small', tip), display, note,
    ...(m ? [] : [initial, node('small', '自定义密码需要新版客户端。')])], m ? '保存' : '创建', async () => {
    const name = m?.user || user.lastChild.value.trim()
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(name)) throw new Error('请按提示填写登录名。')
    const password = initial.lastChild.value
    if (password && !password.trim()) throw new Error('密码不能全为空格。')
    const { code } = await api(m ? 'users/update' : 'users/create', {
      user: name, password, version: m?.version, displayName: display.lastChild.value, note: note.lastChild.value,
    })
    if (m) return saved('用户资料已更新')
    showCredentials(name, code, password)
    await refresh()
    switchView('users')
    page = Math.floor(data.users.findIndex(item => item.user === name) / pageSize) + 1
    render()
  })
}

function showCredentials(name, code, custom) {
  const password = custom || code.split(':')[1]
  const pair = account(name) + '\n' + password
  const login = node('textarea', pair)
  login.readOnly = true
  login.setAttribute('aria-label', '账号和密码')
  login.rows = 3
  const copy = node('button', '复制账号和密码', 'copy')
  copy.type = 'button'
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(pair)
      copy.textContent = '已复制'
    } catch {
      login.select()
      copy.textContent = '已选中，请手动复制'
    }
  }
  const more = document.createElement('details')
  const full = node('textarea', code)
  full.readOnly = true
  full.rows = 4
  full.setAttribute('aria-label', '完整登录码')
  more.append(node('summary', '兼容旧客户端的完整登录码'), full)
  dialog('已创建用户', [node('p', '第一行是账号，第二行是密码。密码只显示一次，请妥善保存。'), login, copy, code ? more : node('small', '请在新版客户端或网页版登录。')], '我已保存')
  el('submit').focus()
}

function passwordField(label, required = true, current = false) {
  const wrap = field(label, '', current ? 2048 : 256, required)
  wrap.lastChild.type = 'password'
  wrap.lastChild.autocomplete = current ? 'current-password' : 'new-password'
  return wrap
}

// The console shares an origin with the member portal. Use a stable owner
// label for the browser only, never as an authentication parameter.
async function offerAdminCredential(password) {
  if (!window.PasswordCredential || !navigator.credentials?.store) return
  try {
    const id = adminUsername.defaultValue
    await navigator.credentials.store(new PasswordCredential({ id, password }))
  } catch {
    // The browser may decline storage. Form-based autofill still works.
  }
}

function changePassword(member) {
  const username = adminUsername.cloneNode()
  username.id = 'changeUsername'
  if (member) username.value = account(member.user)
  const current = passwordField('当前密码或管理员登录码', true, true)
  const next = passwordField('新密码')
  const confirm = passwordField('确认新密码')
  current.lastChild.name = 'current-password'
  next.lastChild.name = 'new-password'
  confirm.lastChild.name = 'confirm-password'
  const title = member ? '修改用户密码' : '修改管理员密码'
  const warning = member
    ? '旧密码和登录码将失效，所有已注册设备会被移除。请使用新版客户端重新登录并开启共享。'
    : '首次设置请用管理员登录码验证。保存后所有后台会话退出，管理员登录码仍可用于恢复。'
  dialog(title, [username, member ? node('b', username.value) : current, next, confirm,
    node('p', warning, 'caution')], member ? '确认修改' : '保存并退出', async () => {
    const password = next.lastChild.value
    if (!password.trim() || (!member && password.trim().startsWith('qnhub://'))) throw new Error('请输入有效的新密码。')
    if (password !== confirm.lastChild.value) throw new Error('两次输入的新密码不一致。')
    if (member) {
      await api('users/password', { user: member.user, version: member.version, password })
      return saved(account(member.user) + ' 的密码已更新。')
    }
    if (password === current.lastChild.value) throw new Error('新密码与当前密码相同。')
    await api('password', { current: current.lastChild.value, password })
    signedOut()
    void offerAdminCredential(password)
    loginError.textContent = '管理员密码已更新，请重新登录。'
  })
}

function details(d) {
  const list = document.createElement('dl')
  for (const [label, value] of [
    ['设备名称', d.name], ['所属账号', account(d.user)], ['设备 ID', d.id],
    ['中继地址', d.host + ':' + d.port], ['最近在线', updatedAt(d.lastSeenAt)], ['中继流量', traffic(d.bytes)],
  ]) list.append(node('dt', label), node('dd', value))
  dialog('设备详情', [list], '关闭')
  el('submit').className = ''
}

function rename(d) {
  const name = field('设备名称', d.name, 255, true)
  dialog('重命名设备', [name], '保存', async () => {
    await api('devices/rename', { id: d.id, name: name.lastChild.value })
    await saved('设备名称已更新')
  })
}

function remove(item) {
  const device = Boolean(item.id)
  const title = device ? '撤销设备' : '删除用户'
  const description = device
    ? '将断开设备的中继连接。持有有效登录码的用户可以重新登记。'
    : '将注销该用户的登录码和网页会话，并撤销全部设备（当前 ' + item.total + ' 台）。同名重建无法恢复授权。'
  const target = device ? item.name + ' · ' + (account(item.user)) + ' · ' + item.id : account(item.user)
  dialog(title, [node('strong', target, 'target'), node('p', description, 'caution danger')], '确认' + title, async () => {
    if (device) await api('devices/revoke', { id: item.id })
    else await api('users/delete', { user: item.user, version: item.version })
    await saved(device ? '设备已撤销' : '用户已删除')
  }, true)
}

async function saved(message) {
  modal.close()
  await refresh()
  el('notice').textContent = message
}

loginForm.onsubmit = event => {
  event.preventDefault()
  run(async () => {
    const code = loginCode.value
    session = (await api('login', { code })).session
    await refresh()
    switchView('users')
    void offerAdminCredential(code)
    // Removing the submitted form signals success to form-based password managers.
    loginForm.remove()
    loginCode.value = ''
    el('welcome').hidden = true
    el('console').hidden = false
  }, loginForm.querySelector('.primary'))
}
el('logout').onclick = () => run(async () => {
  try { await api('logout') } finally { signedOut() }
  loginError.textContent = '已退出登录。'
}, el('logout'))
el('refresh').onclick = () => run(refresh, el('refresh'))
el('users').onclick = () => switchView('users')
el('devices').onclick = () => switchView('devices')
el('ownerPassword').onclick = () => changePassword()
el('add').onclick = () => editUser()
el('cancel').onclick = () => modal.close()
modal.oncancel = event => { if (busy) event.preventDefault() }
modal.onclose = () => {
  if (modal.open) return
  el('fields').replaceChildren()
  el('editor').onsubmit = null
}
el('query').onsubmit = event => event.preventDefault()
el('keyword').oninput = () => {
  page = 1
  query = el('keyword').value.trim().toLowerCase()
  render()
}
el('reset').onclick = () => switchView(view)
for (const button of el('filters').children) {
  button.onclick = () => {
    status = button.dataset.status
    page = 1
    render()
  }
}
el('prev').onclick = () => { page--; render() }
el('next').onclick = () => { page++; render() }
