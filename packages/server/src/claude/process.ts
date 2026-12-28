import { spawn, type ChildProcess } from 'node:child_process'
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { forceAgentProcess } from '../forceAgentProcess'

const STDERR_TAIL_CHARS = 4096
const STDERR_DRAIN_MS = 200
/** 与 SDK 关闭查询时的等待时间一致，让 CLI 收到 stdin EOF 后写完会话记录。 */
const EXIT_GRACE_MS = 2000

/** SDK 拉起的 CLI 进程。SDK 关闭查询时最多等 2 秒就返回，不保证进程已退出，所以由 QingCode 保留句柄。 */
export class ClaudeProcess {
  private stderrTail = ''
  private readonly stderrClosed: Promise<void>

  private constructor(readonly child: ChildProcess, onStderr: () => void) {
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS)
      onStderr()
    })
    child.stderr?.on('error', () => {})
    this.stderrClosed = new Promise((resolve) => { child.stderr?.once('close', resolve) })
  }

  /** 启动参数与 SDK 默认的本地启动一致。 */
  static spawn({ command, args, cwd, env, signal }: SpawnOptions, onStderr: () => void): ClaudeProcess {
    const child = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    return new ClaudeProcess(child, onStderr)
  }

  get spawned(): SpawnedProcess {
    return this.child as ChildProcess & SpawnedProcess
  }

  get exited(): boolean {
    return this.child.pid === undefined || this.child.exitCode !== null || this.child.signalCode !== null
  }

  /** 自定义启动时 SDK 的退出错误不含 stderr，按 SDK 原有格式补上，保留退出原因。 */
  async describeError(message: string): Promise<string> {
    if (!/^Claude Code process (?:exited with code|terminated by signal) \S+$/.test(message)) return message
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([this.stderrClosed, new Promise<void>((resolve) => { timer = setTimeout(resolve, STDERR_DRAIN_MS) })])
    clearTimeout(timer)
    const tail = this.stderrTail.trim()
    return tail ? `${message}. stderr: ${tail}` : message
  }

  /** 查询关闭后调用：等待自行退出，超时则强制结束，确认退出后才返回。 */
  async stop(graceMs = EXIT_GRACE_MS): Promise<void> {
    if (this.exited) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let unsubscribe = (): void => {}
    await Promise.race([
      new Promise<void>((resolve) => { unsubscribe = this.onExit(resolve) }),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs) }),
    ])
    clearTimeout(timer)
    unsubscribe()
    if (!this.exited) await forceAgentProcess(this.child, (onExit) => this.onExit(onExit), 'Claude')
  }

  private onExit(listener: () => void): () => void {
    this.child.once('exit', listener)
    return () => this.child.removeListener('exit', listener)
  }
}
