import { createConnection, isIP, type Socket } from 'node:net'
import { domainToASCII } from 'node:url'
import type { TargetProxy, TargetProxyRoute } from '../shared/backendApi'
import { RouterError } from './router'

type Destination = { host: string; port: number; proxy?: TargetProxy }
export class TargetUnreachableError extends Error {}

// 地址独立于端口和认证信息，禁止把 URL、凭据或控制字符带入 CONNECT 请求。
function plainHost(input: unknown): string {
  if (typeof input !== 'string') return ''
  const host = input.trim()
  if (isIP(host) && !host.includes('%')) return host
  if (host.startsWith('[') && host.endsWith(']') && isIP(host.slice(1, -1)) === 6 && !host.includes('%')) {
    return host.slice(1, -1)
  }
  if (/[\s\x00-\x1f\x7f@:/?#%\\]/.test(host)) return ''
  const name = domainToASCII(host)
  return name.length <= 254 && /^[a-z0-9_.-]+$/i.test(name) ? name : ''
}

export function parseTargetProxy(value: unknown): TargetProxy | undefined {
  if (!value || typeof value !== 'object') return
  const { type, host, port, fallbackDirect } = value as Record<string, unknown>
  const address = plainHost(host)
  if ((type !== 'socks5' && type !== 'http') || !address ||
    typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof fallbackDirect !== 'boolean') return
  return { type, host: address, port, fallbackDirect }
}

export function validateProxyFields(value: unknown): { proxy?: TargetProxy } {
  if (value === undefined) return {}
  const proxy = parseTargetProxy(value)
  if (!proxy) throw new RouterError('invalid_params', '代理设置无效，请检查类型、主机和端口')
  return { proxy }
}

function socksAddress(host: string): number[] {
  if (isIP(host) === 4) return [1, ...host.split('.').map(Number)]
  if (isIP(host) === 6) {
    // URL 将嵌入的 IPv4 转为十六进制，再展开压缩的零段。
    const [left, right] = new URL('http://[' + host + ']/').hostname.slice(1, -1).split('::')
    const start = left ? left.split(':') : []
    const end = right ? right.split(':') : []
    const groups = [...start, ...Array<string>(8 - start.length - end.length).fill('0'), ...end]
    return [4, ...groups.flatMap((group) => {
      const n = parseInt(group, 16)
      return [n >> 8, n & 255]
    })]
  }
  // 保留域名交给代理解析，避免依赖本地 DNS 可见性。
  return [3, host.length, ...Buffer.from(host)]
}

function openTunnel(proxy: TargetProxy, host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: proxy.host, port: proxy.port })
    let buffer = Buffer.alloc(0)
    let greeting = true
    const timer = setTimeout(() => fail(new Error('代理连接超时')), timeoutMs)
    const abort = () => fail(signal?.reason)
    const close = () => fail(new Error('代理在握手完成前断开连接'))
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      socket.off('data', receive)
      socket.off('close', close)
      socket.off('error', fail)
    }
    function fail(error: Error) {
      cleanup()
      socket.destroy()
      reject(error)
    }
    function finish(length: number) {
      // 代理应答和 SSH 横幅可能在同一个 TCP 包里。让下游先安装监听器再继续读。
      socket.pause()
      cleanup()
      if (buffer.length > length) socket.unshift(buffer.subarray(length))
      resolve(socket)
    }
    function receive(chunk: Buffer) {
      buffer = Buffer.concat([buffer, chunk])
      if (proxy.type === 'http') {
        const boundary = buffer.indexOf('\r\n\r\n')
        if ((boundary < 0 ? buffer.length : boundary) > 16384) return fail(new Error('HTTP 代理响应头过大'))
        if (boundary < 0) return
        const status = /^HTTP\/1\.[01] (\d{3})(?: |\r\n)/.exec(buffer.toString('latin1', 0, boundary + 2))?.[1]
        if (status === '407') return fail(new Error('HTTP 代理要求认证，请使用免认证代理'))
        if (!status) return fail(new Error('HTTP CONNECT 失败：响应无效'))
        if (status !== '200') return fail(new Error(`HTTP CONNECT 失败：${status}`))
        return finish(boundary + 4)
      }
      if (greeting) {
        if (buffer.length < 2) return
        if (buffer[0] !== 5) return fail(new Error('SOCKS5 代理响应无效'))
        if (buffer[1] !== 0) return fail(new Error('SOCKS5 代理不接受免认证连接'))
        greeting = false
        buffer = buffer.subarray(2)
        socket.write(Buffer.from([5, 1, 0, ...socksAddress(host), port >> 8, port & 255]))
      }
      if (buffer.length < 4) return
      if (buffer[0] !== 5 || buffer[2] !== 0) return fail(new Error('SOCKS5 代理响应无效'))
      if (buffer[1] !== 0) return fail(new Error(`SOCKS5 代理无法连接目标，错误码 ${buffer[1]}`))
      const type = buffer[3]
      if (type === 3 && buffer.length < 5) return
      const size = type === 1 ? 4 : type === 4 ? 16 : type === 3 ? 1 + buffer.readUInt8(4) : 0
      if (!size) return fail(new Error('SOCKS5 代理响应无效'))
      if (buffer.length >= 6 + size) finish(6 + size)
    }
    signal?.addEventListener('abort', abort, { once: true })
    socket.once('error', fail)
    socket.once('close', close)
    socket.on('data', receive)
    if (proxy.type === 'http') {
      const authority = (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port
      socket.write('CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n')
    } else {
      socket.write(Buffer.from([5, 1, 0]))
    }
  })
}

/** 有的代理会先确认隧道，再拨目标。仅隧道失败或目标握手前不可达时允许回退一次。 */
export async function dialWithProxy<T>(
  target: Destination,
  dial: (socket?: Socket) => Promise<T>,
  timeoutMs = 10_000,
  signal?: AbortSignal,
): Promise<{ connection: T; proxyRoute?: TargetProxyRoute }> {
  signal?.throwIfAborted()
  const { proxy, port } = target
  if (!proxy) return { connection: await dial() }
  const host = plainHost(target.host)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('目标主机或端口无效')
  let tunnel: Socket | undefined
  try {
    tunnel = await openTunnel(proxy, host, port, timeoutMs, signal)
    return { connection: await dial(tunnel), proxyRoute: proxy.type }
  } catch (error) {
    tunnel?.destroy()
    signal?.throwIfAborted()
    // 证书、主机指纹或认证不通过时保持原错误，不绕过校验，也不重复提交凭据。
    if (!proxy.fallbackDirect || (tunnel && !(error instanceof TargetUnreachableError))) throw error
    return { connection: await dial(), proxyRoute: 'fallback' }
  }
}
