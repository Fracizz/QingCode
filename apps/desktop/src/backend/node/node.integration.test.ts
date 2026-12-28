// T61 §8 验收：真实 Hub、真实打包的 server、两个独立状态目录上的节点，测试同时扮演手机和电脑。
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, createHmac, generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request, createServer as createHttpServer, type IncomingMessage } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, type TLSSocket } from 'node:tls'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import {
  ACCOUNT_DIRECT_ALPN, accountJoinProofMessage, accountLoginMessage,
  type AccountEnrollRequest, type AccountMember, type AccountStatement, type NodeStatus,
} from '@qn/protocol'
import { IpcClient } from '../../../../../packages/server/src/client'
import {
  accountIdOf, generateAccountKeyPair, newAccountMemberId, signAccountData, signAccountStatement, type AccountKeyPair,
} from '../../../../../packages/server/src/account/crypto'
import { addGrant, directFiles, writeConfig } from '../../../../../packages/server/src/direct/store'
import type { AccountHubAccess, AccountTargets } from '../account/core'
import { joinCode, joinCommit, newJoinToken } from '../account/joinRequests'
import { createNodeHttp, nodeEnroll, nodeJoinRequest } from '../account/nodeClient'
import { AccountService } from '../account/service'
import { openDirectPreview } from '../directPreview'
import { BackendRouter } from '../router'
import { offerServerUpdate } from '../serverUpgrade'
import { resolvePaths } from '../../../../../packages/server/src/paths'
import { recentUpgradeFailure } from '../../../../../packages/server/src/serverFallback'
import { SocketStream } from '../../../../../packages/server/src/socketStream'
import { HubClient, parseHubLoginCode } from '../mobile/hubClient'
import { ServerClient } from '../serverClient'

const executable = process.env.QN_HUB_TEST_BINARY

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port')
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return address.port
}

type Endpoint = { port: number; fp: string; servername?: string }

async function secureSocket(endpoint: Endpoint, alpn?: string[]): Promise<TLSSocket> {
  const socket = connect({
    host: '127.0.0.1', port: endpoint.port, rejectUnauthorized: false,
    ...(endpoint.servername ? { servername: endpoint.servername } : {}), ...(alpn ? { ALPNProtocols: alpn } : {}),
  })
  socket.setTimeout(8_000, () => socket.destroy(new Error('timeout')))
  socket.on('error', () => undefined)
  await once(socket, 'secureConnect')
  if (createHash('sha256').update(socket.getPeerCertificate().raw).digest('hex') !== endpoint.fp) {
    socket.destroy()
    throw new Error('certificate mismatch')
  }
  return socket
}

async function open(endpoint: Endpoint, path: string, body?: object, token?: string): Promise<IncomingMessage> {
  const socket = await secureSocket(endpoint)
  return new Promise((resolve, reject) => {
    const req = request({
      path, method: body ? 'POST' : 'GET', createConnection: () => socket,
      headers: { Host: 'qingcode-node', Connection: 'close', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    }, resolve)
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
}

async function call<T = Record<string, unknown>>(endpoint: Endpoint, path: string, body?: object, token?: string, expected = 200): Promise<T> {
  const response = await open(endpoint, path, body, token)
  let text = ''
  for await (const chunk of response) text += chunk
  expect({ path, status: response.statusCode, text: response.statusCode === expected ? '' : text })
    .toEqual({ path, status: expected, text: '' })
  return JSON.parse(text) as T
}

const failure = async (endpoint: Endpoint, path: string, body: object | undefined, status: number, code: string, token?: string) =>
  expect(await call(endpoint, path, body, token, status)).toMatchObject({ error: { code } })

type Phone = { memberId: string; key: AccountKeyPair; statements: AccountStatement[] }

async function loginBody(endpoint: Endpoint, accountId: string, phone: Phone, signFingerprint = endpoint.fp, signer = phone.key) {
  const { nonce } = await call<{ nonce: string }>(endpoint, '/account/challenge', { memberId: phone.memberId })
  const signature = signAccountData(signer.privateKey,
    accountLoginMessage({ accountId, fingerprint: signFingerprint, memberId: phone.memberId, nonce }))
  return { memberId: phone.memberId, nonce, signature, statements: phone.statements }
}

type Login = { token: string; memberId: string; statements: AccountStatement[]; lan: string[]; directToken?: string }

/** 读事件流直到出现指定内容。 */
function watch(response: IncomingMessage) {
  let text = ''
  let closed = false
  response.setEncoding('utf8')
  response.on('data', (chunk: string) => { text += chunk })
  response.on('error', () => undefined)
  response.on('close', () => { closed = true })
  return {
    contains: (value: string) => vi.waitFor(() => expect(text).toContain(value), { timeout: 8_000 }),
    count: (value: string) => text.split(value).length - 1,
    close: () => response.destroy(),
    closed: () => vi.waitFor(() => expect(closed).toBe(true), { timeout: 8_000 }),
  }
}

async function direct(endpoint: Endpoint, token: string, account = true) {
  const socket = await secureSocket(endpoint, account ? [ACCOUNT_DIRECT_ALPN] : undefined)
  socket.setTimeout(0)
  if (account) expect(socket.alpnProtocol).toBe(ACCOUNT_DIRECT_ALPN)
  let closed = false
  const client = await ServerClient.connect({
    stream: new SocketStream(socket), token, compress: true, clientName: 'test-desktop', clientVersion: '0.0.1',
    handlers: { onEvent() {}, onCodexRecv() {}, onClose: () => { closed = true } },
  })
  return { client, closed: () => vi.waitFor(() => expect(closed).toBe(true), { timeout: 8_000 }) }
}

function startNode(bundle: string, stateDir: string, env: NodeJS.ProcessEnv = {}) {
  let child: ChildProcess | undefined
  let ipc: IpcClient | undefined
  const paths = resolvePaths(stateDir)
  const events: Array<{ name: string; payload: unknown }> = []
  let onEvent: (name: string, payload: unknown) => void = () => undefined
  return {
    stateDir,
    events,
    listen(handler: typeof onEvent) { onEvent = handler },
    async start() {
      child = spawn(process.execPath, [bundle, 'daemon', '--state-dir', stateDir], {
        stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env, QN_NODE_LISTEN: '127.0.0.1:0' },
      })
      ipc = await vi.waitFor(() => IpcClient.connect(paths), { timeout: 20_000, interval: 200 })
      ipc.onFrame = (frame) => {
        if (frame.t !== 'evt') return
        events.push({ name: String(frame.name), payload: frame.payload })
        onEvent(String(frame.name), frame.payload)
      }
    },
    async rpc<T = unknown>(method: string, params?: unknown): Promise<T> {
      return await ipc!.request(method, params, 20_000) as T
    },
    send(msg: object) { ipc!.send({ t: 'codex.send', msg }) },
    async stop() {
      if (!child || child.exitCode !== null || child.signalCode) return
      const done = once(child, 'exit')
      await ipc?.request('server.shutdown', {}, 5_000).catch(() => undefined)
      const force = setTimeout(() => child?.kill(), 5_000)
      await done
      clearTimeout(force)
      ipc?.close()
    },
    async gatewayPid() {
      return Number((await readFile(join(stateDir, 'node', 'gateway.pid'), 'utf8')).trim())
    },
    async endpoint(): Promise<Endpoint> {
      return await vi.waitFor(async () => {
        const status = await ipc!.request('node.status', undefined, 5_000) as NodeStatus
        expect(status.running).toBe(true)
        return { port: Number(status.lan[0]!.split(':')[1]), fp: status.fingerprint! }
      }, { timeout: 15_000, interval: 200 })
    },
  }
}

it.runIf(executable)('两个节点独立接受账户成员登录、直连、撤销与重启', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qn-node-'))
  const outDir = join(root, 'bundle')
  const bundle = join(outDir, 'qn-server.cjs')
  const build = pathToFileURL(join(process.cwd(), 'packages/server/build.mjs')).href
  execFileSync(process.execPath, ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(build)}); await m.buildServerBundle(process.argv[1], '0.0.0')`, outDir], { stdio: 'ignore' })

  const a = startNode(bundle, join(root, 'a'))
  const b = startNode(bundle, join(root, 'b'))
  let hub: ChildProcess | undefined
  try {
    const port = await freePort()
    const hubArgs = ['-data', join(root, 'hub'), '-host', '127.0.0.1', '-listen', `127.0.0.1:${port}`, '-ports', String(port)]
    hub = spawn(executable!, hubArgs, { stdio: 'ignore' })
    const hubLogin = parseHubLoginCode(await vi.waitFor(() => execFileSync(executable!, [...hubArgs, '-login-code'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim(), { timeout: 5_000 }))
    const hubClient = new HubClient(hubLogin)

    // 电脑：账户密钥、节点登记和名单。
    const account = generateAccountKeyPair()
    const accountId = accountIdOf(account.publicKey)
    let seq = Date.now()
    const statements: AccountStatement[] = []
    const addMember = (member: Omit<AccountMember, 'seq' | 'addedAt'>): AccountStatement => {
      const statement = signAccountStatement(account.privateKey,
        { v: 1, account: accountId, type: 'member', member: { ...member, seq: ++seq, addedAt: seq } })
      statements.push(statement)
      return statement
    }
    const revoke = (id: string): AccountStatement => {
      const statement = signAccountStatement(account.privateKey, { v: 1, account: accountId, type: 'revoke', id, seq: ++seq })
      statements.push(statement)
      return statement
    }

    await a.start()
    await b.start()
    const nodes = []
    for (const [node, name] of [[a, 'NodeA'], [b, 'NodeB']] as const) {
      const { fingerprint } = await node.rpc<{ fingerprint: string }>('node.prepare')
      const memberId = newAccountMemberId()
      const registration = await vi.waitFor(() => hubClient.registerDevice(hubLogin.key, { name, fingerprint }),
        { timeout: 8_500, interval: 550 })
      addMember({ id: memberId, kind: 'node', name, fingerprint })
      nodes.push({ node, name, memberId, fingerprint, registration })
    }
    for (const { node, name, memberId, registration: { device, secret } } of nodes) {
      const status = await node.rpc<NodeStatus>('node.enable', {
        accountPublicKey: account.publicKey, memberId, name,
        hub: { host: hubLogin.host, port: hubLogin.port, fingerprint: hubLogin.fingerprint },
        device: { id: device.id, host: device.host, port: device.port }, secret, statements, autostart: false,
      })
      expect(status).toMatchObject({ enabled: true, running: true, accountId, memberId, autostart: false })
    }
    const [nodeA, nodeB] = nodes as [typeof nodes[number], typeof nodes[number]]
    let lanA = await a.endpoint()
    let lanB = await b.endpoint()

    // 只有 A 上的桌面处理加入请求。
    const codes = new Set(['join-1', 'join-2'])
    await a.rpc('node.enroll.listen')
    a.listen((name, payload) => {
      if (name !== 'node.enroll.request') return
      const { id, request: enroll } = payload as { id: string; request: AccountEnrollRequest }
      void (async () => {
        if (!codes.delete(enroll.code)) {
          await a.rpc('node.enroll.reply', { id, ok: false, error: { code: 'invalid_code', message: '加入码无效' } })
          return
        }
        const memberId = newAccountMemberId()
        addMember({ id: memberId, kind: enroll.kind, name: enroll.name, publicKey: enroll.publicKey })
        await a.rpc('node.roster.merge', { statements })
        await a.rpc('node.enroll.reply', { id, ok: true, result: { accountPublicKey: account.publicKey, memberId, statements } })
      })()
    })
    const enrollPhone = async (code: string): Promise<Phone> => {
      const key = generateAccountKeyPair()
      const joined = await call<{ memberId: string; statements: AccountStatement[] }>(lanA, '/account/enroll',
        { code, kind: 'phone', name: 'Phone', publicKey: key.publicKey })
      return { memberId: joined.memberId, key, statements: joined.statements }
    }

    // §8.1 加入、直连两个节点、列项目、发起 RPC、收事件。
    expect(await call(lanA, '/probe')).toMatchObject({ account: accountId, memberId: nodeA.memberId, desktopName: 'NodeA' })
    const phone = await enrollPhone('join-1')
    const loginA = await call<Login>(lanA, '/account/login', await loginBody(lanA, accountId, phone))
    const loginB = await call<Login>(lanB, '/account/login', await loginBody(lanB, accountId, phone))
    expect(loginA.memberId).toBe(nodeA.memberId)
    expect(loginB.lan).toEqual([`127.0.0.1:${lanB.port}`])
    expect(loginA.directToken).toBeUndefined()
    const rpc = <T>(endpoint: Endpoint, token: string, method: string, params?: object) =>
      call<T>(endpoint, '/rpc', { method, ...(params ? { params } : {}) }, token)
    for (const [endpoint, login, name] of [[lanA, loginA, 'NodeA'], [lanB, loginB, 'NodeB']] as const) {
      expect(await rpc(endpoint, login.token, 'targets.list')).toMatchObject([{ id: 'local', kind: 'local', name }])
      expect(await rpc(endpoint, login.token, 'projects.list', { targetId: 'local' })).toEqual([])
      expect(await rpc(endpoint, login.token, 'server.req', { targetId: 'local', method: 'ping', params: {} }))
        .toHaveProperty('serverVersion')
      expect(await rpc(endpoint, login.token, 'mobile.agents')).toHaveProperty('terminalEnabled', false)
      expect(await rpc(endpoint, login.token, 'server.req', {
        targetId: 'local', method: 'codex.status', params: { chatActivity: 'all' },
      })).toMatchObject({ chatActive: false, activeTurns: 0, running: false })
    }
    const events = watch(await open(lanA, '/events', undefined, loginA.token))
    await events.contains('ping')
    await a.rpc('ui.open', { path: '/not-for-phone' })
    await a.rpc('ui.notify', { title: 'Agent', body: 'lan-reminder' })
    await events.contains('lan-reminder')
    expect(events.count('lan-reminder')).toBe(1)
    expect(events.count('/not-for-phone')).toBe(0)
    // 手机只打开 A 的事件流。两台机器上的模拟 Agent 同时运行时，B 也必须可见。
    const codexPath = JSON.stringify([process.execPath, join(process.cwd(), 'packages/server/test/fake-codex.mjs')])
    for (const node of [a, b]) {
      await node.rpc('codex.open', { codexPath })
      node.send({ id: 7, method: 'thread/start', params: { cwd: root } })
    }
    const activity = (endpoint: Endpoint, token: string) => rpc<{ chatActive: boolean }>(endpoint, token,
      'server.req', { targetId: 'local', method: 'codex.status', params: { chatActivity: 'all' } }).then((s) => s.chatActive)
    const check = (expected: boolean[]) => vi.waitFor(async () => {
      expect(await Promise.all([activity(lanA, loginA.token), activity(lanB, loginB.token)])).toEqual(expected)
    }, { timeout: 5000 })
    await check([true, true])
    a.send({ id: 'approval-1', result: { decision: 'decline' } })
    await check([false, true])
    b.send({ id: 'approval-1', result: { decision: 'decline' } })
    await check([false, false])
    await rpc(lanA, loginA.token, 'server.req', { targetId: 'local', method: 'thread.unread.set', params: { threadId: 'thread-mesh', unread: true } })
    await events.contains('thread-mesh')
    expect(await a.rpc('node.status')).toMatchObject({ links: [{ memberId: phone.memberId, via: 'lan' }] })
    const saved = await rpc<{ id: string; path: string }>(lanA, loginA.token, 'projects.save', { targetId: 'local', path: join(root, 'project'), name: 'demo', trusted: true })
    expect(saved).toMatchObject({ targetId: 'local', name: 'demo', trusted: false })
    expect(await a.rpc('node.projects.list')).toMatchObject({ projects: [{ name: 'demo', trusted: false }] })
    const scope = { targetId: 'local', id: saved.id, path: saved.path }
    await rpc(lanA, loginA.token, 'mobile.projects.manage', { ...scope, action: 'hide', trusted: true })
    expect(await rpc(lanA, loginA.token, 'projects.list')).toEqual([])
    expect(await a.rpc('node.projects.list')).toMatchObject({ projects: [{ id: saved.id, hidden: true, trusted: false }] })
    expect(await rpc(lanA, loginA.token, 'projects.save', { ...scope, hidden: false, trusted: true }))
      .toMatchObject({ id: saved.id, trusted: false })
    await rpc(lanA, loginA.token, 'mobile.projects.manage', { ...scope, action: 'trust' })
    expect(await rpc(lanA, loginA.token, 'projects.list')).toMatchObject([{ id: saved.id, trusted: true }])
    expect(await a.rpc('node.projects.list')).toMatchObject({ projects: [{ id: saved.id, trusted: true, trustedFromMobile: true }] })
    await rpc(lanA, loginA.token, 'mobile.projects.manage', { ...scope, action: 'remove' })
    expect(await a.rpc('node.projects.list')).toEqual({ projects: [], removedByMobile: [saved.path] })
    const readded = await rpc<{ id: string; path: string }>(lanA, loginA.token, 'mobile.projects.add', { targetId: 'local', path: saved.path, trusted: true })
    expect(readded).toMatchObject({ targetId: 'local', path: saved.path, trusted: true })
    expect(readded.id).not.toBe(saved.id)
    await expect(rpc(lanA, loginA.token, 'mobile.projects.add', { targetId: 'local', path: saved.path, trusted: false }))
      .resolves.toEqual(readded)
    expect(await a.rpc('node.projects.list')).toMatchObject({ projects: [{ id: readded.id, trusted: true, addedFromMobile: true }] })
    await events.contains('"name":"projects.changed"')
    await failure(lanA, '/pair', { code: 'x' }, 404, 'not_found')
    await failure(lanA, '/rpc', { method: 'server.req', params: { targetId: 'local', method: 'node.disable' } }, 403, 'forbidden', loginA.token)

    // 经 Hub 的同一套接口。
    const throughHub = (node: typeof nodeB): Endpoint =>
      ({ port, fp: node.fingerprint, servername: node.registration.device.host })
    await vi.waitFor(() => call(throughHub(nodeB), '/probe'), { timeout: 35_000, interval: 500 })
    const viaHub = await call<Login>(throughHub(nodeB), '/account/login', await loginBody(throughHub(nodeB), accountId, phone))
    expect(await rpc(throughHub(nodeB), viaHub.token, 'targets.list')).toMatchObject([{ name: 'NodeB' }])
    await b.rpc('ui.notify', { body: 'offline-reminder' })
    const hubEvents = watch(await open(throughHub(nodeB), '/events', undefined, viaHub.token))
    await hubEvents.contains('ping')
    await b.rpc('ui.notify', { body: 'hub-reminder' })
    await hubEvents.contains('hub-reminder')
    expect(hubEvents.count('hub-reminder')).toBe(1)
    expect(hubEvents.count('offline-reminder')).toBe(0)
    expect(events.count('hub-reminder')).toBe(0)
    hubEvents.close()
    await hubEvents.closed()
    // 重新登录只换令牌。
    await failure(lanB, '/rpc', { method: 'targets.list' }, 401, 'unauthorized', loginB.token)

    // 电脑成员拿到直连授权，经 ALPN 直达 daemon，按直连来源受限。
    const desktopKey = generateAccountKeyPair()
    const desktop: Phone = { memberId: newAccountMemberId(), key: desktopKey, statements: [] }
    desktop.statements = [addMember({ id: desktop.memberId, kind: 'desktop', name: 'Laptop', publicKey: desktopKey.publicKey })]
    const desktopLogin = await call<Login>(lanB, '/account/login', await loginBody(lanB, accountId, desktop))
    expect(desktopLogin.directToken).toMatch(/^[0-9a-f]{64}$/)
    const session = await direct(lanB, desktopLogin.directToken!)
    expect(await session.client.request('node.status')).toMatchObject({ enabled: true, memberId: nodeB.memberId })
    await expect(session.client.request('node.disable')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(session.client.request('node.projects.add', { path: join(root, 'direct'), trusted: true })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(session.client.request('node.projects.manage', { path: saved.path, id: saved.id, action: 'trust' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(session.client.request('server.shutdown', {})).rejects.toMatchObject({ code: 'forbidden' })
    expect(await session.client.request('node.projects.apply', { ops: [{ op: 'upsert',
      project: { path: join(root, 'direct'), name: 'direct', trusted: true, lastOpenedAt: 1 } }] }))
      .toMatchObject({ projects: [{ name: 'direct', trusted: false }] })
    await vi.waitFor(() => call(throughHub(nodeB), '/probe'), { timeout: 10_000, interval: 500 })
    const relayed = await direct(throughHub(nodeB), desktopLogin.directToken!)
    expect(await relayed.client.request('ping')).toHaveProperty('serverVersion')
    const dev = createHttpServer((req, res) => req.pipe(res))
    dev.listen(0, '127.0.0.1')
    await once(dev, 'listening')
    const preview = new AbortController()
    try {
      const address = dev.address()
      if (!address || typeof address === 'string') throw new Error('Missing dev port')
      const endpoint = throughHub(nodeB)
      const [project] = await rpc<Array<{ id: string }>>(endpoint, viaHub.token, 'projects.list', { targetId: 'local' })
      const params = { action: 'open', projectId: project!.id, targetId: 'local', address: String(address.port) }
      await failure(endpoint, '/rpc', { method: 'mobile.preview', params }, 403, 'terminal_disabled', viaHub.token)
      await b.rpc('node.prefs.put', { settings: { terminalEnabled: true } })
      await vi.waitFor(async () => expect(await rpc(endpoint, viaHub.token, 'mobile.agents')).toMatchObject({ terminalEnabled: true }))
      const { id } = await rpc<{ id: string }>(endpoint, viaHub.token, 'mobile.preview', params)
      const phoneStream = await secureSocket(endpoint)
      try {
        const switched = once(phoneStream, 'data')
        phoneStream.write(`GET /preview HTTP/1.1\r\nHost: node\r\nConnection: Upgrade\r\nUpgrade: qn-preview\r\nX-QingCode-Preview: ${id}\r\n\r\n`)
        expect(String((await switched)[0])).toContain('101 Switching Protocols')
        const html = once(phoneStream, 'data')
        phoneStream.write('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 6\r\n\r\nmobile')
        expect(String((await html)[0])).toContain('mobile')
        const closed = once(phoneStream, 'close')
        await rpc(endpoint, viaHub.token, 'mobile.preview', { action: 'close', id })
        await closed
      } finally {
        phoneStream.destroy()
        await b.rpc('node.prefs.put', { settings: { terminalEnabled: false } })
      }
      for (const link of [session.client, relayed.client]) {
        const port = await openDirectPreview(link, { port: address.port }, preview.signal, () => preview.abort())
        const body = Buffer.alloc(520_000, 0xfb)
        const response = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body, signal: AbortSignal.timeout(8000) })
        expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true)
      }
    } finally {
      preview.abort()
      dev.closeAllConnections()
      dev.close()
    }
    // 在线成员合并手机与直连电脑，名单接口一并带回。
    expect(await call(lanB, '/account/roster', { statements: [] }, desktopLogin.token)).toMatchObject({ links: [{ memberId: desktop.memberId }] })
    relayed.client.close()

    // §8.2 拒绝。
    const forged = await loginBody(lanA, accountId, phone, lanA.fp, generateAccountKeyPair())
    await failure(lanA, '/account/login', forged, 401, 'account_denied')
    const replay = await loginBody(lanA, accountId, phone)
    loginA.token = (await call<Login>(lanA, '/account/login', replay)).token
    await failure(lanA, '/account/login', replay, 401, 'account_denied')
    await failure(lanB, '/account/login', await loginBody(lanB, accountId, phone, lanA.fp), 401, 'account_denied')
    const stranger = generateAccountKeyPair()
    const outsider: Phone = { memberId: newAccountMemberId(), key: generateAccountKeyPair(), statements: [] }
    outsider.statements = [signAccountStatement(stranger.privateKey, { v: 1, account: accountId, type: 'member',
      member: { id: outsider.memberId, kind: 'phone', name: 'x', publicKey: outsider.key.publicKey, seq: ++seq, addedAt: seq } })]
    await failure(lanA, '/account/login', await loginBody(lanA, accountId, outsider), 401, 'account_revoked')
    const enrollAgain = { code: 'join-1', kind: 'phone', name: 'Phone', publicKey: generateAccountKeyPair().publicKey }
    await failure(lanA, '/account/enroll', enrollAgain, 401, 'invalid_code')
    await failure(lanB, '/account/enroll', enrollAgain, 403, 'forbidden')
    await failure(lanA, '/account/roster', { statements: [] }, 401, 'unauthorized', randomUUID())

    // §8.3 节点离线时加入的手机，上线后凭自带声明登录。
    await b.stop()
    const late = await enrollPhone('join-2')
    await b.start()
    lanB = await b.endpoint()
    const lateLogin = await call<Login>(lanB, '/account/login', await loginBody(lanB, accountId, late))
    expect(await rpc(lanB, lateLogin.token, 'projects.list', { targetId: 'local' })).toMatchObject([{ name: 'direct' }])
    expect(await call(lanB, '/account/roster', { statements: [] }, lateLogin.token)).toMatchObject({ lan: [`127.0.0.1:${lanB.port}`] })

    // §8.6 网关崩溃后自动重启，原令牌继续有效。
    const before = await a.gatewayPid()
    process.kill(before)
    await vi.waitFor(async () => expect(await a.gatewayPid()).not.toBe(before), { timeout: 15_000, interval: 250 })
    lanA = await a.endpoint()
    expect(await rpc(lanA, loginA.token, 'targets.list')).toMatchObject([{ name: 'NodeA' }])

    // §8.4 撤销后立即断开事件流和令牌，直连会话一并关闭。
    const stream = watch(await open(lanA, '/events', undefined, loginA.token))
    await stream.contains('ping')
    await a.rpc('node.roster.merge', { statements: [revoke(phone.memberId)] })
    await stream.closed()
    await failure(lanA, '/rpc', { method: 'targets.list' }, 401, 'unauthorized', loginA.token)
    await failure(lanA, '/account/challenge', { memberId: phone.memberId }, 401, 'account_revoked')

    const live = await direct(lanB, (await call<Login>(lanB, '/account/login', await loginBody(lanB, accountId, desktop))).directToken!)
    await b.rpc('node.roster.merge', { statements: [revoke(desktop.memberId)] })
    await live.closed()
    await expect(direct(lanB, desktopLogin.directToken!)).rejects.toThrow()

    // 节点自己被撤销时停止网关。
    await b.rpc('node.roster.merge', { statements: [revoke(nodeB.memberId)] })
    await vi.waitFor(async () => expect(await b.rpc('node.status'))
      .toMatchObject({ enabled: false, running: false, hub: 'revoked' }), { timeout: 10_000, interval: 250 })
    await expect(open(lanB, '/probe')).rejects.toThrow()
    expect(await a.rpc('node.disable')).toMatchObject({ enabled: false, running: false, hub: 'disabled' })
  } finally {
    await Promise.all([a.stop(), b.stop()])
    if (hub && hub.exitCode === null) {
      const done = once(hub, 'exit')
      hub.kill()
      await done
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}, 240_000)

// 两种入口都走真实 TLS 和真实进程替换。屏蔽目标机公网 fetch，确保测试只走桌面中转。
it.runIf(process.platform === 'linux').each(['tls', 'tls-rollback', ...(executable ? ['hub'] : [])])(
  '签名更新通过 %s 等待任务结束，切换或回滚后保留授权',
  async (transport) => {
    const root = await mkdtemp(join(tmpdir(), 'qn-signed-'))
    const state = join(root, 'state')
    const old = join(root, 'old')
    const bundle = join(old, 'qn-server.cjs')
    const resources = join(root, 'resources')
    const serverDir = join(resources, 'server')
    const build = pathToFileURL(join(process.cwd(), 'packages/server/build.mjs')).href
    const keys = generateKeyPairSync('ed25519')
    const env = { ...process.env, QINGCODE_SERVER_UPDATE_PUBLIC_KEY:
      keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }
    const run = (source: string) => execFileSync(process.execPath, ['--input-type=module', '-e',
      `import * as m from ${JSON.stringify(build)}; ${source}`, root], { env, stdio: 'ignore' })
    const stub = join(root, 'offline.cjs')
    const node = startNode(bundle, state, { NODE_OPTIONS: `--require=${stub}` })
    let hub: ChildProcess | undefined
    let next: IpcClient | undefined
    try {
      const rollback = transport === 'tls-rollback'
      await writeFile(stub, [
        "globalThis.fetch = async () => { throw new Error('offline') }",
        rollback ? "if (process.argv[2] === 'daemon' && process.argv[1].includes('/bin/0.0.0-')) process.exit(1)" : '',
      ].join('\n'))
      run("await m.buildServerBundle(process.argv[1]+'/old', '0.0.0-beta.1'); await m.buildServerBundle(process.argv[1]+'/new', '0.0.0')")
      execFileSync(process.execPath, ['scripts/sign-server-update.mjs', join(root, 'new'), join(root, 'signed')], {
        env: { ...env, QINGCODE_SERVER_SIGNING_KEY: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') },
        stdio: 'ignore',
      })
      run("await m.installSignedServer(process.argv[1]+'/signed', process.argv[1]+'/resources/server', '0.0.0')")
      const manifest = await readFile(join(serverDir, 'qn-server-update.json'), 'utf8')
      const { runtimeVersion } = JSON.parse(await readFile(join(serverDir, 'qn-server.json'), 'utf8'))
      const port = await freePort()
      await node.start()
      let endpoint: Endpoint
      let token: string
      if (transport !== 'hub') {
        const files = directFiles(state)
        writeConfig(files, { listen: `127.0.0.1:${port}`, allowPublic: false })
        token = addGrant(files, 'test').token
        endpoint = { port, fp: (await node.rpc<{ fingerprint: string }>('direct.reload')).fingerprint }
      } else {
        const args = ['-data', join(root, 'hub'), '-host', '127.0.0.1', '-listen', `127.0.0.1:${port}`, '-ports', String(port)]
        hub = spawn(executable!, args, { stdio: 'ignore' })
        const login = parseHubLoginCode(await vi.waitFor(() => execFileSync(executable!, [...args, '-login-code'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(), { timeout: 5_000 }))
        const account = generateAccountKeyPair()
        const accountId = accountIdOf(account.publicKey)
        const { fingerprint } = await node.rpc<{ fingerprint: string }>('node.prepare')
        const memberId = newAccountMemberId()
        const name = 'TestNode'
        const client = new HubClient(login)
        const { device, secret } = await vi.waitFor(() => client.registerDevice(login.key, { name, fingerprint }),
          { timeout: 8_500, interval: 550 })
        const desktop: Phone = { memberId: newAccountMemberId(), key: generateAccountKeyPair(), statements: [] }
        const now = Date.now()
        const statements = [
          signAccountStatement(account.privateKey, { v: 1, account: accountId, type: 'member',
            member: { id: memberId, kind: 'node', name, fingerprint, addedAt: now, seq: now } }),
          signAccountStatement(account.privateKey, { v: 1, account: accountId, type: 'member',
            member: { id: desktop.memberId, kind: 'desktop', name: 'TestDesktop', publicKey: desktop.key.publicKey, addedAt: now, seq: now + 1 } }),
        ]
        await node.rpc('node.enable', {
          accountPublicKey: account.publicKey, memberId, name, hub: { host: login.host, port, fingerprint: login.fingerprint },
          device: { id: device.id, host: device.host, port: device.port }, secret, statements, autostart: false,
        })
        endpoint = { port, fp: fingerprint, servername: device.host }
        await vi.waitFor(() => call(endpoint, '/probe'), { timeout: 35_000, interval: 500 })
        token = (await call<Login>(endpoint, '/account/login', await loginBody(endpoint, accountId, desktop))).directToken!
      }
      const session = await direct(endpoint, token, transport === 'hub')
      const client = session.client
      await expect(client.request('server.shutdown')).rejects.toMatchObject({ code: 'forbidden' })
      await expect(client.request('server.update', { manifest: manifest.replace('0.0.0', '9.9.9') }))
        .rejects.toMatchObject({ code: 'invalid_update' })
      await expect(client.request('server.update', { manifest, archive: 'YWJj' })).rejects.toMatchObject({ code: 'invalid_update' })
      const { runId } = await node.rpc<{ runId: string }>('run.start', { cwd: root, task: { type: 'command', target: 'sleep 30' } })
      const link = { request: client.request.bind(client), close() {}, codexSend() {} }
      expect(await offerServerUpdate(link, resources, runtimeVersion, () => true)).toBe('queued')
      await new Promise((resolve) => setTimeout(resolve, 5_300))
      expect((await client.request('ping') as { serverVersion: string }).serverVersion).toContain('0.0.0-beta.1')
      await node.rpc('run.stop', { runId })
      await session.closed()
      next = await vi.waitFor(() => IpcClient.connect(resolvePaths(state)), { timeout: 15_000, interval: 200 })
      const expected = rollback ? client.serverVersion : runtimeVersion
      expect(next.serverVersion).toBe(expected)
      if (rollback) await vi.waitFor(() => {
        expect(recentUpgradeFailure(resolvePaths(state).runDir, runtimeVersion)).toBeTruthy()
      }, { timeout: 5_000 })
      const restored = await vi.waitFor(() => direct(endpoint, token, transport === 'hub'), { timeout: 35_000, interval: 500 })
      expect(restored.client.serverVersion).toBe(expected)
      expect(await restored.client.request('server.update', { manifest })).toEqual({ status: rollback ? 'cooldown' : 'current' })
      restored.client.close()
      await new Promise((resolve) => setTimeout(resolve, 1_200))
    } finally {
      if (!next) next = await IpcClient.connect(resolvePaths(state)).catch(() => undefined)
      await node.stop()
      await next?.request('server.shutdown', {}, 2_000).catch(() => undefined)
      next?.close()
      hub?.kill()
      await new Promise((resolve) => setTimeout(resolve, 350))
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
    }
  }, 105_000,
)

it.runIf(executable)('登录同一个 Hub 的新电脑和手机申请加入，核对数字并允许后生效', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qn-join-'))
  const outDir = join(root, 'bundle')
  const bundle = join(outDir, 'qn-server.cjs')
  const build = pathToFileURL(join(process.cwd(), 'packages/server/build.mjs')).href
  execFileSync(process.execPath, ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(build)}); await m.buildServerBundle(process.argv[1], '0.0.0')`, outDir], { stdio: 'ignore' })
  const port = await freePort()
  const hubArgs = ['-data', join(root, 'hub'), '-host', '127.0.0.1', '-listen', `127.0.0.1:${port}`, '-ports', String(port)]
  const hub = spawn(executable!, hubArgs, { stdio: 'ignore' })
  const services: AccountService[] = []
  const nodes: ReturnType<typeof startNode>[] = []
  try {
    // 普通用户的设备在 Hub 列表里带用户名，不能被当成别人的。
    const login = parseHubLoginCode(await vi.waitFor(() => execFileSync(executable!, [...hubArgs, '-login-code', '-user', 'alice'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim(), { timeout: 5_000 }))
    const client = new HubClient(login)
    // 新用户最多 5 秒后生效。
    await vi.waitFor(() => client.listDevices(login.key), { timeout: 8_000, interval: 300 })
    const loginProof = (message: string) => createHmac('sha256', login.key).update(message).digest('base64url')
    const access: AccountHubAccess = {
      status: () => ({ endpoint: `127.0.0.1:${port}` }),
      accountHub: () => ({ host: login.host, port: login.port, fingerprint: login.fingerprint }),
      loginProof,
      registerNode: (node) => client.registerDevice(login.key, node),
      revoke: (id) => client.revokeDevice(login.key, id),
      devices: () => client.listDevices(login.key),
    }
    const http = createNodeHttp()
    const computer = async (name: string) => {
      const node = startNode(bundle, join(root, name))
      nodes.push(node)
      await node.start()
      const router = new BackendRouter()
      router.register('target.connect', () => router.emit('target.state', { id: 'local', state: 'ready' }))
      const only = (id: string) => id === 'local'
      const targets: AccountTargets = {
        connectLocal: async () => { await router.invoke('target.connect', { id: 'local' }) },
        closeInternal: () => undefined,
        state: (id) => only(id) ? 'ready' : 'idle',
        connectionOrigin: (id) => only(id) ? 'ipc' : null,
        connectionRoute: (id) => only(id) ? 'local' : null,
        request: (_id, method, params) => node.rpc(method, params),
        requestAdmin: (_id, method, params) => node.rpc(method, params),
        updateTarget: () => undefined,
      }
      const service = new AccountService({
        userData: join(root, `${name}-data`), router, targets, http, hub: async () => access, joinPollMs: 100,
        cipher: { encrypt: async (text) => text, decrypt: async (text) => text },
        pairings: { pairedAt: async () => null, revoke: async () => undefined },
        hostname: () => name, now: Date.now,
      }, 3_600_000)
      services.push(service)
      node.listen((event, payload) => { if (event === 'node.enroll.request') service.handleEnrollRequest(payload) })
      service.start()
      return { service, router, node }
    }
    const office = await computer('office')
    const laptop = await computer('laptop')
    await expect(office.service.autoCreate()).resolves.toEqual({ result: 'created' })
    office.router.emit('target.state', { id: 'local', state: 'ready' })
    await vi.waitFor(async () => expect((await access.devices())[0]).toMatchObject({ online: true, user: 'alice' }), { timeout: 8_000, interval: 200 })
    const prompt = () => vi.waitFor(async () => {
      const [item] = (await office.service.status()).joinRequests ?? []
      expect(item).toBeDefined()
      return item!
    }, { timeout: 5_000 })

    await expect(laptop.service.autoCreate()).resolves.toEqual({ result: 'exists' })
    const ticket = await laptop.service.requestJoin()
    const asked = await prompt()
    expect(ticket.peers).toEqual([{ name: 'office', code: asked.code }])
    const joining = laptop.service.confirmJoin()
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect((await laptop.service.status()).state).toBe('none')
    await office.service.answerJoin(asked.id, true)
    await expect(joining).resolves.toMatchObject({ state: 'ready' })
    // 两个节点在同一台机器上，系统主机名相同，按客户端名称区分。
    await vi.waitFor(async () => {
      const { machines, clients } = await office.service.status()
      expect(machines).toHaveLength(2)
      expect(clients.map((item) => item.name).sort()).toEqual(['laptop', 'office'])
    }, { timeout: 8_000 })
    expect(await laptop.service.recoveryCode()).toEqual(await office.service.recoveryCode())

    // 手机走同样的流程，但拿不到账户密钥。登录码不同的设备连提示都不会弹出。
    const local = (await office.service.status()).machines.find((item) => item.local)!
    const device = (await access.devices()).find((item) => item.fingerprint === local.fingerprint)
    const endpoint = { fingerprint: device!.fingerprint, routes: [{ host: device!.host, port: device!.port }] }
    const phone = { member: 'phone' as const, name: 'Pixel', publicKey: generateAccountKeyPair().publicKey }
    const nonce = newJoinToken()
    const commit = joinCommit(phone, nonce)
    await expect(nodeJoinRequest(http, endpoint, { kind: 'open', ...phone, commit, proof: 'x'.repeat(43) })).rejects.toMatchObject({ code: 'denied', status: 403 })
    const opened = (await nodeJoinRequest(http, endpoint, { kind: 'open', ...phone, commit, proof: loginProof(accountJoinProofMessage(endpoint.fingerprint, commit)) }))!
    await nodeJoinRequest(http, endpoint, { kind: 'reveal', id: opened.id, nonce })
    const phonePrompt = await prompt()
    expect(phonePrompt).toMatchObject({ kind: 'phone', name: 'Pixel', code: joinCode({
      commit, nonce, peerNonce: opened.nonce, accountPublicKey: opened.accountPublicKey, fingerprint: endpoint.fingerprint,
    }) })
    const claim = { code: opened.id, kind: 'phone' as const, name: phone.name, publicKey: phone.publicKey }
    await expect(nodeEnroll(http, endpoint, claim)).rejects.toMatchObject({ code: 'pending', status: 409 })
    await office.service.answerJoin(phonePrompt.id, true)
    const enrolled = await nodeEnroll(http, endpoint, claim)
    expect(enrolled.accountPublicKey).toBe(opened.accountPublicKey)
    expect(enrolled).not.toHaveProperty('accountPrivateKey')
    await expect(nodeEnroll(http, endpoint, claim)).rejects.toMatchObject({ code: 'invalid_code', status: 401 })
  } finally {
    for (const service of services) {
      service.dispose()
      await service.idle()
    }
    for (const node of nodes) await node.stop()
    hub.kill()
    await new Promise((resolve) => setTimeout(resolve, 350))
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
}, 90_000)
