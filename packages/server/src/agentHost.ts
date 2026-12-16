import path from 'node:path'
import { agentInteractionFields, classifyJsonRpc, FrameError, remoteAgentReply, type AgentReplayCursor, type AgentReplayPage, type BackgroundTaskSnapshot, type JsonRpcId, type ServerMessage } from '@qn/protocol'
import { isRecord } from './agentV2'
import { directAgentRequest, DIRECT_AGENT_FORBIDDEN } from './direct/agentPolicy'
import { IdMapper } from './idMapper'
import { redact } from './log'
import { PendingRequests } from './pendingRequests'
import { ReplayBuffer } from './replayBuffer'
import { ThreadUsage } from './threadUsage'
import { TurnTiming } from './turnTiming'

export interface AgentHostHub {
  replay?: ReplayBuffer
  send(clientId: number, msg: ServerMessage): void
  broadcastRecv(seq: number, msg: Record<string, unknown>): void
  broadcastEvt(name: string, payload: Record<string, unknown>): void
  log(message: string, level?: 'warn'): void
}

export interface AgentOpenResult {
  initialize: unknown
  lastSeq: number
  codexVersion?: string
  agentVersion?: string
}

export interface AgentOpenOptions {
  metadataOnly?: boolean
  codexPath?: unknown
  claudePath?: unknown
  piPath?: unknown
  codexHome?: unknown
  codexPromptSuggestions?: boolean
  codexBackgroundTasks?: boolean
  claudeConfigDir?: unknown
  requireSameConfiguration?: boolean
}

export interface AgentHost {
  readonly lastSeq: number
  readonly activeTurns: number
  readonly hasPendingTurns?: boolean
  /** 轮次外仍在运行的后台任务数；不支持后台任务的 agent 省略。 */
  readonly backgroundTasks?: number
  backgroundTaskSnapshot?(): BackgroundTaskSnapshot
  pendingInteractionIds(): JsonRpcId[] | undefined
  open(options?: AgentOpenOptions): Promise<AgentOpenResult>
  attach(clientId: number, sinceSeq: number): { lastSeq: number; truncated: boolean }
  replayPage(cursor: AgentReplayCursor, budget?: number): Omit<AgentReplayPage, 'accessModes'>
  handleClientMessage(clientId: number, msg: unknown, direct?: boolean): void
  detach(clientId: number): void
  status(): { running: boolean; pid?: number; activeTurns: number }
  /** 只读：进程根，供 system.processes 归集；测试替身可省略。 */
  processRoots?(): { pids: number[]; unattributed: number }
  retire(): Promise<void>
  shutdown(): void
}

/** 带业务错误码的 agent 错误，daemon 按 code 回给客户端（如 agent_unavailable）。 */
export class AgentHostError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'AgentHostError'
  }
}

export function parseAgentConfigDir(value: unknown, name: string, platform = process.platform): string | undefined {
  if (value === undefined) return undefined
  const directory = typeof value === 'string' ? value.trim() : ''
  const paths = platform === 'win32' ? path.win32 : path.posix
  if (!paths.isAbsolute(directory) || directory.includes('\0') || (platform === 'win32' && paths.parse(directory).root.length < 2)) {
    throw new AgentHostError('params', `${name} 需要目标主机上的绝对路径`)
  }
  return directory
}

export function agentConfigEnv<T extends string | undefined>(
  env: Record<string, T>,
  variable: 'CODEX_HOME' | 'CLAUDE_CONFIG_DIR',
  directory: string | undefined,
  platform = process.platform,
): Record<string, T | string> {
  const next = { ...env } as Record<string, T | string>
  if (directory === undefined) return next
  if (platform === 'win32') {
    // Windows 环境变量名不区分大小写，避免旧值与覆盖项同时传给子进程。
    for (const name of Object.keys(next)) if (name.toUpperCase() === variable) delete next[name]
  }
  next[variable] = directory
  return next
}

export interface AgentExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  message?: string
}

export interface AgentRuntimeOpen {
  initialize?: unknown
  agentVersion?: string
}

export interface RuntimeStatus {
  running: boolean
  pid?: number
}

export const OVERSIZE_RESPONSE = {
  code: -32000,
  message: '对话数据超过传输大小上限',
  data: 'response_too_large',
}
const REPLAY_PAGE_BYTES = 512 * 1024

/**
 * 一个 agent 独占一套 id 映射 / 回放缓冲 / 未决请求 / turn 计数。
 * 子进程或 SDK 的启动与通信由子类实现，客户端只见 JSON-RPC 业务消息。
 */
export abstract class JsonRpcAgentHost implements AgentHost {
  private turns = 0
  private closed = false
  private readonly ids = new IdMapper()
  private readonly buffer: ReplayBuffer
  private readonly pending = new PendingRequests()
  private readonly turnTiming = new TurnTiming()
  private readonly threadUsage: ThreadUsage

  constructor(
    protected readonly hub: AgentHostHub,
    protected readonly agentLabel: string = 'codex app-server',
    protected readonly eventName: string = 'codex',
    /** 给出时会话用量落盘，daemon 重启后打开历史会话仍有读数。 */
    usageStateDir?: string,
  ) {
    this.buffer = hub.replay ?? new ReplayBuffer()
    this.threadUsage = new ThreadUsage({ stateDir: usageStateDir, agent: eventName, log: (message) => hub.log(message) })
  }

  get lastSeq(): number {
    return this.buffer.lastSeq
  }

  get activeTurns(): number {
    return this.turns
  }

  protected get isClosed(): boolean {
    return this.closed
  }

  status(): { running: boolean; pid?: number; activeTurns: number } {
    return { ...(this.closed ? { running: false } : this.agentStatus()), activeTurns: this.turns }
  }

  /**
   * 只读：对话 Agent 的进程根，供 system.processes 归集资源占用。
   * pids 为已知进程；unattributed 为拿不到 pid 的存活进程数（Claude SDK 自行拉起的 CLI）。
   */
  processRoots(): { pids: number[]; unattributed: number } {
    if (this.closed) return { pids: [], unattributed: 0 }
    const { pid } = this.agentStatus()
    return { pids: typeof pid === 'number' ? [pid] : [], unattributed: 0 }
  }

  /** 懒启动 agent，等内部 initialize 完成后返回缓存的 InitializeResponse。 */
  async open(options: AgentOpenOptions = {}): Promise<AgentOpenResult> {
    if (this.closed) throw new AgentHostError('agent_unavailable', 'Agent 已退出')
    const opened = await this.openAgent(options)
    if (this.closed) throw new Error('Agent 已退出')
    const result: AgentOpenResult = {
      initialize: opened.initialize ?? null,
      lastSeq: this.buffer.lastSeq,
    }
    const version = opened.agentVersion ?? deriveAgentVersion(opened.initialize)
    return version ? { ...result, codexVersion: version, agentVersion: version } : result
  }

  /** 回放 sinceSeq 之后的消息，并补发仍未决的审批请求（可能被缓冲淘汰过）。 */
  attach(clientId: number, sinceSeq: number): { lastSeq: number; truncated: boolean } {
    const from = Number.isFinite(sinceSeq) ? Math.floor(sinceSeq) : 0
    const { messages, truncated } = this.buffer.since(from)
    const sent = new Set<number>()
    for (const entry of messages) {
      sent.add(entry.seq)
      this.hub.send(clientId, { t: 'codex.recv', seq: entry.seq, msg: entry.msg })
    }
    for (const request of this.pending.snapshot()) {
      if (sent.has(request.seq)) continue
      this.hub.send(clientId, { t: 'codex.recv', seq: request.seq, msg: request.msg })
    }
    return { lastSeq: this.buffer.lastSeq, truncated }
  }

  pendingInteractionIds(): JsonRpcId[] | undefined {
    const ids = this.pending.snapshot().flatMap(({ id, msg }) =>
      typeof msg.method === 'string' && agentInteractionFields(msg.method) ? [id] : [])
    // 留出帧空间。请求编号过大时省略整份快照，避免把省略的请求误当成已处理。
    return Buffer.byteLength(JSON.stringify(ids)) <= 64 * 1024 ? ids : undefined
  }

  replayPage({ sinceSeq, throughSeq, approvalsAfter }: AgentReplayCursor, budget = REPLAY_PAGE_BYTES): Omit<AgentReplayPage, 'accessModes'> {
    const lastSeq = Math.min(throughSeq ?? this.lastSeq, this.lastSeq)
    const page = approvalsAfter === undefined
      ? this.buffer.range(sinceSeq, lastSeq, budget)
      : { messages: [], bytes: 0, more: false, truncated: false }
    if (page.more) return {
      events: page.messages, lastSeq, truncated: page.truncated,
      next: { sinceSeq: page.messages.at(-1)!.seq, throughSeq: lastSeq },
    }
    const included = new Set(page.messages.map(({ seq }) => seq))
    let bytes = page.bytes
    let after = approvalsAfter ?? 0
    for (const { seq, msg } of this.pending.snapshot()) {
      if (seq <= after || seq > lastSeq || included.has(seq)) continue
      const size = Buffer.byteLength(JSON.stringify(msg)) + 64
      if (page.messages.length && bytes + size > budget) return {
        events: page.messages, lastSeq, truncated: page.truncated,
        next: { sinceSeq, throughSeq: lastSeq, approvalsAfter: after },
      }
      page.messages.push({ seq, msg })
      bytes += size
      after = seq
    }
    return { events: page.messages, lastSeq, truncated: page.truncated, next: null }
  }

  handleClientMessage(clientId: number, msg: unknown, direct = false): void {
    if (!isRecord(msg)) return
    const kind = classifyJsonRpc(msg)
    if (kind === 'invalid') {
      this.hub.log('忽略客户端发送的非法 JSON-RPC') // i18n-ignore: 仅进日志
      return
    }
    if (kind === 'request') {
      const originalId = msg.id as JsonRpcId
      const method = msg.method as string
      const outgoing = direct ? directAgentRequest(this.eventName, method, msg) : msg
      if (!outgoing) {
        this.hub.send(clientId, { t: 'codex.recv', seq: null, msg: { id: originalId, error: DIRECT_AGENT_FORBIDDEN } })
        return
      }
      if (msg.method === 'initialize') {
        // initialize 已由 daemon 完成，重复握手会破坏 agent 状态。
        this.hub.send(clientId, {
          t: 'codex.recv',
          seq: null,
          msg: { id: originalId, error: { code: -32600, message: 'initialize 由 daemon 处理' } },
        })
        return
      }
      if (!this.status().running) {
        this.hub.send(clientId, {
          t: 'codex.recv',
          seq: null,
          msg: { id: originalId, error: { code: -32000, message: `${this.agentLabel} 未运行` } }, // i18n-ignore: 按实际取值在词典登记整句
        })
        return
      }
      const threadId = msg.method === 'thread/turns/list' && isRecord(msg.params) ? msg.params.threadId : undefined
      const daemonId = this.ids.allocate(clientId, originalId, typeof threadId === 'string' ? threadId : undefined,
        direct ? method : undefined)
      this.sendToAgent({ ...outgoing, id: daemonId })
      return
    }
    if (this.closed) return
    if (kind === 'notification') {
      if (direct || msg.method === 'initialized') return
      this.sendToAgent(msg)
      return
    }
    // 客户端对 server→client 请求的响应：第一个生效，其余忽略。
    const id = msg.id as JsonRpcId
    if (direct) {
      const method = this.pending.get(id)?.msg.method
      const fields = typeof method === 'string' ? agentInteractionFields(method) : undefined
      if (!fields || !isRecord(msg.result) || !Object.keys(msg.result).some((key) => fields.includes(key)) ||
          Object.keys(msg.result).some((key) => !fields.includes(key))) return
    }
    if (!this.pending.resolve(id)) return
    this.sendToAgent(msg)
  }

  detach(clientId: number): void {
    this.ids.dropClient(clientId)
    this.detachAgent(clientId)
  }

  shutdown(): void {
    this.closed = true
    this.turns = 0
    this.pending.clear()
    this.ids.clear()
    this.turnTiming.clear()
    this.threadUsage.clear()
    this.closeAgent()
  }

  async retire(): Promise<void> {
    if (!this.closed) {
      this.emitExit({ code: null, signal: null }, true)
      this.closed = true
      // 客户端保留回放游标，下一实例继续使用同一套递增序号。
      this.clearReplay()
      this.threadUsage.clear()
    }
    await this.stopAgentForRestart()
  }

  /** 子类把 agent→client 的原始 JSON-RPC 交给这里统一分配 seq、回放与广播。 */
  protected emit(msg: Record<string, unknown>): void {
    if (this.closed) return
    const kind = classifyJsonRpc(msg)
    if (kind === 'invalid') {
      this.hub.log('agent 发来无法识别的 JSON-RPC') // i18n-ignore: 仅进日志
      return
    }
    if (kind === 'response') {
      const forwarded = this.ids.take(msg.id)
      if (!forwarded) return
      const result = this.decorateHistory(
        this.threadUsage.history(this.turnTiming.history(msg.result, forwarded.historyThreadId)), forwarded.historyThreadId,
      )
      const response = result === msg.result ? msg : { ...msg, result }
      try {
        this.hub.send(forwarded.clientId, {
          t: 'codex.recv',
          seq: null,
          msg: remoteAgentReply(forwarded.remoteMethod, { ...response, id: forwarded.originalId }),
        })
      } catch (err) {
        if (!(err instanceof FrameError) || err.code !== 'oversize') throw err
        this.hub.send(forwarded.clientId, {
          t: 'codex.recv',
          seq: null,
          msg: { id: forwarded.originalId, error: OVERSIZE_RESPONSE },
        })
      }
      return
    }

    if (kind === 'notification') {
      msg = this.turnTiming.notification(msg)
      this.threadUsage.notification(msg)
    }
    const seq = this.buffer.push(msg).seq
    if (kind === 'request') {
      this.pending.add(msg.id as JsonRpcId, msg, seq)
    }
    this.trackTurn(msg)
    if (
      kind === 'notification' &&
      msg.method === 'serverRequest/resolved' &&
      isRecord(msg.params)
    ) {
      const resolvedId = msg.params.requestId ?? msg.params.id
      if (typeof resolvedId === 'string' || typeof resolvedId === 'number') {
        this.pending.drop(resolvedId)
      }
    }
    this.hub.broadcastRecv(seq, msg)
  }

  protected decorateHistory(result: unknown, _threadId?: string): unknown {
    return result
  }

  /** 进程/SDK 退出：未完成请求全部报错，并广播退出事件。 */
  protected emitExit(info: AgentExitInfo, restarting = false): void {
    if (this.closed) return
    this.turns = 0
    this.pending.clear()
    this.turnTiming.clearRunning()
    for (const forwarded of this.ids.clear()) {
      this.hub.send(forwarded.clientId, {
        t: 'codex.recv',
        seq: null,
        msg: {
          id: forwarded.originalId,
          error: { code: -32000, message: `${this.agentLabel} 已退出` }, // i18n-ignore: 按实际取值在词典登记整句
        },
      })
    }
    // 所有 agent 统一用 codex.exited（mvp 约定的事件名），靠 agent 字段区分；
    // 客户端据此只处理对应 agent 的会话，不会因 codex 启动失败误伤正在用的 pi/Claude。
    this.hub.broadcastEvt('codex.exited', {
      agent: this.eventName,
      code: info.code ?? null,
      signal: info.signal ?? null,
      ...(restarting ? { restarting: true } : {}),
      ...(info.message ? { message: redact(info.message) } : {}),
    })
  }

  protected clearReplay(): void {
    this.buffer.clear()
    this.turnTiming.clear()
  }

  private trackTurn(msg: Record<string, unknown>): void {
    if (msg.method === 'turn/started') this.turns += 1
    else if (msg.method === 'turn/completed' || msg.method === 'turn/aborted') {
      this.turns = Math.max(0, this.turns - 1)
    }
  }

  protected abstract openAgent(options: AgentOpenOptions): Promise<AgentRuntimeOpen>
  protected abstract agentStatus(): RuntimeStatus
  protected abstract sendToAgent(msg: Record<string, unknown>): void
  protected abstract detachAgent(clientId: number): void
  protected abstract closeAgent(): void
  protected stopAgentForRestart(): void | Promise<void> {
    this.closeAgent()
  }
}

function deriveAgentVersion(initialize: unknown): string | undefined {
  if (!isRecord(initialize) || typeof initialize.userAgent !== 'string') return undefined
  return initialize.userAgent.match(/\d+\.\d+\.\d+/)?.[0]
}
