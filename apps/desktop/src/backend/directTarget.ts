import { createHash } from 'node:crypto'
import type { Socket } from 'node:net'
import tls from 'node:tls'
import type { DirectTargetInput } from '../shared/backendApi'
import { normalizeFingerprint } from '@qn/protocol'
import { dialWithProxy, TargetUnreachableError } from './targetProxy'
import { ServerClient, toFramedStream } from './serverClient'
import type { DirectLinkContext, TargetLink } from './types'

const CONNECT_TIMEOUT_MS = 10_000

export class FingerprintMismatchError extends Error {
  constructor(readonly expected: string, readonly actual: string) {
    super(`服务端证书指纹不符（期望 ${expected.slice(0, 16)}…，实际 ${actual.slice(0, 16)}…），已拒绝连接`)
    this.name = 'FingerprintMismatchError'
  }
}

/** 自签证书不走 CA 校验，改为固定证书 DER 的 SHA-256；不符直接断开，绝不发送 token。 */
export function openPinnedTls(host: string, port: number, fingerprint: string, timeoutMs = CONNECT_TIMEOUT_MS, signal?: AbortSignal, tunnel?: Socket): Promise<tls.TLSSocket> {
  const expected = normalizeFingerprint(fingerprint)
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const socket = tls.connect({ host, port, socket: tunnel, rejectUnauthorized: false, minVersion: 'TLSv1.2' })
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
    const timer = setTimeout(() => fail(new TargetUnreachableError(`连接 ${host}:${String(port)} 超时`)), timeoutMs)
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
    socket.once('close', () => fail(new TargetUnreachableError('TLS 握手前连接已断开')))
    socket.once('error', (err: NodeJS.ErrnoException) => {
      const message = `连接 ${host}:${String(port)} 失败: ${err.message}`
      fail(['ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(err.code ?? '') ? new TargetUnreachableError(message) : new Error(message))
    })
  })
}

/** 测试与正式连接复用完整拨号和证书校验流程；测试不发送授权令牌。 */
export async function dialDirect(target: DirectTargetInput, timeoutMs = CONNECT_TIMEOUT_MS, signal?: AbortSignal) {
  const { connection, proxyRoute } = await dialWithProxy(target,
    (tunnel) => openPinnedTls(target.host, target.port, target.fingerprint, timeoutMs, signal, tunnel),
    timeoutMs, signal)
  return { socket: connection, proxyRoute }
}

export async function connectDirectTarget(context: DirectLinkContext): Promise<TargetLink> {
  const { target, signal } = context
  context.hooks.onState('connecting', `直连 ${target.host}:${String(target.port)}`)
  const { socket, proxyRoute } = await dialDirect(target, context.connectTimeoutMs, signal)
  const abort = () => { socket.destroy() }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    signal?.throwIfAborted()
    const server = await ServerClient.connect({
      stream: toFramedStream(socket),
      token: context.token,
      clientVersion: context.appVersion,
      requestTimeoutMs: 60_000,
      handlers: {
        onEvent: context.hooks.onEvent,
        onCodexRecv: context.hooks.onCodexRecv,
        onClose: context.hooks.onClose,
      },
    })
    return {
      viaDirect: true,
      proxyRoute,
      server: { pid: server.pid, version: server.serverVersion, ...(server.builtAt !== undefined ? { builtAt: server.builtAt } : {}) },
      request: (method, params, timeoutMs) => server.request(method, params, timeoutMs),
      codexSend: (msg, agent) => server.codexSend(msg, agent),
      close: () => {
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
