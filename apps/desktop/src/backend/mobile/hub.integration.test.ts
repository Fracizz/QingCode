import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request, type IncomingMessage } from 'node:http'
import { request as requestTls } from 'node:https'
import { createServer, isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:tls'
import { HubClient, trustedHubCertificate } from './hubClient'
import { hubRoute, hubSignIn, resolveHubLogin } from '@qn/codex-client'
import { generate } from 'selfsigned'
import { expect, it, vi } from 'vitest'
import { certificateFingerprint } from './cert'
import { parsePairingLink, type PairingInfo } from './link'
import { MobileService } from './service'

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port')
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return address.port
}

// 模拟 Android 端，测试域名只用于 SNI，握手始终走回环，验证桌面证书后才发送配对码或令牌。
async function open(info: PairingInfo, path: string, body?: object, token?: string, headers: Record<string, string> = {}): Promise<IncomingMessage> {
  const socket = connect({ host: '127.0.0.1', port: info.port, ...(isIP(info.host) ? {} : { servername: info.host }), rejectUnauthorized: false })
  socket.setTimeout(5000, () => socket.destroy(new Error('Relay timeout')))
  socket.on('error', () => {})
  await once(socket, 'secureConnect')
  if (createHash('sha256').update(socket.getPeerCertificate().raw).digest('hex') !== info.fp) {
    socket.destroy()
    throw new Error('Wrong desktop certificate')
  }
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: info.host, port: info.port, path, method: body ? 'POST' : 'GET',
      createConnection: () => socket,
      headers: { Connection: 'close', ...headers, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    }, resolve)
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
}

async function json(response: IncomingMessage, expected = 200): Promise<unknown> {
  let text = ''
  for await (const chunk of response) text += chunk
  expect(response.statusCode).toBe(expected)
  return JSON.parse(text)
}

function desktop(root: string, desktopName: string) {
  const secrets = new Map<string, string>()
  const service = new MobileService({
    webRoot: root,
    workbench: { root, createSession: () => ({ attach: () => {}, dispose: () => {} }) },
    desktopName, userData: join(root, desktopName), bindHost: '127.0.0.1',
    router: {
      onEmit: () => () => {},
      invoke: async (method) => method === 'targets.list' ? [{ name: desktopName, id: 'local', kind: 'local' }] : null,
    },
    cipher: {
      encrypt: async (value) => {
        const id = randomUUID()
        secrets.set(id, value)
        return id
      },
      decrypt: async (id) => secrets.get(id) ?? '',
    },
  })
  return service
}

async function share(service: MobileService, code: string) {
  await service.start()
  await service.hub.login(code)
  await service.hub.setEnabled(true)
  await vi.waitFor(async () => {
    await service.hub.devices()
    expect(service.hub.status().connection).toBe('online')
  }, { timeout: 5000, interval: 250 })
  const info = parsePairingLink((await service.hub.pairingInfo()).link)
  if (!info) throw new Error('Invalid pairing link')
  return info
}

async function checkHttp(service: MobileService, info: PairingInfo, proxy: boolean, ip = false) {
  const web = service.hubWeb()!
  expect(web.origin).toBe(ip ? `http://127.0.0.1:${info.port}` : `http://w-${info.host}:${info.port}`)
  expect((await service.hub.devices()).find((device) => device.host === info.host)?.webHttp).toBe(true)
  const origin = proxy ? web.proxyOrigin! : web.origin
  const call = (path: string, body?: object, headers: Record<string, string> = {}) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: info.port, path, method: body ? 'POST' : 'GET',
        headers: { Host: new URL(origin).host, Origin: origin, ...(proxy ? { 'X-Forwarded-Proto': 'https' } : {}), ...headers },
      }, resolve)
      req.on('error', (error) => reject(new Error(`${origin} ${path}: ${error.message}`)))
      req.end(body ? JSON.stringify(body) : undefined)
    })
  if (ip) {
    const entry = await call('/')
    expect(entry.statusCode).toBe(302)
    expect(entry.headers.location).toBe('/web/')
    entry.resume()
    await expect(call('/web/', undefined, { Host: `w-${info.host}:${info.port}` })).rejects.toThrow()
  }
  const page = await call('/web/')
  expect(page.statusCode).toBe(200)
  let html = ''
  for await (const chunk of page) html += chunk
  expect(html).toContain('name="qingcode-hub"')
  const pairing = parsePairingLink((await service.hub.pairingInfo()).link)!
  const body = { code: pairing.code, deviceName: 'Browser', fingerprint: info.fp }
  await json(await call('/web/session', body, { Origin: 'https://wrong.example' }), 403)
  await json(await call('/web/session', { code: '123456' }), 401)
  await json(await call('/web/session', body), 401)
  await json(await call('/web/session'), 401)
  await json(await call('/web/rpc', { method: 'targets.list' }), 401)
  await json(await open(info, '/pair', body))
  await json(await open(info, '/pair', body), 401)
}

async function checkBrowser(service: MobileService, info: PairingInfo, root: string) {
  const dir = join(root, 'Desk1', 'mobile')
  const host = 'w-' + info.host
  const identity = await generate([{ name: 'commonName', value: 'test' }], {
    keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames: [{ type: 2, value: host }] }],
  })
  await service.hub.setEnabled(false)
  await writeFile(join(dir, 'hub-web-cert.pem'), identity.cert)
  await writeFile(join(dir, 'hub-web-key.pem'), identity.private, { mode: 0o600 })
  await service.hub.setEnabled(true)
  await vi.waitFor(() => expect(service.hubWeb()?.origin).toMatch(/^https:/))
  const web = service.hubWeb()!
  const browser = { ...info, host, fp: certificateFingerprint(identity.cert) }
  const pairing = parsePairingLink((await service.hub.pairingInfo()).link)!
  const body = { code: pairing.code, deviceName: 'Safari', fingerprint: info.fp }
  await json(await open(browser, '/probe'), 404)
  await json(await open(info, '/web/probe', undefined, undefined, { Host: new URL(web.origin).host }), 404)
  await json(await open(browser, '/web/session', body, undefined, { Origin: 'https://wrong.example' }), 403)
  await json(await open(browser, '/web/session', body, undefined, { Origin: web.origin }), 401)
  await json(await open(info, '/pair', body))
}

async function stop(server?: ChildProcess) {
  if (!server || server.exitCode !== null || server.signalCode) return
  const done = once(server, 'exit')
  server.kill()
  await done
}

// 默认的 Node 检查无需 Go 工具链。显式指定测试用 Hub 二进制时，运行跨语言集成验收。
const executable = process.env.QN_HUB_TEST_BINARY
async function loginCode(args: string[]): Promise<string> {
  return vi.waitFor(() => execFileSync(executable!, [...args, '-login-code'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim(), { timeout: 5000 })
}

it.runIf(executable).each([true, false])('纯 IP 接入支持个人账号和热停用，单端口模式 %s', async (shared) => {
  const root = await mkdtemp(join(tmpdir(), 'qn-hub-ip-'))
  const desk = desktop(root, 'DeskIP')
  let server: ChildProcess | undefined
  try {
    const control = await freePort()
    let relay = control
    while (!shared && relay === control) relay = await freePort()
    const args = ['-data', join(root, 'hub'), '-host', '127.0.0.1', '-listen', '127.0.0.1:' + control,
      ...(shared ? [] : ['-ports', String(relay)])]
    server = spawn(executable!, args, { stdio: 'ignore' })
    const code = await loginCode([...args, '-user', 'tester'])
    await desk.start()
    await vi.waitFor(() => desk.hub.login(code), { timeout: 8500, interval: 550 })
    await desk.hub.setEnabled(true)
    await vi.waitFor(async () => expect((await desk.hub.devices())[0]).toMatchObject({ user: 'tester', online: true }))
    const info = parsePairingLink((await desk.getHubPairingInfo()).link)!
    expect(info.host).toBe(shared ? desk.hub.status().deviceId + '.127.0.0.1.qnhub.invalid' : '127.0.0.1')
    expect(desk.hub.status().address).toBe('127.0.0.1:' + relay)
    expect(info.port).toBe(relay)
    expect(desk.hubWeb()).toMatchObject({ ip: true, origin: `http://127.0.0.1:${relay}` })
    expect((await desk.hub.devices())[0]?.webHttp).toBeUndefined()
    expect((await desk.getSettings()).running).toBe(false)
    const { token } = await json(await open(info, '/pair', { code: info.code })) as { token: string }
    expect(await json(await open(info, '/rpc', { method: 'targets.list' }, token))).toMatchObject([{ name: 'DeskIP' }])
    execFileSync(executable!, [...args, '-disable-user', 'tester'], { stdio: 'ignore' })
    await vi.waitFor(() => expect(desk.hub.status().connection).toBe('revoked'), { timeout: 8000 })
    await expect(desk.hub.devices()).rejects.toMatchObject({ status: 401 })
  } finally {
    await desk.dispose()
    await stop(server)
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)

it.runIf(executable).each(['ipv4', 'domain'])('两台电脑经同一个 %s 入口配对、重连、隔离授权与撤销事件流', async (mode) => {
  const root = await mkdtemp(join(tmpdir(), 'qn-hub-live-'))
  const first = desktop(root, 'Desk1')
  const second = desktop(root, 'Desk2')
  let server: ChildProcess | undefined
  try {
    const port = await freePort()
    const args = ['-data', join(root, 'hub'), '-host', '127.0.0.1', '-listen', '127.0.0.1:' + port,
      ...(mode === 'domain' ? ['-domain', 'relay.example.test'] : []), '-ports', String(port)]
    const start = (webDevice?: string) => spawn(executable!, [...args, ...(webDevice ? ['-web-device', webDevice] : [])], { stdio: 'ignore' })
    server = start()
    const code = await loginCode(args)
    const [a, b] = await Promise.all([share(first, code), share(second, code)])
    expect(a.port).toBe(b.port)
    expect(a.host).not.toBe(b.host)
    await expect(open({ ...a, host: b.host }, '/probe')).rejects.toThrow('Wrong desktop certificate')
    const pair = (info: PairingInfo) => open(info, '/pair', { code: info.code, deviceName: 'phone' })
    const { token } = await json(await pair(a)) as { token: string }
    const other = await json(await pair(b)) as { token: string }
    await json(await pair(a), 401)
    const list = (info: PairingInfo, auth: string) => open(info, '/rpc', { method: 'targets.list' }, auth)
    await json(await list(b, token), 401)
    expect(await json(await list(b, other.token))).toMatchObject([{ name: 'Desk2' }])
    await json(await open(a, '/rpc', { method: 'mobile.hubDevices' }, token), 403)
    await writeFile(join(root, 'index.html'), '<html><head></head><body>Web client</body></html>')
    if (mode === 'domain') {
      await checkHttp(first, a, false)
      await checkHttp(first, a, true)
      await checkBrowser(first, a, root)
    } else {
      expect((await first.hub.devices()).map((device) => device.webHttp)).toEqual([undefined, undefined])
      expect(first.hub.status().address).toBe('127.0.0.1:' + port)
      expect(second.hub.status().address).toBe(first.hub.status().address)
    }
    await stop(server)
    server = start(mode === 'ipv4' ? first.hub.status().deviceId : undefined)
    await vi.waitFor(async () => {
      expect(await json(await list(a, token))).toMatchObject([{ name: 'Desk1' }])
    }, { timeout: 15_000, interval: 500 })
    if (mode === 'ipv4') {
      expect((await first.hub.devices()).find((device) => device.host === b.host)?.webHttp).toBeUndefined()
      await checkHttp(first, a, false, true)
    }
    const events = await open(a, '/events', undefined, token)
    const closed = new Promise<void>((resolve) => events.once('close', resolve))
    events.on('error', () => {})
    expect(String((await once(events, 'data'))[0])).toContain('ping')
    const devices = await second.hub.devices()
    expect(devices).toHaveLength(2)
    expect(devices.find((item) => item.host === a.host)?.bytes).toBeGreaterThan(0)
    await second.hub.revoke(first.hub.status().deviceId!)
    await closed
    await vi.waitFor(() => expect(first.hub.status().connection).toBe('revoked'), { timeout: 5000 })
    expect(await json(await list(b, other.token))).toMatchObject([{ name: 'Desk2' }])
    await second.revokeDevice({ id: (await second.devices())[0]!.id })
    await json(await list(b, other.token), 401)
  } finally {
    await Promise.all([first.dispose(), second.dispose()])
    await stop(server)
    await rm(root, { recursive: true, force: true })
  }
}, 75_000)

it.runIf(executable)('isolates portal accounts, private desktop cookies and workbench grants on a shared IP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qn-hub-portal-'))
  const port = await freePort()
  const origin = 'https://127.0.0.1:' + port
  const dir = join(root, 'hub')
  const args = ['-data', dir, '-host', '127.0.0.1', '-listen', '127.0.0.1:' + port]
  const server = spawn(executable!, args, { stdio: 'ignore' })
  const first = desktop(root, 'Office')
  const second = desktop(root, 'Home')
  const other = desktop(root, 'Other')
  let cookie = ''
  const call = (path: string, body?: object, extra: Record<string, string> = {}) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const req = requestTls(origin + '/web/' + path, {
        method: body ? 'POST' : 'GET', rejectUnauthorized: false,
        headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json', ...extra },
      }, resolve)
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  try {
    const bob = await loginCode([...args, '-user', 'bob'])
    const file = join(root, 'alice')
    execFileSync(executable!, ['ctl', 'users', 'create', 'alice', '--short', '--out', file,
      '--data', dir, '--host', '127.0.0.1', '--port', String(port)], { stdio: 'ignore' })
    const compact = (await readFile(file, 'utf8')).trim()
    expect(compact.includes('127.0.0.1')).toBe(false)
    const [account, password] = compact.split(':')
    await writeFile(join(root, 'index.html'), '<html><head></head><body>Web client</body></html>')
    await Promise.all([first.start(), second.start(), other.start()])
    await vi.waitFor(async () => {
      await json(await call('hub/login', { account: 'alice', password }))
    }, { timeout: 8500, interval: 500 })
    await Promise.all([first.hub.login(compact), other.hub.login(bob)])
    const extra = join(root, 'additional')
    const issue = spawn(executable!, ['ctl', 'users', 'add-password', 'alice', '--data', dir, '--out', extra], { stdio: 'ignore' })
    try {
      await vi.waitFor(async () => {
        await first.hub.devices()
        expect(issue.exitCode).toBe(0)
      }, { timeout: 4000, interval: 200 })
    } finally {
      await stop(issue)
    }
    const supplemental = (await readFile(extra, 'utf8')).trim()
    const short = 'alice@' + hubRoute('127.0.0.1', port)
    const pin = Buffer.from(account!.split('@')[1]!, 'base64url').subarray(2, 34).toString('hex')
    const nativeLogin = hubSignIn(short, supplemental.split(':')[1]!, '')
    const probe = ({ host, port }: { host: string; port: number }) => trustedHubCertificate(host, port)
    await expect(resolveHubLogin(nativeLogin.code, '', probe)).rejects.toThrow('证书')
    const resolvedLogin = await resolveHubLogin(nativeLogin.code, pin, probe)
    expect(resolvedLogin === supplemental).toBe(true)
    await vi.waitFor(() => second.hub.login(resolvedLogin), { timeout: 8500, interval: 500 })
    await Promise.all([first.hub.setEnabled(true), second.hub.setEnabled(true), other.hub.setEnabled(true)])
    await vi.waitFor(async () => {
      expect((await first.hub.devices()).filter(d => d.online)).toHaveLength(2)
      expect((await other.hub.devices()).filter(d => d.online)).toHaveLength(1)
    })
    const id = first.hub.status().deviceId!
    const home = second.hub.status().deviceId!
    const foreign = other.hub.status().deviceId!
    const target = (await first.hub.devices()).find(d => d.id === home)!.fingerprint
    const message = 'qn-account-join-v1-proof\n' + target + '\n' + 'a'.repeat(43)
    const proof = second.hub.loginProof(message)
    expect(Boolean(proof && first.hub.loginProof(message, target) === proof)).toBe(true)
    expect(await first.hub.alternateJoinProof(message) === proof).toBe(true)
    expect(await other.hub.alternateJoinProof(message)).toBeUndefined()
    await json(await call('session'), 401)
    await json(await call('hub/devices'), 401)
    await json(await call('hub/login', { account: 'bob', password }), 401)
    await json(await call('hub/login', { account, password }, { Origin: 'https://other.example' }), 403)
    await json(await call('hub/login', { account: 'alice@' + hubRoute('127.0.0.2', port), password }), 401)
    const login = await call('hub/login', { account: short, password, remember: true })
    await json(login)
    const header = login.headers['set-cookie']![0]!
    expect(header.includes('Max-Age=2592000') && header.includes('HttpOnly') && header.includes('Secure')).toBe(true)
    cookie = header.split(';')[0]!
    const result = await json(await call('hub/devices')) as { account: string; devices: { id: string }[] }
    expect(result.account).toBe('alice')
    expect(result.devices.map(d => d.id).sort()).toEqual([id, home].sort())
    await json(await call('hub/select', { id: foreign }), 404)
    await json(await call('hub/select', { id, desktop: true }))
    await json(await call('session', { code: '123456' }), 405)
    const initial = await call('session')
    expect(initial.headers['x-qingcode-hub-device']).toBe(id)
    const session = await json(initial) as { id: string; workbench: string }
    expect(session.workbench).toBe('ready')
    const rpc = (browserId: string) => call('rpc', { method: 'targets.list' }, { 'X-QingCode-Device': browserId })
    expect(await json(await rpc(session.id))).toMatchObject([{ name: 'Office' }])
    const page = await call('workbench/')
    expect(page.statusCode).toBe(200)
    page.resume()
    const headers = { 'X-QingCode-Device': session.id }
    const workbench = await call('workbench/events', undefined, headers)
    const ended = new Promise<void>((resolve) => workbench.once('close', resolve))
    workbench.on('error', () => {})
    const frame = JSON.parse(String((await once(workbench, 'data'))[0]).split('\n')[0]!)
    await json(await call('workbench/send', { session: frame.session, batch: 1, received: 0, messages: [] }, headers))
    const events = await call('events', undefined, { 'X-QingCode-Device': session.id })
    const closed = new Promise<void>((resolve) => events.once('close', resolve))
    events.on('error', () => {})
    expect(String((await once(events, 'data'))[0])).toContain('ping')
    await json(await call('hub/select', { id: home }))
    await Promise.all([closed, ended])
    await json(await rpc(session.id), 401)
    expect(await json(await call('session'))).toMatchObject({ desktopName: 'Home', workbench: 'ready' })
    await json(await call('hub/select', { id }))
    expect(await json(await call('session'))).toMatchObject({ id: session.id, workbench: 'ready' })
    const alternate = await call('hub/login', { account: 'alice', password: supplemental.split(':')[1] })
    await json(alternate)
    cookie = alternate.headers['set-cookie']![0]!.split(';')[0]!
    await json(await call('hub/select', { id: home, desktop: true }))
    await json(await call('hub/select', { id, desktop: true }))
    const active = await json(await call('session')) as { id: string }
    expect(active).toMatchObject({ desktopName: 'Office', workbench: 'ready' })
    await first.revokeDevice({ id: active.id })
    await json(await call('hub/select', { id }), 410)
    await json(await call('session'), 401)
    await json(await call('hub/logout', {}))
    await json(await call('session'), 401)
    await json(await call('hub/login', { account: bob }))
    const relogin = await call('hub/login', { account: 'bob', password: new URL(bob).searchParams.get('key') })
    await json(relogin)
    cookie = relogin.headers['set-cookie']![0]!.split(';')[0]!
    expect(await json(await call('hub/devices'))).toMatchObject({ account: 'bob', devices: [{ id: foreign }] })
    await json(await call('hub/select', { id }), 404)
    await json(await call('hub/select', { id: foreign, desktop: true }))
    expect(await json(await call('session'))).toMatchObject({ desktopName: 'Other', workbench: 'ready' })
    const custom = ' 自定义:账号@# 密码 '
    await json(await call('hub/password', { current: new URL(bob).searchParams.get('key'), password: custom }))
    await json(await call('hub/devices'), 401)
    await expect(other.hub.devices()).rejects.toThrow('拒绝')
    const customCode = await resolveHubLogin(hubSignIn('bob@' + hubRoute('127.0.0.1', port), custom).code, pin, probe)
    const { account: credentials, client } = await HubClient.signIn(customCode)
    expect(client.member).toBe('bob')
    await other.hub.logout()
    expect(await other.hub.login(customCode)).toMatchObject({ member: 'bob', enabled: false })
    expect(await other.hub.devices()).toEqual([])
    expect(JSON.stringify(credentials).includes(custom)).toBe(false)
    expect(await client.listDevices(credentials.key)).toEqual([])
    const updated = await call('hub/login', { account: 'bob', password: custom })
    await json(updated)
    cookie = updated.headers['set-cookie']![0]!.split(';')[0]!
    const ambiguous = 'A'.repeat(22)
    await json(await call('hub/password', { current: custom, password: ambiguous }))
    await expect(HubClient.signIn(customCode)).rejects.toThrow('拒绝')
    expect((await HubClient.signIn('bob@' + account!.split('@')[1] + ':' + ambiguous)).client.member).toBe('bob')
    const finalLogin = await call('hub/login', { account: 'bob', password: ambiguous })
    await json(finalLogin)
    cookie = finalLogin.headers['set-cookie']![0]!.split(';')[0]!
    execFileSync(executable!, [...args, '-disable-user', 'bob'], { stdio: 'ignore' })
    await vi.waitFor(async () => { await json(await call('hub/devices'), 401) }, { timeout: 8000, interval: 350 })
  } finally {
    await Promise.all([first.dispose(), second.dispose(), other.dispose()])
    await stop(server)
    await rm(root, { recursive: true, force: true })
  }
}, 45_000)
