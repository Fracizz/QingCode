import { MIN_CLIENT_PROTOCOL, MIN_SERVER_PROTOCOL, PROTOCOL_VERSION } from './constants'

// 多台电脑版本不同时会共用同一个目标机 Server，协议按范围协商而不要求相等。
// Server 在 welcome 中回两端都支持的最高协议号；早期按相等校验的客户端发 1，
// 只要 MIN_CLIENT_PROTOCOL 仍为 1，它们收到的 welcome 也仍是 1。

export type ProtocolIssue = 'invalid' | 'client_too_old' | 'server_too_old' | 'server_too_new'

export type ProtocolCompat =
  | { ok: true; protocol: number }
  | { ok: false; issue: ProtocolIssue; protocol: unknown }

export function isProtocolNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/** Server 侧：按客户端 hello 声明的协议号确定本连接采用的协议号。 */
export function negotiateClientProtocol(
  client: unknown, own = PROTOCOL_VERSION, minClient = MIN_CLIENT_PROTOCOL,
): ProtocolCompat {
  if (!isProtocolNumber(client)) return { ok: false, issue: 'invalid', protocol: client }
  if (client < minClient) return { ok: false, issue: 'client_too_old', protocol: client }
  return { ok: true, protocol: Math.min(client, own) }
}

/** 客户端侧：校验 welcome 中 Server 确定的协议号。 */
export function acceptServerProtocol(
  server: unknown, own = PROTOCOL_VERSION, minServer = MIN_SERVER_PROTOCOL,
): ProtocolCompat {
  if (!isProtocolNumber(server)) return { ok: false, issue: 'invalid', protocol: server }
  if (server < minServer) return { ok: false, issue: 'server_too_old', protocol: server }
  // 按规则协商的 Server 不会回比客户端更高的协议号。
  if (server > own) return { ok: false, issue: 'server_too_new', protocol: server }
  return { ok: true, protocol: server }
}

/** 客户端拒绝 welcome 时给用户看的原因。 */
export function describeServerProtocolIssue(compat: Extract<ProtocolCompat, { ok: false }>, minServer = MIN_SERVER_PROTOCOL): string {
  const protocol = String(compat.protocol)
  return compat.issue === 'server_too_old'
    ? `目标机 Server 协议版本 ${protocol} 过旧，需要至少 ${minServer}，请更新 Server`
    : `目标机 Server 的协议版本 ${protocol} 不受支持，请更新客户端`
}
