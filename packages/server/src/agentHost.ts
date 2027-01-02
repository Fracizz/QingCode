import { TranslationError } from './translation/provider'
import type { TranslationCall } from './translation/history'
import path from 'node:path'
import type { WorktreeCheckpoints } from './workspace/git/checkpoints'
import { randomUUID } from 'node:crypto'
import type { NotificationSnapshot } from '@qn/protocol'
import { AGENT_CAPABILITIES, OUTGOING_TRANSLATION_METHOD, QUESTION_TRANSLATION_METHOD, isAgentKind, agentInteractionFields, classifyJsonRpc, FrameError, remoteAgentReply, type AgentReplayCursor, type AgentReplayPage, type BackgroundTaskSnapshot, type JsonRpcId, type ServerMessage } from '@qn/protocol'
import { isRecord } from './agentV2'
import { directAgentRequest, DIRECT_AGENT_FORBIDDEN } from './direct/agentPolicy'
import { IdMapper, type ForwardedRequest } from './idMapper'
import { redact } from './log'
import { PendingRequests } from './pendingRequests'
import { ReplayBuffer } from './replayBuffer'
import { ThreadUsage } from './threadUsage'
import { TurnTiming } from './turnTiming'
import { markUnfinishedHistory, type UnfinishedTurn } from './unfinishedTurns'

// Shared across both versions of one agent. The daemon remains the only writer.
export class AgentStream {
  readonly instance = randomUUID()
  readonly submissions = new Map<string, { requestId: string; expires: number }>()
  readonly pending = new Set<PendingRequests>()
  readonly stores = new Map<string, unknown>()
  usage?: ThreadUsage

  requests() {
    return [...this.pending].flatMap((requests) => requests.snapshot()).sort((a, b) => a.seq - b.seq)
  }
}

export interface AgentHostHub {
  sendModes?: import('./sendModeHistory').SendModeHistory
  replyPages?: Pick<import('./replyPages').ReplyPages, 'notification' | 'response'>
  translation?: import('./translation/service').TranslationService
  stream?: AgentStream
  namespace?: string
  claim?(threadId: string): void
  loaded?(threadId: string): void
  listStatus?(data: unknown[]): unknown[]
  checkpoints?: Pick<WorktreeCheckpoints, 'prepare'> & Partial<Pick<WorktreeCheckpoints, 'reserveRewind'>>
  replay?: ReplayBuffer
  send(clientId: number, msg: ServerMessage): void
  broadcastRecv(seq: number, msg: Record<string, unknown>): void
  broadcastEvt(name: string, payload: Record<string, unknown>): void
  /** 该会话因进程意外退出而没有完成的轮次；测试替身可省略。 */
  lostTurn?(threadId: string): UnfinishedTurn | undefined
  /** SDK 的拒绝事件属于具体轮次，不使用其它会话的额度快照。 */
  rejectedTurn?(threadId: string, turnId: string, snapshot: Record<string, unknown>): void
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
  /** 其他客户端的只读访问，不代表目标已切到终端模式 */
  keepSdkMode?: boolean
  codexPath?: unknown
  claudePath?: unknown
  piPath?: unknown
  codexHome?: unknown
  codexPromptSuggestions?: boolean
  codexBackgroundTasks?: boolean
  claudeConfigDir?: unknown
  requireSameConfiguration?: boolean
  scheduledClaudeSdk?: true
}

export interface AgentHost {
  readonly lastSeq: number
  readonly activeTurns: number
  readonly hasOutstandingRequests?: boolean
  shutdownForUpgrade?(): Promise<void>
  releaseThread?(id: string): boolean | Promise<boolean>
  readonly hasPrivateSessions?: boolean
  readonly hasUnsavedSessions?: boolean
  busyInWorkspace?(matches: (cwd?: string) => boolean): boolean
  readonly hasPendingTurns?: boolean
  /** 已经在等待下一轮的进程内任务，空闲退出和自动升级须等它结束。 */
  readonly hasScheduledWork?: boolean
  /** 轮次外仍在运行的后台任务数；不支持后台任务的 agent 省略。 */
  readonly backgroundTasks?: number
  backgroundTaskSnapshot?(): BackgroundTaskSnapshot
  pendingInteractionIds(): JsonRpcId[] | undefined
  notificationSnapshot?(): NotificationSnapshot
  open(options?: AgentOpenOptions): Promise<AgentOpenResult>
  attach(clientId: number, sinceSeq: number): { lastSeq: number; truncated: boolean }
  replayPage(cursor: AgentReplayCursor, budget?: number): Omit<AgentReplayPage, 'accessModes'>
  handleClientMessage(clientId: number, msg: unknown, direct?: boolean, historyPageSize?: number, historyPageBytes?: number): void
  detach(clientId: number): void
  status(): { running: boolean; pid?: number; activeTurns: number }
  /** 只读：进程根，供 system.processes 归集；测试替身可省略。 */
  processRoots?(): { pids: number[]; unattributed: number }
  /** 结束 Agent 并确认进程已退出，返回结束的 Agent 进程 PID；仍有进程存活时抛错，可再次调用重试。 */
  retire(accountChanged?: boolean): Promise<number[]>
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
const HISTORY_PREVIEW_BYTES = 64 * 1024

/**
 * 一个 agent 独占一套 id 映射 / 回放缓冲 / 未决请求 / turn 计数。
 * 子进程或 SDK 的启动与通信由子类实现，客户端只见 JSON-RPC 业务消息。
 */
export abstract class JsonRpcAgentHost implements AgentHost {
  private turns = 0
  private closed = false
  private readonly ids = new IdMapper()
  // 只保留短期标识，不缓存正文、附件或跨连接复用旧轮次状态。断开客户端时仍须挡住同一次重投。
  private readonly stream: AgentStream
  private readonly originalIds = new Map<JsonRpcId, JsonRpcId>()
  private get submissions() { return this.stream.submissions }
  private readonly buffer: ReplayBuffer
  private readonly pending = new PendingRequests()
  private get instance() { return this.stream.instance }
  private readonly runningThreads = new Set<string>()
  private readonly completedSeq = new Map<string, number>()
  protected readonly turnTiming: TurnTiming
  private readonly threadUsage: ThreadUsage

  constructor(
    protected readonly hub: AgentHostHub,
    protected readonly agentLabel: string = 'codex app-server',
    protected readonly eventName: string = 'codex',
    /** 给出时会话用量落盘，daemon 重启后打开历史会话仍有读数。 */
    usageStateDir?: string,
  ) {
    this.turnTiming = new TurnTiming(eventName, isAgentKind(eventName) && AGENT_CAPABILITIES[eventName].tokenSpeed
      ? (note) => this.emit(note) : undefined)
    this.buffer = hub.replay ?? new ReplayBuffer()
    this.stream = hub.stream ?? new AgentStream()
    this.stream.pending.add(this.pending)
    this.threadUsage = this.stream.usage ??= new ThreadUsage({ stateDir: usageStateDir, agent: eventName, log: (message) => hub.log(message) })
  }

  get lastSeq(): number {
    return this.buffer.lastSeq
  }

  get activeTurns(): number {
    return this.turns
  }

  get hasOutstandingRequests(): boolean {
    return this.hasPendingActivity
  }

  protected sharedStore<T>(name: string, create: () => T): T {
    if (!this.stream.stores.has(name)) this.stream.stores.set(name, create())
    return this.stream.stores.get(name) as T
  }

  protected canReleaseThread(id: string) {
    return !this.ids.size && this.threadIsIdle(id)
  }

  protected threadIsIdle(id: string) {
    return !this.runningThreads.has(id) && !this.pending.snapshot().some(({ msg }) =>
      !isRecord(msg.params) || !msg.params.threadId || msg.params.threadId === id)
  }

  protected get hasPendingActivity(): boolean {
    return this.ids.size > 0 || this.pending.size > 0 || this.runningThreads.size > 0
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
    for (const request of this.stream.requests()) {
      if (sent.has(request.seq)) continue
      this.hub.send(clientId, { t: 'codex.recv', seq: request.seq, msg: request.msg })
    }
    return { lastSeq: this.buffer.lastSeq, truncated }
  }

  pendingInteractionIds(): JsonRpcId[] | undefined {
    const ids = this.stream.requests().flatMap(({ id, msg }) =>
      typeof msg.method === 'string' && agentInteractionFields(msg.method) ? [id] : [])
    // 留出帧空间。请求编号过大时省略整份快照，避免把省略的请求误当成已处理。
    return Buffer.byteLength(JSON.stringify(ids)) <= 64 * 1024 ? ids : undefined
  }

  notificationSnapshot(): NotificationSnapshot {
    return {
      instance: this.instance, through: this.lastSeq,
      running: [...this.runningThreads], completed: [...this.completedSeq.values()],
      requests: this.stream.requests().flatMap(({ msg, seq }) =>
        typeof msg.method === 'string' && agentInteractionFields(msg.method) ? [seq] : []),
    }
  }

  replayPage({ sinceSeq, throughSeq, approvalsAfter }: AgentReplayCursor, budget = REPLAY_PAGE_BYTES): Omit<AgentReplayPage, 'accessModes'> {
    const lastSeq = Math.min(throughSeq ?? this.lastSeq, this.lastSeq)
    const page = approvalsAfter === undefined
      ? this.buffer.range(sinceSeq, lastSeq, budget)
      : { messages: [], bytes: 0, more: false, truncated: false }
    if (page.more) return {
      instance: this.instance, events: page.messages, lastSeq, truncated: page.truncated,
      next: { sinceSeq: page.messages.at(-1)!.seq, throughSeq: lastSeq },
    }
    const included = new Set(page.messages.map(({ seq }) => seq))
    let bytes = page.bytes
    let after = approvalsAfter ?? 0
    for (const { seq, msg } of this.stream.requests()) {
      if (seq <= after || seq > lastSeq || included.has(seq)) continue
      const size = Buffer.byteLength(JSON.stringify(msg)) + 64
      if (page.messages.length && bytes + size > budget) return {
        instance: this.instance, events: page.messages, lastSeq, truncated: page.truncated,
        next: { sinceSeq, throughSeq: lastSeq, approvalsAfter: after },
      }
      page.messages.push({ seq, msg })
      bytes += size
      after = seq
    }
    return { instance: this.instance, events: page.messages, lastSeq, truncated: page.truncated, next: null }
  }

  handleClientMessage(clientId: number, msg: unknown, direct = false, historyPageSize?: number, historyPageBytes?: number): void {
    if (!isRecord(msg)) return
    const kind = classifyJsonRpc(msg)
    if (kind === 'invalid') {
      this.hub.log('忽略客户端发送的非法 JSON-RPC') // i18n-ignore: 仅进日志
      return
    }
    if (kind === 'request') {
      const originalId = msg.id as JsonRpcId
      const method = msg.method as string
      let outgoing = direct ? directAgentRequest(this.eventName, method, msg) : msg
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
      const historyPreview = method === 'qingcode/history/preview'
      if (historyPreview && isAgentKind(this.eventName) && AGENT_CAPABILITIES[this.eventName].historyPreview === 'turnSummary') {
        const threadId = isRecord(outgoing.params) ? outgoing.params.threadId : undefined
        if (typeof threadId !== 'string' || !threadId) {
          this.hub.send(clientId, { t: 'codex.recv', seq: null, msg: { id: originalId, error: { code: -32602, message: 'Invalid thread ID' } } })
          return
        }
        outgoing = { method: 'thread/turns/list', params: { threadId, limit: 1, cursor: null, sortDirection: 'desc', itemsView: 'summary' } }
      }
      let insert = false
      let skipTranslation = false
      // Keep QingCode delivery and translation metadata out of the native request.
      if (method === 'turn/start' && isRecord(outgoing.params) && ('qingcodeSkipTranslation' in outgoing.params || 'qingcodeInsert' in outgoing.params)) {
        const { qingcodeSkipTranslation, qingcodeInsert, ...params } = outgoing.params
        insert = qingcodeInsert === true
        skipTranslation = qingcodeSkipTranslation === true
        outgoing = { ...outgoing, params }
      }
      const params = isRecord(outgoing.params) ? outgoing.params : undefined
      const threadId = params?.threadId
      // 仅读取会话路径的请求也会传 includeTurns: false，不能借此在非 SDK 模式下读取正文。
      const metadata = (method === 'thread/resume' && params?.excludeTurns === true) ||
        (method === 'thread/read' && params?.includeTurns === false && params.qingcodeStoragePathOnly !== true)
      if (method === 'thread/name/set' && typeof threadId === 'string') this.hub.translation?.manualTitle(this.eventName, threadId)
      const userId = params?.clientUserMessageId
      const submissionKey = method === 'turn/start' && typeof threadId === 'string' && threadId.length <= 512 &&
        typeof userId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(userId)
        ? JSON.stringify([threadId, userId]) : undefined
      if (submissionKey && (this.submissions.get(submissionKey)?.expires ?? 0) > Date.now()) {
        this.hub.send(clientId, { t: 'codex.recv', seq: null, msg: { id: originalId, error: {
          code: -32000, message: '该消息已提交，请核对对话，避免重复发送。', data: { code: 'delivery_unconfirmed' },
        } } })
        return
      }
      if ((method === 'turn/start' || method === 'turn/steer') && typeof threadId === 'string' && typeof userId === 'string') {
        this.hub.sendModes?.track(this.eventName, threadId, userId, insert,
          this.eventName === 'codex' && method === 'turn/steer' && typeof params?.expectedTurnId === 'string' ? params.expectedTurnId : undefined)
      }
      const translation: TranslationCall | undefined = (this.hub.translation || this.hub.sendModes || this.hub.replyPages) &&
        (method.startsWith('thread/') || method === 'turn/start' || method === 'turn/steer')
        ? { method, threadId: typeof threadId === 'string' ? threadId : '',
          id: typeof userId === 'string' ? userId : undefined, ephemeral: params?.ephemeral === true,
          lastTurnId: typeof params?.lastTurnId === 'string' ? params.lastTurnId : undefined } : undefined
      const daemonId = this.ids.allocate(clientId, originalId, {
        translation,
        threadList: method === 'thread/list',
        claimsThread: method === 'thread/start' || method === 'thread/fork' || method === 'thread/resume',
        submissionKey,
        remoteMethod: direct ? method : undefined,
        historyThreadId: outgoing.method === 'thread/turns/list' && typeof threadId === 'string' ? threadId : undefined,
        historyPreview,
        firstPage: metadata && historyPageSize && typeof threadId === 'string' && threadId.trim()
          ? { threadId, limit: historyPageSize, bytes: historyPageBytes } : undefined,
        historyPage: historyPage(outgoing, historyPageBytes),
      })
      if (submissionKey) {
        this.submissions.delete(submissionKey)
        this.submissions.set(submissionKey, { requestId: daemonId, expires: Date.now() + 120_000 })
        if (this.submissions.size > 1024) this.submissions.delete(this.submissions.keys().next().value!)
      }
      if (typeof threadId === 'string' && (method === 'thread/resume' || method === 'turn/start')) this.hub.claim?.(threadId)
      const prepared = clientId >= 0 && translation && params && (method === 'turn/start' || method === 'turn/steer')
        ? this.hub.translation?.prepare(this.eventName, translation, params, skipTranslation, (startedAt, result, timeoutMs) => {
          this.emit({ method: OUTGOING_TRANSLATION_METHOD, params: {
            threadId: translation.threadId, clientUserMessageId: translation.id, startedAt, ...(timeoutMs && { timeoutMs }),
            ...(result && !this.closed && this.ids.has(daemonId) && { translation: result }),
          } })
        }) : undefined
      if (prepared) {
        const release = () => {
          if (submissionKey && this.submissions.get(submissionKey)?.requestId === daemonId) this.submissions.delete(submissionKey)
        }
        void prepared.then(input => {
          // A detached client has lost its submit intent. Do not start a new turn in the background.
          if (this.closed || !this.ids.has(daemonId)) return release()
          this.sendToAgent({ ...outgoing, params: input, id: daemonId })
        }).catch(error => {
          release()
          if (this.closed || !this.ids.has(daemonId)) return
          const detail = error instanceof TranslationError ? error.message : '请检查节点翻译配置和存储'
          this.emit({ id: daemonId, error: { code: -32000,
            message: `翻译失败，未发送。${detail}`, data: { code: 'translation_failed' } } })
        })
      } else this.sendToAgent({ ...outgoing, id: daemonId })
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
    // 通知按钮与最终提交之间，另一个客户端可能已处理请求，Agent 甚至可能重用同一 id。
    const guard = msg.qingcodeNotification
    if (guard !== undefined && (!isRecord(guard) || guard.instance !== this.instance ||
      !Number.isSafeInteger(guard.seq) || this.pending.get(id)?.seq !== guard.seq)) return
    if (!this.pending.resolve(id)) return
    const original = this.originalIds.get(id) ?? id
    this.originalIds.delete(id)
    this.sendToAgent(guard === undefined ? { ...msg, id: original } : { id: original, result: msg.result })
  }

  detach(clientId: number): void {
    this.detachAgent(clientId, this.ids.dropClient(clientId))
  }

  shutdown(): void {
    this.closed = true
    this.turns = 0
    this.runningThreads.clear()
    this.completedSeq.clear()
    this.pending.clear()
    this.originalIds.clear()
    this.ids.clear()
    this.stream.pending.delete(this.pending)
    if (!this.stream.pending.size) this.submissions.clear()
    this.turnTiming.clear()
    if (!this.stream.pending.size) this.threadUsage.clear()
    this.closeAgent()
  }

  async retire(accountChanged = false): Promise<number[]> {
    if (!this.closed) {
      this.emitExit({ code: null, signal: null }, true, accountChanged)
      this.closed = true
      this.stream.pending.delete(this.pending)
      // 客户端保留回放游标，下一实例继续使用同一套递增序号。
      this.clearReplay()
      if (!this.stream.pending.size) this.threadUsage.clear()
    }
    return this.stopAgentForRestart()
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
      // 明确拒绝后允许原队列项重试。过期请求的回包不能释放新请求的标识。
      if (forwarded.claimsThread && isRecord(msg.result) && isRecord(msg.result.thread) && typeof msg.result.thread.id === 'string') {
        this.hub.claim?.(msg.result.thread.id)
        this.hub.loaded?.(msg.result.thread.id)
      }
      if (forwarded.threadList && this.hub.listStatus && isRecord(msg.result) && Array.isArray(msg.result.data)) {
        msg = { ...msg, result: { ...msg.result, data: this.hub.listStatus(msg.result.data) } }
      }
      const key = forwarded.submissionKey
      if (key && msg.error && this.submissions.get(key)?.requestId === forwarded.daemonId) this.submissions.delete(key)
      const result = this.decorateHistory(
        this.threadUsage.history(this.turnTiming.history(this.markLostTurn(msg.result, forwarded.historyThreadId), forwarded.historyThreadId)),
        forwarded.historyThreadId,
      )
      const call = forwarded.translation ?? (forwarded.historyThreadId
        ? { method: 'thread/turns/list', threadId: forwarded.historyThreadId } : undefined)
      if (call && !msg.error) {
        this.hub.sendModes?.response(this.eventName, call, result)
        this.hub.replyPages?.response(this.eventName, call, result)
        try { this.hub.translation?.response(this.eventName, call, result, note => queueMicrotask(() => this.emit(note))) }
        catch { this.hub.log('Translation history could not be loaded', 'warn') }
      }
      const response = remoteAgentReply(forwarded.remoteMethod, {
        ...msg, id: forwarded.originalId, ...(result === msg.result ? {} : { result }),
      })
      // Even a one-turn Codex summary can contain full image data. The regular page is already in flight.
      if (forwarded.historyPreview && Buffer.byteLength(JSON.stringify(response)) > HISTORY_PREVIEW_BYTES) {
        this.hub.send(forwarded.clientId, { t: 'codex.recv', seq: null, msg: { id: forwarded.originalId, error: OVERSIZE_RESPONSE } })
        return
      }
      if (forwarded.firstPage && this.requestFirstPage(forwarded, response)) return
      if (this.shrinkHistoryPage(forwarded, response)) return
      const { clientId, metadata } = forwarded
      if (metadata && isRecord(response)) {
        const qingcodeHistoryPage = 'error' in response ? { error: response.error } : { result: response.result }
        const combined = { ...metadata, result: { ...metadata.result, qingcodeHistoryPage } }
        if (this.trySendReply(clientId, combined)) return
        // 合并后才超限时原样返回元数据，客户端可用原游标独立分页，无需再次恢复。
      }
      if (!this.trySendReply(clientId, metadata ?? response)) {
        this.hub.send(forwarded.clientId, {
          t: 'codex.recv',
          seq: null,
          msg: { id: forwarded.originalId, error: OVERSIZE_RESPONSE },
        })
      }
      return
    }

    if (kind === 'notification') {
      if (msg.method === 'item/started' || msg.method === 'item/completed' ||
        msg.method === 'turn/started' || msg.method === 'turn/completed' || msg.method === 'turn/aborted' || msg.method === 'thread/deleted' ||
        msg.method === 'thread/name/updated') {
        this.hub.sendModes?.notification(this.eventName, msg)
        this.hub.replyPages?.notification(this.eventName, msg)
        try { this.hub.translation?.notification(this.eventName, msg, note => queueMicrotask(() => this.emit(note))) }
        catch { this.hub.log('Translation history could not be updated', 'warn') }
      }
      msg = this.turnTiming.notification(msg)
      this.threadUsage.notification(msg)
    } else if (kind === 'request' && isRecord(msg.params)) {
      // 暂停可产生最后一份测速通知，先发完再为审批分配序号。
      this.turnTiming.meter(msg.params)?.pause()
    }
    const params = isRecord(msg.params) ? msg.params : undefined
    if (msg.method === 'thread/started' && isRecord(params?.thread) && typeof params.thread.id === 'string') {
      this.hub.claim?.(params.thread.id)
    }
    if ((msg.method === 'turn/started' || msg.method === 'thread/goal/updated' || kind === 'request') && typeof params?.threadId === 'string') this.hub.claim?.(params.threadId)
    // Both providers may independently allocate request #1. Keep the native id
    // private until the winning client reply is sent to that provider.
    if (this.hub.namespace) {
      const publicId = (id: JsonRpcId) => this.hub.namespace + JSON.stringify(id)
      if (kind === 'request') {
        const native = msg.id as JsonRpcId
        const id = publicId(native)
        this.originalIds.set(id, native)
        msg = { ...msg, id }
      } else if (msg.method === 'serverRequest/resolved' && params) {
        const key = params.requestId === undefined ? 'id' : 'requestId'
        const native = params[key]
        if (typeof native === 'string' || typeof native === 'number') {
          const id = publicId(native)
          this.originalIds.delete(id)
          msg = { ...msg, params: { ...params, [key]: id } }
        }
      }
    }
    const seq = this.buffer.push(msg).seq
    if (kind === 'request') {
      const requestId = msg.id as JsonRpcId
      this.pending.add(requestId, msg, seq)
      if (params) this.hub.translation?.questionRequest(this.eventName, msg, translation => {
        const pending = this.pending.get(requestId)
        if (!translation.length || pending?.seq !== seq) return
        // Keep the translated display fields on the pending snapshot for clients that missed the broadcast.
        pending.msg = { ...msg, params: { ...params, qingcodeQuestionTranslation: translation } }
        this.emit({ method: QUESTION_TRANSLATION_METHOD, params: {
          threadId: params.threadId, itemId: params.itemId, requestId, translation,
        } })
      })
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

  private requestFirstPage(forwarded: ForwardedRequest, response: unknown): boolean {
    if (!forwarded.firstPage || !isRecord(response) || !isRecord(response.result)) return false
    const { threadId, limit, bytes } = forwarded.firstPage
    const { thread, turnsBackwardsCursor } = response.result
    if (!isRecord(thread) || thread.id !== threadId ||
      (thread.turns != null && (!Array.isArray(thread.turns) || thread.turns.length))) return false
    // 沿用 Agent 回报的游标，避免用更晚的快照覆盖恢复期间的事件。
    const method = 'thread/turns/list'
    const cursor = typeof turnsBackwardsCursor === 'string' ? turnsBackwardsCursor : null
    const request = { method, params: { threadId, cursor, limit, sortDirection: 'desc', itemsView: 'full' } }
    const outgoing = forwarded.remoteMethod ? directAgentRequest(this.eventName, method, request) : request
    if (!outgoing) return false
    const id = this.ids.allocate(forwarded.clientId, forwarded.originalId, {
      remoteMethod: forwarded.remoteMethod ? method : undefined,
      historyThreadId: threadId,
      metadata: { ...response, result: response.result },
      historyPage: historyPage(outgoing, bytes),
    })
    this.sendToAgent({ ...outgoing, id })
    return true
  }

  /** 游标由 Agent 生成，缩短一页时按能放下的轮数重读，不在本地截断。单轮超限时原样返回。 */
  private shrinkHistoryPage(forwarded: ForwardedRequest, response: unknown): boolean {
    const page = forwarded.historyPage
    if (!page || !isRecord(response) || !isRecord(response.result) || !Array.isArray(response.result.data)) return false
    let bytes = 0
    const overflow = response.result.data.findIndex((turn) => (bytes += Buffer.byteLength(JSON.stringify(turn))) > page.bytes)
    const keep = Math.max(1, overflow)
    if (overflow < 0 || keep === response.result.data.length) return false
    const { clientId, originalId, remoteMethod, historyThreadId, metadata } = forwarded
    const id = this.ids.allocate(clientId, originalId, { remoteMethod, historyThreadId, metadata })
    this.sendToAgent({ ...page.request, params: { ...page.request.params, limit: keep }, id })
    return true
  }

  private trySendReply(clientId: number, msg: unknown): boolean {
    try {
      this.hub.send(clientId, { t: 'codex.recv', seq: null, msg })
      return true
    } catch (err) {
      if (!(err instanceof FrameError) || err.code !== 'oversize') throw err
      return false
    }
  }

  private markLostTurn(result: unknown, pageThreadId?: string): unknown {
    return this.hub.lostTurn ? markUnfinishedHistory(result, pageThreadId, (threadId) => this.hub.lostTurn?.(threadId)) : result
  }

  protected decorateHistory(result: unknown, _threadId?: string): unknown {
    return result
  }

  /** 进程/SDK 退出：未完成请求全部报错，并广播退出事件。 */
  protected emitExit(info: AgentExitInfo, restarting = false, accountChanged = false): void {
    if (this.closed) return
    this.turns = 0
    this.runningThreads.clear()
    this.completedSeq.clear()
    this.pending.clear()
    this.originalIds.clear()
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
      ...(accountChanged ? { accountChanged: true } : {}),
      ...(info.message ? { message: redact(info.message) } : {}),
    })
  }

  protected clearReplay(): void {
    if (this.stream.pending.size < 2) this.buffer.clear()
    this.turnTiming.clear()
  }

  private trackTurn(msg: Record<string, unknown>): void {
    const id = isRecord(msg.params) ? msg.params.threadId : undefined
    if (typeof id === 'string' && id && id.length <= 512) {
      if (msg.method === 'turn/started') {
        this.completedSeq.delete(id)
        this.runningThreads.add(id)
        if (this.runningThreads.size > 512) this.runningThreads.delete(this.runningThreads.values().next().value!)
      } else if (msg.method === 'turn/completed' || msg.method === 'turn/aborted') {
        this.runningThreads.delete(id)
        this.completedSeq.delete(id)
        this.completedSeq.set(id, this.lastSeq)
        if (this.completedSeq.size > 512) this.completedSeq.delete(this.completedSeq.keys().next().value!)
      }
    }
    if (msg.method === 'turn/started') this.turns += 1
    else if (msg.method === 'turn/completed' || msg.method === 'turn/aborted') {
      this.turns = Math.max(0, this.turns - 1)
    }
  }

  protected abstract openAgent(options: AgentOpenOptions): Promise<AgentRuntimeOpen>
  protected abstract agentStatus(): RuntimeStatus
  protected abstract sendToAgent(msg: Record<string, unknown>): void
  protected abstract detachAgent(clientId: number, dropped: readonly ForwardedRequest[]): void
  protected abstract closeAgent(): void
  protected async stopAgentForRestart(): Promise<number[]> {
    const { pid } = this.agentStatus()
    this.closeAgent()
    return pid === undefined ? [] : [pid]
  }
}

function historyPage(request: Record<string, unknown>, bytes: number | undefined) {
  const { method, params } = request
  return bytes && method === 'thread/turns/list' && isRecord(params) && params.itemsView === 'full'
    ? { bytes, request: { ...request, params } } : undefined
}

function deriveAgentVersion(initialize: unknown): string | undefined {
  if (!isRecord(initialize) || typeof initialize.userAgent !== 'string') return undefined
  return initialize.userAgent.match(/\d+\.\d+\.\d+/)?.[0]
}
