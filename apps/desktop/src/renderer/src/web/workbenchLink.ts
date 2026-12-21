import { t } from '@qn/codex-client'
import {
  WORKBENCH_HEARTBEAT_MS, WORKBENCH_MAX_BODY_BYTES, WORKBENCH_PATH, type WorkbenchBatch, type WorkbenchFrame,
} from '../../../shared/workbench'

const RETRY_DELAYS_MS = [500, 1000, 2000, 5000, 10_000]
/** 连续两次收不到心跳就视为断线。休眠或换网后浏览器可能一直不报错。 */
const SILENCE_MS = WORKBENCH_HEARTBEAT_MS * 2.5
const ACK_DELAY_MS = 2000
/** 代理可能一直不回应 WebSocket 握手，超时后改用 HTTP。 */
const SOCKET_OPEN_MS = 5000
/** 一批合并的大小。单条超过时独占一批，反向代理限制请求体时只影响大内容。 */
const BATCH_CHARS = 512 * 1024
/** 上限按 UTF-8 字节计算，留出外层 JSON 的空间。 */
const MAX_MESSAGE_BYTES = WORKBENCH_MAX_BODY_BYTES - 1024

type Wait = (ms: number, signal: AbortSignal) => Promise<void>

export type WorkbenchLinkOptions = {
  deviceId: string
  /** 每次建立新会话时调用，页面要像后端重启那样重新读取状态。 */
  onSession: () => void
  onMessage: (message: unknown) => void
  /** busy 表示只能用 HTTP 长连接，且同一浏览器打开的页面已达上限。 */
  onConnected: (connected: boolean, busy?: boolean) => void
  /** 授权已收回或登录失效 */
  onDenied: () => void
  fetch?: typeof fetch
  openSocket?: (path: string) => WebSocket
  wait?: Wait
}

const defaultWait: Wait = (ms, signal) => new Promise((resolve) => {
  if (signal.aborted) return resolve()
  const done = () => {
    clearTimeout(timer)
    signal.removeEventListener('abort', done)
    resolve()
  }
  const timer = setTimeout(done, ms)
  signal.addEventListener('abort', done, { once: true })
})

const defaultSocket = (path: string) => new WebSocket(`${window.location.origin.replace(/^http/, 'ws')}${path}`)

/** 浏览器与电脑后端之间的有序双向通道，下行长连接、上行分批提交。 */
export class WorkbenchLink {
  private readonly lifetime = new AbortController()
  private readonly fetch: typeof fetch
  private readonly openSocket: (path: string) => WebSocket
  private readonly wait: Wait
  private session: string | null = null
  private received = 0
  private acknowledged = 0
  private batch = 0
  private queue: string[] = []
  private sending = false
  private ackTimer: ReturnType<typeof setTimeout> | null = null
  private stream: AbortController | null = null
  private retry = new AbortController()

  constructor(private readonly options: WorkbenchLinkOptions) {
    this.fetch = options.fetch ?? ((input, init) => fetch(input, init))
    this.openSocket = options.openSocket ?? defaultSocket
    this.wait = options.wait ?? defaultWait
  }

  start(): void {
    void this.run()
  }

  send(message: unknown): void {
    const text = JSON.stringify(message)
    if (text.length * 3 > MAX_MESSAGE_BYTES && new TextEncoder().encode(text).length > MAX_MESSAGE_BYTES) {
      this.reject(message)
      return
    }
    this.queue.push(text)
    void this.flush()
  }

  private reject(message: unknown): void {
    const { id } = message as { id?: unknown }
    if (typeof id !== 'number') return
    queueMicrotask(() => this.options.onMessage({ t: 'res', id, ok: false, error: { code: 'too_large', message: t('内容过大，无法发送到电脑') } }))
  }

  /** 网络恢复或页面回到前台时立即重试，不等退避结束。 */
  wake(): void {
    this.retry.abort()
    this.retry = new AbortController()
  }

  close(): void {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    this.stream?.abort()
    this.retry.abort()
    if (this.ackTimer) clearTimeout(this.ackTimer)
    // 页面关闭时尽快释放电脑上的目标连接，失败时由电脑在宽限期后清理。
    if (this.session) void this.request('close', { method: 'POST', body: JSON.stringify({ session: this.session }), keepalive: true }).catch(() => undefined)
  }

  private request(path: string, init: RequestInit = {}): Promise<Response> {
    return this.fetch(`${WORKBENCH_PATH}${path}`, {
      ...init, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'X-QingCode-Device': this.options.deviceId, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    })
  }

  private async run(): Promise<void> {
    const { signal } = this.lifetime
    let failures = 0
    while (!signal.aborted) {
      const controller = new AbortController()
      this.stream = controller
      const connected = () => { failures = 0 }
      let busy = false
      try {
        const query = new URLSearchParams(this.session ? { session: this.session, received: String(this.received) } : {})
        // WebSocket 不占浏览器对同一地址的 HTTP 连接名额，页面再多也不会互相卡住。
        if (await this.readSocket(query, controller, connected)) throw new Error('disconnected')
        if (controller.signal.aborted) throw new Error('aborted')
        // 握手失败时浏览器不给出原因，由 HTTP 请求取得状态码，并在代理不支持 WebSocket 时接替它。
        const response = await this.request(`events?${query}`, { signal: controller.signal })
        if (response.status === 401 || response.status === 403) return this.deny()
        if (response.status === 410) {
          this.session = null
          failures = 0
          continue
        }
        busy = response.status === 429
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
        await this.read(response.body, controller, connected)
      } catch {
        // 断线后按退避重连，状态由 onConnected 提示。
      } finally {
        controller.abort()
      }
      if (signal.aborted) return
      this.options.onConnected(false, busy)
      await this.wait(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)]!, this.retry.signal)
    }
  }

  /** 收到首帧才算接通。返回是否曾经接通，结束时一定已断开。 */
  private readSocket(query: URLSearchParams, { signal }: AbortController, onOpen: () => void): Promise<boolean> {
    return new Promise((resolve) => {
      let socket: WebSocket
      try {
        socket = this.openSocket(`${WORKBENCH_PATH}events?${new URLSearchParams([...query, ['device', this.options.deviceId]])}`)
      } catch {
        return resolve(false)
      }
      let opened = false
      let lastData = Date.now()
      const finish = () => {
        clearInterval(watchdog)
        signal.removeEventListener('abort', finish)
        socket.onmessage = socket.onclose = socket.onerror = null
        socket.close()
        resolve(opened)
      }
      const watchdog = setInterval(() => {
        if (Date.now() - lastData > (opened ? SILENCE_MS : SOCKET_OPEN_MS)) finish()
      }, 1000)
      signal.addEventListener('abort', finish, { once: true })
      socket.onclose = socket.onerror = finish
      socket.onmessage = ({ data }) => {
        opened = true
        lastData = Date.now()
        this.handle(JSON.parse(String(data)) as WorkbenchFrame, onOpen)
      }
    })
  }

  private async read(body: ReadableStream<Uint8Array>, controller: AbortController, onOpen: () => void): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let lastData = Date.now()
    const watchdog = setInterval(() => { if (Date.now() - lastData > SILENCE_MS) controller.abort() }, WORKBENCH_HEARTBEAT_MS / 4)
    // 逐块收集，避免大消息反复拼接整段字符串。
    let parts: string[] = []
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done || controller.signal.aborted) return
        lastData = Date.now()
        let text = decoder.decode(value, { stream: true })
        for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n')) {
          parts.push(text.slice(0, end))
          const line = parts.join('')
          parts = []
          text = text.slice(end + 1)
          this.handle(JSON.parse(line) as WorkbenchFrame, onOpen)
        }
        if (text) parts.push(text)
      }
    } finally {
      clearInterval(watchdog)
      void reader.cancel().catch(() => undefined)
    }
  }

  private handle(frame: WorkbenchFrame, onOpen: () => void): void {
    if (frame.session) {
      onOpen()
      if (frame.session !== this.session) {
        this.session = frame.session
        this.received = this.acknowledged = this.batch = 0
        // 旧会话的请求不会再有回应，页面换通道时会一并拒绝。
        this.queue = []
        this.options.onSession()
      }
      this.options.onConnected(true)
      void this.flush()
      return
    }
    if (frame.seq === undefined || frame.seq <= this.received) return
    this.received = frame.seq
    this.ackTimer ??= setTimeout(() => {
      this.ackTimer = null
      if (this.received > this.acknowledged) void this.flush(true)
    }, ACK_DELAY_MS)
    this.options.onMessage(frame.message)
  }

  /** 同一时间只有一批在途，电脑收到的顺序与页面发出的一致。 */
  private async flush(acknowledge = false): Promise<void> {
    if (this.sending || !this.session || this.lifetime.signal.aborted) return
    this.sending = true
    try {
      while (this.session && (this.queue.length || acknowledge) && !this.lifetime.signal.aborted) {
        acknowledge = false
        const session = this.session
        const messages: string[] = []
        for (let size = 0; this.queue.length && (!messages.length || size + this.queue[0]!.length <= BATCH_CHARS);) {
          const next = this.queue.shift()!
          size += next.length
          messages.push(next)
        }
        const { received } = this
        const head = JSON.stringify({ session, batch: ++this.batch, received } satisfies Omit<WorkbenchBatch, 'messages'>)
        const body = `${head.slice(0, -1)},"messages":[${messages.join(',')}]}`
        const result = await this.deliver(session, body)
        if (result === 'too_large') {
          // 反向代理拦下的批次没有到达电脑，批次号要还回去。
          this.batch--
          for (const text of messages) this.reject(JSON.parse(text))
        }
        if (result !== 'ok') continue
        this.acknowledged = Math.max(this.acknowledged, received)
      }
    } finally {
      this.sending = false
    }
  }

  /** 同一批重试到有明确结果为止，电脑按批次号去重。会话已更换时返回 lost。 */
  private async deliver(session: string, body: string): Promise<'ok' | 'lost' | 'too_large'> {
    for (let attempt = 0; this.session === session && !this.lifetime.signal.aborted; attempt++) {
      try {
        const response = await this.request('send', { method: 'POST', body })
        if (this.session !== session) return 'lost'
        if (response.ok) return 'ok'
        if (response.status === 413) return 'too_large'
        if (response.status === 401 || response.status === 403) {
          this.deny()
          return 'lost'
        }
        if (response.status === 410) {
          if (this.session === session) this.session = null
          // 中断长连接，让主循环建立新会话。
          this.stream?.abort()
          this.wake()
          return 'lost'
        }
      } catch {
        // 网络错误与服务端临时错误一样重试。
      }
      await this.wait(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]!, this.retry.signal)
    }
    return 'lost'
  }

  private deny(): void {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort()
    this.stream?.abort()
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.options.onDenied()
  }
}
