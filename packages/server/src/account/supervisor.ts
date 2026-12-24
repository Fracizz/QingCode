// 看护节点网关子进程：崩溃后指数退避重启，daemon 退出时随 IPC 断开结束。
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import type { DaemonToGateway, GatewayToDaemon, NodeGatewayRequest, NodeGatewayState } from './control'

export type GatewaySupervisorOptions = {
  stateDir: string
  script: string
  program?: string
  stderrFile: string
  init(): Extract<DaemonToGateway, { t: 'init' }> | null
  request(request: NodeGatewayRequest): Promise<unknown>
  state(state: NodeGatewayState): void
  log(level: 'info' | 'warn', message: string): void
}

const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 60_000
/** 存活超过这段时间视为稳定，下次重启重新从最短间隔开始。 */
const STABLE_MS = 60_000
const STOP_TIMEOUT_MS = 3_000

export class GatewaySupervisor {
  private child: ChildProcess | null = null
  private desired = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private backoff = MIN_BACKOFF_MS

  constructor(private readonly options: GatewaySupervisorOptions) {}

  start(): void {
    this.desired = true
    this.backoff = MIN_BACKOFF_MS
    if (!this.child && !this.timer) this.launch()
  }

  async stop(): Promise<void> {
    this.desired = false
    clearTimeout(this.timer)
    this.timer = undefined
    const child = this.child
    this.child = null
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => child.kill('SIGKILL'), STOP_TIMEOUT_MS)
      child.once('exit', () => {
        clearTimeout(force)
        resolve()
      })
      this.post(child, { t: 'stop' })
    })
  }

  /** daemon 退出时同步结束子进程，尽快释放端口给接替的实例。 */
  dispose(): void {
    this.desired = false
    clearTimeout(this.timer)
    this.timer = undefined
    this.child?.kill()
    this.child = null
  }

  send(message: DaemonToGateway): void {
    if (this.child) this.post(this.child, message)
  }

  private post(child: ChildProcess, message: DaemonToGateway): void {
    // 子进程可能刚好退出，发送失败由 exit 事件处理。
    if (child.connected) child.send(message, () => undefined)
  }

  private launch(): void {
    let stderr: number | undefined
    try {
      stderr = fs.openSync(this.options.stderrFile, 'w', 0o600)
    } catch {
      // 打不开日志文件时丢弃 stderr。
    }
    const startedAt = Date.now()
    const child = spawn(this.options.program ?? process.execPath,
      [this.options.script, 'node', '--state-dir', this.options.stateDir], {
        stdio: ['ignore', 'ignore', stderr ?? 'ignore', 'ipc'],
        windowsHide: true,
        env: { ...process.env },
      })
    if (stderr !== undefined) fs.closeSync(stderr)
    this.child = child
    let ended = false
    const end = (reason: string): void => {
      if (ended) return
      ended = true
      if (this.child !== child) return
      this.child = null
      this.options.state({ running: false, hub: 'offline', lan: [] })
      if (!this.desired) return
      if (Date.now() - startedAt >= STABLE_MS) this.backoff = MIN_BACKOFF_MS
      this.options.log('warn', `节点网关已退出（${reason}），${this.backoff}ms 后重启`) // i18n-ignore: 仅进日志
      this.timer = setTimeout(() => {
        this.timer = undefined
        if (this.desired) this.launch()
      }, this.backoff)
      this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS)
    }
    child.on('exit', (code, signal) => end(String(code ?? signal)))
    child.on('error', (error) => {
      // 拉起失败时只有 error 事件；运行中的发送错误不代表进程已退出。
      if (child.pid === undefined) end(error.message)
    })
    child.on('message', (message) => void this.receive(child, message as GatewayToDaemon))
  }

  private async receive(child: ChildProcess, message: GatewayToDaemon): Promise<void> {
    if (this.child !== child || typeof message !== 'object' || message === null) return
    switch (message.t) {
      case 'ready': {
        const init = this.options.init()
        this.post(child, init ?? { t: 'stop' })
        return
      }
      case 'state':
        this.options.state(message.state)
        return
      case 'log':
        this.options.log(message.level, message.message)
        return
      case 'request': {
        const { id } = message
        try {
          const result = await this.options.request(message)
          this.post(child, { t: 'reply', id, ok: true, result })
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code
          this.post(child, { t: 'reply', id, ok: false,
            code: typeof code === 'string' ? code : 'internal',
            message: error instanceof Error ? error.message : String(error) })
        }
        return
      }
    }
  }
}
