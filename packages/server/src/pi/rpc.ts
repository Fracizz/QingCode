/**
 * 一个 pi RPC 子进程（pi --mode rpc，JSONL over stdio）的封装。
 * 纯逻辑：严格 LF 分帧与记录分类；IO：spawn / stdin / stdout / stderr / 退出清理。
 */
import { spawn } from 'node:child_process'
import { AgentRpcError } from '../agentRpcError'
import { isRecord } from '../agentV2'
import { forceAgentProcess } from '../forceAgentProcess'
import { redact } from '../log'
import { withCompanionNode } from '../nodePath'
import { isPiDialogRequest } from './extensionUi'
import type { PiCommand } from './resolve'

export type RpcRecord = Record<string, unknown>
export type RecordKind = 'response' | 'extension_ui' | 'event'

const MAX_LINE_BYTES = 16 * 1024 * 1024
const MAX_HISTORY_LINE_BYTES = 64 * 1024 * 1024
const ENVELOPE_BYTES = 1024

/**
 * 仅在新收到的字节中找 LF，完整行再解码 UTF-8。分片缓冲按倍数扩张，避免反复复制长行。
 * 超长行的剩余部分跳过到下一个 LF，同一数据块中的后续记录仍可处理。
 */
class JsonlLines {
  private buffer = Buffer.alloc(0)
  private used = 0
  private limit = MAX_LINE_BYTES
  private discarding = false

  constructor(
    private readonly onLine: (line: Buffer) => void,
    private readonly onOversize: (prefix: Buffer) => void,
    private readonly allowsLargeLine: (prefix: Buffer) => boolean,
  ) {}

  push(chunk: Buffer): void {
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset)
      const end = newline < 0 ? chunk.length : newline
      const part = chunk.subarray(offset, end)
      offset = newline < 0 ? chunk.length : end + 1
      if (this.discarding) {
        this.discarding = newline < 0
        continue
      }
      const length = this.used + part.length
      if (length > this.limit) {
        const prefix = this.prefix(part)
        if (length > MAX_HISTORY_LINE_BYTES || !this.allowsLargeLine(prefix)) {
          this.reset()
          this.discarding = newline < 0
          this.onOversize(prefix)
          continue
        }
        this.limit = MAX_HISTORY_LINE_BYTES
      }
      if (newline >= 0 && this.used === 0) {
        this.reset()
        this.onLine(part)
        continue
      }
      this.append(part, length)
      if (newline >= 0) {
        const line = this.buffer.subarray(0, this.used)
        this.reset()
        this.onLine(line)
      }
    }
  }

  reset(): void {
    this.used = 0
    this.limit = MAX_LINE_BYTES
    this.discarding = false
    if (this.buffer.length > 64 * 1024) this.buffer = Buffer.alloc(0)
  }

  private prefix(part: Buffer): Buffer {
    if (this.used >= ENVELOPE_BYTES) return this.buffer.subarray(0, ENVELOPE_BYTES)
    if (this.used === 0) return part.subarray(0, ENVELOPE_BYTES)
    return Buffer.concat([this.buffer.subarray(0, this.used), part.subarray(0, ENVELOPE_BYTES - this.used)])
  }

  private append(part: Buffer, length: number): void {
    if (length > this.buffer.length) {
      const buffer = Buffer.allocUnsafe(Math.min(MAX_HISTORY_LINE_BYTES, Math.max(length, this.buffer.length * 2, 4096)))
      this.buffer.copy(buffer, 0, 0, this.used)
      this.buffer = buffer
    }
    part.copy(this.buffer, this.used)
    this.used = length
  }
}

/** 只读开头的顶层标量字段，不从 data、文本或嵌套对象中提取 id。 */
function envelope(prefix: Buffer): { id?: string; type?: string } {
  const source = prefix.toString('utf8')
  const start = /^\s*\{/.exec(source)
  const result: { id?: string; type?: string } = {}
  if (!start) return result
  const field = /\s*"([^"\\]*)"\s*:\s*("(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*[,}]/y
  field.lastIndex = start[0].length
  for (let match = field.exec(source); match; match = field.exec(source)) {
    const [, key, value] = match
    if (value && /^"[\w-]+"$/.test(value)) {
      if (key === 'type') result.type = value.slice(1, -1)
      if (key === 'id') result.id = value.slice(1, -1)
    }
    if (result.type && result.id) break
  }
  return result
}

/** 响应按 id 关联；扩展 UI 记录单独分流，对话框交给用户本人决定。 */
export function classifyRecord(record: unknown): RecordKind {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return 'event'
  const type = (record as RpcRecord).type
  if (type === 'response') return 'response'
  if (type === 'extension_ui_request' || type === 'extension_ui_response') return 'extension_ui'
  return 'event'
}

export interface PiProcessLike {
  stdin: { write(chunk: string): unknown; end(): void; on?(event: 'error', cb: (err: Error) => void): void } | null
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): void } | null
  stderr: { on(event: 'data', cb: (chunk: Buffer | string) => void): void } | null
  on(event: 'error', cb: (err: Error) => void): void
  on(event: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): void
  kill(signal?: NodeJS.Signals): void
  readonly pid?: number
}

export interface PiRpcSpawnSpec {
  command: string
  args: string[]
  shell: boolean
  cwd: string
  env: NodeJS.ProcessEnv
}

export type PiSpawnFn = (spec: PiRpcSpawnSpec) => PiProcessLike

const defaultSpawn: PiSpawnFn = (spec) =>
  spawn(spec.command, spec.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: spec.shell,
    cwd: spec.cwd,
    env: spec.env,
  }) as unknown as PiProcessLike

export interface PiRpcOptions {
  command: PiCommand
  cwd: string
  log: (message: string) => void
  /** 会话恢复/临时会话用的 CLI 参数，如 --no-session。 */
  extraArgs?: string[]
  spawnProcess?: PiSpawnFn
  commandTimeoutMs?: number
}

export interface PiExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
}

interface Waiter {
  largeReply: boolean
  resolve(record: RpcRecord): void
  reject(err: Error): void
  timer: ReturnType<typeof setTimeout> | null
  arm(): void
}

export class PiRpcProcess {
  private readonly pending = new Map<string, Waiter>()
  private readonly eventListeners = new Set<(record: RpcRecord) => void>()
  private readonly exitListeners = new Set<(info: PiExitInfo) => void>()
  private readonly dialogListeners = new Set<(record: RpcRecord) => void>()
  private readonly openDialogs = new Set<string>()
  private child: PiProcessLike | null = null
  private readonly stdout = new JsonlLines(
    (line) => this.onStdoutLine(line),
    (prefix) => this.onOversizeStdout(prefix),
    (prefix) => this.allowsLargeStdout(prefix),
  )
  private stderrRemainder = ''
  private counter = 0
  private closed = false
  private exited = false
  private stdinEnding = false

  constructor(private readonly options: PiRpcOptions) {}

  get running(): boolean {
    return this.child !== null && !this.exited && !this.closed
  }

  get pid(): number | undefined {
    return this.closed ? undefined : this.child?.pid
  }

  start(): void {
    if (this.child || this.closed || this.exited) return
    const spawnProcess = this.options.spawnProcess ?? defaultSpawn
    const child = spawnProcess({
      command: this.options.command.command,
      args: [...this.options.command.args, '--mode', 'rpc', ...(this.options.extraArgs ?? [])],
      shell: this.options.command.shell,
      cwd: this.options.cwd,
      // 原样继承用户环境，不注入任何凭据/提供方变量。
      env: withCompanionNode({ ...process.env }, this.options.command.command),
    })
    this.child = child
    child.stdin?.on?.('error', (err) => {
      if (!this.stdinEnding && !this.exited) this.options.log(`pi RPC 写入失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    })
    child.stdout?.on('data', (chunk) => {
      if (!this.closed && !this.exited) this.stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.stderr?.on('data', (chunk) => this.onStderr(toText(chunk)))
    child.on('error', (err) => {
      this.options.log(`pi RPC 启动失败: ${redact(err.message)}`) // i18n-ignore: 仅进日志
      if (child.pid === undefined) this.handleExit(null, null)
    })
    child.on('exit', (code, signal) => this.handleExit(code, signal))
  }

  /** 每条命令分配唯一 id，按响应里的 id 关联（命令处理是异步的，顺序不可依赖）。 */
  command(type: string, payload: RpcRecord = {}, timeoutMs = this.options.commandTimeoutMs ?? 30_000): Promise<RpcRecord> {
    if (this.closed || !this.child || this.exited || this.stdinEnding) {
      return Promise.reject(new Error('pi RPC 未运行'))
    }
    const id = `qn-pi-${++this.counter}`
    return new Promise<RpcRecord>((resolve, reject) => {
      const waiter: Waiter = {
        // 官方 RPC 用一条 JSONL 返回完整历史，下游按 QingCode 帧的大小另行分页。
        largeReply: type === 'get_messages' || type === 'get_entries',
        resolve,
        reject,
        timer: null,
        arm: () => {
          waiter.timer = setTimeout(() => {
            this.pending.delete(id)
            reject(new Error(`pi ${type} 超时`))
          }, timeoutMs)
          waiter.timer.unref?.()
        },
      }
      this.pending.set(id, waiter)
      // 等用户回答对话框期间命令回执本来就不会到，计时推迟到回答之后。
      if (this.openDialogs.size === 0) waiter.arm()
      this.write({ id, type, ...payload })
    })
  }

  onEvent(cb: (record: RpcRecord) => void): () => void {
    this.eventListeners.add(cb)
    return () => {
      this.eventListeners.delete(cb)
    }
  }

  onDialog(cb: (record: RpcRecord) => void): () => void {
    this.dialogListeners.add(cb)
    return () => {
      this.dialogListeners.delete(cb)
    }
  }

  /** 把用户对扩展对话框的回答写回 pi。 */
  respondDialog(response: RpcRecord): void {
    const id = typeof response.id === 'string' ? response.id : ''
    if (!this.openDialogs.has(id)) return
    this.write(response)
    this.releaseDialog(id)
  }

  /** 对话框已结束（已回答，或 pi 按 timeout 自行收场），恢复命令计时。 */
  releaseDialog(id: string): void {
    if (!this.openDialogs.delete(id) || this.openDialogs.size > 0) return
    for (const waiter of this.pending.values()) waiter.arm()
  }

  onExit(cb: (info: PiExitInfo) => void): () => void {
    this.exitListeners.add(cb)
    return () => {
      this.exitListeners.delete(cb)
    }
  }

  /** 先关 stdin 让 pi 自行收尾，超时才 kill；daemon 退出时必须调用。 */
  close(): void {
    if (this.closed) return
    this.closed = true
    const child = this.child
    this.rejectPending(new Error('pi RPC 已关闭'))
    this.stdout.reset()
    if (!child) return
    this.endStdin()
    const timer = setTimeout(() => {
      try {
        if (!this.exited) child.kill()
      } catch {
        // 同上。
      }
    }, 1_000)
    timer.unref?.()
  }

  async forceClose(graceMs = 0): Promise<void> {
    const child = this.child
    if (child && !this.exited && graceMs > 0 && !this.stdinEnding) {
      // 先走官方 EOF 关停，让 pi 有机会收尾并清理它启动的工具进程。
      let unsubscribe = () => {}
      let timer: ReturnType<typeof setTimeout> | undefined
      const grace = new Promise<void>((resolve) => {
        unsubscribe = this.onExit(() => resolve())
        timer = setTimeout(resolve, graceMs)
      })
      try {
        this.endStdin()
        await grace
      } finally {
        clearTimeout(timer)
        unsubscribe()
      }
    }
    if (child && !this.exited) {
      // 保留事件与请求直到确认退出，失败时还能观察状态和重试。
      await forceAgentProcess(child, (onExit) => this.onExit(onExit), 'pi 尚未退出，请稍后重试')
    }
    this.closed = true
  }

  private endStdin(): void {
    if (this.stdinEnding) return
    this.stdinEnding = true
    try {
      this.child?.stdin?.end()
    } catch {
      // 进程可能已退出。
    }
  }

  private write(record: RpcRecord): void {
    const stdin = this.child?.stdin
    if (!stdin || this.stdinEnding) return
    try {
      stdin.write(`${JSON.stringify(record)}\n`)
    } catch (err) {
      this.options.log(`pi RPC 写入失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    }
  }

  private allowsLargeStdout(prefix: Buffer): boolean {
    const { id, type } = envelope(prefix)
    if (type && type !== 'response') return false
    if (id) return this.pending.get(id)?.largeReply === true
    // JSON 属性不保证顺序。无法从开头关联时先收齐，再按完整响应验证长度。
    for (const waiter of this.pending.values()) if (waiter.largeReply) return true
    return false
  }

  private onOversizeStdout(prefix: Buffer): void {
    this.options.log('pi RPC stdout 单行过长，已丢弃') // i18n-ignore: 仅进日志
    const { id, type } = envelope(prefix)
    if (type && type !== 'response') return
    if (id) {
      this.rejectOversizeReply(id)
      return
    }
    // 行的数据可能在 id 之前。超过硬上限时只能结束待处理的历史请求，保留其它命令。
    for (const [pendingId, waiter] of this.pending) if (waiter.largeReply) this.rejectOversizeReply(pendingId)
  }

  private rejectOversizeReply(id: string): void {
    const waiter = this.pending.get(id)
    if (!waiter) return
    clearTimer(waiter)
    this.pending.delete(id)
    waiter.reject(new AgentRpcError(-32603, '对话数据超过传输大小上限'))
  }

  private onStdoutLine(line: Buffer): void {
    if (this.closed || this.exited) return
    const text = line.toString('utf8').trim()
    if (!text) return
    let record: unknown
    try {
      record = JSON.parse(text)
    } catch {
      // 无效记录与非对象 JSON 统一处理，后面的协议记录照常接收。
    }
    if (!isRecord(record)) {
      this.options.log('pi RPC stdout 出现非 JSON 记录') // i18n-ignore: 仅进日志
      return
    }
    const kind = classifyRecord(record)
    if (kind === 'response') {
      const id = typeof record.id === 'string' ? record.id : null
      const waiter = id ? this.pending.get(id) : null
      if (waiter && id) {
        if (line.length > MAX_LINE_BYTES && !waiter.largeReply) this.rejectOversizeReply(id)
        else {
          clearTimer(waiter)
          this.pending.delete(id)
          waiter.resolve(record)
        }
      }
      return
    }
    if (line.length > MAX_LINE_BYTES) return
    // 通知类扩展 UI 记录不需要回应；对话框会阻塞 pi，交给上层展示给用户。
    if (kind === 'extension_ui') {
      if (isPiDialogRequest(record)) this.openDialog(record)
      if (record.type !== 'extension_ui_request' || (record.method !== 'set_editor_text' && record.method !== 'notify'
        && record.method !== 'setStatus' && record.method !== 'setWidget')) return
    }
    for (const cb of [...this.eventListeners]) cb(record)
  }

  private openDialog(record: RpcRecord): void {
    this.openDialogs.add(record.id as string)
    for (const waiter of this.pending.values()) clearTimer(waiter)
    for (const cb of [...this.dialogListeners]) cb(record)
  }

  private onStderr(chunk: string): void {
    this.stderrRemainder += chunk
    if (this.stderrRemainder.length > MAX_LINE_BYTES) {
      this.options.log(`pi stderr: ${redact(this.stderrRemainder)}`)
      this.stderrRemainder = ''
      return
    }
    let index: number
    while ((index = this.stderrRemainder.indexOf('\n')) >= 0) {
      const line = this.stderrRemainder.slice(0, index).trim()
      this.stderrRemainder = this.stderrRemainder.slice(index + 1)
      if (line) this.options.log(`pi stderr: ${redact(line)}`)
    }
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return
    this.exited = true
    this.stdout.reset()
    this.rejectPending(new Error('pi RPC 已退出'))
    for (const cb of [...this.exitListeners]) cb({ code, signal })
  }

  private rejectPending(err: Error): void {
    for (const waiter of this.pending.values()) {
      clearTimer(waiter)
      waiter.reject(err)
    }
    this.pending.clear()
    this.openDialogs.clear()
  }
}

function clearTimer(waiter: Waiter): void {
  if (waiter.timer) clearTimeout(waiter.timer)
  waiter.timer = null
}

function toText(chunk: Buffer | string): string {
  return Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
