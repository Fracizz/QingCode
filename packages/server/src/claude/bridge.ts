/**
 * Claude Agent SDK → codex app-server v2 的桥：会话表、异步输入队列、turn 生命周期、
 * 审批、中断、空闲关闭与错误恢复。只发 v2 JSON-RPC，与客户端的渲染链路完全复用。
 */
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { AccountInfo, HookCallback, McpServerStatus, Options, PermissionMode, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ThreadStatus } from '../../../../vendor/codex-protocol/ts/v2/ThreadStatus'
import { AGENT_CAPABILITIES, classifyJsonRpc, COMPACT_INSTRUCTIONS_LIMIT, PI_SESSION_NOTICE_METHOD, PROMPT_SUGGESTION_METHOD, type BackgroundTask, type BackgroundTaskSnapshot, type WakeupSummary, type JsonRpcId } from '@qn/protocol'
import {
  AgentHostError,
  agentConfigEnv,
  JsonRpcAgentHost,
  parseAgentConfigDir,
  type AgentHost,
  type AgentHostHub,
  type AgentOpenOptions,
} from '../agentHost'
import { savedReplyPreview } from '../historyPreview'
import { logId, redact } from '../log'
import { assertTemporarySessionCanClose, setThreadArchived } from '../adapterSessions'
import { ArchiveStore } from '../archiveStore'
import { SteerHistoryStore } from '../steerHistory'
import { nativeAgentCwd } from '../workspace/paths'
import { ContextWindowStore, resultModelWindow } from './contextWindows'
import { ModelCache } from '../agentModelCache'
import { lastReplyModel, parseClaudeSteer, sessionInfoToMeta, sessionMessagesToThread, type ClaudeSteerHistory } from './history'
import { contextBreakdown, isClaudeAuthCommand, isClaudeResetCommand, updateBackgroundTasks, rewindResponse, sessionNotice, slashCommandList, type RewindResponse } from './controls'
import { HistoryPageCache } from '../historyPages'
import { fileRevision, HistoryMessageCache, type HistoryRevision } from '../historyMessages'
import { AgentRpcError, SCHEDULE_THREAD_BUSY, SCHEDULE_THREAD_BUSY_MESSAGE } from '../agentRpcError'
import { emptyMapState, finishPendingItems, mapSdkMessage, nextTurnState, type TurnResultStatus } from './items'
import { ForegroundTools } from './foregroundTools'
import { ClaudeWakeups } from './wakeups'
import { withdrawMessages } from './withdraw'
import {
  DEFAULT_MODEL,
  NO_OVERRIDES,
  FAST_TIER,
  parseOverrides,
  queryOverrides,
  settingsDiff,
  threadModelConfig,
  type ClaudeSettings,
} from './models'
import { ClaudeModelCatalog } from './modelCatalog'
import { probeClaudeModels } from './modelProbe'
import { recentClaudeModels } from './recentModels'
import type { ClaudeAgentsSkills } from './agentsSkills'
import { commandMetadata, skillMetadata, SkillsCatalog, terminalSkillEntries } from './skills'
import type { ProjectExtraDirs } from '../projectDirs'
import { createTerminalVersionProbe } from '../terminal/agentVersion'
import { withCompactionTokens } from './compactionTokens'
import { isolatedClaudeSessionReader, type ClaudeSessionReader, type IsolatedClaudeSessionReader } from './sessionReader'
import { listClaudeThreads, readClaudeThread, type ClaudeHistorySession } from './sessionHistory'
import { ClaudeStatusLine, statusLineProfile } from './statusLine'
import { resolveTurnInput, type ContentBlock, type TurnContent } from './userInput'
import { resolveClaudeExecutable, type ClaudeExecutable } from './resolve'
import { readVersionAsync } from '../versionProbe'
import { withCompanionNode } from '../nodePath'
import {
  asRecord,
  buildTurn,
  finite,
  isRecord,
  itemCompleted,
  nowSeconds,
  scalarText,
  userMessageContentItem,
  type Json,
  type SessionMeta,
  type V2Item,
  type V2Notification,
} from '../agentV2'
import { ClaudeQuota, emptyRateLimitsResponse } from './rateLimits'

import { ClaudeProcess } from './process'
import { ClaudeServerRequests } from './serverRequests'
import { buildClaudeThread } from './thread'
import { ClaudeSessionBindings } from './sessionBindings'
import { ClaudeHistoryCutStore, type ClaudeHistoryCut } from './historyCut'
import { ClaudeTranscriptPaths, isClaudeSessionId } from './transcriptPath'

async function resolveClaudeInput(input: unknown): Promise<TurnContent> {
  const content = await resolveTurnInput(input)
  if (isClaudeAuthCommand(content.text)) {
    throw new AgentRpcError(-32602, '请在目标机的 Claude Code 中管理登录和认证')
  }
  if (isClaudeResetCommand(content.text)) throw new AgentRpcError(-32602, '请新建对话来清空上下文，原对话会保留')
  return content
}

export interface QueryLike extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>
  close(): void
  return?(value: undefined): Promise<unknown>
  // 以下为流式输入模式下的控制接口；测试替身可以不实现。
  accountInfo?(): Promise<AccountInfo>
  supportedModels?(): Promise<unknown[]>
  supportedCommands?(): Promise<unknown[]>
  mcpServerStatus?(): Promise<McpServerStatus[]>
  reconnectMcpServer?(serverName: string): Promise<void>
  toggleMcpServer?(serverName: string, enabled: boolean): Promise<void>
  setModel?(model?: string): Promise<void>
  setPermissionMode?(mode: PermissionMode): Promise<{ mode?: PermissionMode } | undefined | void>
  applyFlagSettings?(settings: Record<string, unknown>): Promise<void>
  getContextUsage?(opts?: { detail?: 'summary' | 'full' }): Promise<unknown>
  stopTask?(taskId: string): Promise<void>
  backgroundTasks?(toolUseId?: string): Promise<boolean>
  rewindFiles?(userMessageId: string, options?: { dryRun?: boolean }): Promise<unknown>
}

/** 可注入的 SDK 门面：真机走动态 import，测试注入假的 query 工厂。 */
export interface ClaudeDeps extends ClaudeSessionReader {
  query(params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): QueryLike
}

export const CLAUDE_CHAT_UNAVAILABLE = 'Claude 只能在终端中使用。'
export const UNAVAILABLE = { code: -32021, data: 'chat_unavailable', message: CLAUDE_CHAT_UNAVAILABLE }

export function metadataMethod(method: string, params: Json): boolean {
  // 归档只更新目标机上的 QingCode 标记，不改写 Claude 会话，也无需启用 SDK 对话。
  if (method === 'thread/archive' || method === 'thread/unarchive') return true
  return method === 'model/list' || method === 'skills/list' || method === 'thread/list' || method === 'account/read' ||
    method === 'account/rateLimits/read' || method === 'qingcode/claude/quota/read' ||
    (method === 'thread/read' && params.includeTurns === false && params.qingcodeStoragePathOnly === true)
}

export interface ClaudeBridgeOptions {
  deps?: ClaudeDeps
  sessionReader?: (directory: string) => ClaudeSessionReader
  resolve?: (claudePath?: string) => ClaudeExecutable
  idleTimeoutMs?: number
  stateDir?: string
  /** 读取目标机最近用过的模型；注入 deps 的测试默认不读本机会话文件。 */
  recentModels?: (directory?: string) => Promise<string[]>
  /** 没有活动会话时读取模型表；注入 deps 的测试默认不探测。 */
  probeModels?: (directory?: string) => Promise<unknown[]>
  /** 目标机保存的项目附加目录，按会话 cwd 交给 additionalDirectories。 */
  extraDirs?: ProjectExtraDirs
  /** 把 .agents/skills 以本地插件交给 Claude；不设则只有 Claude 自己读取的技能。 */
  agentsSkills?: ClaudeAgentsSkills
}

interface BridgeSession extends ClaudeHistorySession {
  scope: ClaudeScope
  query: QueryLike | null
  /** 当前查询的 CLI 进程；测试替身不启动进程时没有。 */
  process?: ClaudeProcess
  transcriptPath?: string
  /** 已核对过的历史文件路径，用于按文件版本复用历史消息快照。 */
  historyFile?: string
  mcpChanging?: boolean
  /** 已提示过的快速模式不可用原因，避免每轮重复。 */
  fastModeNotice?: string
  input: AsyncQueue<SDKUserMessage> | null
  turnMessageIds: Map<string, string>
  historyCut?: ClaudeHistoryCut
  temporaryFork?: { sourceId: string; throughMessageId: string }
  /** 轮次进行中经 turn/start 追加、SDK 尚未确认处理的消息 UUID。 */
  queuedAppends: Set<string>
  /** 用户按停止时尚未处理的消息 UUID → 当时被停止的轮次。 */
  stoppedSteers: Map<string, string | null>
  /** Claude 自行开始且没有并入用户输入的轮次，可以由会话空闲状态收尾。 */
  agentTurnId: string | null
  /** 为排队引导预先开启、还没有任何输出的轮次。 */
  queuedTurn: { id: string; idleTimer?: ReturnType<typeof setTimeout> } | null
  sdkIdle: boolean
  /** 用户请求停止过的轮次。 */
  interruptedTurnId: string | null
  stopping?: { turnId: string; task: Promise<void>; complete(): void; dispatching: boolean }
  /** 当前 CLI 进程里仍在运行的后台任务，不含 ambient 监听任务。 */
  backgroundTasks: BackgroundTask[]
  foregroundTools: ForegroundTools
  /** Tool calls being moved to the background for a pending steer. */
  backgroundMoves: Set<string>
  wakeups: ClaudeWakeups
  wakeup?: WakeupSummary
  wakeupTimer?: ReturnType<typeof setTimeout>
  rewinding: boolean
  compaction: boolean
  preparingTurn: boolean
  queryCreated: boolean
  historyUnconfirmed?: true
  idleTimer: ReturnType<typeof setTimeout> | null
  permissionMode: PermissionMode
  allowsBypass: boolean
  /** 已向 SDK 查询过上下文窗口；每个会话只查一次，失败也不重试。 */
  contextWindowProbed?: boolean
}

interface ClaudeScope {
  bindings: ClaudeSessionBindings
  directory: string | undefined
  sessions: Map<string, BridgeSession>
  metas: Map<string, SessionMeta>
  historyPages: HistoryPageCache
  historyMessages: HistoryMessageCache
  /** 另一个配置目录的历史读取器，内部是常驻 worker，按配置目录复用。 */
  reader?: IsolatedClaudeSessionReader
  quota: ClaudeQuota
  models: ClaudeModelCatalog
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000
const QUEUED_TURN_IDLE_GRACE_MS = 1500
const INTERRUPT_TIMEOUT_MS = 8_000
// The CLI refuses a move until it has registered the call as a task, which takes a few seconds for commands.
const BACKGROUND_MOVE_RETRY_MS = 1_000
const BACKGROUND_MOVE_ATTEMPTS = 15
// 从 Claude Code 会话里启动 daemon 时，这些父会话标识会漏进子进程，导致入口标签被冒用或 CLI 拒绝嵌套启动。
// 启动前清除，再写入 QingCode 自己的标签。
const PARENT_SESSION_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_AGENT_SDK_VERSION']
// 如实标明 SDK 请求来自 QingCode。沿用 SDK 默认的 sdk-ts 时，同样用量占去的 5 小时额度约为 CLI 的 2 倍，见 docs/claude-usage.md。
// 不得改成 cli 等官方客户端的标签。
const CLAUDE_ENTRYPOINT = 'qingcode'
// 非 SDK 入口标签下 CLI 会开放 Artifact 工具，把内容发布到 claude.ai。QingCode 没有对应界面，且这属于对外发布，显式禁用。
export const CLAUDE_DISALLOWED_TOOLS: readonly string[] = ['Artifact', 'ArtifactComments', 'ArtifactData']
// 旧缓存的显示名已拼入模型 ID，新格式保存 SDK 原名和独立的 ID。
const MODEL_CACHE_FORMAT_VERSION = 2

let sdkPromise: Promise<ClaudeDeps> | null = null

/**
 * SDK 的 JS 由 esbuild 打进 qn-server.cjs；动态 import 让只用 Codex 的 daemon
 * 不在启动时加载这份大模块（CJS 产物里的 import.meta.url 由 build.mjs 的 define 补齐）。
 */
async function loadSdk(): Promise<ClaudeDeps> {
  sdkPromise ??= (async () => {
    const sdk = await import('@anthropic-ai/claude-agent-sdk')
    return {
      query: (params) => sdk.query(params) as QueryLike,
      listSessions: (options) => sdk.listSessions(options),
      getSessionInfo: (sessionId) => sdk.getSessionInfo(sessionId),
      getSessionMessages: (sessionId, options) => sdk.getSessionMessages(sessionId, options),
      forkSession: (sessionId, options) => sdk.forkSession(sessionId, options),
      deleteSession: (sessionId, options) => sdk.deleteSession(sessionId, options),
      renameSession: (sessionId, title, options) => sdk.renameSession(sessionId, title, options),
    }
  })()
  return sdkPromise
}

/** 一个可等待的流式输入队列；SDK 的 query 以 AsyncIterable<SDKUserMessage> 为 prompt。 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private values: T[] = []
  private waiters: ((result: IteratorResult<T>) => void)[] = []
  private closed = false

  push(value: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value, done: false })
    else this.values.push(value)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const value = this.values.shift()
        if (value !== undefined) return Promise.resolve({ value, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolve) => this.waiters.push(resolve))
      },
      return: () => {
        this.close()
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

export function createClaudeHost(
  hub: AgentHostHub,
  options: ClaudeBridgeOptions = {},
): AgentHost {
  return new ClaudeBridge(hub, options)
}

export class ClaudeBridge extends JsonRpcAgentHost {
  private opened = false
  private initializeResult: Json = {}
  private claude: ClaudeExecutable | null = null
  private deps: ClaudeDeps | null = null
  private configDir: string | undefined
  private readonly scopes = new Map<string | undefined, ClaudeScope>()
  private readonly statusLines = new Map<string, ClaudeStatusLine>()
  private readonly requests = new ClaudeServerRequests((message) => this.emit(message), (note) => this.notify(note))
  private readonly idleTimeoutMs: number
  private readonly steerHistory: SteerHistoryStore<ClaudeSteerHistory>
  private readonly archives: ArchiveStore
  private readonly historyCuts: ClaudeHistoryCutStore
  private readonly transcriptPaths: ClaudeTranscriptPaths
  private readonly contextWindows: ContextWindowStore
  private readonly modelCache: ModelCache
  private readonly skills = new SkillsCatalog()
  private readonly cliVersion = createTerminalVersionProbe()
  /** 仍在运行的 CLI 进程，包含查询已关闭但尚未退出的。 */
  private readonly processes = new Set<ClaudeProcess>()
  private readonly pendingCommandLists = new WeakMap<QueryLike, Promise<unknown[]>>()
  private configuredPath: string | undefined
  private metadataOnly = false

  constructor(
    hub: AgentHostHub,
    private readonly options: ClaudeBridgeOptions = {},
  ) {
    super(hub, 'claude-bridge', 'claude')
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.steerHistory = this.sharedStore('steerHistory', () => new SteerHistoryStore(options.stateDir, 'claude', parseClaudeSteer, (msg) => this.hub.log(msg)))
    this.archives = this.sharedStore('archives', () => new ArchiveStore(options.stateDir, 'claude', (msg) => this.hub.log(msg)))
    this.historyCuts = this.sharedStore('historyCuts', () => new ClaudeHistoryCutStore(options.stateDir))
    this.transcriptPaths = this.sharedStore('transcriptPaths', () => new ClaudeTranscriptPaths(options.stateDir))
    this.contextWindows = this.sharedStore('contextWindows', () => new ContextWindowStore(options.stateDir, (msg) => this.hub.log(msg)))
    this.modelCache = this.sharedStore('modelCache', () => new ModelCache(options.stateDir, 'claude', (msg) => this.hub.log(msg), MODEL_CACHE_FORMAT_VERSION))
  }

  get ephemeralForkAvailable(): boolean {
    // 用官方流式 SDK 在 2.1.319 验证过临时分支和不落盘，版本不明时沿用独立侧聊。
    const [major = 0, minor = 0, patch = 0] = (this.claude?.version ?? '').split('.').map(Number)
    return major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 319)))
  }

  protected async openAgent(options: AgentOpenOptions): Promise<{
    initialize: unknown
    agentVersion?: string
  }> {
    const directory = parseAgentConfigDir(options.claudeConfigDir, 'CLAUDE_CONFIG_DIR')
    const previous = this.opened ? this.currentScope() : undefined
    const explicit = typeof options.claudePath === 'string' ? options.claudePath.trim() || undefined : undefined
    if (options.requireSameConfiguration) {
      // 旧任务没有 SDK 授权，当前目标切到终端后也不能在后台开启 SDK。
      if (!options.scheduledClaudeSdk || this.metadataOnly) throw new AgentHostError('chat_unavailable', CLAUDE_CHAT_UNAVAILABLE)
      if (this.opened && (this.configDir !== directory || this.configuredPath !== explicit)) {
        throw new AgentHostError('config_dir_busy', 'Claude 当前进程使用了不同的定时任务配置')
      }
    }
    // 只读访问可能来自另一台电脑，不能让它拦下已确认的定时发送。
    if (!options.keepSdkMode) this.metadataOnly = options.metadataOnly === true
    this.configDir = directory
    if (options.metadataOnly) {
      this.configuredPath = explicit
      this.deps ??= this.options.deps ?? await loadSdk()
      this.opened = true
      return { initialize: null }
    }
    if (this.opened && this.claude) {
      const current = this.currentScope()
      if (previous && previous !== current) {
        for (const session of previous.sessions.values()) {
          if (session.meta.ephemeral) this.touch(session)
        }
        this.notifyRateLimits(current)
      }
      return { initialize: this.initializeResult, agentVersion: this.claude?.version }
    }
    // 默认路径下版本号异步读取并与 SDK 加载并行，不用 spawnSync 阻塞 daemon。
    const resolved = this.options.resolve
      ? this.options.resolve(explicit)
      : resolveClaudeExecutable(explicit, { versionOf: () => 'unknown' })
    const version = this.options.resolve ? Promise.resolve(resolved.version) : readVersionAsync({ command: resolved.path })
    try {
      const [deps, detected] = await Promise.all([this.options.deps ?? loadSdk(), version])
      this.deps = deps
      resolved.version = detected
    } catch (err) {
      throw new AgentHostError('agent_unavailable', `Claude SDK 加载失败: ${describe(err)}`)
    }
    this.claude = resolved
    this.configuredPath = explicit
    this.initializeResult = { userAgent: `claude-bridge/${resolved.version}` }
    this.opened = true
    this.hub.log(`claude 桥已就绪 ${resolved.version}`) // i18n-ignore: 仅进日志
    return { initialize: this.initializeResult, agentVersion: resolved.version }
  }

  get backgroundTasks(): number {
    let count = 0
    for (const scope of this.scopes.values()) {
      for (const session of scope.sessions.values()) count += session.backgroundTasks.length
    }
    return count
  }

  get hasScheduledWork(): boolean {
    for (const scope of this.scopes.values()) {
      for (const session of scope.sessions.values()) if (session.wakeups.size) return true
    }
    return false
  }

  get hasPrivateSessions() {
    for (const scope of this.scopes.values()) {
      for (const session of scope.sessions.values()) if (session.meta.ephemeral) return true
    }
    return false
  }

  get hasUnsavedSessions() {
    for (const scope of this.scopes.values()) {
      for (const session of scope.sessions.values()) {
        if (!session.queryCreated || session.historyUnconfirmed || session.mcpChanging || session.queuedTurn) return true
      }
    }
    return false
  }

  releaseThread(id: string) {
    if (!this.canReleaseThread(id)) return false
    const sessions = [...this.scopes.values()].flatMap(scope => scope.sessions.get(id) ?? [])
    if (sessions.some(s => s.meta.ephemeral || !s.queryCreated || s.historyUnconfirmed || s.turnId || s.preparingTurn || s.rewinding ||
      s.mcpChanging || s.queuedTurn || s.backgroundTasks.length || s.wakeups.size)) return false
    for (const session of sessions) {
      if (session.idleTimer) clearTimeout(session.idleTimer)
      this.closeQuery(session)
      session.scope.sessions.delete(id)
    }
    return true
  }

  busyInWorkspace(matches: (cwd?: string) => boolean): boolean {
    for (const scope of this.scopes.values()) {
      for (const session of scope.sessions.values()) {
        if ((session.turnId || session.preparingTurn || session.rewinding || session.backgroundTasks.length || session.wakeups.size) &&
          matches(session.meta.cwd)) return true
      }
    }
    return false
  }

  get hasPendingTurns(): boolean {
    for (const scope of this.scopes.values()) {
      for (const session of scope.sessions.values()) {
        if (session.preparingTurn) return true
      }
    }
    return false
  }

  backgroundTaskSnapshot(): BackgroundTaskSnapshot {
    const threads: BackgroundTaskSnapshot['params']['threads'] = []
    for (const scope of this.scopes.values()) {
      for (const session of scope.sessions.values()) {
        if (session.backgroundTasks.length || session.wakeup) threads.push({ threadId: session.meta.id, ...this.taskList(session) })
      }
    }
    return { method: 'qingcode/backgroundTasks/snapshot', params: { threads } }
  }

  // SDK 自己拉起 CLI 且不暴露 pid，只能报告存活 query 的数量，由 system.processes 按 daemon 子进程推断。
  override processRoots(): { pids: number[]; unattributed: number } {
    let live = 0
    for (const scope of this.scopes.values()) {
      for (const session of scope.sessions.values()) if (session.query) live += 1
    }
    return { pids: [], unattributed: live }
  }

  protected agentStatus(): { running: boolean; pid?: number } {
    return { running: this.opened }
  }

  protected sendToAgent(msg: Json): void {
    void this.dispatch(msg).catch((err: unknown) => {
      this.hub.log(`claude 消息处理失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    })
  }

  protected detachAgent(_clientId: number): void {}

  protected closeAgent(): void {
    this.opened = false
    for (const feed of this.statusLines.values()) feed.close()
    this.statusLines.clear()
    for (const scope of this.scopes.values()) {
      scope.quota.close()
      scope.historyPages.clear()
      scope.historyMessages.clear()
      scope.reader?.close()
      for (const session of scope.sessions.values()) {
        if (session.idleTimer) clearTimeout(session.idleTimer)
        this.closeQuery(session)
      }
    }
    this.requests.close()
    this.scopes.clear()
  }

  protected override async stopAgentForRestart(): Promise<number[]> {
    const processes = [...this.processes]
    const queries = [...this.scopes.values()].flatMap((scope) =>
      [...scope.sessions.values()].flatMap(({ query }) => query ? [query] : []))
    this.closeAgent()
    // SDK 的迭代器清理最多等 2 秒，CLI 卡住时会提前返回，须再确认进程已退出。
    await Promise.all([
      ...queries.map((query) => query.return?.(undefined)),
      ...processes.map((process) => process.stop()),
    ])
    return processes.flatMap(({ child }) => child.pid === undefined ? [] : [child.pid])
  }

  private currentScope(): ClaudeScope {
    const directory = (this.configDir ?? process.env.CLAUDE_CONFIG_DIR) || undefined
    return this.scopeFor(directory)
  }

  private scopeFor(directory: string | undefined): ClaudeScope {
    let scope = this.scopes.get(directory)
    if (!scope) {
      const created: ClaudeScope = {
        directory,
        bindings: this.sharedStore('bindings:' + JSON.stringify(directory), () => new ClaudeSessionBindings(this.options.stateDir, directory)),
        sessions: new Map(),
        metas: new Map(),
        historyPages: new HistoryPageCache(),
        historyMessages: new HistoryMessageCache(),
        quota: new ClaudeQuota(this.statusLineFor(statusLineProfile(directory)), () => this.notifyRateLimits(created)),
        models: new ClaudeModelCatalog(this.modelCache, directory, () => this.opened, () => {
          if (this.opened && created === this.currentScope()) this.notify({ method: 'qingcode/models/updated', params: {} })
        }, (message) => this.hub.log(message), this.options.recentModels ?? (this.options.deps ? async () => [] : recentClaudeModels),
        this.options.probeModels ? () => this.options.probeModels!(directory) : this.options.deps ? undefined : () => this.probeModels(directory)),
      }
      this.scopes.set(directory, created)
      scope = created
    }
    return scope
  }

  /** 命令行必须续接实际的 Claude 会话，不能把旧的首轮重新带回来。 */
  nativeSessionId(threadId: string, directory?: string): string {
    const bindings = this.scopeFor((directory ?? process.env.CLAUDE_CONFIG_DIR) || undefined).bindings
    const id = bindings.threadId(threadId)
    if (!id) throw new AgentRpcError(-32602, '未找到 Claude 对话')
    return bindings.get(id)?.nativeId ?? id
  }

  /** 只读缓存的额度快照，不切换当前配置目录，也不需要先打开对话通道。 */
  quotaSnapshot(directory?: string): Json {
    return this.scopeFor((directory ?? process.env.CLAUDE_CONFIG_DIR) || undefined).quota.snapshot()
  }

  ingestStatusLine(directory: string, windows: unknown): void {
    this.statusLineFor(statusLineProfile(directory)).ingest(windows)
  }

  private statusLineFor(profile: string): ClaudeStatusLine {
    const existing = this.statusLines.get(profile)
    if (existing) return existing
    const feed = new ClaudeStatusLine(() => {
      if (!this.opened) return
      const scope = this.currentScope()
      if (scope.quota.statusLine === feed) this.notifyRateLimits(scope)
    })
    this.statusLines.set(profile, feed)
    return feed
  }

  private notifyRateLimits(scope: ClaudeScope): void {
    if (!this.opened || scope !== this.currentScope()) return
    this.notify({ method: 'account/rateLimits/updated', params: { rateLimits: scope.quota.snapshot() } })
  }

  private sessionReader(scope: ClaudeScope): ClaudeSessionReader {
    const deps = this.requireDeps()
    const directory = scope.directory
    if (!directory || directory === process.env.CLAUDE_CONFIG_DIR) return deps
    const injected = this.options.sessionReader?.(directory)
    if (injected) return injected
    if (this.options.deps) return deps
    // 每次都新建读取器会连带新建 worker，重新加载一遍 SDK；按配置目录复用同一个。
    scope.reader ??= isolatedClaudeSessionReader(directory)
    return scope.reader
  }

  private async dispatch(msg: Json): Promise<void> {
    const kind = classifyJsonRpc(msg)
    if (kind === 'response') {
      this.requests.resolve(msg)
      return
    }
    if (kind !== 'request') return
    const id = msg.id as JsonRpcId
    const method = scalarText(msg.method)
    const params = asRecord(msg.params) ?? {}
    try {
      const result = await this.handleRequest(method, params, this.currentScope())
      this.emit({ id, result })
    } catch (err) {
      const code = err instanceof AgentRpcError ? err.code : -32603
      const message = describe(err)
      this.hub.log(`claude ${method} 失败: ${redact(message)}`) // i18n-ignore: 仅进日志
      this.emit({ id, error: { code, message } })
    }
  }

  private async handleRequest(method: string, params: Json, scope: ClaudeScope): Promise<unknown> {
    if (typeof params.threadId === 'string' && params.threadId) {
      const threadId = scope.bindings.threadId(params.threadId)
      if (!threadId) throw new AgentRpcError(-32602, '未找到 Claude 对话')
      if (threadId !== params.threadId) params = { ...params, threadId }
    }
    // 模型列表不依赖 SDK 会话：无活动会话时只读查询 CLI，失败则给出内置列表。
    if (method === 'model/list') return scope.models.list(() => this.activeModelQuery(scope))
    const cwd = typeof params.cwd === 'string' ? nativeAgentCwd(params.cwd) : undefined
    switch (method) {
      case 'initialize':
        return this.initializeResult
      case 'account/read':
        return { account: null }
      case 'qingcode/claude/quota/read':
      case 'account/rateLimits/read': {
        const snapshot = scope.quota.snapshot()
        return { ...emptyRateLimitsResponse(), rateLimits: snapshot, rateLimitsByLimitId: { claude: snapshot } }
      }
      case 'thread/unsubscribe': {
        const threadId = scalarText(params.threadId)
        const session = scope.sessions.get(threadId)
        if (!session) return { status: 'notLoaded' }
        assertTemporarySessionCanClose(session)
        this.closeQuery(session)
        this.forgetTemporary(session)
        return { status: 'unsubscribed' }
      }
      case 'thread/list':
        return listClaudeThreads(params, cwd, this.sessionReader(scope), scope.metas, this.archives, (id) => this.threadStatus(scope, id), scope.bindings)
      case 'thread/archive':
      case 'thread/unarchive': {
        const note = setThreadArchived(this.archives, params.threadId, method === 'thread/archive')
        if (note) this.notify(note)
        return {}
      }
      case 'thread/delete':
        return this.deleteThread(scope, params)
      case 'thread/name/set':
        return this.renameThread(scope, params)
      case 'thread/start': {
        const id = randomUUID()
        const ephemeral = params.ephemeral === true
        const settings = parseOverrides(params, NO_OVERRIDES)
        const meta: SessionMeta = { id, cwd: cwd || process.cwd(), preview: '', ephemeral, createdAt: nowSeconds() }
        const thread = buildClaudeThread(meta, [], threadModelConfig(settings))
        scope.sessions.set(id, makeSession(scope, meta, false, settings))
        scope.metas.set(id, meta)
        this.notify({ method: 'thread/started', params: { thread } })
        return threadStartResult(meta, settings, thread)
      }
      case 'thread/fork':
        // 终端里建的会话可能只存在于官方存储，带上请求的 cwd 作为查不到 cwd 时的兜底。
        return this.forkThread(scope, params, cwd)
      case 'thread/revert':
        return this.revertThread(scope, params)
      case 'qingcode/history/preview': {
        const id = scalarText(params.threadId)
        const meta = scope.metas.get(id)
        const session = scope.sessions.get(id)
        if (!meta || meta.ephemeral || session?.turnId || session?.historyCut || scope.bindings.get(id) ||
          !isClaudeSessionId(id) || this.historyCuts.read(id, scope.directory)) return { data: [] }
        const file = session?.historyFile ?? await this.transcriptPaths.resolve(id, scope.directory, session?.transcriptPath)
        return savedReplyPreview('claude', id, file)
      }
      case 'thread/resume':
      case 'thread/read':
      case 'thread/turns/list':
      case 'thread/items/list': {
        const threadId = scalarText(params.threadId)
        if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
        const storagePathOnly = method === 'thread/read' && params.includeTurns === false && params.qingcodeStoragePathOnly === true
        if (storagePathOnly && !isClaudeSessionId(threadId)) throw new AgentRpcError(-32602, '未找到 Claude 对话')
        const session = await this.sessionFor(scope, threadId, cwd)
        if (storagePathOnly) {
          if (session.meta.id !== threadId) throw new AgentRpcError(-32602, '未找到 Claude 对话')
          const path = session.meta.ephemeral ? null : await this.transcriptPaths.resolve(session.nativeId, scope.directory, session.transcriptPath)
          return { thread: { ...buildClaudeThread(session.meta), path } }
        }
        return readClaudeThread(method, params, threadId, session, {
          readMessages: () => this.readMessages(session),
          pages: scope.historyPages,
          status: () => this.threadStatus(scope, threadId),
          contextWindows: this.contextWindows,
          notify: (note) => this.notify(note),
        })
      }
      case 'thread/compact/start': {
        const threadId = scalarText(params.threadId)
        if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
        if (params.instructions !== undefined && (typeof params.instructions !== 'string' || params.instructions.length > COMPACT_INSTRUCTIONS_LIMIT)) {
          throw new AgentRpcError(-32602, '压缩说明无效')
        }
        const session = await this.sessionFor(scope, threadId, cwd)
        // Agent SDK 通过普通输入接收原生 /compact [保留重点]。沿用会话已有设置与权限。
        const command = `/compact ${scalarText(params.instructions).trim()}`.trim()
        await this.startTurn(session, { blocks: [{ type: 'text', text: command }], echo: [], text: command },
          session.settings, session.permissionMode, null, true)
        return {}
      }
      case 'turn/start': {
        const threadId = scalarText(params.threadId)
        if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
        const permissionMode = parsePermissionMode(params.claudePermissionMode)
        const content = await resolveClaudeInput(params.input)
        const session = await this.sessionFor(scope, threadId, cwd)
        // SDK 将输入 UUID 持久化到 SessionMessage.uuid，历史与实时回显因此可以共用同一个条目 ID。
        return this.startTurn(session, content, parseOverrides(params, session.settings), permissionMode,
          clientMessageId(params.clientUserMessageId), false, params.qingcodeScheduledContinuation === true)
      }
      case 'turn/steer': {
        const session = scope.sessions.get(scalarText(params.threadId))
        const turnId = scalarText(params.expectedTurnId)
        if (!session?.turnId || session.turnId !== turnId || session.compaction) {
          throw new AgentRpcError(-32602, '当前轮次已结束或切换，请重新发送')
        }
        const content = await resolveClaudeInput(params.input)
        if (session.turnId !== turnId || !session.input || session.stopping?.turnId === turnId) {
          throw new AgentRpcError(-32602, '当前轮次已结束或切换，请重新发送')
        }
        const clientId = clientMessageId(params.clientUserMessageId)
        const messageId = clientId ?? randomUUID()
        if (!session.pendingSteers.has(messageId) && !session.state.items[messageId]) {
          this.pushInput(session, content.blocks, messageId, true)
          session.pendingSteers.set(messageId, { item: userMessageContentItem(messageId, content.echo, clientId), turnId })
          this.moveToolsForSteer(session)
        }
        return { turnId }
      }
      case 'skills/list': {
        const requested = Array.isArray(params.cwds)
          ? params.cwds.filter((c): c is string => typeof c === 'string' && c.length > 0)
          : []
        const cwds = requested.length > 0 ? requested : [scope.sessions.values().next().value?.meta.cwd ?? process.cwd()]
        if (params.qingcodeTerminal === true) return this.listTerminalSkills(scope, cwds)
        return this.listSkills(scope, cwds, params.forceReload === true)
      }
      case 'turn/interrupt': {
        const threadId = scalarText(params.threadId)
        const session = scope.sessions.get(threadId)
        const requested = scalarText(params.turnId)
        if (!session?.query || !session.turnId || (requested && requested !== session.turnId)) {
          throw new AgentRpcError(-32602, '没有运行中的 turn')
        }
        await this.interrupt(session, session.query, session.turnId)
        return {}
      }
      case 'qingcode/backgroundTasks/list': {
        const threadId = scalarText(params.threadId)
        if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
        // 只读本进程的记录，不为此读历史或启动会话（R9）。
        return this.taskList(scope.sessions.get(threadId))
      }
      case 'qingcode/backgroundTasks/stop': {
        const threadId = scalarText(params.threadId)
        const taskId = scalarText(params.taskId)
        if (!threadId || !taskId) throw new AgentRpcError(-32602, 'threadId 与 taskId 不能为空')
        const session = scope.sessions.get(threadId)
        const query = session?.query
        if (taskId.startsWith('wake-')) {
          if (!session || session.wakeup?.id !== taskId) throw new AgentRpcError(-32602, '唤醒计划已变化，请刷新后重试')
          // SDK 不提供逐个删除 Cron 的控制接口。只关闭用户确认的空闲进程，不能误杀另一轮或后台命令。
          if (session.turnId || session.preparingTurn || session.rewinding || session.mcpChanging || session.backgroundTasks.length) {
            throw new AgentRpcError(-32602, '请先结束当前轮次和其他后台任务，再停止唤醒')
          }
          this.closeQuery(session)
          return {}
        }
        if (!query?.stopTask) throw new AgentRpcError(-32602, '该对话没有运行中的后台任务')
        await query.stopTask(taskId)
        return {}
      }
      case 'qingcode/commands/list': {
        const threadId = scalarText(params.threadId)
        if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
        return this.listCommands(scope.sessions.get(threadId)?.query ?? null)
      }
      case 'qingcode/mcp/status': {
        const threadId = scalarText(params.threadId)
        if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
        const query = scope.sessions.get(threadId)?.query
        if (!query?.mcpServerStatus) return { available: false, servers: [] }
        try {
          const statuses = await query.mcpServerStatus()
          return { available: true, servers: statuses.map(({ name, status, tools, source }) => ({
            name, status, ...(source ? { source } : {}),
            ...(typeof query.reconnectMcpServer === 'function' ? { canReconnect: true } : {}),
            ...(typeof query.toggleMcpServer === 'function' ? { canToggle: true } : {}),
            ...(Array.isArray(tools)
              ? { toolCount: tools.length, toolNames: tools.map((tool) => tool?.name).filter((name) => typeof name === 'string') }
              : {}),
          })) }
        } catch (error) {
          this.hub.log(`claude MCP 状态读取失败: ${redact(describe(error))}`) // i18n-ignore: 仅进日志
          throw new AgentRpcError(-32603, '无法读取 MCP 服务状态')
        }
      }
      case 'qingcode/contextUsage/read': {
        const threadId = scalarText(params.threadId)
        if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
        const query = scope.sessions.get(threadId)?.query
        if (!query?.getContextUsage) return { available: false }
        try {
          // summary 用最近一次回复的用量和本地估算，不额外调用计数接口。
          const usage = contextBreakdown(await query.getContextUsage({ detail: 'summary' }))
          return usage ? { available: true, ...usage } : { available: false }
        } catch (error) {
          this.hub.log(`claude 上下文占用读取失败: ${redact(describe(error))}`) // i18n-ignore: 仅进日志
          throw new AgentRpcError(-32603, '无法读取上下文占用')
        }
      }
      case 'qingcode/mcp/control':
        return this.controlMcp(scope, params)
      case 'qingcode/files/rewind':
        return this.rewindFiles(scope, params, cwd)
      default:
        throw new AgentRpcError(-32601, `不支持的 v2 方法: ${method}`)
    }
  }

  private async controlMcp(scope: ClaudeScope, params: Json): Promise<Json> {
    const { threadId, name, action } = params
    if (typeof threadId !== 'string' || !threadId || typeof name !== 'string' || !name.trim() || name.length > 512 ||
      (action !== 'reconnect' && action !== 'enable' && action !== 'disable')) {
      throw new AgentRpcError(-32602, 'MCP 服务操作参数无效')
    }
    const session = scope.sessions.get(threadId)
    const query = session?.query
    if (!session || !query?.mcpServerStatus) throw new AgentRpcError(-32602, '请先在此对话中发送一条消息')
    const control = action === 'reconnect' ? query.reconnectMcpServer : query.toggleMcpServer
    if (!control) throw new AgentRpcError(-32601, '当前目标不支持此 MCP 服务操作')
    if (session.turnId || session.preparingTurn || session.rewinding || session.backgroundTasks.length || session.mcpChanging) {
      throw new AgentRpcError(-32602, '请等待当前对话空闲后再操作 MCP 服务')
    }
    session.mcpChanging = true
    try {
      const servers = await query.mcpServerStatus()
      if (!servers.some((server) => server.name === name)) throw new AgentRpcError(-32602, '当前对话没有此 MCP 服务')
      if (session.query !== query || session.turnId || session.backgroundTasks.length) {
        throw new AgentRpcError(-32602, '请等待当前对话空闲后再操作 MCP 服务')
      }
      if (action === 'reconnect') await query.reconnectMcpServer!(name)
      else await query.toggleMcpServer!(name, action === 'enable')
      return {}
    } catch (error) {
      if (error instanceof AgentRpcError) throw error
      this.hub.log(`claude MCP 服务操作失败: ${redact(describe(error))}`) // i18n-ignore: 仅进日志
      throw new AgentRpcError(-32603, '无法操作 MCP 服务，请检查目标机配置')
    } finally {
      session.mcpChanging = false
      this.touch(session)
    }
  }

  private async probeModels(directory: string | undefined): Promise<unknown[]> {
    const { path } = resolveClaudeExecutable(this.configuredPath, { versionOf: () => 'unknown' })
    return probeClaudeModels(this.requireDeps().query, path, withCompanionNode(claudeProcessEnv(directory), path))
  }

  private activeModelQuery(scope: ClaudeScope): QueryLike | null {
    for (const session of scope.sessions.values()) {
      if (session.query?.supportedModels) return session.query
    }
    return null
  }

  private async readCommands(query: QueryLike | null | undefined): Promise<unknown[]> {
    if (!query?.supportedCommands) return []
    const pending = this.pendingCommandLists.get(query)
    if (pending) return pending
    const result = query.supportedCommands().then((commands) => commands.filter((command) => {
      const name = scalarText(asRecord(command)?.name).replace(/^\//, '')
      return !isClaudeAuthCommand(`/${name}`)
    })).finally(() => { this.pendingCommandLists.delete(query) })
    this.pendingCommandLists.set(query, result)
    return result
  }

  /** 终端启动前的新对话页也要能补全技能，直接扫描目录，与启动后终端聊天列出的一致，不启动 Claude。 */
  private async listTerminalSkills(scope: ClaudeScope, cwds: string[]): Promise<Json> {
    const directory = scope.directory ?? process.env.CLAUDE_CONFIG_DIR
    let version: string | undefined
    try {
      if (this.options.agentsSkills) version = await this.cliVersion(resolveClaudeExecutable(this.configuredPath, { versionOf: () => 'unknown' }).path)
    } catch {
      // 找不到 CLI 时仍列出 .claude 里的技能，只是不含需要核对版本的 .agents 技能。
    }
    return { data: await Promise.all(cwds.map(async (cwd) => {
      const plugin = await this.options.agentsSkills?.plugin(version, cwd, [], directory)
      return { cwd, skills: (await terminalSkillEntries(cwd, directory, plugin?.skills)).map(skillMetadata), errors: [] }
    })) }
  }

  private async listSkills(scope: ClaudeScope, cwds: string[], force: boolean): Promise<Json> {
    const configDir = scope.directory
    const scan = (dirs: string[]) => this.skills.list(dirs, force, (cwd) => this.options.extraDirs?.dirsFor(cwd) ?? [],
      async (cwd, extras) => (await this.options.agentsSkills?.plugin(this.claude?.version, cwd, extras, configDir))?.skills ?? [], configDir)
    if (!configDir) return scan(cwds)
    // 自定义配置目录优先用已打开的会话枚举，含插件技能。还没有会话时扫描目录，新对话页也能补全。
    const data = await Promise.all(cwds.map(async (cwd) => {
      const query = [...scope.sessions.values()].find((session) =>
        session.meta.cwd === cwd && !session.meta.ephemeral && session.query?.supportedCommands)?.query
      if (!query) return (await scan([cwd])).data
      try {
        const commands = await this.readCommands(query)
        return { cwd, skills: commands.flatMap(commandMetadata), errors: [] }
      } catch (err) {
        this.hub.log(`claude 技能列表读取失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
        return { cwd, skills: [], errors: [] }
      }
    }))
    return { data: data.flat() }
  }

  /** 只读用户已开启的会话进程，没有则为空，不为列命令启动会话（R9）。 */
  private async listCommands(query: QueryLike | null): Promise<Json> {
    try {
      return { commands: slashCommandList(await this.readCommands(query)) }
    } catch (err) {
      this.hub.log(`claude 命令列表读取失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
      return { commands: [] }
    }
  }

  /**
   * 把文件回到某一轮开始前。会话进程不在时按原会话恢复，只发控制请求，不推送任何输入。
   * dryRun 为 false 会改写工作区文件，须由客户端在用户确认后传入。
   */
  private async rewindFiles(scope: ClaudeScope, params: Json, cwd?: string): Promise<RewindResponse> {
    const threadId = scalarText(params.threadId)
    const turnId = scalarText(params.turnId)
    const dryRun = params.dryRun
    if (!threadId || !turnId || typeof dryRun !== 'boolean') {
      throw new AgentRpcError(-32602, 'threadId、turnId 与 dryRun 不能为空')
    }
    const session = await this.sessionFor(scope, threadId, cwd)
    if (session.meta.ephemeral) throw new AgentRpcError(-32602, '临时对话不支持回滚文件')
    const assertIdle = () => {
      if (session.turnId || session.preparingTurn) throw new AgentRpcError(-32602, '请先停止当前轮次')
    }
    assertIdle()
    if (session.rewinding) throw new AgentRpcError(-32602, '正在回滚文件，请稍后重试')
    const release = dryRun ? undefined : await this.hub.checkpoints?.reserveRewind?.(session.meta.cwd)
    if (session.rewinding) {
      release?.()
      throw new AgentRpcError(-32602, '正在回滚文件，请稍后重试')
    }
    session.rewinding = true
    try {
      assertIdle()
      let messageId = session.turnStartIds.get(turnId)
      if (!messageId) {
        const messages = await this.readMessages(session)
        // 过滤条件与历史读取一致，轮次 ID 才能对上。
        const point = sessionMessagesToThread({ ...session.meta, nativeId: session.nativeId },
          messages.filter((message) => !session.pendingSteers.has(scalarText(asRecord(message)?.uuid))), {},
          session.state.taskNotifications.deliveryIds, session.steerHistory)
          .forkPoints.find((candidate) => candidate.turnId === turnId)
        if (!point) throw new AgentRpcError(-32602, '在 Claude 历史中找不到所选轮次')
        messageId = point.promptMessageId
        if (!messageId) return rewindResponse({ canRewind: false, error: '该轮没有可回滚的用户消息' })
      }
      // 读历史期间 Claude 可能自行开始了一轮。
      assertIdle()
      await this.ensureQuery(session, session.settings, session.permissionMode)
      const query = session.query
      if (!query?.rewindFiles) throw new AgentRpcError(-32603, 'Claude SDK 不支持回滚文件')
      try {
        return rewindResponse(await query.rewindFiles(messageId, { dryRun }))
      } catch (err) {
        this.hub.log(`claude 回滚文件失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
        return rewindResponse({ canRewind: false, error: describe(err) })
      }
    } finally {
      session.rewinding = false
      release?.()
      this.touch(session)
    }
  }

  private async applySettings(session: BridgeSession, next: ClaudeSettings): Promise<void> {
    const query = session.query
    if (!query) return
    const diff = settingsDiff(session.settings, next)
    if (!diff) return
    const changesModel = 'model' in diff
    const changesEffort = 'effort' in diff
    const changesSpeed = 'fastMode' in diff
    if ((changesModel && !query.setModel) || ((changesEffort || changesSpeed) && !query.applyFlagSettings)) {
      throw new AgentRpcError(-32603, '当前 Claude SDK 不支持在线切换所选模型或推理强度')
    }
    let setting = '模型' // i18n-ignore: 按实际取值在词典登记整句
    try {
      if (changesModel) {
        await query.setModel?.(next.model ?? undefined)
        // 模型与强度是两个独立调用，记下已成功的部分供下次重试或恢复默认。
        session.settings.model = next.model
      }
      setting = '推理强度' // i18n-ignore: 按实际取值在词典登记整句
      if (changesEffort) {
        await query.applyFlagSettings?.({ effortLevel: next.effort })
        session.settings.effort = next.effort
      }
      setting = '速度' // i18n-ignore: 按实际取值在词典登记整句
      if (changesSpeed) {
        await query.applyFlagSettings?.({ fastMode: !!next.fastMode })
        session.settings.fastMode = !!next.fastMode
        delete session.fastModeNotice
      }
    } catch (err) {
      this.hub.log(`claude 切换${setting}失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
      throw new AgentRpcError(-32603, `Claude 切换${setting}失败，消息未发送`) // i18n-ignore: 按实际取值在词典登记整句
    }
  }

  private async setPermissionMode(session: BridgeSession, mode: PermissionMode): Promise<void> {
    const query = session.query
    if (!query || mode === session.permissionMode) return
    if (mode === 'bypassPermissions' && !session.allowsBypass) {
      // SDK 要求启动时显式允许 bypass，保留默认启动行为并按用户选择恢复历史会话。
      if (session.meta.ephemeral) throw new AgentRpcError(-32602, '临时对话启动后无法启用跳过审批')
      this.closeQuery(session)
      return
    }
    if (!query.setPermissionMode) throw new AgentRpcError(-32603, 'Claude SDK 不支持在线切换权限模式')
    // 实际生效的模式可能与请求不同（如策略不允许），按回执记录，下一轮仍会重新设置所选模式。
    const result = await query.setPermissionMode(mode)
    session.permissionMode = result?.mode ?? mode
  }

  private async deleteThread(scope: ClaudeScope, params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
    const session = await this.sessionFor(scope, threadId)
    if (session.meta.ephemeral) throw new AgentRpcError(-32602, '临时对话不能删除')
    if (session.turnId || session.preparingTurn) throw new AgentRpcError(-32602, '请先停止当前轮次')
    const reader = this.sessionReader(scope)
    if (!reader.deleteSession) throw new AgentRpcError(-32601, 'Claude 不支持删除对话')
    // 先关掉仍在运行的 query，避免删除后又把会话写回磁盘。
    if (session.idleTimer) clearTimeout(session.idleTimer)
    this.closeQuery(session)
    if (session.queryCreated || session.nativeId === threadId) {
      await reader.deleteSession(session.nativeId, { dir: session.meta.cwd })
    }
    scope.bindings.remove(threadId)
    this.transcriptPaths.forget(session.nativeId, scope.directory)
    this.historyCuts.clear(session.nativeId, scope.directory)
    scope.historyPages.clear(threadId)
    scope.historyMessages.clear(threadId)
    scope.sessions.delete(threadId)
    scope.metas.delete(threadId)
    this.archives.set(threadId, false)
    this.notify({ method: 'thread/deleted', params: { threadId } })
    return {}
  }

  private async renameThread(scope: ClaudeScope, params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    const name = scalarText(params.name).trim()
    if (!threadId || !name) throw new AgentRpcError(-32602, 'threadId 与对话名称不能为空')
    const session = await this.sessionFor(scope, threadId)
    if (session.meta.ephemeral) throw new AgentRpcError(-32602, '临时对话不能重命名')
    const reader = this.sessionReader(scope)
    if (!reader.renameSession) throw new AgentRpcError(-32601, 'Claude 不支持重命名对话')
    await reader.renameSession(session.nativeId, name, { dir: session.meta.cwd })
    session.meta.name = name
    const meta = scope.metas.get(threadId)
    if (meta) meta.name = name
    this.notify({ method: 'thread/name/updated', params: { threadId, threadName: name } })
    return {}
  }

  /**
   * 历史文件的内容版本。SDK 只能整份读取，长会话一次几百毫秒；
   * 文件大小与修改时间都没变时直接复用上次读到的消息。临时对话和找不到文件时返回 null，按不缓存处理。
   */
  private async historyRevision(session: BridgeSession): Promise<HistoryRevision | null> {
    const { scope, meta } = session
    if (meta.ephemeral || !isClaudeSessionId(session.nativeId)) return null
    // 解析一次就记住，避免每次读历史都扫一遍项目目录。
    const file = session.historyFile ??
      await this.transcriptPaths.resolve(session.nativeId, scope.directory, session.transcriptPath) ?? undefined
    const revision = await fileRevision(file, stat)
    if (revision) session.historyFile = file
    else delete session.historyFile
    return revision
  }

  private async readMessages(session: BridgeSession) {
    const { scope, meta, historyCut, nativeId } = session
    if (nativeId !== meta.id && !session.queryCreated) return []
    const messages = await scope.historyMessages.read(
      meta.id,
      () => this.historyRevision(session),
      // historyRevision has already resolved the session file by the time this runs.
      async () => withCompactionTokens(await this.sessionReader(scope).getSessionMessages(nativeId, { dir: meta.cwd }), session.historyFile),
    )
    if (scope.sessions.get(meta.id) !== session) throw new AgentRpcError(-32602, '在 Claude 历史中找不到所选轮次')
    if (!historyCut) return messages
    const index = messages.findIndex((message) => asRecord(message)?.uuid === historyCut.beforeId)
    // 普通 resume 已读不到旧轮次，说明 SDK 持久化了这次恢复。
    if (index < 0 && session.historyCut === historyCut && messages.length > 0) {
      delete session.historyCut
      try {
        this.historyCuts.clear(nativeId, scope.directory)
      } catch {
        this.hub.log('claude 回退记录清理失败') // i18n-ignore: 仅进日志
      }
    }
    return index < 0 ? messages : messages.slice(0, index)
  }

  private async revertThread(scope: ClaudeScope, params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    const beforeTurnId = scalarText(params.beforeTurnId)
    if (!threadId || !beforeTurnId) throw new AgentRpcError(-32602, 'threadId 与 beforeTurnId 不能为空')
    const session = await this.sessionFor(scope, threadId)
    if (session.meta.ephemeral || session.turnId || session.preparingTurn || session.rewinding || session.backgroundTasks.length) {
      throw new AgentRpcError(-32602, '请先结束当前轮次和后台任务再修改消息')
    }
    session.preparingTurn = true
    try {
      const messages = await this.readMessages(session)
      const history = sessionMessagesToThread({ ...session.meta, nativeId: session.nativeId }, messages, {}, undefined, session.steerHistory)
      const promptId = session.turnStartIds.get(beforeTurnId) ?? session.turnMessageIds.get(beforeTurnId)
      const point = history.forkPoints.find((entry) =>
        promptId ? entry.promptMessageId === promptId : entry.turnId === beforeTurnId)
      const beforeId = point?.promptMessageId
      const index = beforeId ? messages.findIndex((message) => asRecord(message)?.uuid === beforeId) : -1
      if (!point && this.isUnsavedTurn(session, beforeTurnId, messages)) {
        if (session.turnId || session.backgroundTasks.length) {
          throw new AgentRpcError(-32602, '请先结束当前轮次和后台任务再修改消息')
        }
        // 会话记录里没有要截断的内容。沿用现有进程：此时文件里可能只有中断标记，重新启动不一定能续接。
        return this.finishRevert(session, beforeTurnId, promptId)
      }
      if (index < 0 || !beforeId) throw new AgentRpcError(-32602, '在 Claude 历史中找不到所选轮次')
      if (session.turnId || session.backgroundTasks.length) {
        throw new AgentRpcError(-32602, '请先结束当前轮次和后台任务再修改消息')
      }
      if (index === 0) {
        // 先持久化新指向，再关闭旧进程。写入失败时旧会话和客户端历史都不变。
        scope.bindings.restart(session.meta)
        if (session.idleTimer) clearTimeout(session.idleTimer)
        this.closeQuery(session)
        const { id, cwd, name, createdAt } = session.meta
        const meta = { id, cwd, name, createdAt, preview: '', updatedAt: nowSeconds() }
        const fresh = makeSession(scope, meta, false, session.settings)
        scope.sessions.set(threadId, fresh)
        scope.metas.set(threadId, meta)
        scope.historyMessages.clear(threadId)
        return this.finishRevert(fresh, beforeTurnId, beforeId)
      }
      const keepThroughId = scalarText(asRecord(messages[index - 1])?.uuid)
      if (!keepThroughId) throw new AgentRpcError(-32602, '在 Claude 历史中找不到所选轮次')
      const cut = { beforeId, keepThroughId }
      this.historyCuts.write(session.nativeId, scope.directory, cut)
      this.closeQuery(session)
      session.historyCut = cut
      return this.finishRevert(session, beforeTurnId, beforeId)
    } finally {
      session.preparingTurn = false
      if (scope.sessions.get(threadId) === session) this.touch(session)
    }
  }

  private finishRevert(session: BridgeSession, beforeTurnId: string, beforeItemId?: string): Json {
    const threadId = session.meta.id
    session.state = emptyMapState()
    session.liveMessageIds.clear()
    // 保留历史轮次与消息的对应关系，用于拒绝其他客户端迟来的旧轮次操作。
    delete session.promptSuggestion
    session.scope.historyPages.clear(threadId)
    this.notify({ method: 'thread/reverted', params: { threadId, beforeTurnId, beforeItemId } })
    return {
      thread: buildClaudeThread(session.meta, [], threadModelConfig(session.settings)),
      turnsBackwardsCursor: null, itemsBackwardsCursor: null,
    }
  }

  /** 刚发出就中断时，Claude 可能只写入中断标记。该轮及之后各轮的提问都没有保存时才算未保存。 */
  private isUnsavedTurn(session: BridgeSession, turnId: string, messages: unknown[]): boolean {
    const turns = [...session.turnMessageIds.keys()]
    const from = turns.indexOf(turnId)
    if (from < 0) return false
    const saved = new Set(messages.map((message) => scalarText(asRecord(message)?.uuid)))
    return turns.slice(from).every((id) =>
      [session.turnMessageIds.get(id), session.turnStartIds.get(id)].every((messageId) => !messageId || !saved.has(messageId)))
  }

  private async forkThread(scope: ClaudeScope, params: Json, cwdHint?: string): Promise<Json> {
    const threadId = scalarText(params.threadId)
    if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
    const ephemeral = params.ephemeral === true
    if (ephemeral && !this.ephemeralForkAvailable) throw new AgentRpcError(-32601, '当前 Claude 不支持临时分支')
    const source = await this.sessionFor(scope, threadId, cwdHint)
    const lastTurnId = scalarText(params.lastTurnId)
    if (source.meta.ephemeral || (ephemeral && !lastTurnId) || (lastTurnId && source.turnId === lastTurnId)) {
      throw new AgentRpcError(-32602, '请选择已结束的对话轮次')
    }
    const reader = this.sessionReader(scope)
    const dir = source.meta.cwd
    let boundary: string | undefined
    let historyModel = source.historyModel ?? null
    if (lastTurnId) {
      const sourceMessages = await this.readMessages(source)
      const history = sessionMessagesToThread({ ...source.meta, nativeId: source.nativeId }, sourceMessages,
        {}, source.state.taskNotifications.deliveryIds, source.steerHistory)
      const messageId = source.turnMessageIds.get(lastTurnId)
      boundary = history.forkPoints.find((point) =>
        point.turnId === lastTurnId || (messageId && point.firstMessageId === messageId))?.lastMessageId
      if (!boundary) throw new AgentRpcError(-32602, '在 Claude 历史中找不到所选轮次')
      const end = sourceMessages.findIndex((message) => scalarText(asRecord(message)?.uuid) === boundary)
      historyModel = lastReplyModel(sourceMessages.slice(0, end + 1))
    }
    if (ephemeral && boundary) {
      const id = randomUUID()
      const meta: SessionMeta = { id, cwd: dir, preview: '', createdAt: nowSeconds(), ephemeral: true }
      const branch = makeSession(scope, meta, false, source.settings)
      branch.temporaryFork = { sourceId: source.nativeId, throughMessageId: boundary }
      branch.historyModel = historyModel
      const reported = { ...source.settings, model: source.settings.model ?? historyModel }
      const thread = buildClaudeThread(meta, [], threadModelConfig(reported))
      scope.sessions.set(id, branch)
      scope.metas.set(id, meta)
      this.notify({ method: 'thread/started', params: { thread } })
      return threadStartResult(meta, reported, thread)
    }
    if (!reader.forkSession) throw new AgentRpcError(-32601, 'Claude 不支持创建对话分支')
    const { sessionId } = await reader.forkSession(source.nativeId, { dir, upToMessageId: boundary ?? source.historyCut?.keepThroughId })
    const meta: SessionMeta = { id: sessionId, cwd: dir, preview: source.meta.preview, createdAt: nowSeconds() }
    const settings = source.settings
    const branch = makeSession(scope, meta, true, settings)
    branch.steerHistory = new Map(source.steerHistory)
    if (branch.steerHistory.size > 0) this.steerHistory.write(sessionId, branch.steerHistory, scope.directory)
    scope.sessions.set(sessionId, branch)
    scope.metas.set(sessionId, meta)
    const messages = params.excludeTurns === true ? [] : await reader.getSessionMessages(sessionId, { dir })
    // 没有显式指定模型的会话（如在终端里开的）按历史里实际使用的模型回报，否则客户端只能显示账号默认。
    branch.historyModel = lastReplyModel(messages) ?? historyModel
    const reported = { ...settings, model: settings.model ?? branch.historyModel }
    const thread = sessionMessagesToThread(meta, messages, threadModelConfig(reported), undefined, branch.steerHistory).thread
    this.notify({ method: 'thread/started', params: { thread } })
    return threadStartResult(meta, reported, thread)
  }

  private async startTurn(
    session: BridgeSession,
    content: TurnContent,
    next: ClaudeSettings,
    permissionMode: PermissionMode,
    clientId: string | null,
    compact = false,
    scheduledContinuation = false,
  ): Promise<Json> {
    if (scheduledContinuation && (session.preparingTurn || session.mcpChanging)) throw new AgentRpcError(SCHEDULE_THREAD_BUSY, SCHEDULE_THREAD_BUSY_MESSAGE)
    if (session.preparingTurn) throw new AgentRpcError(-32602, '正在准备一轮对话，请稍后重试')
    if (session.mcpChanging) throw new AgentRpcError(-32602, '正在调整 MCP 服务，请稍后重试')
    if (session.rewinding) throw new AgentRpcError(-32602, '正在回滚文件，请稍后重试')
    const messageId = clientId ?? randomUUID()
    const userItem = userMessageContentItem(messageId, content.echo, clientId)
    // v2 规定追加输入到进行中的 turn 时忽略覆盖项，输入直接推入同一 query 的队列。
    const appendTo = (activeTurnId: string): Json => {
      if (scheduledContinuation) throw new AgentRpcError(SCHEDULE_THREAD_BUSY, SCHEDULE_THREAD_BUSY_MESSAGE)
      if (compact || session.compaction || session.stopping?.turnId === activeTurnId) {
        throw new AgentRpcError(-32602, '请先等待当前一轮结束')
      }
      this.pushInput(session, content.blocks, messageId)
      session.queuedAppends.add(messageId)
      if (session.agentTurnId === activeTurnId) session.agentTurnId = null
      this.clearQueuedTurn(session)
      session.state.items[messageId] = userItem
      session.state.order.push(messageId)
      this.notify(itemCompleted({ threadId: session.meta.id, turnId: activeTurnId, cwd: session.meta.cwd }, userItem))
      return { turn: buildTurn(activeTurnId, [], 'inProgress') }
    }
    if (session.turnId) return appendTo(session.turnId)
    const turnId = randomUUID()
    const items = compact ? [] : [userItem]
    const turn = buildTurn(turnId, items, 'inProgress')
    if (!this.claude) throw new AgentHostError('agent_unavailable', 'claude 尚未就绪')
    session.preparingTurn = true
    try {
      // 若上次恢复已经写入 SDK 历史，清除暂存边界，避免再次从同一点恢复。
      if (session.historyCut && !session.query) await this.readMessages(session)
      if (session.historyCut && compact) throw new AgentRpcError(-32602, '请先发送修改后的消息再压缩对话')
      await this.setPermissionMode(session, permissionMode)
      if (session.query && session.input) await this.applySettings(session, next)
      const checkpoint = !compact && !session.meta.ephemeral && this.hub.checkpoints
        ? await this.hub.checkpoints.prepare({ agent: 'claude', threadId: session.meta.id, cwd: session.meta.cwd }) : undefined
      // 上面等待期间 Claude 可能已自行开始一轮，覆盖它会让那一轮永远不结束。
      const agentTurnId = session.turnId as string | null
      if (agentTurnId) return appendTo(agentTurnId)
      session.turnId = turnId
      await this.ensureQuery(session, next, permissionMode)
      delete session.promptSuggestion
      if (!compact) {
        session.turnMessageIds.set(turnId, messageId)
        session.turnStartIds.set(turnId, messageId)
      }
      session.compaction = compact
      session.state = nextTurnState(session.state)
      session.liveMessageIds = new Set([messageId])
      for (const item of items) {
        session.state.items[scalarText(item.id)] = item
        session.state.order.push(scalarText(item.id))
      }
      if (compact) {
        const query = session.query
        const commands = await query?.supportedCommands?.()
        if (session.query !== query || !commands?.some((command) => asRecord(command)?.name === 'compact')) {
          throw new AgentRpcError(-32601, '当前 Claude 对话未提供 /compact')
        }
      }
      // 客户端可凭含消息 UUID 的开始事件确认受理。先同步入队，失败时不发开始事件。
      this.pushInput(session, content.blocks, messageId)
      // SDK 历史重建后的轮次编号会变化，首条用户消息 UUID 不变。
      void checkpoint?.bind(messageId).catch(() => {})
      // 通知里带上本轮真正生效的配置；客户端会忽略 v2 形状之外的字段。
      this.notify({
        method: 'turn/started',
        params: { threadId: session.meta.id, turn, ...threadModelConfig(session.settings) },
      })
    } catch (err) {
      // 准备阶段失败时，session.turnId 可能属于 Claude 自行开始的轮次，只清自己的。
      if (session.turnId === turnId) session.turnId = null
      throw err
    } finally {
      session.preparingTurn = false
      this.touch(session)
    }
    return { turn }
  }

  private pushInput(session: BridgeSession, content: ContentBlock[], uuid: string, steer = false): void {
    if (!session.input) throw new AgentRpcError(-32603, 'claude 输入队列不可用')
    const message = {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: session.nativeId,
      uuid,
      ...(steer ? { priority: 'next', origin: { kind: 'human' } } : {}),
    } as unknown as SDKUserMessage
    session.input.push(message)
  }

  private async ensureQuery(session: BridgeSession, settings: ClaudeSettings, permissionMode: PermissionMode): Promise<void> {
    if (this.isClosed) throw new AgentHostError('agent_unavailable', 'Agent 已退出')
    if (session.query && session.input) return
    const deps = this.requireDeps()
    if (session.historyUnconfirmed) {
      // 首轮在落盘前被关闭时，仍可用同一 ID 开启；已保存的会话继续 resume。
      const reader = this.sessionReader(session.scope)
      if (reader.getSessionInfo && !await reader.getSessionInfo(session.nativeId)) session.queryCreated = false
      delete session.historyUnconfirmed
      if (this.isClosed) throw new AgentHostError('agent_unavailable', 'Agent 已退出')
    }
    const input = new AsyncQueue<SDKUserMessage>()
    const temporaryFork = session.temporaryFork
    let loggedStderr = false
    const rememberTranscript: HookCallback = async (event, _toolUseId, { signal }) => {
      if (!signal.aborted && session.input === input && !event.agent_id &&
          event.session_id === session.nativeId && typeof event.transcript_path === 'string' &&
          event.transcript_path !== session.transcriptPath &&
          this.transcriptPaths.remember(session.nativeId, session.scope.directory, event.transcript_path)) {
        session.transcriptPath = event.transcript_path
      }
      return {}
    }
    const trackWakeups: HookCallback = async (event, _toolUseId, { signal }) => {
      if (signal.aborted || session.input !== input || event.agent_id || event.session_id !== session.nativeId) return {}
      if (event.hook_event_name === 'UserPromptSubmit' && session.wakeups.fired(event.source, Date.now())) {
        // SDK 可能还没有上报 running。先登记自发轮次，避免最后一次唤醒和首条输出之间被升级。
        if (!session.turnId) session.agentTurnId = this.startAgentTurn(session)
        this.wakeupsChanged(session)
      }
      if (event.hook_event_name === 'Stop' && event.session_crons && session.wakeups.reconcile(event.session_crons, Date.now())) {
        this.wakeupsChanged(session)
      }
      return {}
    }
    // 附加目录只在启动 Claude 进程时生效，设置变化后由下次启动的会话使用。
    const extraDirs = this.options.extraDirs?.dirsFor(session.meta.cwd) ?? []
    const agentsPlugin = await this.options.agentsSkills?.plugin(this.claude?.version, session.meta.cwd, extraDirs, session.scope.directory || undefined)
    if (this.isClosed) throw new AgentHostError('agent_unavailable', 'Agent 已退出')
    // 等待期间另一个请求可能已经启动了本会话的进程。
    if (session.query && session.input) return
    const options: Options = {
      ...queryOverrides(settings),
      cwd: session.meta.cwd,
      ...(agentsPlugin ? { plugins: [{ type: 'local' as const, path: agentsPlugin.dir }] } : {}),
      ...(extraDirs.length > 0 ? { additionalDirectories: extraDirs } : {}),
      includePartialMessages: true,
      // 官方回显可在引导被取用时返回原 UUID，常规轮次的回复可能要等到 result 才带这个 UUID。
      extraArgs: { 'replay-user-messages': null },
      promptSuggestions: AGENT_CAPABILITIES.claude.promptSuggestions && !session.meta.ephemeral,
      // SDK 省略 systemPrompt 时发送空系统提示，须显式选预设才能与用户终端里的 claude 行为一致。
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      // 修改前备份文件，供 qingcode/files/rewind 使用；临时会话不落盘，也不建检查点。
      ...(session.meta.ephemeral ? {} : { enableFileCheckpointing: true }),
      // SDK 约定：声明后停止只中断当前轮，保留后台任务，客户端须能逐个停止（qingcode/backgroundTasks/stop）。
      // 临时会话（侧聊）没有任务列表界面，不声明，停止时一并结束后台任务。
      ...(session.meta.ephemeral ? {} : { perTaskStopAffordance: true }),
      // 有些 CLI 版本不会把 SessionStart 交给 SDK 回调，正常发送时再从 UserPromptSubmit 补记。
      hooks: {
        ...(!session.meta.ephemeral ? { SessionStart: [{ hooks: [rememberTranscript] }] } : {}),
        UserPromptSubmit: [{ hooks: session.meta.ephemeral ? [trackWakeups] : [rememberTranscript, trackWakeups] }],
        Stop: [{ hooks: [trackWakeups] }],
      },
      permissionMode,
      ...(permissionMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
      persistSession: !session.meta.ephemeral,
      disallowedTools: [...CLAUDE_DISALLOWED_TOOLS],
      canUseTool: (toolName, toolInput, extra) =>
        this.requests.canUseTool(session, toolName, toolInput, {
          suggestions: extra.suggestions,
          toolUseID: extra.toolUseID,
          signal: extra.signal,
          decisionReason: extra.decisionReason,
          suppressAlwaysAllowRule: extra.suppressAlwaysAllowRule,
        }),
      onElicitation: (request, extra) => this.requests.elicit(session, request, extra.signal),
      pathToClaudeCodeExecutable: this.claude?.path ?? '',
      env: {
        // 由目标机上的官方 CLI 复用用户已有登录状态，认证优先级由 CLI 决定。
        ...withCompanionNode(claudeProcessEnv(session.scope.directory), this.claude?.path ?? ''),
        // 官方环境变量推送 session_state_changed，用于收尾自发轮次和空闲时仍未开始的引导轮次。
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
        // 官方环境变量：同时读取附加目录里的 CLAUDE.md，与主项目一样遵循各目录的约定。
        ...(extraDirs.length > 0 ? { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' } : {}),
      },
      // 保留进程句柄，强制重启时才能确认 CLI 已退出。
      spawnClaudeCodeProcess: (spawnOptions) => {
        const process = ClaudeProcess.spawn(spawnOptions, () => {
          // stderr 可能包含环境变量或原始请求，只记一次固定摘要。
          if (loggedStderr) return
          loggedStderr = true
          this.hub.log('claude 有诊断输出') // i18n-ignore: 仅进日志
        })
        session.process = process
        this.processes.add(process)
        process.child.once('exit', () => this.processes.delete(process))
        process.child.once('error', () => { if (process.exited) this.processes.delete(process) })
        return process.spawned
      },
      // 临时分支在首次查询加载指定前缀，后续继续用同一进程；持久会话可以从磁盘恢复。
      ...(temporaryFork
        ? {
          sessionId: session.nativeId, resume: temporaryFork.sourceId,
          resumeSessionAt: temporaryFork.throughMessageId, forkSession: true,
        }
        : session.queryCreated
          ? { resume: session.nativeId, ...(session.historyCut ? { resumeSessionAt: session.historyCut.keepThroughId } : {}) }
          : { sessionId: session.nativeId, ...(session.nativeId !== session.meta.id && session.meta.name ? { title: session.meta.name } : {}) }),
    }
    const query = deps.query({ prompt: input, options })
    session.query = query
    session.input = input
    if (!session.queryCreated && !session.meta.ephemeral) session.historyUnconfirmed = true
    session.queryCreated = true
    session.settings = { ...settings }
    session.permissionMode = permissionMode
    session.allowsBypass = permissionMode === 'bypassPermissions'
    // 只借用用户已经开启的 query 刷新，沿用本次 SDK 初始化结果，不阻断 turn。
    void session.scope.models.read(query)
    void this.consume(session, query)
  }

  private async consume(session: BridgeSession, query: QueryLike): Promise<void> {
    try {
      for await (const message of query) {
        if (session.query !== query) break
        this.onSdkMessage(session, message)
      }
    } catch (err) {
      const error = await session.process?.describeError(describe(err)) ?? describe(err)
      if (session.query === query) {
        this.hub.log(`agent.query_error agent=claude thread=${logId(session.meta.id)}`, 'warn')
        this.finishTurn(session, 'failed', { error })
      }
    } finally {
      if (session.query === query) {
        this.detachQuery(session)
        // CLI 提前退出且没有 result 消息时兜底结束 turn，避免 activeTurns 永远不归零。
        if (session.turnId) {
          this.hub.log(`agent.exit agent=claude thread=${logId(session.meta.id)} turn=${logId(session.turnId)}`, 'warn')
          this.finishTurn(session, 'failed', { error: 'claude 进程提前结束' })
        }
        if (session.meta.ephemeral) this.forgetTemporary(session)
      }
    }
  }

  /** 用户选了快速但 Claude 实际按标准速度运行时，在对话里说明一次。 */
  private noticeFastMode(session: BridgeSession, record: Json): void {
    if (!session.settings.fastMode) return
    const reason = scalarText(record.fast_mode_disabled_reason)
    if (record.fast_mode_state === 'on') delete session.fastModeNotice
    if (record.fast_mode_state !== 'off' || !reason || reason === 'pending' || reason === session.fastModeNotice) return
    session.fastModeNotice = reason
    // 客户端对会话提示的处理不区分 Agent，沿用同一通知方法。
    this.notify({ method: PI_SESSION_NOTICE_METHOD, params: {
      threadId: session.meta.id, itemId: `claude-notice-${randomUUID()}`, kind: 'fastModeUnavailable', reason, tone: 'warning',
    } })
  }

  private onSdkMessage(session: BridgeSession, message: unknown): void {
    const record = asRecord(message)
    if (record?.type === 'prompt_suggestion') {
      const { promptSuggestion, meta } = session
      const suggestion = scalarText(record.suggestion).trim()
      if (promptSuggestion && !promptSuggestion.text && !session.turnId && !session.preparingTurn &&
        record.session_id === session.nativeId && suggestion) {
        session.promptSuggestion = { ...promptSuggestion, text: suggestion }
        this.notify({ method: PROMPT_SUGGESTION_METHOD, params: { threadId: meta.id, turnId: promptSuggestion.turnId, suggestion } })
      }
      return
    }
    // 新 SDK 是顶层 rate_limit_event；旧 CLI 也可能把它塞进 system 消息。
    if (record?.type === 'rate_limit_event' || record?.subtype === 'rate_limit_event') {
      session.scope.quota.ingest(record.rate_limit_info)
      if (session.turnId && asRecord(record.rate_limit_info)?.status === 'rejected') {
        this.hub.rejectedTurn?.(session.meta.id, session.turnId, session.scope.quota.snapshot())
      }
    }
    if (record?.type === 'system' && record.subtype === 'session_state_changed') {
      session.sdkIdle = record.state === 'idle'
      if (session.sdkIdle) {
        this.finishIdleAgentTurn(session)
        this.scheduleIdleQueuedTurnFinish(session)
      } else if (session.queuedTurn) {
        clearTimeout(session.queuedTurn.idleTimer)
        delete session.queuedTurn.idleTimer
      } else if (!session.turnId) {
        // 后台任务通知等让 Claude 自行续跑时，首个输出可能因排队或重试迟迟不来，先开轮次显示运行中，空闲时收尾。
        session.agentTurnId = this.startAgentTurn(session)
      }
      return
    }
    // Claude 自己切换访问模式（如确认计划后退出 plan）时同步，下一轮按用户所选模式重新设置。
    if (record?.type === 'system' && record.subtype === 'status' && typeof record.permissionMode === 'string') {
      session.permissionMode = record.permissionMode as PermissionMode
    }
    if (record && !record.parent_tool_use_id &&
      (record.type === 'assistant' || record.type === 'stream_event' || record.type === 'result')) {
      const hasOutput = isMainAgentOutput(record)
      if (hasOutput) session.sdkIdle = false
      if (hasOutput || record.type === 'result') this.clearQueuedTurn(session)
      if (session.pendingSteers.size > 0 || session.stoppedSteers.size > 0 || session.queuedAppends.size > 0) {
        const ids = new Set(consumedIds(record))
        for (const id of ids) session.queuedAppends.delete(id)
        this.confirmSteers(session, ids)
        this.interruptStoppedSteers(session, record, [...ids])
      }
    } else if (record?.type === 'user' && record.isReplay === true && !record.parent_tool_use_id &&
      typeof record.uuid === 'string' && session.pendingSteers.has(record.uuid) && !session.stoppedSteers.has(record.uuid)) {
      // 回显也可能是下一轮的首个事件。已请求停止的引导仍由回复里的整批 UUID 一起判断。
      this.confirmSteers(session, new Set([record.uuid]))
    }
    if (record && session.foregroundTools.observe(record)) this.moveToolsForSteer(session)
    const notice = record && sessionNotice(record)
    if (notice) {
      this.notify({ method: PI_SESSION_NOTICE_METHOD, params: { threadId: session.meta.id, ...notice } })
      return
    }
    if (record && session.wakeups.observe(record, Date.now())) this.wakeupsChanged(session)
    const backgroundTasks = record ? updateBackgroundTasks(record, session.backgroundTasks) : null
    if (backgroundTasks !== null) {
      this.setBackgroundTasks(session, backgroundTasks)
      this.touch(session)
    }
    if (record?.type === 'result' && !session.turnId) return
    if (record?.type === 'result') this.noticeFastMode(session, record)
    // 后台任务结束后 Claude 会不经用户输入自行续跑，建一个轮次承接输出。
    if (record && !session.turnId && isMainAgentOutput(record)) {
      const turnId = this.startAgentTurn(session)
      if (consumedIds(record).length === 0) session.agentTurnId = turnId
    }
    if (session.turnId && (record?.type === 'assistant' || record?.type === 'user') && !record.parent_tool_use_id
      && typeof record.uuid === 'string') session.liveMessageIds.add(record.uuid)
    const ctx = {
      threadId: session.meta.id,
      turnId: session.turnId ?? '',
      cwd: session.meta.cwd,
    }
    const missingCompaction = session.compaction && record?.type === 'result' && record.subtype === 'success'
      && record.is_error !== true && !session.state.order.some((id) =>
        session.state.items[id]?.type === 'contextCompaction' && session.state.items[id]?.status === 'completed')
    if (record && session.turnId) this.turnTiming.meter(ctx)?.claude(record, performance.now())
    const mapped = mapSdkMessage(missingCompaction ? {
      ...record, is_error: true, errors: [scalarText(record.result) || 'Claude 未返回压缩结果'],
    } : message, ctx, session.state, { interrupted: !!session.turnId && session.interruptedTurnId === session.turnId })
    session.state = mapped.state
    for (const note of mapped.notifications) {
      if (note.method !== 'account/rateLimits/updated') this.notify(note)
    }
    if (session.state.contextWindow == null && session.state.contextUsage && record?.type !== 'result') {
      this.probeContextWindow(session)
    }
    if (record?.type === 'result') {
      if (session.turnId && session.interruptedTurnId === session.turnId) this.cancelWakeups(session)
      delete session.historyUnconfirmed
      const suggestionTurnId = !session.meta.ephemeral && !session.compaction &&
        session.interruptedTurnId !== session.turnId && record.subtype === 'success' && record.is_error !== true
        ? session.turnId : null
      if (suggestionTurnId) session.promptSuggestion = { turnId: suggestionTurnId }
      const learned = resultModelWindow(record)
      if (learned && !session.meta.ephemeral) this.contextWindows.record(session.meta.id, learned.model, learned.window)
      const userMessageIds = record.user_message_uuids
      if (session.turnId && Array.isArray(userMessageIds)) {
        const answered = userMessageIds.at(-1)
        if (typeof answered === 'string' && session.turnMessageIds.has(session.turnId) &&
          (session.steerHistory.get(answered)?.startsTurn ?? true)) {
          session.turnMessageIds.set(session.turnId, answered)
        }
      }
      if (session.stopping?.turnId === session.turnId) session.stopping.complete()
      session.turnId = null
      session.scope.historyPages.clear(session.meta.id)
      session.scope.historyMessages.clear(session.meta.id)
      // Claude 已排好的下一轮优先于客户端自己的发送队列。
      if (session.pendingSteers.size > 0 && (finite(record.queued_turn_count) ?? 0) > 0) {
        session.queuedTurn = { id: this.startAgentTurn(session) }
        this.scheduleIdleQueuedTurnFinish(session)
      }
      this.touch(session)
    }
  }

  /**
   * 窗口大小原本只在每轮结束的 result.modelUsage 里给出，首轮进行中占用环只能空着。
   * 首次拿到用量时用 SDK 的 getContextUsage（summary 模式不额外调用计数接口）补上窗口并重发一次。
   */
  private probeContextWindow(session: BridgeSession): void {
    const query = session.query
    if (session.contextWindowProbed || !query?.getContextUsage) return
    session.contextWindowProbed = true
    void query.getContextUsage({ detail: 'summary' }).then((raw) => {
      const usage = asRecord(raw)
      const window = finite(usage?.rawMaxTokens) ?? finite(usage?.maxTokens)
      if (!window || window <= 0 || session.query !== query || session.state.contextWindow != null) return
      session.state.contextWindow = window
      if (!session.meta.ephemeral) this.contextWindows.record(session.meta.id, null, window)
      const last = session.state.contextUsage
      if (!session.turnId || !last) return
      this.notify({ method: 'thread/tokenUsage/updated', params: {
        threadId: session.meta.id,
        turnId: session.turnId,
        tokenUsage: { total: last, last, modelContextWindow: window, estimated: true },
      } })
    }, () => undefined)
  }

  /** 开启一个不由 turn/start 发起的轮次：排队的引导，或 Claude 自行续跑。 */
  private startAgentTurn(session: BridgeSession): string {
    const turnId = randomUUID()
    session.turnId = turnId
    delete session.promptSuggestion
    session.compaction = false
    session.state = nextTurnState(session.state)
    session.liveMessageIds = new Set()
    this.notify({ method: 'turn/started', params: {
      threadId: session.meta.id,
      turn: buildTurn(turnId, [], 'inProgress'),
      ...threadModelConfig(session.settings),
    } })
    return turnId
  }

  /**
   * Claude reads a steer only after its running tools return. Like Ctrl+B in the CLI, move commands and
   * subagents to the background so it can answer now; they keep running and report when they finish.
   */
  private moveToolsForSteer(session: BridgeSession): void {
    // Temporary side chats have no task list, so a moved task could not be seen or stopped there.
    if (session.meta.ephemeral || !this.steerWaiting(session) || !session.query?.backgroundTasks) return
    for (const id of session.foregroundTools.movable()) {
      if (!session.backgroundMoves.has(id)) void this.moveToolForSteer(session, session.query, id)
    }
  }

  private steerWaiting(session: BridgeSession): boolean {
    return !!session.turnId && !session.stopping && session.interruptedTurnId !== session.turnId &&
      [...session.pendingSteers.keys()].some((id) => !session.stoppedSteers.has(id))
  }

  private async moveToolForSteer(session: BridgeSession, query: QueryLike, toolUseId: string): Promise<void> {
    const moves = session.backgroundMoves
    moves.add(toolUseId)
    try {
      for (let attempt = 0; attempt < BACKGROUND_MOVE_ATTEMPTS; attempt += 1) {
        if (attempt > 0) await new Promise<void>((resolve) => { setTimeout(resolve, BACKGROUND_MOVE_RETRY_MS).unref() })
        if (session.query !== query || !this.steerWaiting(session) ||
          !session.foregroundTools.movable().includes(toolUseId)) return
        if (await query.backgroundTasks?.(toolUseId)) return
      }
    } catch (err) {
      // Older CLIs or disabled background tasks: the steer still arrives once the tool returns.
      this.hub.log(`claude 为引导转入后台失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    } finally {
      moves.delete(toolUseId)
    }
  }

  private confirmSteers(session: BridgeSession, ids: ReadonlySet<string>): void {
    if (ids.size === 0) return
    // SDK 用 UUID 确认实际处理了哪些输入，批量确认时沿用提交顺序。
    const pendingCount = session.pendingSteers.size
    for (const [id, pending] of session.pendingSteers) {
      if (!ids.has(id)) continue
      const turnId = session.turnId ?? this.startAgentTurn(session)
      this.clearQueuedTurn(session)
      const placement = turnId === pending.turnId ? 'currentTurn' : 'nextTurn'
      // 引导进自行续跑的轮次时，该轮没有开场消息，引导也不算开启轮次。
      const startsTurn = placement === 'nextTurn' && !session.turnMessageIds.has(turnId)
      if (startsTurn) {
        session.turnMessageIds.set(turnId, id)
        session.turnStartIds.set(turnId, id)
      }
      if (session.agentTurnId === turnId) session.agentTurnId = null
      session.steerHistory.set(id, { placement, startsTurn })
      const item = { ...pending.item, steering: placement }
      session.pendingSteers.delete(id)
      session.state.items[id] = item
      session.state.order.push(id)
      session.liveMessageIds.add(id)
      this.notify(itemCompleted({ threadId: session.meta.id, turnId, cwd: session.meta.cwd }, item))
    }
    if (!session.meta.ephemeral && session.pendingSteers.size < pendingCount) {
      this.steerHistory.write(session.nativeId, session.steerHistory, session.scope.directory)
    }
  }

  private async interrupt(session: BridgeSession, query: QueryLike, turnId: string): Promise<void> {
    if (session.stopping?.turnId === turnId) return session.stopping.task
    let complete!: () => void
    const completed = new Promise<true>((resolve) => { complete = () => resolve(true) })
    const task = Promise.resolve().then(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), INTERRUPT_TIMEOUT_MS).unref() })
      const requested = this.requestInterrupt(session, query, turnId).finally(() => {
        stopping.dispatching = false
        this.scheduleIdleQueuedTurnFinish(session)
      })
      try {
        if (await Promise.race([completed, requested.then(() => completed), deadline])) return
        if (session.turnId !== turnId || session.query !== query) return
        // 普通停止只作用于前台轮次。保留仍在运行的后台任务及其 query。
        if (!session.meta.ephemeral && session.backgroundTasks.length > 0) {
          throw new AgentRpcError(-32000, 'Claude 未确认停止，后台任务仍在运行，请稍后重试')
        }
        query.close()
        this.detachQuery(session)
        this.finishTurn(session, 'interrupted', { closedQuery: true })
        if (session.meta.ephemeral && session.scope.sessions.get(session.meta.id) === session) this.forgetTemporary(session)
      } finally {
        clearTimeout(timer)
      }
    })
    const stopping: NonNullable<BridgeSession['stopping']> = { turnId, task, complete, dispatching: true }
    session.stopping = stopping
    try {
      await task
    } finally {
      if (session.stopping === stopping) {
        delete session.stopping
        this.scheduleIdleQueuedTurnFinish(session)
      }
    }
  }

  /** 先撤回还没开始处理的消息再中断；撤不回的记下来，CLI 开始处理时二次中断。 */
  private async requestInterrupt(session: BridgeSession, query: QueryLike, turnId: string): Promise<void> {
    if (session.turnId !== turnId || session.query !== query) return
    const attempt = session.stopping
    // 先记录再撤回：排队的下一轮消息可能早于撤回和 interrupt 返回到达。
    const stopped = [...session.pendingSteers.keys(), ...session.queuedAppends]
    for (const id of stopped) session.stoppedSteers.set(id, turnId)
    session.interruptedTurnId = turnId
    try {
      if (stopped.length > 0) {
        const withdrawn = await withdrawMessages(query, stopped, (err) => {
          this.hub.log(`claude 撤回排队消息失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
        })
        for (const id of withdrawn) {
          if (session.query !== query || session.stoppedSteers.get(id) !== turnId) continue
          session.stoppedSteers.delete(id)
          session.pendingSteers.delete(id)
          session.queuedAppends.delete(id)
        }
      }
      if (session.turnId !== turnId || session.query !== query) return
      await query.interrupt()
    } catch (err) {
      if (attempt === session.stopping && session.query === query && session.turnId === turnId) {
        for (const id of stopped) if (session.stoppedSteers.get(id) === turnId) session.stoppedSteers.delete(id)
        if (session.interruptedTurnId === turnId) session.interruptedTurnId = null
      }
      throw err
    }
    // 这一轮只为等排队引导而开，引导全部撤回后不会再有 result。
    if (session.query === query && session.turnId === turnId && session.queuedTurn?.id === turnId && session.pendingSteers.size === 0) {
      this.finishTurn(session, 'interrupted')
    }
  }

  /** idle 和上一轮 result 可能先后到达，给下一轮留出收到 running 或消息回显的时间。 */
  private scheduleIdleQueuedTurnFinish(session: BridgeSession): void {
    const queued = session.queuedTurn
    if (!session.sdkIdle || !queued || queued.id !== session.turnId || queued.idleTimer ||
      (session.stopping?.turnId === queued.id && session.stopping.dispatching)) return
    queued.idleTimer = setTimeout(() => {
      delete queued.idleTimer
      // 停止可能还在等待撤回，保留轮次以免中断请求落到新一轮。
      if (session.queuedTurn !== queued || session.turnId !== queued.id ||
        (session.stopping?.turnId === queued.id && session.stopping.dispatching)) return
      // 保留未回显的 UUID，以便迟到的回显仍能确认客户端队列中的原消息。
      this.finishTurn(session, session.interruptedTurnId === queued.id ? 'interrupted' : 'completed')
    }, QUEUED_TURN_IDLE_GRACE_MS)
    queued.idleTimer.unref?.()
  }

  private clearQueuedTurn(session: BridgeSession): void {
    clearTimeout(session.queuedTurn?.idleTimer)
    session.queuedTurn = null
  }

  /** 会话整体空闲说明自发轮次已经结束。用户发起的轮次不处理：上一轮的空闲状态可能晚于新消息到达。 */
  private finishIdleAgentTurn(session: BridgeSession): void {
    if (!session.turnId || session.turnId !== session.agentTurnId) return
    this.finishTurn(session, session.interruptedTurnId === session.turnId ? 'interrupted' : 'completed')
  }

  /**
   * interrupt 不撤回排队消息，撤回也可能失败，CLI 开始处理它们时再中断一次。
   * 同一批里混有停止后的新消息时放行，避免误停用户的新输入。
   */
  private interruptStoppedSteers(session: BridgeSession, record: Json, ids: unknown[]): void {
    const consumed = ids.filter((id): id is string => typeof id === 'string')
    const late = record.type !== 'result' && consumed.length > 0 && consumed.every((id) =>
      session.stoppedSteers.has(id) && session.stoppedSteers.get(id) !== session.turnId)
    for (const id of consumed) session.stoppedSteers.delete(id)
    if (!late) return
    void session.query?.interrupt().catch((err: unknown) => {
      this.hub.log(`claude 中断排队引导失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    })
  }

  /** 没有 result 消息时兜底结束当前 turn：CLI 崩溃、空闲收尾、撤回后无事可做。 */
  private finishTurn(session: BridgeSession, status: TurnResultStatus, { error, closedQuery }: {
    error?: string; closedQuery?: boolean
  } = {}): void {
    const turnId = session.turnId
    if (!turnId) return
    this.clearQueuedTurn(session)
    session.turnId = null
    session.scope.historyPages.clear(session.meta.id)
    session.scope.historyMessages.clear(session.meta.id)
    const ctx = { threadId: session.meta.id, turnId, cwd: session.meta.cwd }
    if (status === 'interrupted') this.cancelWakeups(session)
    const unfinished = closedQuery ? 'interrupted' : status === 'failed' ? 'failed' : 'completed'
    for (const note of finishPendingItems(ctx, session.state, unfinished)) this.notify(note)
    const items = session.state.order.map((id) => session.state.items[id]).filter(isRecord)
    this.notify({
      method: 'turn/completed',
      params: {
        threadId: session.meta.id,
        turn: buildTurn(turnId, items, status, error),
      },
    })
    if (session.stopping?.turnId === turnId) session.stopping.complete()
    this.touch(session)
  }

  private threadStatus(scope: ClaudeScope, threadId: string): ThreadStatus {
    const session = scope.sessions.get(threadId)
    if (!session?.turnId) return { type: 'idle' }
    return { type: 'active', activeFlags: this.requests.activeFlags(session) }
  }

  private async sessionFor(
    scope: ClaudeScope,
    threadId: string,
    cwdHint?: string,
  ): Promise<BridgeSession> {
    const existing = scope.sessions.get(threadId)
    if (existing) return existing
    const binding = scope.bindings.get(threadId)
    const nativeId = binding?.nativeId ?? threadId
    let meta = scope.metas.get(threadId)
    let persisted = true
    if (!meta || binding) {
      const reader = this.sessionReader(scope)
      const info = reader.getSessionInfo
        ? await reader.getSessionInfo(nativeId)
        : (await reader.listSessions()).find((info) => asRecord(info)?.sessionId === nativeId)
      const concurrent = scope.sessions.get(threadId)
      if (concurrent) return concurrent
      if (!info && !binding) throw new AgentRpcError(-32602, '未找到 Claude 对话')
      persisted = !!info
      meta = sessionInfoToMeta(info, binding?.cwd ?? cwdHint ?? process.cwd())
      if (binding) {
        meta.id = threadId
        meta.name ??= binding.name
        meta.createdAt = binding.createdAt ?? meta.createdAt
      }
      scope.metas.set(threadId, meta)
    }
    const session = makeSession(scope, meta, persisted)
    session.steerHistory = this.steerHistory.read(nativeId, scope.directory)
    session.historyCut = this.historyCuts.read(nativeId, scope.directory)
    scope.sessions.set(threadId, session)
    return session
  }

  private forgetTemporary({ scope, meta: { id: threadId } }: BridgeSession): void {
    scope.historyPages.clear(threadId)
    scope.historyMessages.clear(threadId)
    scope.sessions.delete(threadId)
    scope.metas.delete(threadId)
    this.notify({ method: 'thread/closed', params: { threadId } })
  }

  private touch(session: BridgeSession): void {
    if (!this.opened) return
    if (session.wakeups.size) return
    if (session.meta.ephemeral) {
      // 侧聊不落盘，当前目录下不做空闲关闭。切换后等旧侧聊结束再释放。
      if (!session.turnId && !session.preparingTurn && !session.backgroundTasks.length
        && session.scope !== this.currentScope()) {
        this.closeQuery(session)
        this.forgetTemporary(session)
      }
      return
    }
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null
      // 关闭 query 会结束 CLI 进程及其后台任务；任务数变化时会重新计时。
      if (session.turnId || session.preparingTurn || session.rewinding || session.mcpChanging || session.backgroundTasks.length || session.wakeups.size) return
      this.closeQuery(session)
    }, this.idleTimeoutMs)
    session.idleTimer.unref?.()
  }

  private requireDeps(): ClaudeDeps {
    if (!this.deps) throw new AgentHostError('agent_unavailable', 'Claude SDK 尚未加载')
    return this.deps
  }

  private taskList(session?: BridgeSession) {
    return { tasks: session?.backgroundTasks ?? [], ...(session?.wakeup ? { wakeup: session.wakeup } : {}) }
  }

  private wakeupsChanged(session: BridgeSession): void {
    clearTimeout(session.wakeupTimer)
    const now = Date.now()
    session.wakeups.advance(now)
    if (session.wakeups.size) {
      session.wakeup = { id: 'wake-' + randomUUID(), count: session.wakeups.size, nextAt: session.wakeups.nextAt }
      // 超过 Node 定时器上限的日期分段等待。最后一项过期后再完整计算空闲期。
      session.wakeupTimer = setTimeout(() => this.wakeupsChanged(session),
        Math.min(2_147_483_647, session.wakeups.checkAt - now))
      session.wakeupTimer.unref?.()
    } else delete session.wakeup
    this.setBackgroundTasks(session, session.backgroundTasks)
    this.touch(session)
  }

  private cancelWakeups(session: BridgeSession): void {
    // 仅中断前台不一定能取消 CLI 内的定时器。没有其他在途工作时同时结束该进程。
    if (session.wakeup && !session.meta.ephemeral && !session.backgroundTasks.length && !session.pendingSteers.size &&
        !session.queuedAppends.size && !session.preparingTurn && !session.rewinding && !session.mcpChanging) {
      this.closeQuery(session)
      return
    }
    session.wakeups.clear()
    if (session.wakeup) this.wakeupsChanged(session)
  }

  private setBackgroundTasks(session: BridgeSession, tasks: BackgroundTask[]): void {
    session.backgroundTasks = tasks
    this.notify({ method: 'qingcode/backgroundTasks/updated', params: { threadId: session.meta.id, ...this.taskList(session) } })
  }

  private closeQuery(session: BridgeSession): void {
    const query = session.query
    this.detachQuery(session)
    try {
      query?.close()
    } catch {
      // 查询可能已结束。
    }
  }

  private detachQuery(session: BridgeSession): void {
    session.query = null
    session.input?.close()
    session.input = null
    this.resetProcessState(session)
  }

  /** 随 CLI 进程一起失效的状态。 */
  private resetProcessState(session: BridgeSession): void {
    this.clearQueuedTurn(session)
    session.sdkIdle = false
    if (!session.promptSuggestion?.text) delete session.promptSuggestion
    session.pendingSteers.clear()
    session.queuedAppends.clear()
    session.stoppedSteers.clear()
    session.foregroundTools = new ForegroundTools()
    session.backgroundMoves = new Set()
    clearTimeout(session.wakeupTimer)
    session.wakeups.clear()
    if (session.backgroundTasks.length === 0 && !session.wakeup) return
    delete session.wakeup
    // 进程内的后台任务随之结束；桥退出时无需再通知客户端。
    if (this.opened) this.setBackgroundTasks(session, [])
    else session.backgroundTasks = []
  }

  private notify(note: V2Notification): void {
    this.emit({ method: note.method, params: note.params })
  }
}

function makeSession(
  scope: ClaudeScope,
  meta: SessionMeta,
  queryCreated: boolean,
  settings: ClaudeSettings = NO_OVERRIDES,
): BridgeSession {
  return {
    scope,
    meta,
    nativeId: scope.bindings.get(meta.id)?.nativeId ?? meta.id,
    query: null,
    input: null,
    turnId: null,
    liveMessageIds: new Set(),
    turnMessageIds: new Map(),
    turnStartIds: new Map(),
    pendingSteers: new Map(),
    queuedAppends: new Set(),
    stoppedSteers: new Map(),
    agentTurnId: null,
    queuedTurn: null,
    sdkIdle: false,
    interruptedTurnId: null,
    backgroundTasks: [],
    foregroundTools: new ForegroundTools(),
    backgroundMoves: new Set(),
    wakeups: new ClaudeWakeups(),
    rewinding: false,
    steerHistory: new Map(),
    compaction: false,
    preparingTurn: false,
    state: emptyMapState(),
    queryCreated,
    idleTimer: null,
    settings: { ...settings },
    permissionMode: 'default',
    allowsBypass: false,
  }
}

/** 主代理开始回复；子代理消息带 parent_tool_use_id，不会以 result 结束。 */
function isMainAgentOutput(message: Json): boolean {
  if (message.parent_tool_use_id) return false
  return message.type === 'assistant'
    || (message.type === 'stream_event' && asRecord(message.event)?.type === 'message_start')
}

/** SDK 在回复上标注它处理的用户消息 UUID。 */
function consumedIds(record: Json): string[] {
  const ids: unknown[] = Array.isArray(record.user_message_uuids) ? record.user_message_uuids : [record.user_message_uuid]
  return ids.filter((id): id is string => typeof id === 'string')
}

function clientMessageId(value: unknown): string | null {
  const id = scalarText(value)
  return /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) ? id : null
}

function parsePermissionMode(value: unknown): PermissionMode {
  if (value === undefined || value === 'default') return 'default'
  if (value === 'auto' || value === 'acceptEdits' || value === 'plan' || value === 'bypassPermissions') return value
  throw new AgentRpcError(-32602, '不支持的 Claude 访问模式')
}

function threadStartResult(meta: SessionMeta, settings: ClaudeSettings, thread: Json): Json {
  const config = threadModelConfig(settings)
  return {
    thread,
    model: config.model ?? DEFAULT_MODEL,
    modelProvider: 'anthropic',
    serviceTier: settings.fastMode ? FAST_TIER : null,
    disabledPluginIds: [],
    cwd: meta.cwd,
    instructionSources: [],
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: { type: 'dangerFullAccess' },
    reasoningEffort: config.reasoningEffort,
  }
}

function envStrings(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

/** 启动 Claude CLI 的环境：继承用户环境，按目标切换配置目录，去掉父会话标识并标明 QingCode。 */
function claudeProcessEnv(directory: string | undefined): Record<string, string> {
  const env = agentConfigEnv(envStrings(), 'CLAUDE_CONFIG_DIR', directory)
  for (const key of PARENT_SESSION_ENV) delete env[key]
  env.CLAUDE_CODE_ENTRYPOINT = CLAUDE_ENTRYPOINT
  return env
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
