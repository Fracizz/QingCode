import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import { connect } from 'node:tls'
import { setTimeout as sleep } from 'node:timers/promises'
import { ACCOUNT_DIRECT_ALPN, accountLoginMessage, parseAccountInvite } from '@qn/protocol'
import { accountIdOf, generateAccountKeyPair, signAccountData } from '../../src/account/crypto'
import { SocketStream } from '../../src/socketStream'
import { mergeAccount } from '../../../../apps/desktop/src/backend/account/roster'
import { ServerClient } from '../../../../apps/desktop/src/backend/serverClient'

export async function wait(label, read, ms = 25_000) {
  const deadline = Date.now() + ms
  do {
    const result = await read()
    if (result) return result
    await sleep(40)
  } while (Date.now() < deadline)
  throw new Error('timeout ' + label)
}

// 短连接每次会触发 Hub 的 wait 和 stream。按控制面每秒 12 次的预算安排，避免压测干扰送达验收。
let nextConnection = 0

// IP 共享端口由 SNI 选节点，发送任何数据前核对加入链接固定的节点证书。
async function socketFor(endpoint, direct = false) {
  const now = performance.now()
  const start = Math.max(now, nextConnection)
  nextConnection = start + 180
  if (start > now) await sleep(start - now)
  const socket = connect({ host: '127.0.0.1', localAddress: endpoint.localAddress, port: endpoint.port, servername: endpoint.host,
    rejectUnauthorized: false, ALPNProtocols: direct ? [ACCOUNT_DIRECT_ALPN] : undefined })
  socket.setTimeout(30_000, () => socket.destroy(new Error('timeout TLS')))
  socket.on('error', () => {})
  await once(socket, 'secureConnect')
  if (endpoint.localAddress && socket.localAddress !== endpoint.localAddress) {
    socket.destroy()
    throw new Error('wrong network source')
  }
  const fingerprint = createHash('sha256').update(socket.getPeerCertificate().raw).digest('hex')
  if (fingerprint !== endpoint.fp || (direct && socket.alpnProtocol !== ACCOUNT_DIRECT_ALPN)) {
    socket.destroy()
    throw new Error('wrong Hub route')
  }
  return socket
}

async function http(endpoint, path, body, token, eventClient) {
  const socket = await socketFor(endpoint)
  const req = request({ path, method: body ? 'POST' : 'GET', createConnection: () => socket,
    headers: { Host: 'qingcode-node', Connection: 'close',
      ...(token && { Authorization: 'Bearer ' + token }), ...(eventClient && { 'X-QingCode-Event-Client': eventClient }) } })
  const response = once(req, 'response')
  req.end(body && JSON.stringify(body))
  const [res] = await response
  if (res.statusCode !== 200) {
    res.destroy()
    throw new Error((body?.method ?? path) + ' HTTP ' + res.statusCode)
  }
  if (path === '/events') return res
  let text = ''
  for await (const chunk of res.setEncoding('utf8')) text += chunk
  return JSON.parse(text)
}

export async function probe(endpoint) {
  return http(endpoint, '/probe')
}

export async function join(invite, kind, name = 'Test ' + kind, node) {
  const endpoint = parseAccountInvite(invite)
  assert.ok(endpoint, 'invalid invite')
  const key = generateAccountKeyPair()
  const enrollment = await http(endpoint, '/account/enroll', {
    kind, code: endpoint.code, name, publicKey: key.publicKey, node,
  })
  const { memberId, accountPublicKey, statements } = enrollment
  const identity = { memberId, accountPublicKey, key }
  const session = await loginAt(identity, endpoint, statements)
  return { ...session, node: enrollment.node }
}

// 各设备用自己的成员密钥登录，目标节点的路由和证书只从验签后的名单获取。
export async function discover(session) {
  const { statements } = await http(session.endpoint, '/account/roster', { statements: session.statements }, session.token)
  const account = mergeAccount(session.identity.accountPublicKey, statements)
  return account.roster.members.filter((item) => item.kind === 'node').map((node) => ({
    ...node,
    login(localAddress) {
      const endpoint = { ...node.routes[0], fp: node.fingerprint, localAddress }
      // 同一成员再次登录会使之前的令牌失效，入口节点复用加入时的会话。
      if (node.fingerprint === session.endpoint.fp) return { ...session, endpoint }
      return loginAt(session.identity, endpoint, account.statements, node.id)
    },
  }))
}

async function loginAt(identity, endpoint, statements, targetId) {
  const { memberId, accountPublicKey, key } = identity
  const { nonce } = await http(endpoint, '/account/challenge', { memberId })
  const signature = signAccountData(key.privateKey, accountLoginMessage({
    accountId: accountIdOf(accountPublicKey), fingerprint: endpoint.fp, memberId, nonce,
  }))
  const login = await http(endpoint, '/account/login', { memberId, nonce, signature, statements })
  assert.equal(login.accountPublicKey, accountPublicKey, 'wrong account')
  if (targetId) assert.equal(login.memberId, targetId, 'wrong node')
  return { endpoint, memberId, identity, statements: login.statements, token: login.token, directToken: login.directToken }
}

export async function desktop(session, agent, { open = false } = {}) {
  const socket = await socketFor(session.endpoint, true)
  const messages = []
  const client = await ServerClient.connect({
    stream: new SocketStream(socket), token: session.directToken, compress: true,
    handlers: { onClose() {}, onEvent() {}, onCodexRecv(seq, msg, kind, replay) {
      if (kind === agent && !replay) messages.push(msg)
    } },
  })
  try {
    if (open) await client.request('codex.open', { agent, claudeSdk: agent === 'claude' })
    const { accessModes } = await client.request('codex.attach', { agent, sinceSeq: 0 })
    return {
      messages, accessModes, close: () => client.close(),
      projects: async () => (await client.request('node.projects.list', {})).projects,
      async send(method, params) {
        const id = randomUUID()
        client.codexSend({ id, method, params }, agent)
        const reply = await wait(method, () => messages.find((msg) => msg.id === id))
        if (reply.error) throw new Error(method + ' RPC ' + reply.error.code)
        return reply.result
      },
    }
  } catch (error) {
    client.close()
    throw error
  }
}

export async function phone(session, agent, sinceSeq = 0) {
  const { endpoint, token } = session
  const eventClient = randomUUID()
  const events = []
  const rpc = (method, params) => http(endpoint, '/rpc', { method, params }, token, eventClient)
  const server = (method, params) => rpc('server.req', { targetId: 'local', method, params: { agent, ...params } })
  const stream = await http(endpoint, '/events', undefined, token, eventClient)
  let buffer = ''
  let invalid = false
  stream.on('error', () => {})
  stream.setEncoding('utf8').on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      try { events.push(JSON.parse(line)) } catch { invalid = true; stream.destroy() }
    }
  })
  try {
    assert.equal(stream.headers['x-qingcode-link-route'], 'hub')
    await server('codex.open')
    const result = await server('codex.attach', { sinceSeq })
    const complete = await wait('replay complete', () => events.find((e) =>
      e.name === 'mobile.replay.complete' && e.payload.agent === agent))
    assert.equal(complete.payload.lastSeq, result.lastSeq)
    assert.equal(result.truncated, false)
    return {
      rpc, close: () => stream.destroy(),
      frames() {
        assert.ok(!invalid && !stream.destroyed, 'event stream interrupted')
        return events.filter((e) => e.name === 'codex.recv' && e.payload.agent === agent).map((e) => e.payload)
      },
      async send(projectId, method, params, operationId, creationOperationId) {
        const { reply } = await rpc('codex.send', { agent, targetId: 'local', projectId,
          operationId, creationOperationId, replyViaHttp: true, msg: { method, id: randomUUID(), params } })
        if (reply.error) throw new Error(method + ' RPC ' + reply.error.code)
        return reply.result
      },
    }
  } catch (error) {
    stream.destroy()
    throw error
  }
}
