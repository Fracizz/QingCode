import type { AgentKind } from '../shared/backendApi'
import {
  PROTOCOL_VERSION,
  acceptServerProtocol,
  attachFramedStream,
  createProgressTimeout,
  describeServerProtocolIssue,
  isHistoryPageSize,
  parseServerMessage,
  type FramedConnection,
  type FramedStream,
  type ProgressTimeout,
} from '@qn/protocol'
import { COMPRESSION, inflateCodec } from '@qn/protocol/src/compression'

export class ServerClientError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'ServerClientError'
  }
}

export interface ServerClientHandlers {
  onEvent(name: string, payload: unknown): void
  onCodexRecv(seq: number | null, msg: unknown, agent: AgentKind, replay?: boolean): void
  onClose(err?: Error): void
  /** 正在接收较大的回包，约每秒一次。 */
  onReceiving?(): void
}

export interface ServerClientOptions {
  stream: FramedStream
  token: string
  clientName?: string
  clientVersion?: string
  handshakeTimeoutMs?: number
  requestTimeoutMs?: number
  /** 经网络连接时请 Server 压缩下行数据 */
  compress?: boolean
  handlers: ServerClientHandlers
}

interface Pending {
  method: string
  resolve(value: unknown): void
  reject(err: Error): void
  timer: ProgressTimeout
}

interface HandshakeWaiter {
  resolve(client: ServerClient): void
  reject(err: Error): void
  timer: ReturnType<typeof setTimeout>
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

/** 与传输无关的 server 客户端：握手、req/res、事件转发、codex 透传。 */
export class ServerClient {
  private readonly conn: FramedConnection
  private readonly pending = new Map<number, Pending>()
  private readonly handshake: Promise<ServerClient>
  private handshakeWaiter: HandshakeWaiter | null = null
  private welcome: { serverVersion: string; pid: number; protocol: number; builtAt?: number } | null = null
  private nextId = 1
  private closed = false
  /** server 主动发 error 帧后关闭时，把原因交给 onClose，供重连提示和日志使用。 */
  private closeReason: Error | null = null
  private receivingAt = 0

  private constructor(private readonly options: ServerClientOptions) {
    this.conn = attachFramedStream(options.stream, {
      onMessage: (raw) => this.onMessage(raw),
      onClose: (err) => this.onClose(err),
      onReceiving: () => this.onReceiving(),
      ...(options.compress ? { inflate: inflateCodec } : {}),
    })
    this.handshake = new Promise<ServerClient>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handshakeWaiter = null
        reject(new ServerClientError('timeout', '等待 server welcome 超时'))
      }, options.handshakeTimeoutMs ?? 10_000)
      this.handshakeWaiter = { resolve, reject, timer }
      this.conn.send({
        t: 'hello',
        protocol: PROTOCOL_VERSION,
        token: options.token,
        client: {
          name: options.clientName ?? 'qingcode-next',
          version: options.clientVersion ?? '0.0.1',
        },
        ...(options.compress ? { compression: [COMPRESSION] } : {}),
      })
    })
  }

  static async connect(options: ServerClientOptions): Promise<ServerClient> {
    const client = new ServerClient(options)
    try {
      await client.handshake
      return client
    } catch (err) {
      // 握手超时/被拒时 attachFramedStream 还活着，必须主动释放底层 socket。
      client.close()
      throw err
    }
  }

  get serverVersion(): string {
    return this.welcome?.serverVersion ?? ''
  }

  get pid(): number {
    return this.welcome?.pid ?? 0
  }

  /** Server 构建时间（毫秒）；旧 Server 不带 */
  get builtAt(): number | undefined {
    return this.welcome?.builtAt
  }

  /** 本连接协商后的协议号 */
  get protocol(): number {
    return this.welcome?.protocol ?? PROTOCOL_VERSION
  }

  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new ServerClientError('closed', 'server 连接已关闭'))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = createProgressTimeout(timeoutMs ?? this.options.requestTimeoutMs ?? 30_000, () => {
        this.pending.delete(id)
        reject(new ServerClientError('timeout', `等待 ${method} 响应超时`))
      })
      this.pending.set(id, { method, resolve, reject, timer })
      this.conn.send({
        t: 'req',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      })
    })
  }

  codexSend(msg: unknown, agent: AgentKind = 'codex'): void {
    if (this.closed) throw new ServerClientError('closed', 'server 连接已关闭')
    if (!isRecord(msg)) throw new ServerClientError('invalid_params', 'codex.send 需要 JSON-RPC 对象')
    const envelope = agent === 'codex' ? {} : { agent }
    // 分页提示只给 QingCode 服务。即使连接的是旧版服务，也不能把扩展参数转发给官方 Agent。
    if ((msg.method === 'thread/resume' || msg.method === 'thread/read') &&
        isRecord(msg.params) && 'qingcodeHistoryPageSize' in msg.params) {
      const { qingcodeHistoryPageSize: size, ...params } = msg.params
      const historyPageSize = isHistoryPageSize(size) ? size : undefined
      this.conn.send({ t: 'codex.send', ...envelope, msg: { ...msg, params }, historyPageSize })
      return
    }
    this.conn.send({ t: 'codex.send', ...envelope, msg })
  }

  close(): void {
    this.conn.close()
  }

  private onMessage(raw: unknown): void {
    const msg = parseServerMessage(raw)
    if (!msg) return
    switch (msg.t) {
      case 'welcome': {
        const waiter = this.handshakeWaiter
        this.handshakeWaiter = null
        if (waiter) {
          clearTimeout(waiter.timer)
          const compat = acceptServerProtocol(msg.protocol)
          if (!compat.ok) {
            // 明确拒绝，避免表现为等待 welcome 超时；connect() 会释放底层连接。
            waiter.reject(new ServerClientError('protocol', describeServerProtocolIssue(compat)))
            return
          }
          this.welcome = {
            serverVersion: msg.serverVersion, pid: msg.pid, protocol: compat.protocol,
            ...(typeof msg.builtAt === 'number' && Number.isSafeInteger(msg.builtAt) ? { builtAt: msg.builtAt } : {}),
          }
          waiter.resolve(this)
        }
        return
      }
      case 'res': {
        const waiter = this.pending.get(msg.id)
        if (!waiter) return
        this.pending.delete(msg.id)
        waiter.timer.clear()
        if (msg.ok) waiter.resolve(msg.result)
        else waiter.reject(new ServerClientError(String(msg.error.code), msg.error.message))
        return
      }
      case 'evt':
        this.options.handlers.onEvent(msg.name, msg.payload)
        return
      case 'codex.recv':
        if (msg.replay) this.options.handlers.onCodexRecv(msg.seq, msg.msg, agentOf(msg.agent), true)
        else this.options.handlers.onCodexRecv(msg.seq, msg.msg, agentOf(msg.agent))
        return
      case 'error': {
        const err = new ServerClientError(String(msg.code), msg.message)
        this.closeReason = err
        this.failAll(err)
        this.conn.close()
        return
      }
    }
  }

  /** 回包按顺序到达，大回包传输期间排在后面的请求也一起续时。 */
  private onReceiving(): void {
    const now = Date.now()
    if (now - this.receivingAt < 1000) return
    this.receivingAt = now
    for (const entry of this.pending.values()) entry.timer.extend()
    this.options.handlers.onReceiving?.()
  }

  private onClose(err?: Error): void {
    if (this.closed) return
    this.closed = true
    const reason = err ?? this.closeReason ?? undefined
    this.failAll(reason ?? new ServerClientError('closed', 'server 连接已关闭'))
    this.options.handlers.onClose(reason)
  }

  private failAll(err: Error): void {
    const waiter = this.handshakeWaiter
    this.handshakeWaiter = null
    if (waiter) {
      clearTimeout(waiter.timer)
      waiter.reject(err)
    }
    for (const entry of this.pending.values()) {
      entry.timer.clear()
      entry.reject(err)
    }
    this.pending.clear()
  }
}

interface RawStream {
  readonly writableLength?: number
  write(chunk: Uint8Array): boolean
  on(event: string, listener: (...args: any[]) => void): unknown
  destroy(): void
}

/** net.Socket 与 ssh2 的 exec 通道都是 Node Duplex，显式适配 overload 差异。 */
export class DuplexStreamAdapter implements FramedStream {
  constructor(private readonly raw: RawStream) {}

  get writableLength(): number {
    return this.raw.writableLength ?? 0
  }

  write(bytes: Uint8Array): boolean {
    return this.raw.write(Buffer.from(bytes))
  }

  on(ev: 'data', cb: (b: Uint8Array) => void): unknown
  on(ev: 'close' | 'end' | 'drain', cb: () => void): unknown
  on(ev: 'error', cb: (e: Error) => void): unknown
  on(ev: string, cb: (...args: any[]) => void): unknown {
    if (ev === 'data') {
      return this.raw.on(ev, (chunk: unknown) => cb(toBytes(chunk)))
    }
    return this.raw.on(ev, cb)
  }

  destroy(): void {
    this.raw.destroy()
  }
}

/** codex.recv 的 agent 字段：缺省或未知按 codex（旧 server 不带该字段）。 */
function agentOf(value: unknown): AgentKind {
  return value === 'claude' || value === 'pi' ? value : 'codex'
}

export function toFramedStream(stream: unknown): FramedStream {
  return new DuplexStreamAdapter(stream as RawStream)
}

function toBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk)
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  throw new TypeError('流数据必须是字节')
}
