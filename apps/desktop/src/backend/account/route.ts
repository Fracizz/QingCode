// 节点选路（T60 §5）：先并行试局域网地址，都不通再经 Hub。拨号函数由调用方注入。
import { isIP } from 'node:net'
import type { TLSSocket } from 'node:tls'

export const LAN_TIMEOUT_MS = 1_500
const HUB_HOST = /^[^.]+\.((?:\d{1,3}\.){3}\d{1,3})\.qnhub\.invalid$/

export type DialAddress = { host: string; port: number; servername?: string }

export type NodeEndpoint = {
  fingerprint: string
  routes: readonly { host: string; port: number }[]
  /** 私网 `IPv4:端口` */
  lan?: readonly string[]
}

export type PinnedDialer = (
  host: string, port: number, fingerprint: string, timeoutMs: number | undefined,
  signal: AbortSignal | undefined, tls: { servername?: string; alpn: string[] },
) => Promise<TLSSocket>

/** Hub 地址拨其中的 IP、SNI 用完整主机名；域名照常解析并带 SNI。 */
export function hubDialAddress(host: string, port: number): DialAddress {
  const embedded = HUB_HOST.exec(host)?.[1]
  if (embedded && isIP(embedded) === 4) return { host: embedded, port, servername: host }
  const bare = host.startsWith('[') ? host.slice(1, -1) : host
  return isIP(bare) ? { host: bare, port } : { host: bare, port, servername: bare }
}

export function lanDialAddresses(lan: readonly string[] = []): DialAddress[] {
  return lan.slice(0, 8).flatMap((item) => {
    const at = item.lastIndexOf(':')
    const host = item.slice(0, at)
    const port = Number(item.slice(at + 1))
    return at > 0 && isIP(host) === 4 && Number.isInteger(port) && port >= 1 && port <= 65535 ? [{ host, port }] : []
  })
}

export async function openNodeSocket(
  endpoint: NodeEndpoint,
  dial: PinnedDialer,
  options: { alpn: string; signal?: AbortSignal; timeoutMs?: number; onRoute?(route: 'lan' | 'hub'): void },
): Promise<TLSSocket> {
  const { signal, timeoutMs } = options
  const open = (address: DialAddress, timeout: number | undefined) =>
    dial(address.host, address.port, endpoint.fingerprint, timeout, signal,
      { alpn: [options.alpn], ...(address.servername ? { servername: address.servername } : {}) })

  const lan = lanDialAddresses(endpoint.lan)
  if (lan.length > 0) {
    const attempts = lan.map((address) => open(address, LAN_TIMEOUT_MS))
    try {
      const winner = await Promise.any(attempts)
      // 其余稍后连上的连接直接关掉。
      for (const attempt of attempts) void attempt.then((socket) => { if (socket !== winner) socket.destroy() }, () => undefined)
      options.onRoute?.('lan')
      return winner
    } catch {
      // 不在同一局域网，改走 Hub。
    }
  }
  let failure: unknown = new Error('节点没有可用地址')
  for (const route of endpoint.routes) {
    signal?.throwIfAborted()
    try {
      const socket = await open(hubDialAddress(route.host, route.port), timeoutMs)
      options.onRoute?.('hub')
      return socket
    } catch (error) {
      failure = error
    }
  }
  throw failure
}
