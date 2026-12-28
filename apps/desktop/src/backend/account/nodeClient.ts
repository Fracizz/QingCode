// 节点网关 HTTP 接口的客户端（T61 §3）。证书固定指纹，响应逐字段校验。
import { request } from 'node:http'
import type { TLSSocket } from 'node:tls'
import {
  parseAccountJoinOpened,
  parseAccountStatements,
  type AccountEnrollRequest,
  type AccountEnrollResult,
  type AccountJoinOpened,
  type AccountJoinRequest,
  type AccountLoginRequest,
  type AccountLoginResult,
  type NodeLink,
  type AccountStatement,
} from '@qn/protocol'
import { openPinnedTls } from '../directTarget'
import { openNodeSocket, type NodeEndpoint, type PinnedDialer } from './route'

const REQUEST_TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const HEX32 = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{64}$/
const LAN = /^(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}$/

export class NodeRequestError extends Error {
  constructor(message: string, readonly code: string, readonly status?: number) {
    super(message)
  }
}

export type NodeCall = { method: 'GET' | 'POST'; path: string; body?: unknown; token?: string }
export type NodeHttp = (endpoint: NodeEndpoint, call: NodeCall) => Promise<unknown>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const invalid = () => new NodeRequestError('节点返回了无效响应', 'invalid_response')

function send(socket: TLSSocket, call: NodeCall): Promise<unknown> {
  const payload = call.body === undefined ? '' : JSON.stringify(call.body)
  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => {
      clearTimeout(timer)
      req.destroy()
      socket.destroy()
      reject(error)
    }
    const transport = () => fail(new NodeRequestError('无法连接到节点', 'unreachable'))
    const req = request({
      createConnection: () => socket,
      method: call.method,
      path: call.path,
      headers: {
        Host: 'node',
        Connection: 'close',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(call.token ? { Authorization: `Bearer ${call.token}` } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_RESPONSE_BYTES) return fail(invalid())
        chunks.push(chunk)
      })
      res.once('error', transport)
      res.once('end', () => {
        clearTimeout(timer)
        socket.destroy()
        let body: unknown
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return reject(invalid())
        }
        const status = res.statusCode ?? 0
        if (status >= 200 && status < 300) return resolve(body)
        const error = isRecord(body) && isRecord(body.error) ? body.error : {}
        reject(new NodeRequestError(
          typeof error.message === 'string' ? error.message.slice(0, 200) : '节点拒绝了请求',
          typeof error.code === 'string' ? error.code.slice(0, 40) : 'http',
          status,
        ))
      })
    })
    const timer = setTimeout(() => fail(new NodeRequestError('节点响应超时', 'timeout')), REQUEST_TIMEOUT_MS)
    req.once('error', transport)
    req.end(payload || undefined)
  })
}

export function createNodeHttp(dial: PinnedDialer = openPinnedTls): NodeHttp {
  return async (endpoint, call) => {
    let socket: TLSSocket
    try {
      socket = await openNodeSocket(endpoint, dial, { alpn: 'http/1.1', timeoutMs: 8_000 })
    } catch {
      throw new NodeRequestError('无法连接到节点', 'unreachable')
    }
    return send(socket, call)
  }
}

function statementsOf(value: unknown): AccountStatement[] {
  const statements = parseAccountStatements(value)
  if (!statements) throw invalid()
  return statements
}

export async function nodeLogin(
  http: NodeHttp, endpoint: NodeEndpoint, memberId: string,
  sign: (nonce: string) => Omit<AccountLoginRequest, 'memberId' | 'nonce'>,
): Promise<AccountLoginResult> {
  const challenge = await http(endpoint, { method: 'POST', path: '/account/challenge', body: { memberId } })
  if (!isRecord(challenge) || typeof challenge.nonce !== 'string' || !challenge.nonce || challenge.nonce.length > 256) throw invalid()
  const nonce = challenge.nonce
  const result = await http(endpoint, { method: 'POST', path: '/account/login', body: { memberId, nonce, ...sign(nonce) } })
  if (!isRecord(result) || typeof result.token !== 'string' || !result.token ||
      typeof result.memberId !== 'string' || typeof result.accountPublicKey !== 'string') throw invalid()
  return {
    token: result.token,
    desktopName: typeof result.desktopName === 'string' ? result.desktopName.slice(0, 128) : '',
    memberId: result.memberId,
    accountPublicKey: result.accountPublicKey,
    statements: statementsOf(result.statements),
    lan: lanOf(result.lan),
    ...(typeof result.directToken === 'string' && result.directToken ? { directToken: result.directToken } : {}),
  }
}

const lanOf = (value: unknown): string[] => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === 'string' && LAN.test(item)).slice(0, 8)
  : []

/** 在线成员只供显示，格式不对的条目直接丢弃。 */
export function parseNodeLinks(value: unknown): NodeLink[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.slice(0, 64).flatMap((item): NodeLink[] => isRecord(item) && typeof item.memberId === 'string'
    ? [{ memberId: item.memberId, ...(item.via === 'lan' || item.via === 'hub' ? { via: item.via } : {}),
        ...(item.chatActive === true ? { chatActive: true } : {}) }] : [])
}

export async function nodeRoster(
  http: NodeHttp, endpoint: NodeEndpoint, token: string, statements: readonly AccountStatement[],
): Promise<{ statements: AccountStatement[]; lan: string[]; links?: NodeLink[] }> {
  const result = await http(endpoint, { method: 'POST', path: '/account/roster', body: { statements }, token })
  if (!isRecord(result)) throw invalid()
  const links = parseNodeLinks(result.links)
  return { statements: statementsOf(result.statements), lan: lanOf(result.lan), ...(links ? { links } : {}) }
}

export async function nodeProbe(http: NodeHttp, endpoint: NodeEndpoint): Promise<{ account?: string; memberId?: string }> {
  const result = await http(endpoint, { method: 'GET', path: '/probe' })
  if (!isRecord(result)) throw invalid()
  return {
    ...(typeof result.account === 'string' ? { account: result.account } : {}),
    ...(typeof result.memberId === 'string' ? { memberId: result.memberId } : {}),
  }
}

const isKey = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 400

/** 向另一台电脑领取账户密钥，token 证明本机是账户里的电脑。 */
export async function nodeKey(http: NodeHttp, endpoint: NodeEndpoint, token: string): Promise<string> {
  const result = await http(endpoint, { method: 'POST', path: '/account/key', body: {}, token })
  if (!isRecord(result) || !isKey(result.accountPrivateKey)) throw invalid()
  return result.accountPrivateKey
}

/** open 返回对方的随机数和账户公钥，其余只确认收到。 */
export async function nodeJoinRequest(
  http: NodeHttp, endpoint: NodeEndpoint, body: AccountJoinRequest,
): Promise<AccountJoinOpened | null> {
  const result = await http(endpoint, { method: 'POST', path: '/account/request', body })
  if (body.kind !== 'open') return null
  const opened = parseAccountJoinOpened(result)
  if (!opened) throw invalid()
  return opened
}

export async function nodeEnroll(
  http: NodeHttp, endpoint: NodeEndpoint, body: AccountEnrollRequest,
): Promise<AccountEnrollResult> {
  const result = await http(endpoint, { method: 'POST', path: '/account/enroll', body })
  if (!isRecord(result) || typeof result.accountPublicKey !== 'string' ||
      typeof result.memberId !== 'string' || !HEX32.test(result.memberId)) throw invalid()
  const enrolled: AccountEnrollResult = {
    accountPublicKey: result.accountPublicKey,
    memberId: result.memberId,
    statements: statementsOf(result.statements),
    ...(isKey(result.accountPrivateKey) ? { accountPrivateKey: result.accountPrivateKey } : {}),
  }
  if (result.node === undefined) return enrolled
  const node = result.node
  if (!isRecord(node) || typeof node.memberId !== 'string' || !HEX32.test(node.memberId) ||
      typeof node.secret !== 'string' || !node.secret || !isRecord(node.hub) || !isRecord(node.device)) throw invalid()
  const { hub, device } = node
  if (typeof hub.host !== 'string' || typeof hub.port !== 'number' || typeof hub.fingerprint !== 'string' ||
      !HEX64.test(hub.fingerprint) || typeof device.id !== 'string' || typeof device.host !== 'string' ||
      typeof device.port !== 'number') throw invalid()
  return {
    ...enrolled,
    node: {
      memberId: node.memberId,
      secret: node.secret,
      hub: { host: hub.host, port: hub.port, fingerprint: hub.fingerprint },
      device: { id: device.id, host: device.host, port: device.port },
    },
  }
}
