import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validCodexThreadActionParams, classifyJsonRpc, MAX_FRAME_BYTES, type AgentAuthStatus, type CodexPluginInventory } from '@qn/protocol'
import {
  AgentHostError,
  agentConfigEnv,
  JsonRpcAgentHost,
  OVERSIZE_RESPONSE,
  parseAgentConfigDir,
  type AgentHostHub,
  type AgentOpenOptions,
  type AgentRuntimeOpen,
  type RuntimeStatus,
} from './agentHost'
import { expandAgentPath } from './agentPath'
import { asRecord, isRecord } from './agentV2'
import { SCHEDULE_THREAD_BUSY, SCHEDULE_THREAD_BUSY_MESSAGE } from './agentRpcError'
import { projectCodexPluginInventory } from './codexPlugins'
import { CodexBackgroundTerminals, type BackgroundTerminalMethod } from './codexBackgroundTerminals'
import { expandSkillCwds, threadCwdsOf, withExtraInstructions, withExtraSkillPrompts, withExtraWritableRoots } from './codexExtraDirs'
import { CodexPromptSuggestions } from './codexPromptSuggestions'
import { AgentStillRunningError, forceAgentProcess } from './forceAgentProcess'
import type { ForwardedRequest } from './idMapper'
import { redact } from './log'
import { withCompanionNode } from './nodePath'
import type { ProcSample } from './processTree'
import type { ProjectExtraDirs } from './projectDirs'

interface InitDeferred {
  id: string
  promise: Promise<void>
  resolve(): void
  reject(err: Error): void
}

type AccessSettings = { approvalPolicy: unknown; approvalsReviewer?: string; sandboxPolicy: Record<string, unknown> }
type StartingTurn = {
  checkpoint?: import('./workspace/git/checkpoints').PendingCheckpoint
  threadId: unknown
  completed: Set<string>
  suggestion?: ReturnType<CodexPromptSuggestions['begin']>
}
type ThreadRecovery = {
  turnId?: string
  stopped?: (interrupted: boolean) => void
  closed?: (closed: boolean) => void
}
type PendingInterrupt = { threadId: string; turnId: string; ids: string[]; timer: NodeJS.Timeout }
const INTERRUPT_TIMEOUT_MS = 10_000
type ManagedRequest = { resolve(result: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }
type ManagedMethod = 'thread/resume' | 'turn/interrupt' | 'thread/unsubscribe' | 'plugin/installed' | 'config/mcpServer/reload' | 'thread/turns/list' | 'account/read'
  | 'account/rateLimits/read' | 'account/rateLimitResetCredit/consume' | 'thread/sample' | 'thread/sample/cancel' | BackgroundTerminalMethod

export interface CodexCommand {
  command: string
  args: string[]
  shell: boolean
  /** Windows .cmd/.bat 经 cmd.exe 启动时需要原样传参 */
  windowsVerbatimArguments?: boolean
}

export interface CodexResolveEnv {
  platform: string
  pathValue: string
  delimiter: string
  home: string
  appData?: string
  localAppData?: string
  comspec?: string
}

export function defaultCodexResolveEnv(): CodexResolveEnv {
  return {
    platform: process.platform,
    pathValue: process.env['PATH'] ?? '',
    delimiter: path.delimiter,
    home: os.homedir(),
    ...(process.env['APPDATA'] ? { appData: process.env['APPDATA'] } : {}),
    ...(process.env['LOCALAPPDATA'] ? { localAppData: process.env['LOCALAPPDATA'] } : {}),
    ...(process.env['ComSpec'] ? { comspec: process.env['ComSpec'] } : {}),
  }
}

// 引号会破坏 cmd /s 的边界，% / ! 会在 cmd 里展开，换行能注入新命令；这些字符一律拒绝。
const CMD_UNSAFE = /["%!\r\n\0]/

/** 每个 token 单独加引号；cmd /s 剥离最外层引号后，& | < > 等元字符仍在引号内。 */
export function quoteCmdToken(value: string): string {
  if (CMD_UNSAFE.test(value)) throw new Error('Windows 脚本参数包含不允许的字符')
  return `"${value}"`
}

const INIT_TIMEOUT_MS = 10_000
const MANAGED_REQUEST_TIMEOUT_MS = 25_000
const MAX_REPLAY_EVENT_BYTES = MAX_FRAME_BYTES - 512

interface ResumeAttempt {
  params: Record<string, unknown>
  deadline: number
  delay: number
  timer?: NodeJS.Timeout
}

// 只保留官方账号展示字段的内存摘要。套餐变化不能说明换号，API key 之间也无法区分。
export function codexAccountIdentity(response: unknown): string | undefined {
  const account = asRecord(asRecord(response)?.account)
  if (account?.type === 'apiKey') return 'apiKey'
  if (account?.type !== 'chatgpt' || typeof account.email !== 'string' || !account.email.trim()) return
  return createHash('sha256').update(account.email.trim().toLowerCase()).digest('hex')
}

/**
 * 一个 daemon 只有一个常驻 codex app-server 子进程；initialize / initialized 由 daemon 自己做，
 * 客户端只见 JSON-RPC 业务消息。
 */
export class CodexHost extends JsonRpcAgentHost {
  private child: ChildProcess | null = null
  private stdoutRemainder = ''
  private skippingStdoutLine = false
  private init: InitDeferred | null = null
  private initDone = false
  private initializeResult: unknown = null
  /** 上次强制结束后仍存活的子进程。此时外壳可能已退出，重试时须继续结束它们。 */
  private lingering: readonly ProcSample[] = []
  private initCounter = 0
  private readonly loadingThreads = new Map<string, ResumeAttempt | null>()
  private readonly recentUpgrade?: () => boolean
  private readonly startingTurns = new Map<string, StartingTurn>()
  private readonly acknowledgedTurns = new Map<string, unknown>()
  private readonly recovering = new Map<string, ThreadRecovery>()
  private readonly pendingInterrupts = new Map<string, PendingInterrupt>()
  private readonly threadAccess = new Map<string, AccessSettings>()
  private readonly managedAccess = new Set<string>()
  private readonly managedRequests = new Map<string, ManagedRequest>()
  private managedRequestId = 0
  private codexHome: string | undefined
  private configuredPath: string | undefined
  private onInitialAccount?: (raw: unknown) => void
  private initialAccount?: Promise<string | undefined>
  private checkingAccount?: Promise<unknown>
  private accountChange?: { identity: string; confirmation: string }
  private openQueue: Promise<unknown> = Promise.resolve()
  private replacingChild = false
  private shuttingDown = false
  private mcpReload: Promise<Record<string, never>> | null = null
  private experimentalSuggestions = false
  private experimentalBackgroundTerminals = false
  private readonly activeGoals = new Set<string>()
  private readonly ephemeralThreads = new Set<string>()
  /** 对话 ID → 工作目录，用于给只带 threadId 的请求找到项目附加目录。 */
  private readonly threadCwds = new Map<string, string>()
  private readonly extraDirs: ProjectExtraDirs | undefined
  private readonly onRateLimits: ((response: unknown) => void) | undefined
  private readonly suggestions = new CodexPromptSuggestions(
    (params, signal) => this.requestManaged('thread/sample', params, 12_000, signal),
    (message) => this.emit(message),
  )
  private readonly terminals = new CodexBackgroundTerminals(
    (method, params, timeout) => this.requestManaged(method, params, timeout),
    (message) => this.emit(message),
  )

  get hasScheduledWork(): boolean { return this.activeGoals.size > 0 }

  /** 定时任务也会启动进程，额度推送对应的配置可能与上次客户端连接不同。 */
  get currentRuntime() { return { codexHome: this.codexHome, codexPath: this.configuredPath } }

  get canRestartForAccount(): boolean {
    return this.initDone && !this.replacingChild && !this.shuttingDown && !this.isClosed &&
      !this.activeTurns && !this.hasPendingTurns && !this.hasScheduledWork && !this.backgroundTasks &&
      !this.hasPendingActivity && !this.managedRequests.size
  }

  get restartOptions() {
    return { ...this.currentRuntime, codexPromptSuggestions: this.experimentalSuggestions, codexBackgroundTasks: this.experimentalBackgroundTerminals }
  }

  // A single short-lived probe serves the display and the idle restart check.
  // Keep only the normal host's identity digest once the in-flight read settles.
  private async probeAccount(options: AgentOpenOptions): Promise<unknown> {
    const probe = new CodexHost({ send() {}, broadcastRecv() {}, broadcastEvt() {}, log() {} })
    let result: unknown
    probe.onInitialAccount = (raw) => { result = raw }
    try {
      await probe.open(options)
      await probe.initialAccount
      return result
    } catch {
      return undefined
    } finally {
      probe.shutdown()
    }
  }

  private async freshAccount() {
    const check = this.checkingAccount ??= this.probeAccount(this.currentRuntime)
    const raw = await check
    if (this.checkingAccount === check) this.checkingAccount = undefined
    return raw
  }

  async readDisplayAccount(executable: string | undefined, directory: string | undefined) {
    if (this.configuredPath !== executable || this.codexHome !== directory) {
      return { raw: await this.probeAccount({ codexPath: executable, codexHome: directory }) }
    }
    const child = this.child
    const raw = await this.freshAccount()
    const previous = await this.initialAccount
    const current = codexAccountIdentity(raw)
    return { raw, outOfSync: !!(child && child === this.child && previous && current && previous !== current) }
  }

  async checkAccount() {
    const child = this.child
    const initial = await this.initialAccount
    if (!initial || !child || this.child !== child || this.replacingChild || this.shuttingDown) return { state: 'unknown' } as const
    const identity = codexAccountIdentity(await this.freshAccount())
    if (!identity || this.child !== child || this.replacingChild || this.shuttingDown) return { state: 'unknown' } as const
    if (identity === initial) {
      this.accountChange = undefined
      return { state: 'unchanged' } as const
    }
    if (this.accountChange?.identity !== identity) this.accountChange = { identity, confirmation: randomUUID() }
    return { state: 'changed', confirmation: this.accountChange.confirmation } as const
  }

  get hasPrivateSessions() { return this.ephemeralThreads.size > 0 }

  async releaseThread(id: string) {
    if (this.recovering.has(id) || !this.canReleaseThread(id) || this.ephemeralThreads.has(id) || this.activeGoals.has(id) ||
        [...this.startingTurns.values()].some(t => t.threadId === id) ||
        [...this.acknowledgedTurns.values()].includes(id) ||
        this.terminals.snapshot().params.threads.some(t => t.threadId === id)) return false
    const reply = asRecord(await this.requestManaged('thread/unsubscribe', { threadId: id }, 3000))
    return reply?.status === 'unsubscribed' || reply?.status === 'notLoaded'
  }

  busyInWorkspace(matches: (cwd?: string) => boolean): boolean {
    const active = (id: unknown) => matches(typeof id === 'string' ? this.threadCwds.get(id) : undefined)
    return !!this.backgroundTasks || [...this.startingTurns.values()].some((item) => active(item.threadId)) ||
      [...this.acknowledgedTurns.values(), ...this.activeGoals].some(active)
  }

  get hasPendingTurns(): boolean {
    return this.recovering.size > 0 || this.startingTurns.size > 0 || this.acknowledgedTurns.size > 0
  }

  get promptSuggestionsAvailable(): boolean {
    return this.experimentalSuggestions && this.supportsExperimentalMethods
  }

  get backgroundTasksAvailable(): boolean {
    return this.experimentalBackgroundTerminals && this.supportsExperimentalMethods && !this.terminals.unsupported
  }

  get backgroundTasks(): number { return this.terminals.count }

  backgroundTaskSnapshot() { return this.terminals.snapshot() }

  private get supportsExperimentalMethods(): boolean {
    if (!this.initDone) return false
    const userAgent = asRecord(this.initializeResult)?.userAgent
    const version = typeof userAgent === 'string' ? /\b(\d+)\.(\d+)\.\d+/.exec(userAgent) : null
    return !!version && (Number(version[1]) > 0 || Number(version[2]) >= 172)
  }

  constructor(hub: AgentHostHub, options: {
    stateDir?: string
    extraDirs?: ProjectExtraDirs
    recentUpgrade?: () => boolean
    /** 客户端读取额度得到的结果，daemon 自己的读取不通知。 */
    onRateLimits?: (response: unknown) => void
  } = {}) {
    super(hub, 'codex app-server', 'codex', options.stateDir)
    this.extraDirs = options.extraDirs
    this.recentUpgrade = options.recentUpgrade
    this.onRateLimits = options.onRateLimits
  }

  protected openAgent(options: AgentOpenOptions): Promise<AgentRuntimeOpen> {
    const open = this.openQueue.then(async () => {
      if (this.shuttingDown) throw new Error('Agent 已退出')
      const directory = parseAgentConfigDir(options.codexHome, 'CODEX_HOME')
      const executable = typeof options.codexPath === 'string' ? options.codexPath.trim() || undefined : undefined
      if (options.requireSameConfiguration && this.child &&
        (this.codexHome !== directory || this.configuredPath !== executable)) {
        throw new AgentHostError('config_dir_busy', 'Codex 当前进程使用了不同的定时任务配置')
      }
      if (this.initCounter > 0 && this.codexHome !== directory) {
        if (this.child) {
          if (this.activeTurns > 0 || this.hasPendingTurns || this.backgroundTasks > 0) {
            throw new AgentHostError('config_dir_busy', 'Codex 正在运行，请在当前轮次结束后再切换配置目录')
          }
          await this.replaceChild(this.child)
        }
        this.clearReplay()
      }
      if (this.shuttingDown) throw new Error('server 正在退出')
      if (!this.child) {
        this.start(options, directory)
        this.configuredPath = executable
      }
      const init = this.init
      if (!init) throw new Error('codex 初始化状态异常')
      try {
        await init.promise
      } catch (err) {
        if (this.child && !this.shuttingDown) await this.replaceChild(this.child)
        throw err
      }
      return { initialize: this.initializeResult ?? null }
    })
    this.openQueue = open.catch(() => {})
    return open
  }

  protected agentStatus(): RuntimeStatus {
    const child = this.child
    if (child && !this.replacingChild && typeof child.pid === 'number') return { running: true, pid: child.pid }
    return { running: false }
  }

  listInstalledPlugins(configuredHome: unknown): Promise<CodexPluginInventory> {
    const directory = parseAgentConfigDir(configuredHome, 'CODEX_HOME')
    if (this.initDone && this.codexHome !== directory) {
      throw new AgentHostError('config_dir_busy', 'Codex 当前使用其他配置目录，请打开目标配置的对话后刷新')
    }
    return this.requestManaged('plugin/installed', {}).then(projectCodexPluginInventory)
  }

  readAuthStatus(executable: string | undefined, directory: string | undefined): Promise<AgentAuthStatus> | undefined {
    if (!this.initDone || this.configuredPath !== executable || this.codexHome !== directory) return undefined
    return this.requestManaged('account/read', { refreshToken: false }, 3_000).then((raw) => {
      const result = asRecord(raw)
      const account = asRecord(result?.account)
      if (account?.type === 'chatgpt') return 'loggedIn'
      if (account?.type === 'apiKey') return 'apiKey'
      if (account) return 'configured'
      if (result?.account === null && result.requiresOpenaiAuth === true) return 'required'
      if (result?.account === null && result.requiresOpenaiAuth === false) return 'notRequired'
      return 'unknown'
    })
  }

  /** 内部请求只使用已有握手的进程。 */
  requestManaged(method: ManagedMethod, params?: Record<string, unknown>, timeoutMs = MANAGED_REQUEST_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
    const stdin = this.child?.stdin
    if (!this.initDone || this.replacingChild || this.shuttingDown || !stdin?.writable || stdin.destroyed) {
      return Promise.reject(new AgentHostError('agent_unavailable', 'Codex 尚未运行'))
    }
    if (signal?.aborted) return Promise.reject(signal.reason)
    const id = `qn-management-${++this.managedRequestId}`
    return new Promise((resolve, reject) => {
      const abandon = (error: unknown) => {
        if (!this.managedRequests.delete(id)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(error)
        if (method === 'thread/sample') {
          void this.requestManaged('thread/sample/cancel', { requestId: id }, 3_000).catch(() => {})
        }
      }
      const onAbort = () => abandon(signal?.reason)
      const timer = setTimeout(() => abandon(new AgentHostError('timeout', '等待 Codex 响应超时，请刷新后重试')), timeoutMs).unref()
      this.managedRequests.set(id, {
        timer,
        resolve: (result) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(method === 'thread/turns/list' && typeof params?.threadId === 'string'
            ? this.decorateHistory(result, params.threadId) : result)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      this.sendToAgent({ id, method, ...(params === undefined ? {} : { params }) })
    })
  }

  protected sendToAgent(msg: Record<string, unknown>): void {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      if (msg.method === 'turn/interrupt') {
        this.emit({ id: msg.id, error: { code: -32000, message: 'Codex 暂时无法接收停止请求，请稍后重试' } })
        return
      }
      this.hub.log('codex stdin 不可写，消息已丢弃') // i18n-ignore: 仅进日志
      return
    }
    try {
      const outgoing = this.prepareRequest(msg)
      if (!outgoing) return
      const starts = outgoing.method === 'turn/start' && typeof outgoing.id === 'string' ? this.startingTurns.get(outgoing.id) : undefined
      if (this.hub.checkpoints && starts && typeof starts.threadId === 'string' && !this.ephemeralThreads.has(starts.threadId)) {
        const threadId = starts.threadId
        const cwd = asRecord(outgoing.params)?.cwd ?? this.threadCwds.get(threadId)
        if (typeof cwd === 'string' && ![...this.acknowledgedTurns.values()].includes(threadId)) {
          this.threadCwds.set(threadId, cwd)
          const requestId = outgoing.id as string
          // 绑定原始请求与原始子进程。等待期间重启绝不能向新进程发送旧输入。
          void this.hub.checkpoints.prepare({ agent: 'codex', threadId, cwd }).then((checkpoint) => {
            if (this.child?.stdin !== stdin || this.startingTurns.get(requestId) !== starts) return
            starts.checkpoint = checkpoint
            stdin.write(JSON.stringify(outgoing) + '\n')
          }).catch(() => {
            if (this.startingTurns.get(requestId) !== starts) return
            this.startingTurns.delete(requestId)
            this.emit({ id: requestId, error: { code: -32000, message: '工作区正在回滚，请稍后重试' } })
          })
          return
        }
      }
      const line = JSON.stringify(outgoing)
      if (typeof line === 'string') stdin.write(`${line}\n`)
    } catch {
      this.hub.log('序列化发往 codex 的消息失败') // i18n-ignore: 仅进日志
    }
  }

  protected detachAgent(_clientId: number, dropped: readonly ForwardedRequest[]): void {
    for (const { daemonId } of dropped) {
      const attempt = this.loadingThreads.get(daemonId)
      if (attempt?.timer) {
        clearTimeout(attempt.timer)
        this.loadingThreads.delete(daemonId)
      } else if (attempt) {
        // 仍在途的回包继续用于记录权限，但不再替已断开的客户端重试。
        this.loadingThreads.set(daemonId, null)
      }
    }
  }

  /** 升级时先让 app-server 落盘。只关闭外壳，旧进程可能在新版接管后仍持有会话写锁。 */
  async shutdownForUpgrade(): Promise<void> {
    const child = this.child
    this.child = null
    this.shutdown()
    if (!child?.pid) return
    const exited = await new Promise<boolean>((resolve) => {
      const onExit = () => {
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        child.removeListener('exit', onExit)
        resolve(false)
      }, 1_000)
      child.once('exit', onExit)
      child.stdin?.end()
    })
    if (exited) return
    this.hub.log('升级时 Codex 未及时退出，正在结束旧进程树') // i18n-ignore: 仅进日志
    // ensure 最多等旧 IPC 退出 5 秒，进程扫描或系统命令卡住时仍要为释放监听留出时间。
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        this.forceChild(child),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Codex shutdown timeout')), 3_000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  reloadMcp(configuredHome: unknown): Promise<Record<string, never>> {
    const directory = parseAgentConfigDir(configuredHome, 'CODEX_HOME')
    if (this.initDone && this.codexHome !== directory) {
      throw new AgentHostError('config_dir_busy', 'Codex 当前使用其他配置目录，请重新打开对话')
    }
    if (this.activeTurns > 0 || this.hasPendingTurns) {
      throw new AgentHostError('agent_busy', '请在进行中的 Codex 轮次结束后重新加载 MCP 配置')
    }
    // 官方方法作用于整个进程。多个客户端同时确认时，共用当前请求。
    this.mcpReload ??= this.requestManaged('config/mcpServer/reload')
      .then(() => ({})).finally(() => { this.mcpReload = null })
    return this.mcpReload
  }

  protected closeAgent(): void {
    this.shuttingDown = true
    const child = this.child
    this.child = null
    this.initDone = false
    this.init?.reject(new Error('server 正在退出'))
    this.init = null
    this.clearRequestState()
    if (!child) return
    try {
      child.stdin?.end()
    } catch {
      // 进程可能已退出。
    }
    try {
      child.kill()
    } catch {
      // 同上。
    }
  }

  protected override async stopAgentForRestart(): Promise<number[]> {
    this.shuttingDown = true
    const child = this.child?.pid ? this.child : null
    if (!child && this.lingering.length === 0) return []
    const pids = child?.pid ? [child.pid] : this.lingering.map(({ pid }) => pid)
    try {
      await this.forceChild(child)
      this.lingering = []
      return pids
    } catch (error) {
      if (error instanceof AgentStillRunningError) this.lingering = error.remaining
      throw error
    }
  }

  private forceChild(child: ChildProcess | null): Promise<void> {
    return forceAgentProcess(child, (onExit) => {
      child?.once('exit', onExit)
      return () => child?.removeListener('exit', onExit)
    }, 'Codex', this.lingering)
  }

  private async replaceChild(child: ChildProcess): Promise<void> {
    this.replacingChild = true
    try {
      await new Promise<void>((resolve, reject) => {
        const onExit = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          child.removeListener('exit', onExit)
          reject(new AgentHostError('config_dir_busy', 'Codex 尚未退出，配置目录未切换，请稍后重试'))
        }, 3000)
        child.once('exit', onExit)
        child.kill()
      })
    } finally {
      this.replacingChild = false
    }
  }

  protected override decorateHistory(result: unknown, threadId?: string): unknown {
    return this.suggestions.history(result, threadId)
  }

  private start(options: AgentOpenOptions, directory: string | undefined): void {
    const spec = resolveCodexCommand(options.codexPath)
    const child = spawn(spec.command, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: spec.shell,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env: withCompanionNode(agentConfigEnv(process.env, 'CODEX_HOME', directory), spec.command),
    })
    this.child = child
    this.experimentalSuggestions = options.codexPromptSuggestions === true
    this.experimentalBackgroundTerminals = options.codexBackgroundTasks === true
    this.codexHome = directory
    this.stdoutRemainder = ''
    this.skippingStdoutLine = false
    this.initializeResult = null

    const initId = `qn-init-${++this.initCounter}`
    this.initDone = false
    this.init = makeDeferred(initId, INIT_TIMEOUT_MS)

    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.child === child) this.onStdout(chunk)
    })
    // Agent 的 stderr 可能包含环境变量或原始请求。持续排空管道，只记一次固定摘要。
    child.stderr?.once('data', () => {
      if (this.child === child) this.hub.log('codex app-server 有诊断输出') // i18n-ignore: 仅进日志
    })
    child.stderr?.resume()
    child.stdin?.on('error', () => this.hub.log('codex stdin 写入失败')) // i18n-ignore: 仅进日志
    child.on('error', (err: Error) => {
      if (this.child !== child) return
      this.hub.log(`codex 启动失败: ${redact(err.message)}`) // i18n-ignore: 仅进日志
      this.finishChild(null, null, err.message)
    })
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child !== child) return
      this.finishChild(code, signal, null)
    })

    this.sendToAgent({
      id: initId,
      method: 'initialize',
      params: {
        // 握手版本使用固定值，避免随 QingCode 发行版本和构建哈希变化。
        clientInfo: { name: 'qingcode-next', title: 'QingCode', version: '0.0.0' },
        ...(this.experimentalSuggestions || this.experimentalBackgroundTerminals ? { capabilities: { experimentalApi: true } } : {}),
      },
    })
  }

  private onStdout(chunk: string): void {
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start)
      const end = newline < 0 ? chunk.length : newline
      if (!this.skippingStdoutLine) {
        // 历史回包可接近协议帧上限，必须按整行计数，且跳过超长行的后续片段。
        if (this.stdoutRemainder.length + end - start > MAX_FRAME_BYTES) {
          const head = this.stdoutRemainder.slice(0, 128) + chunk.slice(start, Math.min(end, start + 128))
          const responseId = /^\s*\{\s*"id"\s*:\s*"(qn-(?:c|management-)\d+)"\s*,\s*"(?:result|error)"\s*:/.exec(head)?.[1]
          this.stdoutRemainder = ''
          this.skippingStdoutLine = true
          // app-server 的响应把 id 放在内容之前，超限时仍可结束这条请求。
          if (responseId) this.handleCodexMessage({ id: responseId, error: OVERSIZE_RESPONSE })
          else this.hub.log('codex stdout 单行过长，已丢弃') // i18n-ignore: 仅进日志
        } else {
          this.stdoutRemainder += chunk.slice(start, end)
        }
      }
      if (newline < 0) return
      const line = this.stdoutRemainder.trim()
      this.stdoutRemainder = ''
      this.skippingStdoutLine = false
      if (line) this.consumeLine(line)
      start = end + 1
    }
  }

  private consumeLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.hub.log('codex stdout 出现非 JSON 行') // i18n-ignore: 仅进日志
      return
    }
    if (!isRecord(parsed)) {
      this.hub.log('codex stdout 出现非对象消息') // i18n-ignore: 仅进日志
      return
    }
    // 回放还会附加帧类型和序号，须在入缓冲前为这些字段留出空间。
    if (line.length > MAX_REPLAY_EVENT_BYTES / 3
        && classifyJsonRpc(parsed) !== 'response' && Buffer.byteLength(JSON.stringify(parsed)) > MAX_REPLAY_EVENT_BYTES) {
      this.hub.log('codex stdout 事件超过传输大小上限') // i18n-ignore: 仅进日志
      return
    }
    this.handleCodexMessage(parsed)
  }

  private handleCodexMessage(msg: Record<string, unknown>): void {
    // initialize 的响应属于 daemon 自己的握手，不能转发给客户端。
    // 成功后的 deferred 要保留：后续 codex.open 直接复用已完成的握手结果。
    if (this.init && !this.initDone && msg.id === this.init.id && ('result' in msg || 'error' in msg)) {
      const init = this.init
      if (msg.error !== undefined) {
        this.init = null
        init.reject(new Error('codex initialize 失败'))
        return
      }
      this.initDone = true
      this.initializeResult = msg.result ?? null
      this.sendToAgent({ method: 'initialized' })
      this.initialAccount = this.requestManaged('account/read', { refreshToken: false }, 3_000)
        .then((raw) => {
          this.onInitialAccount?.(raw)
          return codexAccountIdentity(raw)
        }, () => undefined)
      init.resolve()
      return
    }
    if (typeof msg.id === 'string' && ('result' in msg || 'error' in msg)) {
      if (this.pendingInterrupts.has(msg.id)) {
        // app-server 的回执只表示收到了命令，实际停止由本轮结束事件确认。
        if (msg.error !== undefined) this.finishInterrupt(msg.id, { error: msg.error })
        return
      }
      if (msg.id.startsWith('qn-management-')) {
        const pending = this.managedRequests.get(msg.id)
        if (pending) {
          this.managedRequests.delete(msg.id)
          clearTimeout(pending.timer)
          if (msg.error !== undefined) {
            // 部分版本反序列化未知方法时返回 Invalid Request，而不是 Method Not Found。
            const missing = isRecord(msg.error) && (msg.error.code === -32601 || (
              msg.error.code === -32600 && typeof msg.error.message === 'string' &&
              /^Invalid request: unknown variant\b/.test(msg.error.message)
            ))
            const oversized = isRecord(msg.error) && msg.error.code === OVERSIZE_RESPONSE.code && msg.error.data === OVERSIZE_RESPONSE.data
            pending.reject(missing ? new AgentHostError('agent_method_unsupported', '当前 Codex 版本不支持此操作')
              : oversized ? new AgentHostError('agent_response_too_large', OVERSIZE_RESPONSE.message)
              : new AgentHostError('agent_rpc_failed', 'Codex 未能完成操作，请刷新后重试'))
          } else {
            pending.resolve(msg.result)
          }
        }
        return
      }
      const pending = this.startingTurns.get(msg.id)
      if (pending) {
        this.startingTurns.delete(msg.id)
        const turn = isRecord(msg.result) && isRecord(msg.result.turn) ? msg.result.turn : null
        if (typeof turn?.id === 'string') void pending.checkpoint?.bind(turn.id).catch(() => {})
        // RPC 响应可能先于 turn/started 通知抵达，配置目录切换也要保护这段间隔。
        if (turn?.status === 'inProgress' && typeof turn.id === 'string' && !pending.completed.has(turn.id)) {
          this.acknowledgedTurns.set(turn.id, pending.threadId)
        }
        if (pending.suggestion && typeof pending.threadId === 'string') {
          this.suggestions.acknowledge(pending.threadId, pending.suggestion, turn)
        }
      }
      // 只有 account/rateLimits/read 的结果带这个字段。
      if (isRecord(msg.result) && 'rateLimitResetCredits' in msg.result) this.onRateLimits?.(msg.result)
      this.rememberThreadCwds(msg.result)
      const resume = this.loadingThreads.get(msg.id)
      if (resume && this.retryResume(msg.id, resume, asRecord(msg.error))) return
      if (this.loadingThreads.delete(msg.id)) this.readThreadAccess(msg.result)
    }
    if ((msg.method === 'turn/started' || msg.method === 'turn/completed') &&
      isRecord(msg.params) && isRecord(msg.params.turn)) {
      const id = msg.params.turn.id
      const threadId = msg.params.threadId
      if (typeof id === 'string' && msg.method === 'turn/started') {
        this.acknowledgedTurns.set(id, threadId)
        if (typeof threadId === 'string') this.suggestions.started(threadId, id)
      } else if (typeof id === 'string') {
        this.acknowledgedTurns.delete(id)
        for (const pending of this.startingTurns.values()) {
          if (pending.threadId === threadId) pending.completed.add(id)
        }
      }
    }
    const params = asRecord(msg.params)
    const threadId = params?.threadId
    // 只看本次进程的现场事件。读取历史目标不会启动执行，也不应阻止升级。
    if (typeof threadId === 'string') {
      if (msg.method === 'thread/goal/updated' && asRecord(params?.goal)?.status === 'active') this.activeGoals.add(threadId)
      else if (msg.method === 'thread/goal/updated' || msg.method === 'thread/goal/cleared' ||
        msg.method === 'thread/closed' || msg.method === 'thread/deleted' || msg.method === 'thread/archived') this.activeGoals.delete(threadId)
    }
    const recovery = typeof threadId === 'string' ? this.recovering.get(threadId) : undefined
    if (msg.method === 'thread/closed' && recovery?.closed) {
      // This is a transient close. Publishing it would expire persistent side chats.
      recovery.closed(true)
      return
    }
    this.emit(msg)
    if (msg.method === 'turn/completed') {
      const completed = asRecord(params?.turn)
      if (recovery?.stopped && completed?.id === recovery.turnId) recovery.stopped(completed?.status === 'interrupted')
      const turnId = asRecord(params?.turn)?.id
      for (const [id, pending] of this.pendingInterrupts) {
        if (pending.threadId === threadId && pending.turnId === turnId) this.finishInterrupt(id, { result: {} })
      }
    }
    if (msg.method === 'thread/started') {
      this.trackEphemeralThread(params?.thread)
    } else if (typeof threadId === 'string') {
      if (this.backgroundTasksAvailable && (msg.method === 'turn/started' || msg.method === 'turn/completed')) {
        this.terminals.turnChanged(threadId, msg.method === 'turn/started')
      }
      if (msg.method === 'thread/closed' || msg.method === 'thread/deleted') this.terminals.remove(threadId)
      if (msg.method === 'turn/completed') {
        const turn = asRecord(params?.turn)
        if (typeof turn?.id === 'string') this.suggestions.completed(threadId, turn.id, turn.status)
      } else if (msg.method === 'thread/closed' || msg.method === 'thread/deleted' ||
        msg.method === 'thread/reverted' || msg.method === 'thread/archived') {
        this.suggestions.invalidate(threadId)
        if (msg.method === 'thread/closed' || msg.method === 'thread/deleted') this.ephemeralThreads.delete(threadId)
      }
    }
  }

  /** 旧版 daemon 可能先于 Codex 退出。只重试明确未取得写锁的恢复请求。 */
  private retryResume(id: string, attempt: ResumeAttempt, error: Record<string, unknown> | null): boolean {
    if (error?.code !== -32600 || error.message !== `thread ${attempt.params.threadId} already has an active writer` ||
      Date.now() + attempt.delay > attempt.deadline || !this.recentUpgrade?.()) return false
    attempt.timer = setTimeout(() => {
      if (this.loadingThreads.get(id) !== attempt) return
      attempt.timer = undefined
      if (Date.now() > attempt.deadline || this.replacingChild || this.shuttingDown || !this.child?.stdin?.writable) {
        this.loadingThreads.delete(id)
        this.emit({ id, error })
        return
      }
      this.sendToAgent({ id, method: 'thread/resume', params: attempt.params })
    }, attempt.delay)
    attempt.delay = Math.min(attempt.delay * 2, 3_000)
    return true
  }

  private prepareRequest(msg: Record<string, unknown>): Record<string, unknown> | null {
    if (msg.method === 'config/mcpServer/reload' &&
      (typeof msg.id !== 'string' || !this.managedRequests.has(msg.id))) {
      // 重载会影响当前进程内的全部对话，统一走带管理权限与轮次检查的 daemon 方法。
      if (typeof msg.id === 'string') {
        this.emit({ id: msg.id, error: { code: -32000, message: '请在 MCP 服务状态面板中重新加载配置', data: 'forbidden' } })
      }
      return null
    }
    if (typeof msg.id !== 'string') return msg
    const thread = asRecord(msg.params)?.threadId
    if (msg.method === 'qingcode/thread/recover') {
      if (!validCodexThreadActionParams(msg.method, msg.params)) {
        this.emit({ id: msg.id, error: { code: -32602, message: 'Invalid params' } })
      } else {
        void this.recoverThread(msg.id, msg.params)
      }
      return null
    }
    if (this.managedRequests.has(msg.id) && (msg.method === 'turn/interrupt' || msg.method === 'thread/resume')) {
      return msg.method === 'thread/resume' ? this.prepareThreadOpen(msg) : msg
    }
    if (typeof thread === 'string' && this.recovering.has(thread) && !this.managedRequests.has(msg.id) &&
        ['turn/start', 'turn/steer', 'thread/compact/start', 'thread/revert', 'thread/resume', 'thread/unsubscribe'].includes(String(msg.method))) {
      this.emit({ id: msg.id, error: { code: -32000, message: '对话正在恢复，请稍后再试' } })
      return null
    }
    if (msg.method === 'turn/interrupt' && isRecord(msg.params) && typeof msg.params.threadId === 'string' &&
      typeof msg.params.turnId === 'string') {
      return this.prepareInterrupt(msg.id, msg, msg.params.threadId, msg.params.turnId)
    }
    if (msg.method === 'qingcode/backgroundTasks/list' || msg.method === 'qingcode/backgroundTasks/stop') {
      this.handleBackgroundTaskRequest(msg.id, msg.method, asRecord(msg.params))
      return null
    }
    if (typeof msg.method === 'string' && msg.method.startsWith('thread/backgroundTerminals/') && !this.managedRequests.has(msg.id)) {
      this.emit({ id: msg.id, error: { code: -32601, message: 'Method not found' } })
      return null
    }
    if ((msg.method === 'thread/sample' || msg.method === 'thread/sample/cancel') && !this.managedRequests.has(msg.id)) {
      this.emit({ id: msg.id, error: { code: -32601, message: 'Method not found' } })
      return null
    }
    const requestId = msg.id
    if (msg.method === 'thread/start' || msg.method === 'thread/resume' || msg.method === 'thread/fork') {
      if (!this.loadingThreads.has(requestId)) {
        const params = asRecord(msg.params)
        // 仅保留按 ID 打开会话的参数。给客户端 30 秒超时留出加载历史和传输的时间。
        this.loadingThreads.set(requestId, msg.method === 'thread/resume' && typeof params?.threadId === 'string' &&
          Object.keys(params).every(key => key === 'threadId' || key === 'excludeTurns')
          ? { params, deadline: Date.now() + 20_000, delay: 500 } : null)
      }
      msg = this.prepareThreadOpen(msg)
    }
    if (msg.method === 'skills/list' && isRecord(msg.params)) {
      const cwds = expandSkillCwds(msg.params.cwds, (cwd) => this.extraDirs?.dirsFor(cwd) ?? [])
      if (cwds) msg = { ...msg, params: { ...msg.params, cwds } }
    }
    if (msg.method === 'turn/steer' && isRecord(msg.params) && typeof msg.params.threadId === 'string') {
      const input = withExtraSkillPrompts(msg.params.input, this.extraDirs?.dirsFor(this.threadCwds.get(msg.params.threadId)) ?? [])
      if (input) msg = { ...msg, params: { ...msg.params, input } }
    }
    if (msg.method !== 'turn/start' || !isRecord(msg.params)) {
      if ((msg.method === 'thread/revert' || msg.method === 'thread/compact/start' || msg.method === 'review/start') &&
        isRecord(msg.params) && typeof msg.params.threadId === 'string') this.suggestions.invalidate(msg.params.threadId)
      return msg
    }
    const { qingcodeAccessOverride, qingcodeScheduledContinuation, ...params } = msg.params
    const threadId = params.threadId
    if (typeof threadId === 'string') {
      const baseline = this.threadAccess.get(threadId)
      if (qingcodeScheduledContinuation === true && (
        [...this.startingTurns.values()].some((pending) => pending.threadId === threadId) ||
        [...this.acknowledgedTurns.values()].includes(threadId)
      )) {
        // Codex 会把 turn/start 追加到活动轮次并忽略权限覆盖，定时续用必须等待下一次触发。
        this.emit({ id: msg.id, error: { code: SCHEDULE_THREAD_BUSY, message: SCHEDULE_THREAD_BUSY_MESSAGE } })
        return null
      }
      if (qingcodeAccessOverride === true || qingcodeScheduledContinuation === true) {
        if (!baseline) {
          this.emit({ id: msg.id, error: { code: -32602, message: '无法确认对话默认权限，请重新打开对话后重试' } })
          return null
        }
        this.managedAccess.add(threadId)
      } else if (baseline && this.managedAccess.has(threadId)) {
        // app-server 将每轮覆盖项沿用到后续轮次，普通发送需要恢复会话原有权限。
        params.approvalPolicy ??= baseline.approvalPolicy
        params.sandboxPolicy ??= baseline.sandboxPolicy
        // 「替我批准」会切换审批审查方，也需随基线一起恢复。
        if (baseline.approvalsReviewer) params.approvalsReviewer ??= baseline.approvalsReviewer
      }
    }
    if (typeof threadId === 'string') this.applyExtraDirs(threadId, params)
    const suggestion = typeof threadId === 'string' ? this.suggestions.begin(threadId,
      this.promptSuggestionsAvailable && !this.ephemeralThreads.has(threadId) &&
      typeof params.clientUserMessageId === 'string' && params.clientUserMessageId.length > 0,
    ) : undefined
    this.startingTurns.set(requestId, { threadId, completed: new Set(), suggestion })
    return { ...msg, params }
  }

  private async recoverThread(id: string, params: Record<string, unknown>) {
    const threadId = params.threadId as string
    const turnId = params.turnId as string | undefined
    const child = this.child
    const success = (reconnected: boolean) => this.emit({ id, result: { threadId, reconnected } })
    const fail = (message: string) => this.emit({ id, error: { code: -32000, message } })
    const busy = () => [...this.startingTurns.values()].some(t => t.threadId === threadId)
    if (this.recovering.has(threadId) || busy()) return fail('对话正在恢复，请稍后再试')
    const protectedThread = () => this.ephemeralThreads.has(threadId) || this.activeGoals.has(threadId) ||
      this.terminals.snapshot().params.threads.some(t => t.threadId === threadId)
    if (protectedThread()) return turnId ? fail('当前对话无法重连，请检查后台任务') : success(false)
    const recovery: ThreadRecovery = { turnId }
    this.recovering.set(threadId, recovery)
    let timer: NodeJS.Timeout | undefined
    const wait = (event: 'stopped' | 'closed') => new Promise<boolean>(resolve => {
      recovery[event] = resolve
      clearTimeout(timer)
      timer = setTimeout(() => resolve(false), INTERRUPT_TIMEOUT_MS).unref()
    })
    let closed = false
    try {
      if (turnId) {
        if (this.acknowledgedTurns.get(turnId) !== threadId) return fail('当前轮次已变化，请核对对话后再试')
        const stopped = wait('stopped')
        await this.requestManaged('turn/interrupt', { threadId, turnId }, INTERRUPT_TIMEOUT_MS)
        if (!await stopped) return fail('未确认当前一轮已停止，请检查对话后重试')
      }
      if (child !== this.child || !this.threadIsIdle(threadId) || protectedThread() || busy() ||
          [...this.acknowledgedTurns.values()].includes(threadId)) return fail('当前轮次已变化，请核对对话后再试')
      if (params.mode === 'fork') return success(false)
      const unloaded = wait('closed')
      const reply = asRecord(await this.requestManaged('thread/unsubscribe', { threadId }, 5000))
      // Even if an older runtime retains the writer, restore the subscription.
      // An unconfirmed unload can never authorize replaying a previous message.
      const confirmed = reply?.status === 'notLoaded' || (reply?.status === 'unsubscribed' && await unloaded)
      closed = true
      if (child !== this.child) throw new Error()
      const result = asRecord(await this.requestManaged('thread/resume', {
        threadId, excludeTurns: true, ...(params.model ? { model: params.model } : {}),
      }, 12000))
      const thread = asRecord(result?.thread)
      if (thread?.id !== threadId || child !== this.child) throw new Error()
      this.rememberThreadCwds(result)
      this.readThreadAccess(result)
      closed = false
      if (asRecord(thread.status)?.type === 'active') return fail('当前轮次已变化，请核对对话后再试')
      if (!confirmed && turnId) return fail('未确认对话已关闭，请重新打开对话')
      success(confirmed)
    } catch (error) {
      if (closed) this.emit({ method: 'thread/closed', params: { threadId } })
      if (!turnId && !closed && error instanceof AgentHostError && error.code === 'agent_method_unsupported') return success(false)
      fail('恢复对话失败，请重新打开对话后重试')
    } finally {
      clearTimeout(timer)
      if (this.recovering.get(threadId) === recovery) this.recovering.delete(threadId)
    }
  }

  private prepareInterrupt(id: string, msg: Record<string, unknown>, threadId: string, turnId: string) {
    if (!turnId) {
      // 重连时客户端可能只拿到 active 状态，由 daemon 补齐唯一已知的轮次。
      const turns = [...this.acknowledgedTurns].filter(([, thread]) => thread === threadId)
      if (turns.length !== 1) {
        this.emit({ id, error: { code: -32602, message: '暂未收到当前轮次，请稍后重试' } })
        return null
      }
      turnId = turns[0]![0]
    }
    for (const pending of this.pendingInterrupts.values()) {
      if (pending.threadId === threadId && pending.turnId === turnId) {
        pending.ids.push(id)
        return null
      }
    }
    const timer = setTimeout(() => {
      this.finishInterrupt(id, { error: { code: -32000, message: '未确认当前一轮已停止，请检查对话后重试' } })
    }, INTERRUPT_TIMEOUT_MS).unref()
    this.pendingInterrupts.set(id, { threadId, turnId, ids: [id], timer })
    return { ...msg, params: { threadId, turnId } }
  }

  private finishInterrupt(id: string, reply: { error: unknown } | { result: Record<string, never> }): void {
    const pending = this.pendingInterrupts.get(id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingInterrupts.delete(id)
    for (const requestId of pending.ids) this.emit({ id: requestId, ...reply })
  }

  private handleBackgroundTaskRequest(id: string, method: string, params: Record<string, unknown> | null): void {
    if (!this.backgroundTasksAvailable) {
      this.emit({ id, error: { code: -32601, message: 'Method not found' } })
      return
    }
    const threadId = params?.threadId
    const taskId = params?.taskId
    const stopping = method === 'qingcode/backgroundTasks/stop'
    if (typeof threadId !== 'string' || !threadId.trim() || (stopping && (typeof taskId !== 'string' || !taskId.trim()))) {
      this.emit({ id, error: { code: -32602, message: 'Invalid params' } })
      return
    }
    const action = stopping && typeof taskId === 'string'
      ? this.terminals.stop(threadId, taskId).then(() => ({}))
      : this.terminals.list(threadId).then((tasks) => ({ tasks }))
    void action.then((result) => this.emit({ id, result }), (error: unknown) => {
      const unsupported = error instanceof AgentHostError && error.code === 'agent_method_unsupported'
      this.emit({ id, error: {
        code: unsupported ? -32601 : -32000,
        message: unsupported ? 'Method not found' : 'Codex 未能完成操作，请刷新后重试',
      } })
    })
  }

  private rememberThreadCwds(result: unknown): void {
    for (const [id, cwd] of threadCwdsOf(result)) {
      this.threadCwds.delete(id)
      this.threadCwds.set(id, cwd)
    }
    // 只保留最近的对话，避免长时间运行时随列表请求无限增长。
    for (const id of this.threadCwds.keys()) {
      if (this.threadCwds.size <= 5_000) break
      this.threadCwds.delete(id)
    }
  }

  /** 新开或恢复对话时告诉 Codex 附加目录在哪里；恢复请求不带 cwd 时用之前列表里记下的目录。 */
  private prepareThreadOpen(msg: Record<string, unknown>): Record<string, unknown> {
    const params = asRecord(msg.params)
    if (!params || params.ephemeral === true) return this.withExtraDirsInstructions(msg)
    // The default idle eviction delay is 60s. Scope this override to persistent
    // threads opened by QingCode so an explicit unsubscribe can release the writer.
    const config = { thread_unload_delay_secs: 0, ...asRecord(params.config) }
    return this.withExtraDirsInstructions({ ...msg, params: { ...params, config } })
  }

  private withExtraDirsInstructions(msg: Record<string, unknown>): Record<string, unknown> {
    if (!this.extraDirs || !isRecord(msg.params)) return msg
    const params = msg.params
    const cwd = typeof params.cwd === 'string' ? params.cwd
      : typeof params.threadId === 'string' ? this.threadCwds.get(params.threadId) : undefined
    const dirs = this.extraDirs.dirsFor(cwd)
    if (dirs.length === 0) return msg
    return { ...msg, params: { ...params, developerInstructions: withExtraInstructions(params.developerInstructions, dirs) } }
  }

  /**
   * 附加目录并入本轮的可写范围。app-server 会把覆盖项沿用到后续轮次，
   * 因此记为受管权限，之后的普通发送先恢复基线再重新并入，设置变化时也能及时收回。
   */
  private applyExtraDirs(threadId: string, params: Record<string, unknown>): void {
    const cwd = typeof params.cwd === 'string' ? params.cwd : this.threadCwds.get(threadId)
    const dirs = this.extraDirs?.dirsFor(cwd) ?? []
    if (dirs.length === 0) return
    const widened = withExtraWritableRoots(params.sandboxPolicy ?? this.threadAccess.get(threadId)?.sandboxPolicy, dirs)
    if (widened) {
      params.sandboxPolicy = widened
      this.managedAccess.add(threadId)
    }
    const input = withExtraSkillPrompts(params.input, dirs)
    if (input) params.input = input
  }

  private readThreadAccess(result: unknown): void {
    if (!isRecord(result) || !isRecord(result.thread)) return
    this.trackEphemeralThread(result.thread)
    if (!isRecord(result.sandbox)) return
    const id = result.thread.id
    const { approvalPolicy, approvalsReviewer, sandbox } = result
    if (typeof id !== 'string' || this.managedAccess.has(id)) return
    if (typeof approvalPolicy !== 'string' && !isRecord(approvalPolicy)) return
    this.threadAccess.set(id, {
      approvalPolicy,
      sandboxPolicy: sandbox,
      ...(typeof approvalsReviewer === 'string' ? { approvalsReviewer } : {}),
    })
  }

  private trackEphemeralThread(thread: unknown): void {
    if (isRecord(thread) && typeof thread.id === 'string' && thread.ephemeral === true) this.ephemeralThreads.add(thread.id)
  }

  private clearRequestState(): void {
    this.initialAccount = undefined
    this.checkingAccount = undefined
    this.accountChange = undefined
    for (const pending of this.managedRequests.values()) {
      clearTimeout(pending.timer)
      pending.reject(new AgentHostError('agent_unavailable', 'Codex 已退出，请重新打开后重试'))
    }
    this.managedRequests.clear()
    for (const recovery of this.recovering.values()) {
      recovery.stopped?.(false)
      recovery.closed?.(false)
    }
    this.recovering.clear()
    this.suggestions.clear()
    this.terminals.clear()
    this.activeGoals.clear()
    this.ephemeralThreads.clear()
    for (const attempt of this.loadingThreads.values()) clearTimeout(attempt?.timer)
    this.loadingThreads.clear()
    this.startingTurns.clear()
    this.acknowledgedTurns.clear()
    for (const pending of this.pendingInterrupts.values()) clearTimeout(pending.timer)
    this.pendingInterrupts.clear()
    this.threadAccess.clear()
    this.managedAccess.clear()
  }

  private finishChild(
    code: number | null,
    signal: NodeJS.Signals | null,
    errorMessage: string | null,
  ): void {
    this.child = null
    this.initDone = false
    this.init?.reject(new Error(describeCodexExit(code, errorMessage)))
    this.init = null
    this.clearRequestState()
    this.emitExit({
      code,
      signal,
      ...(errorMessage ? { message: redact(errorMessage) } : {}),
    })
  }
}

/** 启动失败要说清原因：笼统的"已退出"让用户无从排查（如目标机根本没装 codex）。 */
export function describeCodexExit(code: number | null, errorMessage: string | null): string {
  if (errorMessage && /\bENOENT\b/.test(errorMessage)) {
    return '未找到 codex 命令：请先安装 Codex CLI（npm i -g @openai/codex），或在设置中指定 codex 路径'
  }
  if (errorMessage) return `codex 启动失败: ${redact(errorMessage)}`
  return code === null ? 'codex app-server 已退出' : `codex app-server 已退出（退出码 ${String(code)}）`
}

function makeDeferred(id: string, timeoutMs: number): InitDeferred {
  let resolve!: () => void
  let reject!: (err: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  // 避免 initialize 超时在 open 之外形成未处理的 rejection。
  void promise.catch(() => {})
  const timer = setTimeout(() => reject(new Error('codex initialize 超时')), timeoutMs)
  return {
    id,
    promise,
    resolve: () => {
      clearTimeout(timer)
      resolve()
    },
    reject: (err: Error) => {
      clearTimeout(timer)
      reject(err)
    },
  }
}

/**
 * 解析顺序：参数 → PATH → 常见安装位置。Windows 额外补 npm 全局（codex.cmd）、
 * WindowsApps（codex.exe）与官方安装器目录；只做存在性检查，不下载/安装（合规 §7）。
 */
export function codexCandidates(
  explicit?: string,
  env: CodexResolveEnv = defaultCodexResolveEnv(),
): string[] {
  if (explicit) return [expandAgentPath(explicit, env.home, env.platform)]
  const win = env.platform === 'win32'
  const p = win ? path.win32 : path.posix
  const names = win ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex']
  const dirs = env.pathValue.split(env.delimiter).filter(Boolean)
  const extras = win
    ? [
        ...(env.appData ? [p.join(env.appData, 'npm')] : []),
        ...(env.localAppData
          ? [p.join(env.localAppData, 'Microsoft', 'WindowsApps')]
          : []),
        ...(env.localAppData
          ? [p.join(env.localAppData, 'Programs', 'OpenAI', 'Codex', 'bin')]
          : []),
        p.join(env.home, '.local', 'bin'),
      ]
    : [
        p.join(env.home, '.local', 'bin'),
        '/usr/local/bin',
        p.join(env.home, '.npm-global', 'bin'),
      ]
  const result: string[] = []
  const seen = new Set<string>()
  for (const dir of [...dirs, ...extras]) {
    for (const name of names) {
      const candidate = p.join(dir, name)
      const key = win ? candidate.toLowerCase() : candidate
      if (seen.has(key)) continue
      seen.add(key)
      result.push(candidate)
    }
  }
  return result
}

/**
 * 测试钩子：codexPath 为 JSON 数组字符串时按 [可执行文件, ...参数] 原样启动，
 * 便于用假 codex 脚本跑端到端；其余情况按上面的候选顺序解析。
 */
export function resolveCodexCommand(
  codexPath?: unknown,
  env: CodexResolveEnv = defaultCodexResolveEnv(),
  exists: (file: string) => boolean = isExecutable,
): CodexCommand {
  if (typeof codexPath === 'string' && codexPath.trim().startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(codexPath)
    } catch {
      throw new Error('codexPath 数组不是合法 JSON')
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      typeof parsed[0] !== 'string' ||
      parsed[0].length === 0 ||
      !parsed.every((item) => typeof item === 'string')
    ) {
      throw new Error('codexPath 数组必须是 [可执行文件, ...参数]')
    }
    return { command: parsed[0], args: parsed.slice(1) as string[], shell: false }
  }

  return resolveCodexCliCommand(['app-server'], codexPath, env, exists)
}

export function resolveCodexCliCommand(
  args: string[],
  codexPath?: unknown,
  env: CodexResolveEnv = defaultCodexResolveEnv(),
  exists: (file: string) => boolean = isExecutable,
): CodexCommand {
  const explicit = typeof codexPath === 'string' && codexPath.trim() ? codexPath.trim() : undefined
  for (const candidate of codexCandidates(explicit, env)) {
    if (!exists(candidate)) continue
    try {
      return wrapCommand(candidate, args, env)
    } catch {
      // 路径含 cmd 不允许的字符时跳过，尝试下一个候选。
    }
  }
  // 找不到实体文件时交给 spawn 走 PATH（Windows 的 codex.cmd 也由 libuv 兜底）。
  return wrapCommand(explicit ? expandAgentPath(explicit, env.home, env.platform) : 'codex', args, env)
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** 可用性探测只检查目标机文件，沿用启动时的路径与 Windows 脚本规则。 */
export function isCodexAvailable(codexPath: unknown, env: CodexResolveEnv = defaultCodexResolveEnv()): boolean {
  const explicit = typeof codexPath === 'string' ? codexPath.trim() || undefined : undefined
  const win = env.platform === 'win32'
  const pathApi = win ? path.win32 : path.posix
  const candidates = codexCandidates(explicit, env)
  if (explicit && !/[\\/]/.test(explicit)) {
    const names = win && !pathApi.extname(explicit) ? [`${explicit}.exe`, `${explicit}.cmd`, `${explicit}.bat`] : [explicit]
    candidates.push(...env.pathValue.split(env.delimiter).filter(Boolean).flatMap((dir) =>
      names.map((name) => pathApi.join(dir, name))))
  }
  return candidates.some((file) => isExecutable(file) && (!win || !/\.(cmd|bat)$/i.test(file) || !CMD_UNSAFE.test(file)))
}

/**
 * .cmd/.bat 只能经 cmd.exe 启动：不用 shell:true（Node 会把未转义参数直接拼接），
 * 改成 /d /v:off /s /c + 逐 token 加引号 + windowsVerbatimArguments 原样传参。
 */
export function wrapCommand(
  command: string,
  args: string[],
  env: CodexResolveEnv = defaultCodexResolveEnv(),
): CodexCommand {
  if (env.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const comspec =
      env.comspec && !CMD_UNSAFE.test(env.comspec) ? env.comspec : 'cmd.exe'
    const line = `"${[command, ...args].map(quoteCmdToken).join(' ')}"`
    return {
      command: comspec,
      args: ['/d', '/v:off', '/s', '/c', line],
      shell: false,
      windowsVerbatimArguments: true,
    }
  }
  return { command, args, shell: false }
}
