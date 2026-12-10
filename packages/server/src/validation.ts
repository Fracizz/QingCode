import { timingSafeEqual } from 'node:crypto'
import { MIN_CLIENT_PROTOCOL, PROTOCOL_VERSION, negotiateClientProtocol } from '@qn/protocol'

export type HelloCheck =
  | { ok: true; client: { name: string; version: string; builtAt?: number }; protocol: number }
  | { ok: false; code: 'protocol' | 'auth'; message: string }

export interface HelloRule {
  /** 本机连接：与 daemon 主 token 常数时间比较 */
  token?: string
  /** 直连：由授权表判定；提供时优先于 token */
  authorize?: (token: unknown) => boolean
  /** 本端协议号，默认 PROTOCOL_VERSION */
  protocol?: number
  /** 可服务的最低客户端协议号，默认 MIN_CLIENT_PROTOCOL */
  minClientProtocol?: number
}

/** 首帧校验独立于 parseClientMessage：后者对 protocol≠1 的 hello 直接返回 null，无法区分错误码。 */
export function checkHello(raw: unknown, rule: HelloRule): HelloCheck {
  if (!isRecord(raw) || raw.t !== 'hello') {
    return protocolError('首帧必须是 hello')
  }
  const minClient = rule.minClientProtocol ?? MIN_CLIENT_PROTOCOL
  const negotiated = negotiateClientProtocol(raw.protocol, rule.protocol ?? PROTOCOL_VERSION, minClient)
  if (!negotiated.ok) {
    return protocolError(negotiated.issue === 'client_too_old'
      ? `客户端协议版本 ${String(raw.protocol)} 过旧，Server 需要至少 ${minClient}，请更新客户端`
      : '客户端协议版本无效')
  }
  const authorized = rule.authorize
    ? rule.authorize(raw.token)
    : typeof raw.token === 'string' && rule.token !== undefined && tokensEqual(raw.token, rule.token)
  if (!authorized) {
    return { ok: false, code: 'auth', message: 'token 校验失败' }
  }
  const client = raw.client
  if (!isRecord(client) || typeof client.name !== 'string' || typeof client.version !== 'string') {
    return protocolError('hello.client 不完整')
  }
  // builtAt 可选：旧客户端不带，格式不对时忽略而不拒绝连接。
  const builtAt = typeof client.builtAt === 'number' && Number.isSafeInteger(client.builtAt) && client.builtAt > 0
    ? { builtAt: client.builtAt } : {}
  return { ok: true, client: { name: client.name, version: client.version, ...builtAt }, protocol: negotiated.protocol }
}

function protocolError(message: string): HelloCheck {
  return { ok: false, code: 'protocol', message }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function tokensEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}
