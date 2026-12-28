import { createHash } from 'node:crypto'
import tls from 'node:tls'
import { ACCOUNT_DIRECT_ALPN, normalizeFingerprint } from '@qn/protocol'
import { hubDialAddress, openNodeSocket } from './account/route'
import { openFastest, routeAddresses } from './fastRoute'
import { ServerClient, ServerClientError, toFramedStream } from './serverClient'
import type { DirectLinkContext, TargetLink } from './types'

const CONNECT_TIMEOUT_MS = 10_000
/** 虚拟网卡通常连不出去，不让它们拖慢离线提示。 */
const BOUND_TIMEOUT_MS = 3_000
/** Hub 对空闲 2 分钟的流断开，经节点的连接要定时发数据。 */
export const NODE_PING_INTERVAL_MS = 45_000
const NODE_PING_TIMEOUT_MS = 20_000

export class FingerprintMismatchError extends Error {
  constructor(readonly expected: string, readonly actual: string) {
    super(`服务端证书指纹不符（期望 ${expected.slice(0, 16)}…，实际 ${actual.slice(0, 16)}…），已拒绝连接`)
    this.name = 'FingerprintMismatchError'
  }
}

type PinnedTlsOptions = { servername?: string; alpn?: string[] }

/** 自签证书不走 CA 校验，改为固定证书 DER 的 SHA-256；不符直接断开，绝不发送 token。公网地址自动选较快的线路。 */
export async function openPinnedTls(
  host: string, port: number, fingerprint: string, timeoutMs = CONNECT_TIMEOUT_MS, signal?: AbortSignal,
  options: PinnedTlsOptions = {},
): Promise<tls.TLSSocket> {
  signal?.throwIfAborted()
  const addresses = routeAddresses(host)
  if (addresses.length === 0) return dialPinnedTls(host, port, fingerprint, timeoutMs, signal, options)
  return openFastest(`${host}:${String(port)}`, addresses, (localAddress, lost) => dialPinnedTls(
    host, port, fingerprint, localAddress ? Math.min(timeoutMs, BOUND_TIMEOUT_MS) : timeoutMs,
    signal ? AbortSignal.any([signal, lost]) : lost, { ...options, ...(localAddress ? { localAddress } : {}) },
  ), (socket) => socket.destroy())
}

function dialPinnedTls(
  host: string, port: number, fingerprint: string, timeoutMs: number, signal: AbortSignal | undefined,
  options: PinnedTlsOptions & { localAddress?: string },
): Promise<tls.TLSSocket> {
  const expected = normalizeFingerprint(fingerprint)
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const socket = tls.connect({
      host, port, rejectUnauthorized: false, minVersion: 'TLSv1.2',
      ...(options.servername ? { servername: options.servername } : {}),
      ...(options.alpn ? { ALPNProtocols: options.alpn } : {}),
      ...(options.localAddress ? { localAddress: options.localAddress } : {}),
    })
    let settled = false
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      socket.destroy()
      reject(err)
    }
    const abort = () => fail(signal?.reason)
    const timer = setTimeout(() => fail(new Error(`连接 ${host}:${String(port)} 超时`)), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate()
      const actual = cert?.raw ? createHash('sha256').update(cert.raw).digest('hex') : ''
      if (actual !== expected) {
        fail(new FingerprintMismatchError(expected, actual))
        return
      }
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      socket.setNoDelay(true)
      socket.setKeepAlive(true, 30_000)
      resolve(socket)
    })
    socket.once('error', (err: Error) => fail(new Error(`连接 ${host}:${String(port)} 失败: ${err.message}`)))
  })
}

export async function connectDirectTarget(context: DirectLinkContext): Promise<TargetLink> {
  const { target, signal } = context
  // 账户节点的 Hub 主机名只用于分流，提示里给可读的地址。
  context.hooks.onState('connecting', `直连 ${target.node ? hubDialAddress(target.host, target.port).host : target.host}:${String(target.port)}`)
  let route: TargetLink['route']
  const socket = target.node
    ? await openNodeSocket(
      { fingerprint: target.fingerprint, routes: [{ host: target.host, port: target.port }], lan: target.node.lan },
      openPinnedTls,
      { alpn: ACCOUNT_DIRECT_ALPN, signal, onRoute: (value) => { route = value }, ...(context.connectTimeoutMs ? { timeoutMs: context.connectTimeoutMs } : {}) },
    )
    : await openPinnedTls(target.host, target.port, target.fingerprint, context.connectTimeoutMs, signal)
  const abort = () => { socket.destroy() }
  signal?.addEventListener('abort', abort, { once: true })
  let ping: ReturnType<typeof setInterval> | undefined
  try {
    signal?.throwIfAborted()
    const server = await ServerClient.connect({
      stream: toFramedStream(socket),
      token: context.token,
      clientVersion: context.appVersion,
      requestTimeoutMs: 60_000,
      compress: true,
      handlers: {
        onEvent: context.hooks.onEvent,
        onCodexRecv: context.hooks.onCodexRecv,
        onClose: (error) => {
          clearInterval(ping)
          context.hooks.onClose(error)
        },
        onReceiving: context.hooks.onReceiving,
      },
    })
    if (target.node) {
      ping = setInterval(() => {
        server.request('ping', undefined, NODE_PING_TIMEOUT_MS).catch((error: unknown) => {
          // 业务错误说明链路还活着；超时或关闭才断开，交给重连处理。
          if (error instanceof ServerClientError && error.code !== 'timeout' && error.code !== 'closed') return
          socket.destroy()
        })
      }, NODE_PING_INTERVAL_MS)
      ping.unref?.()
    }
    return {
      viaDirect: true,
      ...(route ? { route } : {}),
      server: { pid: server.pid, version: server.serverVersion, ...(server.builtAt !== undefined ? { builtAt: server.builtAt } : {}) },
      request: (method, params, timeoutMs) => server.request(method, params, timeoutMs),
      codexSend: (msg, agent) => server.codexSend(msg, agent),
      close: () => {
        clearInterval(ping)
        server.close()
        socket.destroy()
      },
    }
  } catch (err) {
    socket.destroy()
    throw err
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}
