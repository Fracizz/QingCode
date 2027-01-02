/**
 * pi 桥：对客户端说 codex app-server v2 JSON-RPC，实际经 pi 官方 RPC 模式驱动用户已装的 pi。
 * 每个会话一个 pi 进程；多客户端广播、seq 缓冲、未决请求仍由 JsonRpcAgentHost 统一处理。
 * pi 没有审批机制：这里绝不生成审批请求。扩展 UI 对话框作为提问交给用户，不代答。
 */
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { AGENT_CAPABILITIES, classifyJsonRpc, isOpenCodeGoProvider, COMPACT_INSTRUCTIONS_LIMIT, PI_SESSION_NOTICE_METHOD, PROJECT_TOOL_GUIDE_START, PROMPT_SUGGESTION_METHOD, withoutAgentToolGuide, USAGE_MIN_INTERVAL_MS, type AgentCapabilities, type JsonRpcId } from '@qn/protocol'
import {
  AgentHostError,
  JsonRpcAgentHost,
  type AgentHost,
  type AgentHostHub,
  type AgentOpenOptions,
  type AgentOpenResult,
} from '../agentHost'
import { savedReplyPreview } from '../historyPreview'
import {
  asRecord,
  buildTurn,
  finite,
  compactionItem,
  itemCompleted,
  isRecord,
  nowSeconds,
  scalarText,
  userMessageContentItem,
  type Json,
  type V2Item,
  type V2Notification,
} from '../agentV2'
import { HistoryPageCache } from '../historyPages'
import { HistoryMessageCache } from '../historyMessages'
import type { ProjectExtraDirs } from '../projectDirs'
import { piExtraDirsLaunchArgs } from './extraDirs'
import { logId, redact } from '../log'
import { assertTemporarySessionCanClose, setThreadArchived } from '../adapterSessions'
import { ArchiveStore } from '../archiveStore'
import { scopeKey } from '../translation/history'
import { SteerHistoryStore } from '../steerHistory'
import { nativeAgentCwd } from '../workspace/paths'
import { AgentRpcError, SCHEDULE_THREAD_BUSY, SCHEDULE_THREAD_BUSY_MESSAGE } from '../agentRpcError'
import { parsePiDialog, piDialogQuestions, piDialogResponse, piErrorText, piNoticeText, PiExtensionUiState, type PiDialog } from './extensionUi'
import {
  emptyMapState,
  finishTurnNotifications,
  mapPiEvent,
  piCompactionItem,
  piCustomMessage,
  piContextTokenUsage,
  piSessionTokenUsage,
  type MapResult,
  type MapState,
} from './items'
import { createOpenCodeGoReader } from './openCodeGo'
import { resolvePiExecutable, type PiExecutable } from './resolve'
import { readVersionAsync } from '../versionProbe'
import { PiRpcProcess, type PiRpcOptions, type RpcRecord } from './rpc'
import { isPiLevel, parsePiModelKey } from './models'
import { PiModelCatalog } from './modelCatalog'
import { listPiSessions, sameCwd, type PiSessionInfo } from './sessions'
import { piCommands, piSkills } from './skills'
import { resolvePiPrompt } from './turnInput'
import { generatePiTitle, titleArgs, titleTopic } from './autoTitle'
import { userEcho } from './userText'
import { PI_REVERT_COMMAND, piRevertArgs } from './historyRevert'
import {
  activeHistoryTurnIndex, historyTurnHasUserItem, messagesToThread, openingUserItemId, parsePiSteer, piThread, readPiMessages, readPiThread,
  type PiHistorySession, type PiSessionMeta, type UserMessageIdentity,
} from './history'

export interface PiHostOptions {
  resolve?: (piPath?: string) => PiExecutable
  createRpc?: (options: PiRpcOptions) => PiRpcProcess
  listSessions?: (cwd?: string | string[], threadId?: string) => Promise<PiSessionInfo[]>
  idleTimeoutMs?: number
  stateDir?: string
  /** 目标机保存的项目附加目录，启动会话进程时加载其中的技能。 */
  extraDirs?: ProjectExtraDirs
}

interface PiSession extends PiHistorySession {
  extensionState?: PiExtensionUiState
  mcpRead?: Promise<Json>
  mcpStatusMessages?: string[]
  rpc: PiRpcProcess | null
  starting: Promise<PiRpcProcess> | null
  preparingTurn: boolean
  compacting: boolean
  /** pi 的运行从 agent_start 到 agent_settled，期间可能没有对应的客户端请求。 */
  runActive: boolean
  /** 正在停止的轮次，不再接受它的引导。 */
  stopping?: { turnId: string; task: Promise<Json>; forcing?: true; onSettled?: () => void }
  awaitingPrompt?: { turnId: string; task: Promise<RpcRecord>; interrupted?: true }
  /** pi 会等首条对话消息才创建文件。 */
  unsaved?: true
  autoTitle?: { turnId?: string; topic?: string; model?: { provider: string; modelId: string } }
  pendingUserItem?: UserMessageIdentity
  pendingSteers: Map<string, { item: V2Item; turnId: string }>
  initialNotices?: Json[]
  reportedRetryTurnId?: string
  refreshModelsAfterRun?: true
  /** 用户刷新了模型配置但当时进程正忙：空闲后下次使用前换新进程，让 pi 重读配置。 */
  restartForConfig?: true
  statsReadAt?: number
  statsReading?: boolean
  statsTimer?: ReturnType<typeof setTimeout>
  pendingStats?: { turnId: string; total: MapState['totalUsage'] }
  steering?: Promise<void>
  idleTimer: ReturnType<typeof setTimeout> | null
}

interface OpenDialog {
  session: PiSession
  rpc: PiRpcProcess
  dialog: PiDialog
  /** 发起时所属的轮次；轮次结束时一并撤掉。 */
  turnId: string | null
  timer: ReturnType<typeof setTimeout> | null
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000
// 停止流程里的各步等待上限：任何一步卡住都不能拖住 abort。
const STEER_SETTLE_MS = 1_000
const CLEAR_QUEUE_TIMEOUT_MS = 5_000
const ABORT_TIMEOUT_MS = 5_000
const LEGACY_ABORT_MS = 1_500
const STOP_SHUTDOWN_GRACE_MS = 1_000
const PENDING_PREFIX = 'qn-pi-pending-'

export function createPiHost(
  hub: AgentHostHub,
  options: PiHostOptions = {},
): AgentHost {
  return new PiHost(hub, options)
}

export class PiHost extends JsonRpcAgentHost {
  private readOpenCodeGo = createOpenCodeGoReader()
  private opened = false
  private pi: PiExecutable | null = null
  private configuredPath: string | undefined
  private readonly sessions = new Map<string, PiSession>()
  private readonly rpcProcesses = new Set<PiRpcProcess>()
  private readonly metas = new Map<string, PiSessionMeta>()
  private readonly historyPages = new HistoryPageCache()
  private readonly historyMessages = new HistoryMessageCache()
  private readonly idleTimeoutMs: number
  private readonly steerHistory: SteerHistoryStore<UserMessageIdentity>
  private readonly archives: ArchiveStore
  private revertArgs?: string[]
  private counter = 0
  private readonly dialogs = new Map<JsonRpcId, OpenDialog>()
  private readonly models: PiModelCatalog
  // 按 cwd 缓存最近一次取到的技能，进程空闲关闭后仍可选择
  private readonly cachedSkills = new Map<string, Json[]>()
  private readonly pendingCommandLists = new WeakMap<PiRpcProcess, Promise<RpcRecord>>()

  constructor(
    hub: AgentHostHub,
    private readonly options: PiHostOptions = {},
  ) {
    super(hub, 'pi-rpc', 'pi')
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.steerHistory = this.sharedStore('steerHistory', () => new SteerHistoryStore(options.stateDir, 'pi', parsePiSteer, (msg) => this.hub.log(msg)))
    this.archives = this.sharedStore('archives', () => new ArchiveStore(options.stateDir, 'pi', (msg) => this.hub.log(msg)))
    this.models = new PiModelCatalog(options.stateDir, (message) => this.hub.log(message), () => {
      if (this.opened) this.notify({ method: 'qingcode/models/updated', params: {} })
    }, options.createRpc)
  }

  get hasPrivateSessions() {
    return [...this.sessions.values()].some(s => s.meta.ephemeral)
  }

  get hasUnsavedSessions() {
    return [...this.sessions.values()].some(s => s.unsaved || s.starting || s.compacting || s.stopping)
  }

  releaseThread(id: string) {
    if (!this.canReleaseThread(id)) return false
    const session = this.sessions.get(id)
    if (!session) return true
    if (session.meta.ephemeral || session.unsaved || session.runActive || session.turnId || session.starting ||
      session.preparingTurn || session.compacting || session.stopping || id.startsWith(PENDING_PREFIX)) return false
    if (session.idleTimer) clearTimeout(session.idleTimer)
    this.closeRpc(session)
    this.sessions.delete(id)
    return true
  }

  busyInWorkspace(matches: (cwd?: string) => boolean): boolean {
    for (const session of this.sessions.values()) {
      if ((session.turnId || session.preparingTurn || session.runActive) && matches(session.meta.cwd)) return true
    }
    return false
  }

  get hasPendingTurns(): boolean {
    for (const session of this.sessions.values()) {
      if (session.preparingTurn) return true
    }
    return false
  }

  /** codex.open {agent:'pi'} 的结果：能力字段让前端如实标注无审批、按提供方读取额度。 */
  override async open(
    options: AgentOpenOptions = {},
  ): Promise<AgentOpenResult & { capabilities: AgentCapabilities }> {
    const result = await super.open(options)
    return { ...result, initialize: null, capabilities: { ...AGENT_CAPABILITIES.pi } }
  }

  protected async openAgent(options: AgentOpenOptions): Promise<{ initialize: unknown; agentVersion?: string }> {
    const explicit = typeof options.piPath === 'string' ? options.piPath.trim() || undefined : undefined
    if (this.opened) {
      if (options.requireSameConfiguration && this.configuredPath !== explicit) {
        throw new AgentHostError('config_dir_busy', 'pi 当前进程使用了不同的定时任务配置')
      }
      return { initialize: null, agentVersion: this.pi?.version }
    }
    // 默认路径下版本号异步读取，不用 spawnSync 阻塞 daemon（Windows 上 .ps1 经 powershell 尤其慢）。
    const resolved = this.options.resolve
      ? this.options.resolve(explicit)
      : resolvePiExecutable(explicit, { versionOf: () => 'unknown' })
    if (!this.options.resolve && resolved.version === 'unknown') {
      resolved.version = await readVersionAsync(resolved)
    }
    this.pi = resolved
    this.configuredPath = explicit
    this.opened = true
    this.hub.log(`pi 桥已就绪 ${resolved.version}`) // i18n-ignore: 仅进日志
    // initialize 由 daemon 负责，pi 桥没有 app-server 握手结果可缓存。
    return { initialize: null, agentVersion: resolved.version }
  }

  // 每个会话各自一个 rpc 子进程，system.processes 需要全部根 pid。
  override processRoots(): { pids: number[]; unattributed: number } {
    const pids: number[] = []
    for (const session of this.sessions.values()) {
      if (typeof session.rpc?.pid === 'number') pids.push(session.rpc.pid)
    }
    return { pids, unattributed: 0 }
  }

  protected agentStatus(): { running: boolean; pid?: number } {
    let pid: number | undefined
    for (const session of this.sessions.values()) {
      if (typeof session.rpc?.pid === 'number') {
        pid = session.rpc.pid
        break
      }
    }
    return { running: this.opened, ...(pid !== undefined ? { pid } : {}) }
  }

  protected sendToAgent(msg: RpcRecord): void {
    void this.dispatch(msg).catch((err: unknown) => {
      this.hub.log(`pi 消息处理失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    })
  }

  protected detachAgent(_clientId: number): void {}

  protected closeAgent(): void {
    this.opened = false
    this.readOpenCodeGo = createOpenCodeGoReader()
    this.models.close()
    this.historyPages.clear()
    this.historyMessages.clear()
    for (const session of this.sessions.values()) {
      if (session.idleTimer) clearTimeout(session.idleTimer)
      this.closeRpc(session)
    }
    for (const rpc of this.rpcProcesses) rpc.close()
    this.sessions.clear()
  }

  protected override async stopAgentForRestart(): Promise<number[]> {
    this.opened = false
    const pids = [...this.rpcProcesses].flatMap(({ pid }) => pid === undefined ? [] : [pid])
    await Promise.all([this.models.stopForRestart(), ...[...this.rpcProcesses].map((rpc) => rpc.forceClose())])
    this.closeAgent()
    return pids
  }

  private async dispatch(msg: RpcRecord): Promise<void> {
    const kind = classifyJsonRpc(msg)
    // 客户端的响应只对应扩展对话框（pi 没有审批请求）。
    if (kind === 'response') {
      this.closeDialog(msg.id as JsonRpcId, msg)
      return
    }
    if (kind !== 'request') return
    const id = msg.id as JsonRpcId
    const method = scalarText(msg.method)
    const params = asRecord(msg.params) ?? {}
    try {
      const result = await this.handleRequest(method, params)
      this.emit({ id, result })
    } catch (err) {
      const { code, message } = rpcErrorOf(err)
      this.hub.log(`pi ${method} 失败: ${redact(message)}`) // i18n-ignore: 仅进日志
      this.emit({ id, error: { code, message } })
    }
  }

  private async handleRequest(method: string, params: Json): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return { userAgent: `pi-rpc/${this.pi?.version ?? 'unknown'}` }
      case 'thread/unsubscribe': {
        const threadId = scalarText(params.threadId)
        const session = this.sessions.get(threadId)
        if (!session) return { status: 'notLoaded' }
        assertTemporarySessionCanClose(session)
        this.closeRpc(session)
        this.forgetTemporary(threadId)
        return { status: 'unsubscribed' }
      }
      case 'thread/list':
        return this.threadList(params)
      case 'thread/archive':
      case 'thread/unarchive': {
        const note = setThreadArchived(this.archives, params.threadId, method === 'thread/archive')
        if (note) this.notify(note)
        return {}
      }
      case 'thread/start':
        return this.threadStart(params)
      case 'thread/fork':
        return this.threadFork(params)
      case 'thread/revert':
        return this.threadRevert(params)
      case 'qingcode/history/preview': {
        const id = scalarText(params.threadId)
        const meta = this.metas.get(id)
        if (!meta || meta.ephemeral || this.sessions.get(id)?.turnId) return { data: [] }
        return savedReplyPreview('pi', id, meta.sessionFile)
      }
      case 'thread/resume':
      case 'thread/read':
      case 'thread/turns/list':
      case 'thread/items/list':
        return this.threadRead(method, params)
      case 'thread/name/set':
        return this.threadRename(params)
      case 'skills/list':
        return this.skillList(params)
      case 'qingcode/commands/list':
        return this.commandList(params)
      case 'qingcode/mcp/status':
        return this.mcpStatus(params)
      case 'thread/compact/start':
        return this.compactThread(params)
      case 'turn/start':
        return this.turnStart(params)
      case 'turn/steer':
        return this.turnSteer(params)
      case 'turn/interrupt':
        return this.turnInterrupt(params)
      case 'qingcode/pi/quota/read':
        if (!this.pi || !isOpenCodeGoProvider(params.provider)) throw new AgentRpcError(-32602, 'Agent RPC 参数无效')
        return this.readOpenCodeGo(this.pi, params.provider)
      case 'model/list':
        // 只列出用户已在 pi 里配置好的模型（官方 get_available_models），不新增提供方、不碰凭据。
        return this.modelList(params)
      default:
        throw new AgentRpcError(-32601, `不支持的 v2 方法: ${method}`)
    }
  }

  private async threadList(params: Json): Promise<Json> {
    const cwd = Array.isArray(params.cwd)
      ? params.cwd.filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
        .map((dir) => nativeAgentCwd(dir))
      : typeof params.cwd === 'string' && params.cwd ? nativeAgentCwd(params.cwd) : undefined
    const limit = typeof params.limit === 'number' && Number.isSafeInteger(params.limit) && params.limit > 0
      ? params.limit : undefined
    const infos = await this.safeListSessions(cwd)
    const metas = new Map<string, PiSessionMeta>()
    // 与 Codex 的 thread/list 一致：archived=true 只列归档，否则排除归档。
    const archived = params.archived === true
    for (const info of infos) {
      if (metas.has(info.meta.id)) continue
      const meta = { ...info.meta, sessionFile: info.sessionFile }
      this.metas.set(meta.id, meta)
      if (this.archives.has(meta.id) !== archived) continue
      metas.set(meta.id, meta)
    }
    return {
      data: [...metas.values()].slice(0, limit).map((meta) => {
        const thread = piThread(meta)
        return this.sessions.get(meta.id)?.turnId ? { ...thread, status: { type: 'active', activeFlags: [] } } : thread
      }),
      nextCursor: null,
      backwardsCursor: null,
    }
  }

  private async threadStart(params: Json): Promise<Json> {
    const cwd = typeof params.cwd === 'string' && params.cwd ? nativeAgentCwd(params.cwd) : process.cwd()
    const ephemeral = params.ephemeral === true
    const pendingId = `${PENDING_PREFIX}${++this.counter}`
    const session = this.sessionFor(pendingId, { id: pendingId, cwd, preview: '', ephemeral })
    let data: Json
    try {
      const rpc = await this.ensureRpc(session)
      const created = await rpc.command('new_session')
      if (created.success !== true || asRecord(created.data)?.cancelled === true) {
        throw new AgentRpcError(-32603, 'pi 未创建对话')
      }
      const state = await rpc.command('get_state')
      data = asRecord(state.data) ?? {}
      if (state.success !== true || !scalarText(data.sessionId)) throw new AgentRpcError(-32603, 'pi 未返回对话 ID')
    } catch (err) {
      this.closeRpc(session)
      this.sessions.delete(pendingId)
      throw err
    }
    const id = scalarText(data.sessionId)
    const sessionFile =
      typeof data.sessionFile === 'string' && data.sessionFile ? data.sessionFile : undefined
    if (!ephemeral && !data.sessionName) session.autoTitle = {}
    if (sessionFile && !ephemeral) session.unsaved = true
    if (id !== pendingId) this.sessions.delete(pendingId)
    session.meta = {
      ...session.meta,
      id,
      ...(sessionFile ? { sessionFile } : {}),
      createdAt: nowSeconds(),
      updatedAt: nowSeconds(),
    }
    this.sessions.set(id, session)
    this.metas.set(id, session.meta)
    for (const notice of session.initialNotices ?? []) this.emitNotice(session, notice)
    delete session.initialNotices
    if (session.extensionUi) this.emitExtensionUi(session)
    this.touch(session)
    if (!ephemeral && session.rpc) void this.models.read(session.rpc, this.pi?.path, true)
    return threadStartResult(session.meta)
  }

  private async threadRead(method: string, params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
    const meta = await this.metaFor(threadId, typeof params.cwd === 'string' ? nativeAgentCwd(params.cwd) : undefined)
    const session = this.sessionFor(threadId, meta)
    return readPiThread(method, params, threadId, meta, session, {
      ensureRpc: () => this.ensureRpc(session),
      pages: this.historyPages,
      messages: this.historyMessages,
      reportContextUsage: (turnId) => this.reportContextUsage(session, turnId, null),
      lost: () => this.hub.lostTurn?.(threadId) !== undefined,
      touch: () => this.touch(session),
    })
  }

  private async threadFork(params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
    if (params.ephemeral === true) throw new AgentRpcError(-32601, 'pi 不支持临时分支')
    const meta = await this.metaFor(threadId)
    const source = this.sessionFor(threadId, meta)
    const turnId = scalarText(params.lastTurnId)
    if (meta.ephemeral || !meta.sessionFile || (turnId && source.turnId === turnId)) {
      throw new AgentRpcError(-32602, '请选择已保存且已结束的 pi 对话轮次')
    }

    // pi 的 fork 会切换调用方的会话。用独立进程载入源会话，正在查看或运行源会话的客户端可继续使用原进程。
    const fork = this.makeSession(meta)
    try {
      const rpc = await this.ensureRpc(fork)
      const entryId = turnId ? await this.piForkEntry(rpc, source, turnId) : undefined
      const response = entryId ? await rpc.command('fork', { entryId }) : await rpc.command('clone')
      if (response.success !== true || asRecord(response.data)?.cancelled === true) {
        throw new AgentRpcError(-32603, 'pi 未创建对话分支')
      }
      const status = await rpc.command('get_state')
      const state = asRecord(status.data)
      const id = scalarText(state?.sessionId)
      const sessionFile = scalarText(state?.sessionFile)
      if (status.success !== true || !id || id === threadId || !sessionFile) {
        throw new AgentRpcError(-32603, 'pi 未返回新的对话')
      }
      const branch = { ...meta, id, sessionFile, forkedFromId: threadId, createdAt: nowSeconds(), updatedAt: nowSeconds() }
      this.metas.set(id, branch)
      const branchSession = this.sessionFor(id, branch)
      branchSession.userItemIds = new Map(source.userItemIds)
      if ([...branchSession.userItemIds.values()].some((identity) => identity?.steering || identity?.inserted || identity?.translated)) this.persistSteers(branchSession)
      const messages = params.excludeTurns === true ? [] : await readPiMessages(rpc)
      const thread = messagesToThread(branch, messages, branchSession.userItemIds).thread
      this.notify({ method: 'thread/started', params: { thread } })
      return { ...threadStartResult(branch), thread }
    } finally {
      this.closeRpc(fork)
    }
  }

  private async piForkEntry(rpc: PiRpcProcess, source: PiSession, turnId: string): Promise<string | undefined> {
    const messages = await readPiMessages(rpc)
    const turns = messagesToThread(source.meta, messages, source.userItemIds).turns
    const index = turns.findIndex((turn) => turn.id === turnId || historyTurnHasUserItem(turn, `${turnId}-user`))
    if (index < 0) throw new AgentRpcError(-32602, '在 pi 历史中找不到所选轮次')
    const activeIndex = activeHistoryTurnIndex(source, turns)
    if (activeIndex >= 0 && index >= activeIndex) {
      throw new AgentRpcError(-32602, '请选择已保存且已结束的 pi 对话轮次')
    }
    const prefix = `turn-${source.meta.id}-`
    // fork 排除传入的用户消息，按历史轮次找下一轮开头，跳过当前轮内的引导消息。
    const next = turns[index + 1]
    if (!next) return undefined
    const user = asRecord(messages[Number(scalarText(next.id).slice(prefix.length))])
    return (await this.piUserEntry(rpc, user)).id
  }

  private async piUserEntry(rpc: PiRpcProcess, user: Json | null): Promise<{ id: string; leaf: string }> {
    const response = await rpc.command('get_entries')
    const data = asRecord(response.data)
    if (!user || response.success !== true || !Array.isArray(data?.entries)) {
      throw new AgentRpcError(-32603, '读取 pi 对话分支失败')
    }
    const entries = new Map(data.entries.filter(isRecord).map((entry) => [scalarText(entry.id), entry]))
    let selected: string | undefined
    let leaf = scalarText(data.leafId)
    while (leaf) {
      const entry = entries.get(leaf)
      if (!entry) throw new AgentRpcError(-32603, 'pi 对话分支不完整')
      entries.delete(leaf)
      if (entry.type === 'message' && isDeepStrictEqual(entry.message, user)) {
        if (selected) throw new AgentRpcError(-32602, 'pi 历史中的分支位置不唯一')
        selected = leaf
      }
      leaf = scalarText(entry.parentId)
    }
    if (!selected) throw new AgentRpcError(-32602, '在 pi 历史中找不到所选轮次的开头')
    return { id: selected, leaf: scalarText(data.leafId) }
  }

  private async threadRevert(params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    const beforeTurnId = scalarText(params.beforeTurnId)
    if (!threadId || !beforeTurnId) throw new AgentRpcError(-32602, 'threadId 与 beforeTurnId 不能为空')
    const meta = await this.metaFor(threadId)
    const session = this.sessionFor(threadId, meta)
    const busy = () => session.turnId || session.runActive
    if (meta.ephemeral || busy() || session.preparingTurn) {
      throw new AgentRpcError(-32602, '请先结束当前轮次再修改消息')
    }
    session.preparingTurn = true
    try {
      const rpc = await this.ensureRpc(session)
      const commands = await rpc.command('get_commands')
      if (commands.success !== true || !piCommands(asRecord(commands.data)?.commands)
        .some((command) => command.name === PI_REVERT_COMMAND)) {
        throw new AgentRpcError(-32601, '当前 pi 进程未加载对话回退扩展')
      }
      const messages = await readPiMessages(rpc)
      const turns = messagesToThread(meta, messages, session.userItemIds).turns
      const turn = turns.find((entry) => entry.id === beforeTurnId || historyTurnHasUserItem(entry, `${beforeTurnId}-user`))
      if (!turn) throw new AgentRpcError(-32602, '在 pi 历史中找不到所选轮次')
      const index = Number(scalarText(turn.id).slice(`turn-${threadId}-`.length))
      const entry = await this.piUserEntry(rpc, asRecord(messages[index]))
      if (busy() || session.rpc !== rpc) throw new AgentRpcError(-32602, '请先结束当前轮次再修改消息')
      const result = await rpc.command('prompt', { message: `/${PI_REVERT_COMMAND} ${entry.id}` })
      const changed = await rpc.command('get_entries', { since: entry.leaf })
      const data = asRecord(changed.data)
      if (result.success !== true || changed.success !== true || !Array.isArray(data?.entries) ||
        !data.entries.some((value) => {
          const marker = asRecord(value)
          return marker?.type === 'custom' && marker.customType === PI_REVERT_COMMAND &&
            asRecord(marker.data)?.entryId === entry.id
        })) {
        throw new AgentRpcError(-32603, 'pi 未确认所选轮次已回退')
      }
      this.historyPages.clear(threadId)
      this.historyMessages.clear(threadId)
      session.state = emptyMapState()
      delete session.promptSuggestion
      const beforeItemId = Array.isArray(turn.items) ? asRecord(turn.items[0])?.id : undefined
      this.notify({ method: 'thread/reverted', params: { threadId, beforeTurnId, beforeItemId } })
      return { thread: piThread(meta), turnsBackwardsCursor: null, itemsBackwardsCursor: null }
    } finally {
      session.preparingTurn = false
      this.touch(session)
    }
  }

  private piTurnInput(threadId: string, input: unknown): unknown {
    if (!AGENT_CAPABILITIES.pi.ephemeralNoTools || !this.metas.get(threadId)?.ephemeral || !Array.isArray(input)) return input
    // 临时 pi 对话通过官方 --no-tools 运行，工具说明只提供给能执行的会话。
    return input.filter((item) => !scalarText(asRecord(item)?.text).startsWith(PROJECT_TOOL_GUIDE_START + '\n'))
      .map((item) => typeof asRecord(item)?.text === 'string' ? { ...item, text: withoutAgentToolGuide(item.text) } : item)
  }

  private async turnStart(params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
    const { prompt, echo } = await resolvePiPrompt(this.piTurnInput(threadId, params.input))
    if (/^\/mcp\s+log(?:in|out)(?:\s|$)/.test(prompt.message.trim())) {
      throw new AgentRpcError(-32602, '请在目标机的 pi 终端管理 MCP 登录')
    }
    const meta = await this.metaFor(threadId, typeof params.cwd === 'string' ? nativeAgentCwd(params.cwd) : undefined)
    const session = this.sessionFor(threadId, meta)
    const busyError = () => params.qingcodeScheduledContinuation === true
      ? new AgentRpcError(SCHEDULE_THREAD_BUSY, SCHEDULE_THREAD_BUSY_MESSAGE)
      : new AgentRpcError(-32603, '对话已有准备中或运行中的 turn')
    if (session.turnId || session.preparingTurn) throw busyError()

    const turnId = randomUUID()
    const clientId = typeof params.clientUserMessageId === 'string' ? params.clientUserMessageId || null : null
    const userItemId = `${turnId}-user`
    const userItem = userMessageContentItem(userItemId, echo, clientId)
    const turn = buildTurn(turnId, [userItem], 'inProgress')

    let pendingPrompt: PiSession['awaitingPrompt']
    session.preparingTurn = true
    try {
      const rpc = await this.ensureRpc(session)
      await this.applyModel(session, rpc, params)
      const checkpoint = !meta.ephemeral && this.hub.checkpoints
        ? await this.hub.checkpoints.prepare({ agent: 'pi', threadId, cwd: meta.cwd }) : undefined
      // 准备期间 pi 可能已自行开跑（扩展触发或排队续跑），此时发 prompt 会被拒绝。
      if (session.turnId || session.stopping?.forcing) throw busyError()
      session.turnId = turnId
      delete session.promptSuggestion
      const translated = clientId && this.hub.translation?.history.hasTranslation(scopeKey('pi', threadId), clientId)
      const inserted = clientId && this.hub.sendModes?.inserting('pi', threadId, clientId)
      session.pendingUserItem = { id: userItemId, clientId, ...(inserted ? { inserted: true } : {}),
        ...(checkpoint ? { checkpoint: true } : {}), ...(translated ? { translated: true } : {}) }
      session.state = emptyMapState()
      session.state.items[userItemId] = userItem
      session.state.order.push(userItemId)
      this.notify({ method: 'turn/started', params: { threadId, turn } })
      const nativeCommand = prompt.message.trimStart().startsWith('/')
      if (session.autoTitle && !nativeCommand && !session.autoTitle.turnId) {
        session.autoTitle = { turnId, topic: titleTopic(params.input) }
      }
      if (nativeCommand) session.refreshModelsAfterRun = true
      const request = rpc.command('prompt', prompt as unknown as RpcRecord)
      pendingPrompt = session.awaitingPrompt = { turnId, task: request }
      const response = await request.finally(() => { delete session.awaitingPrompt })
      if (response.success !== false) void checkpoint?.bind(userItemId).catch(() => {})
      // 原生命令可以由扩展处理并改变当前模型或默认强度。
      if (nativeCommand) this.models.invalidate(rpc)
      // 回执到达前本轮可能已经结束，这时的 turnId 属于另一次运行，不能动。
      if (session.turnId === turnId) {
        if (response.success === false) {
          const message = scalarText(response.error) || 'pi 拒绝了 prompt'
          this.finishTurn(session, 'failed', message)
          // 因 pi 正在运行而被拒时，另建轮次接住它，保证能看到、能停止。
          if (session.runActive) this.startAutonomousTurn(session)
          // 预览已结束，原生拒绝不能继续返回成功的 turn/start 回包，否则客户端会清除草稿。
          throw new AgentRpcError(-32602, message)
        } else if (scalarText(asRecord(response.data)?.disposition) === 'handled') {
          // handled 表示本次输入没有启动 run，必须自行收尾；扩展命令另行启动的运行则等 agent_settled。
          if (session.runActive) delete session.pendingUserItem
          else this.finishTurn(session, 'completed', null)
        }
      }
    } catch (err) {
      if (pendingPrompt?.interrupted) return { turn }
      if (session.turnId === turnId) this.finishTurn(session, 'failed', describe(err))
      throw err
    } finally {
      session.preparingTurn = false
      this.touch(session)
    }
    return { turn }
  }

  private async nameFirstTurn(session: PiSession, turnId: string): Promise<void> {
    const job = session.autoTitle
    const rpc = session.rpc
    const pi = this.pi
    if (!job || job.turnId !== turnId || !rpc || !pi) return
    const { id, cwd } = session.meta
    const current = () => session.autoTitle === job && this.opened && session.rpc === rpc &&
      this.sessions.get(id) === session && !session.meta.name && !this.metas.get(id)?.name
    try {
      if (!job.topic || !job.model || !current()) return
      const options: PiRpcOptions = { command: pi, cwd, extraArgs: titleArgs, log: () => {} }
      const worker = this.options.createRpc?.(options) ?? new PiRpcProcess(options)
      this.rpcProcesses.add(worker)
      worker.onExit(() => this.rpcProcesses.delete(worker))
      const name = await generatePiTitle(worker, job.topic, job.model)
      if (!name || !current()) return
      // 扩展也可能直接给原生会话改名，写入前再核对身份和名称。
      const state = await rpc.command('get_state')
      const data = asRecord(state.data)
      if (state.success !== true || data?.sessionId !== id || data.sessionName || !current()) return
      await this.saveName(session, rpc, name)
    } catch {
      // 标题失败保留首条消息预览，不改变已完成轮次的状态。
    } finally {
      if (session.autoTitle === job) delete session.autoTitle
    }
  }

  private async threadRename(params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    const name = scalarText(params.name).trim()
    if (!threadId || !name) throw new AgentRpcError(-32602, 'threadId 与对话名称不能为空')
    const meta = await this.metaFor(threadId)
    if (meta.ephemeral) throw new AgentRpcError(-32602, '临时对话不能重命名')
    const session = this.sessionFor(threadId, meta)
    // 手动改名一经发起就取消自动写入，包括等待 RPC 回执的窗口。
    delete session.autoTitle
    const rpc = await this.ensureRpc(session)
    return this.saveName(session, rpc, name)
  }

  private async saveName(session: PiSession, rpc: PiRpcProcess, name: string): Promise<Json> {
    const threadId = session.meta.id
    const response = await rpc.command('set_session_name', { name })
    if (response.success !== true) throw new AgentRpcError(-32603, 'pi 未能重命名对话')
    const meta = this.metas.get(threadId)
    if (meta) meta.name = name
    session.meta.name = name
    this.touch(session)
    this.notify({ method: 'thread/name/updated', params: { threadId, threadName: name } })
    return {}
  }

  /** 技能与斜杠命令并发读取同一个运行中的 pi 进程时，复用一次官方查询。 */
  private readCommands(rpc: PiRpcProcess): Promise<RpcRecord> {
    const pending = this.pendingCommandLists.get(rpc)
    if (pending) return pending
    const result = rpc.command('get_commands').finally(() => { this.pendingCommandLists.delete(rpc) })
    this.pendingCommandLists.set(rpc, result)
    return result
  }

  private async skillList(params: Json): Promise<Json> {
    const cwds = Array.isArray(params.cwds)
      ? params.cwds.filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
      : []
    const data = await Promise.all(cwds.map(async (requested) => {
      const cwd = nativeAgentCwd(requested)
      // 与模型列表一样只借用运行中的会话进程（R9），没有时返回缓存。
      const rpc = [...this.sessions.values()].find((session) =>
        !session.meta.ephemeral && session.rpc?.running && sameCwd(session.meta.cwd, cwd))?.rpc
      if (rpc) {
        try {
          const response = await this.readCommands(rpc)
          if (response.success === true) this.cachedSkills.set(cwd, piSkills(asRecord(response.data)?.commands))
        } catch (err) {
          this.hub.log(`pi 技能列表读取失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
        }
      }
      // 新项目还没有 pi 进程时，先给出其他项目里读到的用户级技能，项目技能等会话启动后补上。
      const skills = this.cachedSkills.get(cwd) ?? [...new Map([...this.cachedSkills.values()].flat()
        .filter((skill) => skill.scope === 'user').map((skill) => [skill.name, skill])).values()]
      return { cwd: requested, skills, errors: [] }
    }))
    return { data }
  }

  /** 原生斜杠命令只读该会话运行中的进程（R9），没有时返回空列表。 */
  private async commandList(params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
    const rpc = this.sessions.get(threadId)?.rpc
    if (!rpc?.running) return { commands: [] }
    const response = await this.readCommands(rpc)
    return { commands: response.success === true ? piCommands(asRecord(response.data)?.commands)
      .filter((command) => command.name !== PI_REVERT_COMMAND) : [] }
  }

  private async mcpStatus(params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
    const session = this.sessions.get(threadId)
    if (!session?.rpc?.running || session.meta.ephemeral) return { available: false, reason: 'no-session' }
    if (session.mcpRead) return session.mcpRead
    if (session.turnId || session.preparingTurn || session.runActive || session.starting) return { available: false, reason: 'busy' }
    const rpc = session.rpc
    session.preparingTurn = true
    session.mcpRead = this.readMcpStatus(session, rpc).finally(() => {
      for (const text of session.mcpStatusMessages ?? []) this.emitNotice(session, { text, tone: 'info' })
      delete session.mcpRead
      delete session.mcpStatusMessages
      session.preparingTurn = false
      this.touch(session)
    })
    return session.mcpRead
  }

  private async readMcpStatus(session: PiSession, rpc: PiRpcProcess): Promise<Json> {
    const response = await this.readCommands(rpc)
    const commands = asRecord(response.data)?.commands
    // 仅在 pi 已把 /mcp 登记为扩展命令时调用，避免旧版把它作为普通提示词发给模型。
    const supported = response.success === true && Array.isArray(commands) && commands.some((entry) => {
      const command = asRecord(entry)
      return command?.name === 'mcp' && command.source === 'extension'
    })
    if (!supported) return { available: false, reason: 'unsupported' }
    if (session.rpc !== rpc || session.turnId || session.runActive) return { available: false, reason: 'busy' }
    const messages: string[] = []
    session.mcpStatusMessages = messages
    const result = await rpc.command('prompt', { message: '/mcp' })
    if (result.success !== true || asRecord(result.data)?.disposition !== 'handled' || !messages.length) {
      return { available: false, reason: 'unsupported' }
    }
    // 原生命令在返回前发出最终状态，其余通知照常进时间线。
    return { available: true, statusText: messages.pop() }
  }

  private reportContextUsage(session: PiSession, turnId: string, total: MapState['totalUsage']): void {
    if (!session.rpc?.running) return
    session.pendingStats = { turnId, total }
    this.flushContextUsage(session)
  }

  /** 每个会话只补读一次最新统计，期间仍由事件流报告本轮用量。 */
  private flushContextUsage(session: PiSession): void {
    const rpc = session.rpc
    const pending = session.pendingStats
    if (!rpc?.running || !pending || session.statsReading || session.statsTimer || session.turnId || session.runActive) return
    const now = Date.now()
    const delay = (session.statsReadAt ?? -Infinity) + USAGE_MIN_INTERVAL_MS - now
    if (delay > 0) {
      session.statsTimer = setTimeout(() => {
        delete session.statsTimer
        this.flushContextUsage(session)
      }, delay)
      session.statsTimer.unref()
      return
    }
    delete session.pendingStats
    session.statsReadAt = now
    session.statsReading = true
    void rpc.command('get_session_stats').then((response) => {
      if (response.success !== true || session.rpc !== rpc || session.pendingStats) return
      const stats = asRecord(response.data)
      const current = piContextTokenUsage(stats?.contextUsage, pending.total)
      const sessionUsage = piSessionTokenUsage(stats)
      if (!current && !sessionUsage) return
      const tokenUsage = { ...current, ...(sessionUsage ? { sessionUsage } : {}) }
      this.notify({ method: 'thread/tokenUsage/updated', params: {
        threadId: session.meta.id, turnId: pending.turnId, tokenUsage,
      } })
    }).catch((err: unknown) => {
      this.hub.log(`pi 上下文用量读取失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    }).finally(() => {
      session.statsReading = false
      this.flushContextUsage(session)
    })
  }

  private clearPendingStats(session: PiSession): void {
    clearTimeout(session.statsTimer)
    delete session.statsTimer
    delete session.pendingStats
  }

  private modelList(params: Json = {}): Promise<Json> {
    if (params.refresh === true) return this.refreshModels()
    for (const session of this.sessions.values()) {
      if (!session.meta.ephemeral && !session.starting && !session.meta.id.startsWith(PENDING_PREFIX) && session.rpc?.running) {
        return this.models.list(this.pi, session.rpc)
      }
    }
    return this.models.list(this.pi)
  }

  /**
   * 用户在目标机改了 pi 的模型配置（如 models.json 的 input）后手动刷新。
   * pi RPC 没有重读配置的命令，进程启动时才加载模型表，所以空闲进程直接换新，忙碌的等空闲后再换。
   */
  private async refreshModels(): Promise<Json> {
    let reopen: PiSession | null = null
    for (const session of this.sessions.values()) {
      if (session.meta.ephemeral || session.meta.id.startsWith(PENDING_PREFIX)) continue
      if (!session.rpc?.running && !session.starting) continue
      if (session.turnId || session.preparingTurn || session.runActive || session.starting || session.compacting) {
        session.restartForConfig = true
        continue
      }
      this.closeRpc(session)
      reopen ??= session
    }
    if (reopen && this.sessions.get(reopen.meta.id) === reopen) {
      try {
        // 新进程会带扩展提供的模型，结果比离线探测完整；启动后 ensureRpc 已触发带通知的读取。
        const rpc = await this.ensureRpc(reopen)
        this.touch(reopen)
        return await this.models.list(this.pi, rpc)
      } catch (err) {
        this.hub.log(`pi 刷新模型时重启会话失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
      }
    }
    return this.models.refresh(this.pi)
  }

  private async compactThread(params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    if (!threadId) throw new AgentRpcError(-32602, 'threadId 不能为空')
    if (params.instructions !== undefined && (typeof params.instructions !== 'string' || params.instructions.length > COMPACT_INSTRUCTIONS_LIMIT)) {
      throw new AgentRpcError(-32602, '压缩说明无效')
    }
    const customInstructions = scalarText(params.instructions).trim()
    const session = this.sessionFor(threadId, await this.metaFor(threadId))
    if (session.turnId || session.preparingTurn) throw new AgentRpcError(-32602, '请先等待当前一轮结束')
    session.preparingTurn = true
    try {
      const rpc = await this.ensureRpc(session)
      if (session.turnId) throw new AgentRpcError(-32602, '请先等待当前一轮结束')
      const turnId = randomUUID()
      const item = { type: 'contextCompaction', id: `${turnId}-compact`, status: 'inProgress' }
      session.turnId = turnId
      delete session.promptSuggestion
      session.compacting = true
      session.state = emptyMapState()
      session.state.items[item.id] = item
      session.state.order.push(item.id)
      this.notify({ method: 'turn/started', params: { threadId, turn: buildTurn(turnId, [], 'inProgress') } })
      this.notify({ method: 'item/started', params: { threadId, turnId, item } })
      // 和 Codex 一样立即回执，压缩请求可在后台等待模型返回。
      void rpc.command('compact', customInstructions ? { customInstructions } : {}, 5 * 60_000).then((response) => {
        if (session.turnId !== turnId) return
        const error = response.success === true ? null : scalarText(response.error) || 'pi 未完成上下文压缩'
        const result = asRecord(response.data)
        if (!error) session.state.items[item.id] = compactionItem(item.id, 'inProgress', result?.tokensBefore, result?.estimatedTokensAfter)
        this.finishTurn(session, error ? 'failed' : 'completed', error)
        if (!error) this.reportContextUsage(session, turnId, null)
        // 压缩期间开始的运行在压缩轮结束后接上。
        if (session.runActive) this.startAutonomousTurn(session)
      }, (error: unknown) => {
        if (session.turnId === turnId) this.finishTurn(session, 'failed', describe(error))
      })
      return {}
    } finally {
      session.preparingTurn = false
      this.touch(session)
    }
  }

  /** 按 turn/start 的 model/effort 切换；与当前一致时不发命令。切换失败让本轮失败，避免用错模型。 */
  private async applyModel(session: PiSession, rpc: PiRpcProcess, params: Json): Promise<void> {
    const key = scalarText(params.model)
    const target = key ? parsePiModelKey(key) : null
    if (target && key !== session.model) {
      const response = await rpc.command('set_model', target)
      if (response.success === false) {
        this.hub.log(`pi 切换模型失败: ${redact(scalarText(response.error))}`) // i18n-ignore: 仅进日志
        throw new AgentRpcError(-32603, 'pi 切换模型失败，消息未发送')
      }
      session.model = key
      this.models.invalidate(rpc)
      // 换模型后原思考档可能被 pi 调整，下一次显式选择要重新应用。
      delete session.thinkingLevel
    }
    const level = params.effort
    if (isPiLevel(level) && level !== session.thinkingLevel) {
      const response = await rpc.command('set_thinking_level', { level })
      if (response.success === false) {
        this.hub.log(`pi 切换思考强度失败: ${redact(scalarText(response.error))}`) // i18n-ignore: 仅进日志
        throw new AgentRpcError(-32603, 'pi 切换思考强度失败，消息未发送，请检查当前模型支持的档位')
      }
      session.thinkingLevel = level
      this.models.invalidate(rpc)
    }
  }

  private async turnInterrupt(params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    const session = this.sessions.get(threadId)
    const rpc = session?.rpc
    const turnId = session?.turnId
    const expectedTurnId = scalarText(params.turnId)
    if (!session || !rpc || !turnId || (expectedTurnId && expectedTurnId !== turnId)) {
      throw new AgentRpcError(-32602, '没有运行中的 turn')
    }
    if (session.stopping?.turnId === turnId || session.stopping?.forcing) return session.stopping.task
    const task = Promise.resolve().then(() => this.stopPiTurn(session, rpc, turnId))
    const stopping = session.stopping = { turnId, task }
    try {
      return await task
    } finally {
      if (session.stopping === stopping) delete session.stopping
    }
  }

  private async stopPiTurn(session: PiSession, rpc: PiRpcProcess, turnId: string): Promise<Json> {
    const stopping = session.stopping
    const isCurrent = () => session.turnId === turnId && session.rpc === rpc
    if (!stopping || !isCurrent()) return {}
    // 停止本轮等于放弃回答，否则 pi 会一直停在对话框上。
    this.dismissDialogs((open) => open.session === session, true)
    const [steeringReady] = await Promise.all([
      settledWithin(session.steering, STEER_SETTLE_MS),
      settledWithin(session.awaitingPrompt?.task, STEER_SETTLE_MS),
    ])
    if (!isCurrent()) return {}
    // 官方要求先 clear_queue 再 abort，否则 abort 后会继续执行队列里的消息。
    const cleared = await this.clearQueue(rpc)
    if (!isCurrent()) return {}
    // 延迟的 prompt 或 steer 仍可能在 abort 后生效，旧版 pi 也可能清不掉引导。
    const unsafeToReuse = !steeringReady || !!session.awaitingPrompt || (!cleared && session.pendingSteers.size > 0)
    if (cleared) session.pendingSteers.clear()
    let aborted = false
    try {
      const response = await rpc.command('abort', {}, unsafeToReuse ? LEGACY_ABORT_MS : ABORT_TIMEOUT_MS)
      aborted = response.success === true
      if (!aborted) this.hub.log(`pi abort 失败: ${redact(scalarText(response.error))}`) // i18n-ignore: 仅进日志
    } catch (err) {
      this.hub.log(`pi abort 失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    }
    if (!isCurrent()) return {}
    if (!aborted || unsafeToReuse) {
      // 只结束本轮的 pi 进程，等到它实际退出再确认中断。
      stopping.forcing = true
      await rpc.forceClose(STOP_SHUTDOWN_GRACE_MS)
    } else {
      // abort 成功表示 pi 已空闲；旧版缺少 agent_settled 时按中断结束。
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, LEGACY_ABORT_MS)
        timer.unref?.()
        stopping.onSettled = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      if (isCurrent()) {
        session.runActive = false
        this.finishTurn(session, 'interrupted', null)
      }
    }
    return {}
  }

  /** 撤掉 pi 里排队的引导和后续消息；返回 false 表示这个版本的 pi 清不掉。 */
  private async clearQueue(rpc: PiRpcProcess): Promise<boolean> {
    try {
      const response = await rpc.command('clear_queue', {}, CLEAR_QUEUE_TIMEOUT_MS)
      if (response.success === true) return true
      this.hub.log(`pi 清空队列失败: ${redact(scalarText(response.error))}`) // i18n-ignore: 仅进日志
    } catch (err) {
      this.hub.log(`pi 清空队列失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
    }
    return false
  }

  private async turnSteer(params: Json): Promise<Json> {
    const threadId = scalarText(params.threadId)
    const session = this.sessions.get(threadId)
    const rpc = session?.rpc
    const turnId = scalarText(params.expectedTurnId)
    if (!rpc?.running || !session?.turnId || session.turnId !== turnId || session.compacting) {
      throw new AgentRpcError(-32602, '当前轮次已结束或切换，请重新发送')
    }
    const { prompt, echo } = await resolvePiPrompt(this.piTurnInput(threadId, params.input))
    // pi 没有客户端消息 ID；串行提交以保持相同的原生入队顺序。
    const previous = session.steering
    let release!: () => void
    session.steering = new Promise<void>((resolve) => { release = resolve })
    try {
      await previous
      if (session.turnId !== turnId || session.rpc !== rpc || session.stopping?.turnId === turnId) {
        throw new AgentRpcError(-32602, '当前轮次已结束或切换，请重新发送')
      }
      const clientId = scalarText(params.clientUserMessageId) || null
      const itemId = `steer-${clientId ?? randomUUID()}`
      if (session.pendingSteers.has(itemId) || session.state.items[itemId]) return { turnId }
      const item = userMessageContentItem(itemId, echo, clientId)
      // pi 可能先发 message_start，再返回 steer 回执。
      session.pendingSteers.set(itemId, { item, turnId })
      try {
        const response = await rpc.command('steer', { ...prompt })
        if (response.success !== true) {
          throw new AgentRpcError(-32602, scalarText(response.error) || 'pi 拒绝了引导消息')
        }
        // 扩展可能处理了输入，只有原生用户消息送达时才回显到对话。
        if (asRecord(response.data)?.disposition === 'handled') session.pendingSteers.delete(itemId)
      } catch (error) {
        session.pendingSteers.delete(itemId)
        throw error
      }
      return { turnId }
    } finally {
      release()
    }
  }

  private onPiEvent(session: PiSession, event: RpcRecord): void {
    if (event.type === 'message_end' && asRecord(event.message)?.role === 'user') delete session.unsaved
    // 扩展可能在 prompt 回执之后修改模型，也可能单独改变推理强度。
    if (session.rpc && (event.type === 'thinking_level_changed' || (event.type === 'agent_settled' && session.refreshModelsAfterRun))) {
      this.models.invalidate(session.rpc)
      if (event.type === 'agent_settled') delete session.refreshModelsAfterRun
    }
    if (event.type === 'extension_ui_request' && event.method === 'notify') {
      const text = piNoticeText(event.message)
      const tone = event.notifyType === 'warning' || event.notifyType === 'error' ? event.notifyType : 'info'
      if (text && tone === 'info' && session.mcpStatusMessages && session.mcpStatusMessages.length < 8) {
        session.mcpStatusMessages.push(text)
        return
      }
      if (text) this.emitNotice(session, { text, tone })
      return
    }
    if (event.type === 'extension_ui_request' && event.method === 'set_editor_text') {
      const suggestion = session.promptSuggestion
      const text = typeof event.text === 'string' ? event.text.trim() : ''
      if (!suggestion || !text || text === suggestion.text) return
      // 扩展可以在 agent_settled 回调内同步给出建议，也可以在 RPC 事件送达后异步给出。
      if (!session.turnId && (session.preparingTurn || session.starting)) return
      session.promptSuggestion = { ...suggestion, text }
      if (!session.turnId) this.notifyPromptSuggestion(session)
      return
    }
    if (event.type === 'extension_ui_request' && (event.method === 'setStatus' || event.method === 'setWidget')) {
      const state = session.extensionState ??= new PiExtensionUiState()
      const snapshot = state.update(event)
      if (snapshot && !isDeepStrictEqual(snapshot, session.extensionUi)) {
        session.extensionUi = snapshot
        this.emitExtensionUi(session)
      }
      return
    }
    // 只有运行事件能开轮次；空闲时的扩展消息、压缩、队列变化等不算运行。
    if (event.type === 'agent_start' || event.type === 'turn_start') {
      delete session.promptSuggestion
      session.runActive = true
      if (!session.turnId) this.startAutonomousTurn(session)
    } else if (event.type === 'agent_settled') {
      session.runActive = false
    }
    if (!session.turnId) {
      if (event.type === 'message_end' && !session.meta.id.startsWith(PENDING_PREFIX)) {
        const item = piCustomMessage(asRecord(event.message))
        if (item) {
          this.historyPages.clear(session.meta.id)
          this.historyMessages.clear(session.meta.id)
          this.notify(itemCompleted({ threadId: session.meta.id, turnId: '', cwd: session.meta.cwd }, item))
        }
      }
      // 运行开始前 pi 可能先压缩上下文，顺延空闲计时。
      if (event.type === 'compaction_start' || event.type === 'compaction_end') this.touch(session)
      if (event.type === 'compaction_end' && asRecord(event.result) && !session.meta.id.startsWith(PENDING_PREFIX)) {
        this.historyPages.clear(session.meta.id)
        this.historyMessages.clear(session.meta.id)
        this.notify(itemCompleted({ threadId: session.meta.id, turnId: '', cwd: session.meta.cwd },
          piCompactionItem(`pi-compact-${randomUUID()}`, event)))
      }
      if (event.type === 'agent_settled') this.flushContextUsage(session)
      return
    }
    if (event.type === 'auto_retry_start') {
      session.reportedRetryTurnId = session.turnId
      this.emitNotice(session, { kind: 'retry', turnId: session.turnId, attempt: finite(event.attempt), maxAttempts: finite(event.maxAttempts),
        delayMs: finite(event.delayMs), text: piErrorText(event.errorMessage), tone: 'warning' })
    } else if (event.type === 'auto_retry_end' && session.reportedRetryTurnId === session.turnId) {
      if (event.success === true) this.emitNotice(session, { kind: 'retryRecovered', turnId: session.turnId })
      delete session.reportedRetryTurnId
    }
    if (session.compacting) {
      if (event.type === 'compaction_end' && event.reason === 'manual' && event.aborted === true) {
        this.finishTurn(session, 'interrupted', null)
      }
      return
    }
    if (event.type === 'agent_end' && event.willRetry !== true && !session.meta.ephemeral) {
      session.promptSuggestion = { turnId: session.turnId }
    }
    if (event.type === 'message_start') {
      const message = asRecord(event.message)
      if (message?.role === 'user') this.onUserMessage(session, session.turnId, message)
    }
    const ctx = { threadId: session.meta.id, turnId: session.turnId, cwd: session.meta.cwd }
    if (event.type === 'message_update' || event.type === 'message_end') this.turnTiming.meter(ctx)?.pi(event, performance.now())
    if (session.autoTitle?.turnId === ctx.turnId && event.type === 'message_end') {
      const message = asRecord(event.message)
      if (message?.role === 'assistant' && message.stopReason === 'stop') {
        const provider = scalarText(message.provider)
        const modelId = scalarText(message.model)
        if (provider && modelId) session.autoTitle.model = { provider, modelId }
      }
    }
    const mapped = mapPiEventSafe(event, ctx, session.state)
    session.state = mapped.state
    for (const note of mapped.notifications) this.notify(note)
    if (mapped.turnEnd) {
      this.dismissDialogs((open) => open.session === session && open.turnId === ctx.turnId, true)
      delete session.reportedRetryTurnId
      session.turnId = null
      if (session.stopping?.turnId === ctx.turnId) session.stopping.onSettled?.()
      if (mapped.turnEnd.status === 'completed' && !session.meta.ephemeral && session.stopping?.turnId !== ctx.turnId) {
        session.promptSuggestion = { ...session.promptSuggestion, turnId: ctx.turnId, userItemId: openingUserItemId(session.state) }
        this.notifyPromptSuggestion(session)
        void this.nameFirstTurn(session, ctx.turnId)
      } else {
        delete session.promptSuggestion
        if (session.autoTitle?.turnId === ctx.turnId) session.autoTitle = {}
      }
      delete session.pendingUserItem
      this.historyPages.clear(session.meta.id)
      this.historyMessages.clear(session.meta.id)
      this.touch(session)
      this.reportContextUsage(session, ctx.turnId, session.state.totalUsage)
    }
  }

  private emitNotice(session: PiSession, notice: Json): void {
    if (session.meta.id.startsWith(PENDING_PREFIX)) {
      // startup 的扩展警告可能早于 new_session 的回执。
      session.initialNotices = [...(session.initialNotices ?? []).slice(-15), notice]
      return
    }
    this.notify({ method: PI_SESSION_NOTICE_METHOD, params: { ...notice, threadId: session.meta.id, itemId: `pi-notice-${randomUUID()}` } })
  }

  private emitExtensionUi(session: PiSession): void {
    if (session.meta.id.startsWith(PENDING_PREFIX) || this.sessions.get(session.meta.id) !== session) return
    this.notify({ method: PI_SESSION_NOTICE_METHOD, params: {
      threadId: session.meta.id, kind: 'extensionUi', snapshot: session.extensionUi ?? null,
    } })
  }

  private clearExtensionUi(session: PiSession): void {
    delete session.extensionState
    if (!session.extensionUi) return
    delete session.extensionUi
    this.emitExtensionUi(session)
  }

  private notifyPromptSuggestion(session: PiSession): void {
    const suggestion = session.promptSuggestion
    if (suggestion?.text) this.notify({ method: PROMPT_SUGGESTION_METHOD, params: {
      threadId: session.meta.id, turnId: suggestion.turnId, suggestion: suggestion.text,
    } })
  }

  /** 扩展触发或排队续跑的运行没有对应的客户端请求，为它建立轮次，agent_settled 时照常结束。 */
  private startAutonomousTurn(session: PiSession): void {
    // 分叉用的临时进程和尚未拿到 ID 的会话没有可展示轮次的对话。
    if (this.sessions.get(session.meta.id) !== session || session.meta.id.startsWith(PENDING_PREFIX)) return
    const turnId = randomUUID()
    session.turnId = turnId
    session.state = emptyMapState()
    delete session.pendingUserItem
    this.notify({
      method: 'turn/started',
      params: { threadId: session.meta.id, turn: buildTurn(turnId, [], 'inProgress') },
    })
  }

  private onUserMessage(session: PiSession, turnId: string, message: Json): void {
    let identity = session.pendingUserItem
    if (identity) delete session.pendingUserItem
    else {
      let item: V2Item
      const next = session.pendingSteers.entries().next().value
      if (next) {
        const [id, pending] = next
        session.pendingSteers.delete(id)
        const steering = turnId === pending.turnId ? 'currentTurn' : 'nextTurn'
        item = { ...pending.item, steering }
        identity = { id, clientId: scalarText(pending.item.clientId) || null, steering }
      } else {
        // 扩展或排队续跑带来的用户消息；首条沿用 `-user` 后缀，分叉时按它定位轮次。
        const content = userEcho(message.content)
        if (content.length === 0) return
        const first = `${turnId}-user`
        const id = session.state.items[first] ? `${first}-${++session.state.nextItem}` : first
        item = userMessageContentItem(id, content, null)
        identity = { id, clientId: null }
      }
      session.state.items[identity.id] = item
      session.state.order.push(identity.id)
      this.notify(itemCompleted({ threadId: session.meta.id, turnId, cwd: session.meta.cwd }, item))
    }
    // pi 不接收客户端消息 ID，沿用原生用户消息在事件和历史中共有的时间戳。
    const timestamp = finite(message.timestamp)
    if (timestamp === null) return
    const key = String(timestamp)
    const previous = session.userItemIds.get(key)
    session.userItemIds.set(key, previous === undefined ? identity : null)
    if (identity.steering || previous?.steering || identity.checkpoint || previous?.checkpoint || identity.translated || previous?.translated || identity.inserted || previous?.inserted) this.persistSteers(session)
  }

  private persistSteers(session: PiSession): void {
    if (session.meta.ephemeral) return
    const entries = [...session.userItemIds].flatMap(([key, identity]) => identity?.steering || identity?.checkpoint || identity?.translated || identity?.inserted ? [[key, identity] as const] : [])
    this.steerHistory.write(session.meta.id, entries)
  }

  private onRpcExit(session: PiSession, rpc: PiRpcProcess, info: { code: number | null }): void {
    // closeRpc 会先置空 session.rpc，预期关闭不按崩溃处理。
    if (session.rpc !== rpc) return
    session.rpc = null
    this.clearExtensionUi(session)
    this.models.invalidate(rpc)
    session.runActive = false
    this.clearPendingStats(session)
    session.pendingSteers.clear()
    this.dismissDialogs((open) => open.rpc === rpc, false)
    const turn = session.turnId ? ` turn=${logId(session.turnId)}` : ''
    this.hub.log(`agent.exit agent=pi thread=${logId(session.meta.id)} code=${info.code ?? '-'}${turn}`,
      info.code === 0 && !session.turnId ? undefined : 'warn')
    const { stopping, awaitingPrompt } = session
    const forcing = stopping?.forcing
    if (forcing && awaitingPrompt?.turnId === stopping.turnId) awaitingPrompt.interrupted = true
    if (session.turnId) {
      if (forcing) this.finishTurn(session, 'interrupted', null)
      else this.finishTurn(session, 'failed', 'pi 进程提前退出')
    }
    if (session.meta.ephemeral) this.forgetTemporary(session.meta.id)
  }

  private finishTurn(session: PiSession, status: string, error: string | null): void {
    const turnId = session.turnId
    if (!turnId) return
    if (session.autoTitle?.turnId === turnId) session.autoTitle = {}
    const ctx = { threadId: session.meta.id, turnId, cwd: session.meta.cwd }
    if (session.compacting && status === 'interrupted') {
      const item = session.state.items[`${turnId}-compact`]
      if (item) {
        item.status = 'interrupted'
        this.notify({ method: 'item/completed', params: { threadId: session.meta.id, turnId, item } })
      }
    }
    this.dismissDialogs((open) => open.session === session && open.turnId === turnId, true)
    for (const note of finishTurnNotifications(ctx, session.state, status, error)) this.notify(note)
    session.turnId = null
    if (session.stopping?.turnId === turnId) session.stopping.onSettled?.()
    delete session.reportedRetryTurnId
    delete session.promptSuggestion
    delete session.pendingUserItem
    session.compacting = false
    this.historyPages.clear(session.meta.id)
    this.historyMessages.clear(session.meta.id)
    this.touch(session)
    if (status !== 'completed') this.flushContextUsage(session)
  }

  private async metaFor(threadId: string, cwdHint?: string): Promise<PiSessionMeta> {
    const known = this.metas.get(threadId)
    if (known) return known
    const find = async (cwd?: string) => (await this.safeListSessions(cwd, threadId)).find((info) => info.meta.id === threadId)
    const info = (cwdHint ? await find(cwdHint) : undefined) ?? await find()
    if (!info) throw new AgentRpcError(-32602, '未找到 pi 对话')
    const meta = { ...info.meta, sessionFile: info.sessionFile }
    this.metas.set(threadId, meta)
    return meta
  }

  private async safeListSessions(cwd?: string | string[], threadId?: string): Promise<PiSessionInfo[]> {
    try {
      return this.options.listSessions
        ? await this.options.listSessions(cwd, threadId)
        : listPiSessions(cwd, undefined, undefined, threadId)
    } catch (err) {
      this.hub.log(`pi 会话目录读取失败: ${redact(describe(err))}`) // i18n-ignore: 仅进日志
      return []
    }
  }

  private sessionFor(threadId: string, meta: PiSessionMeta): PiSession {
    const existing = this.sessions.get(threadId)
    if (existing) return existing
    const session = this.makeSession(meta)
    this.sessions.set(threadId, session)
    return session
  }

  private makeSession(meta: PiSessionMeta): PiSession {
    return {
      meta,
      rpc: null,
      starting: null,
      preparingTurn: false,
      compacting: false,
      turnId: null,
      runActive: false,
      pendingSteers: new Map(),
      userItemIds: meta.ephemeral ? new Map() : this.steerHistory.read(meta.id),
      state: emptyMapState(),
      idleTimer: null,
    }
  }

  private async ensureRpc(session: PiSession): Promise<PiRpcProcess> {
    if (this.isClosed) throw new AgentHostError('agent_unavailable', 'Agent 已退出')
    if (session.rpc && session.stopping?.forcing) throw new AgentRpcError(-32603, 'pi 尚未退出，请稍后重试')
    if (session.starting) return session.starting
    const current = session.rpc
    if (current?.running) {
      if (!session.restartForConfig || session.turnId || session.runActive || session.compacting) return current
      this.closeRpc(session)
    }
    session.starting = this.startRpc(session).finally(() => { session.starting = null })
    return session.starting
  }

  private async startRpc(session: PiSession): Promise<PiRpcProcess> {
    const pi = this.pi
    if (!pi) throw new AgentHostError('agent_unavailable', 'pi 尚未就绪')
    if (!session.meta.ephemeral && this.revertArgs === undefined && this.options.stateDir) {
      try {
        this.revertArgs = piRevertArgs(this.options.stateDir, pi.shell)
      } catch {
        this.hub.log('pi 对话回退扩展准备失败') // i18n-ignore: 仅进日志
      }
    }
    const sessionFile = session.meta.sessionFile
    const restoreEmpty = session.unsaved && sessionFile && await stat(sessionFile).then(() => false, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return true
      throw error
    })
    if (this.isClosed) throw new AgentHostError('agent_unavailable', 'Agent 已退出')
    // 临时侧聊不带工具，也就不加载附加目录的技能。
    const extraArgs = session.meta.ephemeral
      ? ['--no-session', '--no-tools', '--no-extensions']
      : [...this.revertArgs ?? [], ...piExtraDirsLaunchArgs(this.options.extraDirs, session.meta.cwd, this.options.stateDir, pi.shell, (message) => this.hub.log(message))]
    const rpcOptions: PiRpcOptions = {
      command: { command: pi.command, args: pi.args, shell: pi.shell },
      cwd: session.meta.cwd,
      extraArgs: restoreEmpty ? [...extraArgs, '--session-id', session.meta.id] : extraArgs,
      log: (message) => this.hub.log(message),
    }
    const rpc = this.options.createRpc
      ? this.options.createRpc(rpcOptions)
      : new PiRpcProcess(rpcOptions)
    session.rpc = rpc
    delete session.model
    delete session.thinkingLevel
    delete session.refreshModelsAfterRun
    delete session.restartForConfig
    // 已关闭的进程收尾时仍可能发事件，不能让它再开轮次。
    rpc.onEvent((event) => {
      if (session.rpc !== rpc) return
      if (event.type === 'extension_ui_request' && this.sessions.get(session.meta.id) !== session) return
      this.onPiEvent(session, event)
    })
    rpc.onDialog((record) => this.onPiDialog(session, rpc, record))
    this.rpcProcesses.add(rpc)
    rpc.onExit((info) => {
      this.rpcProcesses.delete(rpc)
      if (this.opened) this.onRpcExit(session, rpc, info)
    })
    try {
      rpc.start()
      // 会话文件被移走或切换被扩展取消时，禁止把新进程当作原会话使用。
      if (!session.meta.ephemeral && sessionFile) {
        if (!restoreEmpty) {
          const response = await rpc.command('switch_session', { sessionPath: sessionFile })
          if (response.success !== true || asRecord(response.data)?.cancelled === true) {
            throw new AgentRpcError(-32603, '切换到 pi 历史对话失败')
          }
        }
        const state = await rpc.command('get_state')
        const data = asRecord(state.data)
        if (state.success !== true || data?.sessionId !== session.meta.id) {
          throw new AgentRpcError(-32603, 'pi 返回的对话与所选对话不一致')
        }
        if (restoreEmpty) session.meta.sessionFile = scalarText(data.sessionFile) || sessionFile
        else delete session.unsaved
      }
      if (!session.meta.ephemeral && !session.meta.id.startsWith(PENDING_PREFIX) && this.sessions.get(session.meta.id) === session) {
        void this.models.read(rpc, this.pi?.path, true)
      }
      return rpc
    } catch (err) {
      if (session.rpc === rpc) this.closeRpc(session)
      throw err
    }
  }

  private closeRpc(session: PiSession): void {
    const rpc = session.rpc
    if (!rpc) return
    this.dismissDialogs((open) => open.rpc === rpc, true)
    session.rpc = null
    this.clearExtensionUi(session)
    this.models.invalidate(rpc)
    session.runActive = false
    this.clearPendingStats(session)
    session.pendingSteers.clear()
    rpc.close()
  }

  private onPiDialog(session: PiSession, rpc: PiRpcProcess, record: RpcRecord): void {
    const dialog = parsePiDialog(record)
    if (!dialog) return
    if (session.stopping?.turnId === session.turnId) {
      rpc.respondDialog({ type: 'extension_ui_response', id: dialog.id, cancelled: true })
      return
    }
    // 尚未建好或仅用于分叉的临时进程没有可展示问题的会话，只能取消。
    if (session.rpc !== rpc || this.sessions.get(session.meta.id) !== session || session.meta.id.startsWith(PENDING_PREFIX)) {
      this.hub.log('pi 扩展对话框发生在会话就绪之前，已取消') // i18n-ignore: 仅进日志
      rpc.respondDialog({ type: 'extension_ui_response', id: dialog.id, cancelled: true })
      return
    }
    const requestId = `qn-pi-ui-${++this.counter}`
    const timer = dialog.timeoutMs === null ? null : setTimeout(() => this.closeDialog(requestId, null), dialog.timeoutMs)
    timer?.unref?.()
    this.dialogs.set(requestId, { session, rpc, dialog, turnId: session.turnId, timer })
    this.emit({
      id: requestId,
      method: 'item/tool/requestUserInput',
      params: { threadId: session.meta.id, turnId: session.turnId, questions: piDialogQuestions(dialog) },
    })
  }

  /** response 为 null 表示 pi 已按 timeout 收场，只撤卡片不回写。 */
  private closeDialog(requestId: JsonRpcId, response: unknown): void {
    const open = this.dialogs.get(requestId)
    if (!open) return
    this.dialogs.delete(requestId)
    if (open.timer) clearTimeout(open.timer)
    if (response === null) open.rpc.releaseDialog(open.dialog.id)
    else open.rpc.respondDialog(piDialogResponse(open.dialog, response))
    this.notify({ method: 'serverRequest/resolved', params: { threadId: open.session.meta.id, requestId } })
  }

  private dismissDialogs(match: (open: OpenDialog) => boolean, reply: boolean): void {
    for (const [requestId, open] of this.dialogs) {
      if (match(open)) this.closeDialog(requestId, reply ? {} : null)
    }
  }

  private forgetTemporary(threadId: string): void {
    this.historyPages.clear(threadId)
    this.historyMessages.clear(threadId)
    this.sessions.delete(threadId)
    this.metas.delete(threadId)
    this.notify({ method: 'thread/closed', params: { threadId } })
  }

  private touch(session: PiSession): void {
    if (!this.opened || session.meta.ephemeral) return
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null
      if (session.turnId || session.preparingTurn || session.runActive) return
      this.closeRpc(session)
    }, this.idleTimeoutMs)
    session.idleTimer.unref?.()
  }

  private notify(note: V2Notification): void {
    this.emit({ method: note.method, params: note.params })
  }
}

/** 单条事件映射异常不应让整个会话失联；错误只写日志，不进事件流。 */
function mapPiEventSafe(
  event: RpcRecord,
  ctx: { threadId: string; turnId: string; cwd: string },
  state: MapState,
): MapResult {
  try {
    return mapPiEvent(event, ctx, state)
  } catch {
    return { notifications: [], state }
  }
}

/**
 * 会话的模型与思考档位：本进程已切换过的值最新，其次读会话文件里最后一次的记录。
 * 临时会话没有文件，返回空值由客户端沿用默认选择。
 */
function threadStartResult(meta: PiSessionMeta): Json {
  return {
    thread: piThread(meta),
    model: 'pi',
    modelProvider: 'pi',
    serviceTier: null,
    disabledPluginIds: [],
    cwd: meta.cwd,
    instructionSources: [],
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandbox: { type: 'dangerFullAccess' },
    reasoningEffort: null,
  }
}

function rpcErrorOf(err: unknown): { code: number; message: string } {
  if (err instanceof AgentRpcError) return { code: err.code, message: err.message }
  const code = (err as { code?: unknown } | null)?.code
  return {
    code: typeof code === 'number' && code < 0 ? code : -32603,
    message: describe(err),
  }
}

/** 等任务结束（成败都算），返回 false 表示期限内未结束。 */
async function settledWithin(task: Promise<unknown> | undefined, ms: number): Promise<boolean> {
  if (!task) return true
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
    timer.unref?.()
  })
  const done = () => true
  const settled = await Promise.race([task.then(done, done), timeout])
  clearTimeout(timer)
  return settled
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
