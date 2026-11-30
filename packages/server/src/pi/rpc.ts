/**
 * 一个 pi RPC 子进程（pi --mode rpc，JSONL over stdio）的封装。
 * 纯逻辑：严格 LF 分帧与记录分类；IO：spawn / stdin / stdout / stderr / 退出清理。
 */
import { spawn } from 'node:child_process'
import { forceAgentProcess } from '../forceAgentProcess'
import { redact } from '../log'
import { isPiDialogRequest } from './extensionUi'
import type { PiCommand } from './resolve'

export type RpcRecord = Record<string, unknown>
export type RecordKind = 'response' | 'extension_ui' | 'event'

export interface SplitResult {
  records: RpcRecord[]
  remainder: string
  invalid: number
}

const MAX_LINE_BYTES = 16 * 1024 * 1024

/**
 * 只按 LF 切分，去掉可选的 CR；U+2028/U+2029 是 JSON 字符串里的合法字符，不能当记录边界
 * （Node 的 readline 会误切，故这里不用）。末尾未换行的一段留到下次 push。
 */
export function splitJsonl(buffer: string): SplitResult {
  const parts = buffer.split('\n')
  const remainder = parts.pop() ?? ''
  const records: RpcRecord[] = []
  let invalid = 0
  for (const raw of parts) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (!line.trim()) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        records.push(parsed as RpcRecord)
      } else {
        invalid += 1
      }
    } catch {
      invalid += 1
    }
  }
  return { records, remainder, invalid }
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
  stdin: { write(chunk: string): unknown; end(): void } | null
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
  private stdoutRemainder = ''
  private stderrRemainder = ''
  private counter = 0
  private closed = false
  private exited = false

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
      env: { ...process.env },
    })
    this.child = child
    child.stdout?.on('data', (chunk) => this.onStdout(toText(chunk)))
    child.stderr?.on('data', (chunk) => this.onStderr(toText(chunk)))
    child.on('error', (err) => {
      this.options.log(`pi RPC 启动失败: ${redact(err.message)}`) // i18n-ignore: 仅进日志
      if (child.pid === undefined) this.handleExit(null, null)
    })
    child.on('exit', (code, signal) => this.handleExit(code, signal))
  }

  /** 每条命令分配唯一 id，按响应里的 id 关联（命令处理是异步的，顺序不可依赖）。 */
  command(type: string, payload: RpcRecord = {}, timeoutMs = this.options.commandTimeoutMs ?? 30_000): Promise<RpcRecord> {
    if (this.closed || !this.child || this.exited) {
      return Promise.reject(new Error('pi RPC 未运行'))
    }
    const id = `qn-pi-${++this.counter}`
    return new Promise<RpcRecord>((resolve, reject) => {
      const waiter: Waiter = {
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
    if (!child) return
    try {
      child?.stdin?.end()
    } catch {
      // 进程可能已退出。
    }
    const timer = setTimeout(() => {
      try {
        if (!this.exited) child.kill()
      } catch {
        // 同上。
      }
    }, 1_000)
    timer.unref?.()
  }

  async forceClose(): Promise<void> {
    this.closed = true
    this.rejectPending(new Error('pi RPC 已关闭'))
    const child = this.child
    if (!child || this.exited) return
    await forceAgentProcess(child, (onExit) => this.onExit(onExit), 'pi 尚未退出，请稍后重试')
  }

  private write(record: RpcRecord): void {
    const stdin = this.child?.stdin
    if (!stdin) return
    try {
      stdin.write(`${JSON.stringify(record)}\n`)
    } catch (err) {
      this.options.log(`pi RPC 写入失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    }
  }

  private onStdout(chunk: string): void {
    if (this.closed) return
    this.stdoutRemainder += chunk
    if (this.stdoutRemainder.length > MAX_LINE_BYTES) {
      this.stdoutRemainder = ''
      this.options.log('pi RPC stdout 单行过长，已丢弃') // i18n-ignore: 仅进日志
      return
    }
    const { records, remainder, invalid } = splitJsonl(this.stdoutRemainder)
    this.stdoutRemainder = remainder
    if (invalid > 0) this.options.log(`pi RPC stdout 出现 ${invalid} 行非 JSON 记录`) // i18n-ignore: 仅进日志
    for (const record of records) {
      const kind = classifyRecord(record)
      if (kind === 'response') {
        const id = typeof record.id === 'string' ? record.id : null
        const waiter = id ? this.pending.get(id) : null
        if (waiter && id) {
          clearTimer(waiter)
          this.pending.delete(id)
          waiter.resolve(record)
        }
        continue
      }
      // 通知类扩展 UI 记录不需要回应；对话框会阻塞 pi，交给上层展示给用户。
      if (kind === 'extension_ui') {
        if (isPiDialogRequest(record)) this.openDialog(record)
        if (record.type !== 'extension_ui_request' || (record.method !== 'set_editor_text' && record.method !== 'notify')) continue
      }
      for (const cb of [...this.eventListeners]) cb(record)
    }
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
