import type { Server as HttpServer } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import { createServer, type Socket } from 'node:net'

const FIRST_BYTE_TIMEOUT_MS = 10_000
/** 手机复用已握手的连接，并按 Keep-Alive 响应头提前弃用（PinnedFactories.java）。须短于 Hub 的 2 分钟空闲断开。 */
const KEEP_ALIVE_TIMEOUT_MS = 110_000
const TLS_HANDSHAKE = 0x16

/** 同一个 TCP 监听接入 HTTP 和 TLS，解析和握手仍由 Node 的服务器完成。 */
export class MobileGatewayListener {
  private readonly sockets = new Set<Socket>()
  private readonly httpSockets = new Set<Socket>()
  private readonly server = createServer({ pauseOnConnect: true, noDelay: true }, (socket) => this.accept(socket))

  constructor(
    private readonly http: HttpServer,
    private readonly https: HttpsServer,
    private readonly httpEnabled: () => boolean,
  ) {
    http.keepAliveTimeout = https.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS
  }

  get port(): number | null {
    const address = this.server.address()
    return typeof address === 'object' && address ? address.port : null
  }

  listen(port: number, host: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.on('error', reject)
      this.server.listen(port, host, () => {
        // HTTP 解析器主动接收注入的 socket，仍需启动 Node 的请求和头部超时检查。
        this.http.emit('listening')
        this.https.emit('listening')
        resolve()
      })
    })
  }

  closeHttp(): void {
    for (const socket of this.httpSockets) socket.destroy()
  }

  close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()))
    for (const socket of this.sockets) socket.destroy()
    // 内部服务器没有绑定端口，close 用于停止各自的超时检查。
    this.http.close(() => undefined)
    this.https.close(() => undefined)
    return closed
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket)
    socket.once('close', () => {
      this.sockets.delete(socket)
      this.httpSockets.delete(socket)
    })
    socket.on('error', () => undefined)

    const expire = () => socket.destroy()
    socket.setTimeout(FIRST_BYTE_TIMEOUT_MS)
    socket.once('timeout', expire)
    socket.once('readable', () => {
      socket.setTimeout(0)
      socket.off('timeout', expire)
      const head = socket.read(1) as Buffer | null
      if (!head) {
        socket.destroy()
        return
      }
      const byte = head[0]!
      // 初始 TLS 记录是握手；明文请求从大写 HTTP 方法开头。归还字节后交给相应解析器。
      if (byte === TLS_HANDSHAKE) {
        socket.unshift(head)
        this.https.emit('connection', socket)
      } else if (byte >= 0x41 && byte <= 0x5a && this.httpEnabled()) {
        this.httpSockets.add(socket)
        socket.unshift(head)
        this.http.emit('connection', socket)
      } else socket.destroy()
    })
  }
}
