import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import type {
  RunDataEvt,
  RunExitEvt,
  RunInfo,
  RunOs,
  RunOutputResult,
  RunStartParams,
} from './types'
import { WorkspaceError, type WorkspaceContext } from '../registry'
import { RunOutputBuffer } from './buffer'
import {
  buildSpawnPlan,
  findInPath,
  mergeEnv,
  platformToOs,
  resolveTaskForOs,
  resolveWorkdir,
  type CommandTools,
} from './logic'

/** 结束的 run 只保留最近这么多条，运行中的不受限。 */
export const KEEP_ENDED_RUNS = 20
/** 合并小块输出再推送，避免逐字节刷屏时 evt 风暴。 */
const FLUSH_DELAY_MS = 16
const FLUSH_BYTES = 64 * 1024
/** POSIX：SIGTERM 后多久补 SIGKILL。 */
const KILL_GRACE_MS = 3000
const WINDOWS_STOP_TIMEOUT_MS = 5000
const WINDOWS_START_GRACE_MS = 500
// ensure 最多等待旧 daemon 5 秒，给后续关闭监听留出时间。
const WINDOWS_SHUTDOWN_TIMEOUT_MS = 3000
/** 进程已退出但孙进程仍占着管道时，最多再等这么久就宣布结束。 */
const CLOSE_GRACE_MS = 2000

type Stream = 'stdout' | 'stderr'
type SpawnProcess = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

type RunRecord = {
  info: RunInfo
  child: ChildProcess
  buffer: RunOutputBuffer
  decoders: Record<Stream, StringDecoder>
  pending: { stream: Stream; data: string } | null
  flushTimer: ReturnType<typeof setTimeout> | null
  killTimer: ReturnType<typeof setTimeout> | null
  finished: boolean
}

export type RunManagerOptions = {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  spawn?: SpawnProcess
  log?: (message: string) => void
  onWorkEnded?: () => void
}

export class RunManager {
  private readonly runs = new Map<string, RunRecord>()
  private readonly spawning = new Set<ChildProcess>()
  private readonly subscribers = new Set<WorkspaceContext>()
  private readonly platform: NodeJS.Platform
  private readonly os: RunOs
  private readonly env: Record<string, string | undefined>
  private readonly spawnImpl: SpawnProcess
  private readonly log: (message: string) => void
  private readonly onWorkEnded?: () => void
  private opening = 0
  private stopping?: Promise<void>

  constructor(options: RunManagerOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.os = platformToOs(this.platform)
    this.env = options.env ?? process.env
    this.spawnImpl = options.spawn ?? nodeSpawn
    this.log = options.log ?? (() => undefined)
    this.onWorkEnded = options.onWorkEnded
  }

  get targetOs(): RunOs {
    return this.os
  }

  /**
   * WorkspaceContext.emit 只发给本连接；调用过 run.* 的连接都登记为订阅者，
   * 输出与退出事件逐个转发，实现"广播给所有客户端"。
   */
  subscribe(ctx: WorkspaceContext): void {
    if (this.subscribers.has(ctx)) return
    this.subscribers.add(ctx)
    ctx.onClose(() => this.subscribers.delete(ctx))
  }

  activeCount(): number {
    let count = this.opening
    for (const record of this.runs.values()) if (!record.finished) count++
    return count
  }

  list(): RunInfo[] {
    return [...this.runs.values()]
      .map((record) => ({ ...record.info }))
      .sort((a, b) => a.startedAt - b.startedAt)
  }

  output(runId: string, sinceSeq: number): RunOutputResult {
    const record = this.runs.get(runId)
    if (!record) throw new WorkspaceError('not_found', '运行记录不存在或已被清理')
    // 未推送的合并块也要算进去，否则补齐会漏掉最后几十毫秒的输出。
    this.flush(record)
    const { chunks, truncated } = record.buffer.since(sinceSeq)
    return { runId, chunks, truncated, lastSeq: record.buffer.lastSeq, running: !record.finished }
  }

  async start(params: RunStartParams): Promise<{ runId: string; pid: number | null }> {
    this.checkRunning()
    this.opening++
    try {
      return await this.launch(params)
    } finally {
      this.opening--
      this.onWorkEnded?.()
    }
  }

  private async launch(params: RunStartParams): Promise<{ runId: string; pid: number | null }> {
    const task = resolveTaskForOs(params.task, this.os)
    const windows = this.os === 'windows'
    const tools: CommandTools = {
      which: (name) => findInPath(name, this.env, windows, isFile),
      ...(windows ? { comspec: envValue(this.env, 'ComSpec', true) } : {}),
    }
    const plan = buildSpawnPlan(task, this.os, tools)
    const workdir = resolveWorkdir(params.cwd, task.cwd)
    try {
      if (!(await fs.promises.stat(workdir)).isDirectory()) throw new Error('not dir')
    } catch {
      throw new WorkspaceError('not_found', `工作目录不存在：${workdir}`)
    }

    this.checkRunning()
    const options: SpawnOptions = {
      cwd: workdir,
      env: mergeEnv(this.env, task.env, windows),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: plan.windowsVerbatimArguments,
      // POSIX 独立进程组：停止时整组发信号，连带 npm/pnpm 拉起的子进程。
      detached: !windows,
    }
    const child = this.spawnImpl(plan.file, plan.args, options)
    // spawn 已返回进程句柄，关停时要能清理尚未收到 spawn 事件的进程。
    this.spawning.add(child)
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          child.off('spawn', onSpawn)
          reject(new WorkspaceError('not_found', `无法启动 ${plan.file}：${err.message}`))
        }
        const onSpawn = (): void => {
          child.off('error', onError)
          resolve()
        }
        child.once('error', onError)
        child.once('spawn', onSpawn)
      })
    } finally {
      this.spawning.delete(child)
    }
    this.checkRunning()

    const runId = randomUUID()
    const info: RunInfo = {
      runId,
      label: params.label ?? task.target,
      cwd: params.cwd,
      workdir,
      command: plan.command,
      pid: child.pid ?? null,
      startedAt: Date.now(),
      lastSeq: 0,
    }
    if (params.key) info.key = params.key
    const record: RunRecord = {
      info,
      child,
      buffer: new RunOutputBuffer(),
      decoders: { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') },
      pending: null,
      flushTimer: null,
      killTimer: null,
      finished: false,
    }
    this.runs.set(runId, record)
    this.log(`run.start ${runId} pid=${info.pid ?? '-'}`)

    child.stdout?.on('data', (buf: Buffer) => this.append(record, 'stdout', record.decoders.stdout.write(buf)))
    child.stderr?.on('data', (buf: Buffer) => this.append(record, 'stderr', record.decoders.stderr.write(buf)))
    child.on('error', (err) => this.log(`run ${runId} 进程错误：${err.message}`)) // i18n-ignore: 仅进日志

    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null
    let closeTimer: ReturnType<typeof setTimeout> | null = null
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal }
      closeTimer = setTimeout(() => this.finish(record, code, signal), CLOSE_GRACE_MS)
      closeTimer.unref?.()
    })
    child.once('close', (code, signal) => {
      if (closeTimer) clearTimeout(closeTimer)
      const final = exitInfo ?? { code, signal }
      this.finish(record, final.code, final.signal)
    })
    return { runId, pid: info.pid }
  }

  async stop(runId: string): Promise<void> {
    const record = this.runs.get(runId)
    if (!record || record.finished) return
    const pid = record.child.pid
    if (pid === undefined) return
    if (this.os === 'windows') {
      // spawn 只确认 cmd 已创建。此时立即让 taskkill 枚举进程树，可能漏掉刚派生的子进程。
      // 首次输出或退出即结束等待，无输出的任务也只在启动初期短暂等待。
      const remaining = WINDOWS_START_GRACE_MS - (Date.now() - record.info.startedAt)
      if (remaining > 0 && !record.pending && !record.info.lastSeq) {
        await waitForWindowsStart(record.child, Math.min(remaining, WINDOWS_START_GRACE_MS))
      }
      if (record.finished || this.stopping || hasExited(record.child)) return
      await this.killWindowsTree(record.child, pid, WINDOWS_STOP_TIMEOUT_MS)
      return
    }
    signalGroup(record.child, pid, 'SIGTERM')
    if (record.killTimer) return
    record.killTimer = setTimeout(() => {
      record.killTimer = null
      if (!record.finished) signalGroup(record.child, pid, 'SIGKILL')
    }, KILL_GRACE_MS)
    record.killTimer.unref?.()
  }

  /** daemon 关停时立即结束托管的进程组，避免进程在退出后失去管理。 */
  shutdown(): Promise<void> {
    if (this.stopping) return this.stopping
    const children = [...this.spawning]
    for (const record of this.runs.values()) {
      if (!record.finished) children.push(record.child)
    }
    this.stopping = Promise.resolve().then(async () => {
      await Promise.all(children.map((child) => {
        const pid = child.pid
        if (pid === undefined) return
        if (this.os === 'windows') return this.killWindowsTree(child, pid, WINDOWS_SHUTDOWN_TIMEOUT_MS)
        signalGroup(child, pid, 'SIGKILL')
      }))
    })
    return this.stopping
  }

  private checkRunning(): void {
    if (this.stopping) throw new WorkspaceError('internal', 'daemon 正在退出')
  }

  private killWindowsTree(child: ChildProcess, pid: number, timeoutMs: number): Promise<void> {
    // 只杀 cmd.exe 会留下 node/pnpm 等孙进程，必须 /T 连同进程树一起结束。
    return new Promise((resolve) => {
      let killer: ChildProcess
      try {
        killer = this.spawnImpl('taskkill', ['/T', '/F', '/PID', String(pid)], {
          stdio: 'ignore',
          windowsHide: true,
        })
      } catch {
        signalChild(child)
        resolve()
        return
      }
      let settled = false
      const finish = (killed: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (!killed) signalChild(child)
        resolve()
      }
      const timer = setTimeout(() => {
        signalChild(killer)
        finish(false)
      }, timeoutMs)
      killer.once('error', () => finish(false))
      killer.once('exit', (code) => finish(code === 0))
    })
  }

  private append(record: RunRecord, stream: Stream, text: string): void {
    if (!text || record.finished) return
    if (record.pending && record.pending.stream !== stream) this.flush(record)
    if (record.pending) record.pending.data += text
    else record.pending = { stream, data: text }
    if (record.pending.data.length >= FLUSH_BYTES) {
      this.flush(record)
      return
    }
    if (!record.flushTimer) {
      record.flushTimer = setTimeout(() => {
        record.flushTimer = null
        this.flush(record)
      }, FLUSH_DELAY_MS)
    }
  }

  private flush(record: RunRecord): void {
    if (record.flushTimer) {
      clearTimeout(record.flushTimer)
      record.flushTimer = null
    }
    const pending = record.pending
    if (!pending) return
    record.pending = null
    const chunk = record.buffer.push(pending.stream, pending.data)
    record.info.lastSeq = chunk.seq
    const payload: RunDataEvt = { runId: record.info.runId, ...chunk }
    this.broadcast('run.data', payload)
  }

  private finish(record: RunRecord, code: number | null, signal: NodeJS.Signals | null): void {
    if (record.finished) return
    for (const stream of ['stdout', 'stderr'] as const) {
      const rest = record.decoders[stream].end()
      if (rest) this.append(record, stream, rest)
    }
    this.flush(record)
    record.finished = true
    if (record.killTimer) {
      clearTimeout(record.killTimer)
      record.killTimer = null
    }
    record.info.exitCode = code
    record.info.signal = signal
    record.info.endedAt = Date.now()
    this.log(`run.exit ${record.info.runId} code=${code ?? '-'} signal=${signal ?? '-'}`)
    const payload: RunExitEvt = { runId: record.info.runId, exitCode: code, signal }
    this.broadcast('run.exit', payload)
    this.onWorkEnded?.()
    this.prune()
  }

  private prune(): void {
    const ended = [...this.runs.values()]
      .filter((record) => record.finished)
      .sort((a, b) => (a.info.endedAt ?? 0) - (b.info.endedAt ?? 0))
    for (const record of ended.slice(0, Math.max(0, ended.length - KEEP_ENDED_RUNS))) {
      this.runs.delete(record.info.runId)
    }
  }

  private broadcast(name: string, payload: unknown): void {
    for (const ctx of this.subscribers) {
      try {
        ctx.emit(name, payload)
      } catch {
        // 连接已断开：onClose 会把它移出订阅集合。
      }
    }
  }
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function waitForWindowsStart(child: ChildProcess, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (hasExited(child)) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      child.off('exit', done)
      child.stdout?.off('data', done)
      child.stderr?.off('data', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    child.once('exit', done)
    child.stdout?.once('data', done)
    child.stderr?.once('data', done)
  })
}

function signalGroup(child: ChildProcess, pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    // 进程组已不存在或无权限时退回只杀子进程本身。
    signalChild(child, signal)
  }
}

function signalChild(child: ChildProcess, signal?: NodeJS.Signals): void {
  try {
    child.kill(signal)
  } catch {
    // 已退出。
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

function envValue(env: Record<string, string | undefined>, name: string, windows: boolean): string | undefined {
  if (!windows) return env[name]
  const key = Object.keys(env).find((item) => item.toLowerCase() === name.toLowerCase())
  return key ? env[key] : undefined
}
