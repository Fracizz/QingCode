import { ReplyPages } from './replyPages'
import { SendModeHistory } from './sendModeHistory'
import { TranslationService } from './translation/service'
import { ContentSearch } from './contentSearch'
import { LaterStore } from './laterStore'
import { timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import {
  PROTOCOL_VERSION,
  PROJECT_BRIDGE,
  PROJECT_EXTRA_DIRS_METHOD,
  attachFramedStream,
  classifyJsonRpc,
  isJsonRpcRequest,
  isPluginManagementMethod,
  isRemoteAgentEvent,
  parseAgent,
  parseClientMessage,
  parseUsageTimeZone,
  type AgentKind,
  type AgentReplayCursor,
  type FramedConnection,
  type Req,
  type ScheduleChangedEvent,
  type ScheduleRuntime,
  type ServerMessage,
  type ServerParams,
  type ServerResult,
  AGENT_CAPABILITIES,
} from '@qn/protocol'
import {
  AgentHostError,
  parseAgentConfigDir,
  type AgentHost,
  type AgentHostHub,
  type AgentOpenOptions,
} from './agentHost'
import { type CodexHost, isCodexAvailable } from './codexHost'
import { applyAgentEnv, installShim, newAgentToken } from './agentctl/env'
import { AGENT_REQ_METHODS } from './agentctl/policy'
import type { AutostartHost } from './account/autostart'
import { NODE_GATEWAY_CLIENT } from './account/control'
import { NodeError, NodeService } from './account/service'
import { SCHEDULE_THREAD_BUSY, SCHEDULE_THREAD_BUSY_MESSAGE } from './agentRpcError'
import { SessionRouter } from './sessionRouter'
import { sessionRuntime, loadSessionRuntime } from './sessionRuntime'
import { SESSION_ABI } from './runtimeFiles'
import { type ClaudeBridge, CLAUDE_CHAT_UNAVAILABLE, metadataMethod, UNAVAILABLE } from './claude/bridge'
import { statusLineContext } from './claude/statusLine'
import { cleanCcusageScratch, createCcusagePlugin, createManagedCcusageReader } from './ccusage'
import { ServerUpdater, updatePublicKey } from './serverUpdate'
import { PreviewChannels } from './preview'
import { DirectListener } from './direct/listener'
import { fsHome, fsList } from './fs'
import { Logger, turnLogFields } from './log'
import {
  ensureRunDir,
  readOrCreateToken,
  removeDaemonJson,
  resolvePaths,
  restoreToken,
  writeDaemonJson,
  type ServerPaths,
} from './paths'
import { COMPRESSION, deflateCodec } from '@qn/protocol/src/compression'
import { SocketStream } from './socketStream'
import { readSystemMetrics } from './systemMetrics'
import { closeProcessScanner, createProcessSampler, defaultProcessSamplerDeps } from './processScan'
import { checkHello } from './validation'
import { extendDaemonPath, isPrivateRuntime } from './nodePath'
import { isOlderBuild, replaceDecision, type BuildInfo } from './versionOrder'
import { readReplaceRecord, replaceCooling } from './replaceRecord'
import { WorkspaceError, createWorkspaceHandlers, type WorkspaceContext } from './workspace/index'
import { RunManager } from './workspace/run/manager'
import { createHandoffHandlers } from './workspace/git/handoff'
import { WorktreeCheckpoints } from './workspace/git/checkpoints'
import { createWorktreeHandlers } from './workspace/git/worktree'
import { isPathInside, nativeAgentCwd, normalizePathForCompare } from './workspace/paths'
import { terminalManager } from './terminal/index'
import { conptyHost } from './terminal/windowsConptyHost'
import { UnreadStore } from './unreadStore'
import { ThreadAttention } from './threadAttention'
import { UnfinishedTurns, type UnfinishedTurn } from './unfinishedTurns'
import { ExpiringCreditChecker } from './schedule/expiringCredits'
import { createClaudeWarmup } from './schedule/claudeWarmup'
import { LimitEvents } from './schedule/limitEvents'
import { isScheduleClient, sameScheduleRuntime, ScheduleRunner } from './schedule/runner'
import { ScheduleService } from './schedule/service'
import { RgPlugin } from './rgPlugin'
import { AgentInstallError, installAgent } from './workspace/agents/install'
import { createAgentAuthProbe } from './workspace/agents/authStatus'
import { parseInstallParams } from './workspace/agents/installLogic'
import { createUpdatesChecker, defaultUpdatesDeps } from './workspace/agents/updates'
import { AgentUpdateError, defaultUpdateDeps, updateAgent } from './workspace/agents/update'
import { parseUpdateParams } from './workspace/agents/updateLogic'
import { parseUpdatesParams } from './workspace/agents/updatesLogic'
import { startEventLoopProbe } from './eventLoopProbe'
import { raiseInteractivePriority } from './processPriority'
import { QuotaActivity } from './quotaActivity'
import { ReplayBuffer } from './replayBuffer'
import { ProjectBridge, resolveBridgeDirectory } from './projectBridge'
import { CollaborationService } from './collaboration/service'
import { ProjectExtraDirs } from './projectDirs'
import { installProjectSkill } from './projectSkill'

export interface DaemonOptions {
  stateDir?: string
  version: string
  /** 构建时间（毫秒）；源码直跑时没有 */
  builtAt?: number
  idleTimeoutMs?: number
  idleCheckMs?: number
  /** 测试钩子：注入带假 query 工厂的 Claude host，避免在 e2e 里拉起真实 claude。 */
  createClaudeHost?: (hub: AgentHostHub) => AgentHost
  /** Windows 上启动后在后台编译终端宿主 exe，让首次打开终端也不必等 PowerShell 编译；测试不开启。 */
  prepareTerminalHost?: boolean
  /** qn-server.cjs 的路径，账户节点的网关子进程和开机自启用它；缺省时两者不可用。 */
  nodeScript?: string
  /** 测试钩子：替换开机自启的命令执行器，避免改动本机启动项。 */
  nodeAutostartHost?: AutostartHost
}

export type DaemonOutcome = 'started' | 'existing'

interface ClientSession {
  previews?: PreviewChannels
  claudeSdk?: boolean
  id: number
  socket: net.Socket
  conn: FramedConnection
  hello: boolean
  attached: Set<AgentKind>
  replaying: Set<AgentKind>
  attachFlights: Map<AgentKind, Promise<void>>
  /** 文件/Git 处理函数登记的连接级清理（监听、搜索） */
  cleanups: Array<() => void>
  workspace?: WorkspaceContext
  /** ipc：本机命名管道/unix socket（持主 token）；direct：TLS 直连（持可撤销授权）；
   * agent：daemon 拉起的 Agent 经 qn 命令连回（持进程内 agent token，只能调用白名单方法） */
  origin: 'ipc' | 'direct' | 'agent'
  peer?: string
  grantId?: string
  /** 经账户节点网关转接的直连会话所属成员。 */
  nodeMember?: string
  /** 节点网关自己的连接：没有界面。 */
  headless?: true
  ensureClient?: true
  /** hello 中声明的客户端版本与构建时间，用于拒绝旧版发起的降级替换。 */
  clientVersion?: string
  clientBuiltAt?: number
  /** 本连接协商后的协议号；以后升协议时按它决定对旧客户端的行为。 */
  protocol?: number
  /** 经网络连接（协商了压缩），历史按较小的页返回。 */
  remote?: true
}

// 管理方法和状态栏写入仅接受持有主 token 的 IPC 连接。
const ADMIN_METHODS = new Set([
  'server.stage', 'server.shutdown', 'direct.reload', 'direct.status', 'claude.statusline.publish',
  'codex.mcpReload', 'codex.accountSync',
  'agent.restart', 'agent.install', 'agent.update',
  PROJECT_BRIDGE.installSkill,
])

interface ShutdownFarewell {
  /** 发起替换的连接，已经收到 res，不再重复通知。 */
  requester: number
  notice: string
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_IDLE_CHECK_MS = 5_000
const HELLO_TIMEOUT_MS = 10_000
/** 远程连接单页历史的软上限，与手机网关的首页上限一致；更早内容由客户端翻页读取。 */
const REMOTE_HISTORY_PAGE_BYTES = 512 * 1024

export async function runDaemon(options: DaemonOptions): Promise<DaemonOutcome> {
  const paths = resolvePaths(options.stateDir)
  const rgPlugin = new RgPlugin(paths.stateDir)
  const ccusagePlugin = createCcusagePlugin(paths.stateDir)
  let readCcusage = createManagedCcusageReader(ccusagePlugin, paths.runDir)
  ensureRunDir(paths)
  const logger = new Logger(paths.daemonLog)
  const token = readOrCreateToken(paths)
  // agent token 只存在于本进程及其子进程环境中，daemon 重启即失效；与主 token 分开以便收窄权限。
  const agentToken = newAgentToken()

  const server = await listenSingleInstance(paths)
  if (!server) return 'existing'
  // 终端按键经 daemon 转发：CPU 满载时也要及时处理。
  raiseInteractivePriority(process.pid)
  const stopLogMaintenance = logger.startMaintenance()
  const stopEventLoopProbe = startEventLoopProbe({ warn: (message) => logger.warn(message) })

  writeDaemonJson(paths, { pid: process.pid, version: options.version, startedAt: Date.now() })
  logger.info(`daemon 启动 v${options.version}`) // i18n-ignore: 仅进日志
  prepareAgentCli(paths, agentToken, logger)

  const runs = new RunManager({ log: (message) => logger.info(message), onWorkEnded: () => notifyIdleWaiters() })
  const probeAgentAuth = createAgentAuthProbe()
  const checkpoints = new WorktreeCheckpoints(paths.stateDir, (root) => {
    const inside = (cwd: string) => normalizePathForCompare(cwd) === normalizePathForCompare(root) || isPathInside(root, cwd)
    const matches = (cwd?: string) => {
      if (!cwd || inside(nativeAgentCwd(cwd))) return true
      // 同一项目可能经目录链接打开。运行中的工作目录无法核对时，保守地阻止回滚。
      try { return inside(fs.realpathSync.native(nativeAgentCwd(cwd))) } catch { return true }
    }
    return Object.values(hosts).some((host) => host.busyInWorkspace?.(matches) ?? !!(host.activeTurns || host.hasPendingTurns)) ||
      terminalManager().busyInWorkspace(matches)
  }, () => notifyIdleWaiters())
  const replyPages = new ReplyPages(paths.stateDir, (message) => logger.warn(message))
  const cleanExpiredFiles = (prune: boolean) => {
    void replyPages.prune()
    void checkpoints.clean(prune)
    void cleanCcusageScratch(paths.runDir)
  }
  cleanExpiredFiles(false)
  const dailyCleanup = setInterval(() => cleanExpiredFiles(true), 24 * 60 * 60_000)
  dailyCleanup.unref()
  const sendModes = new SendModeHistory(paths.stateDir, message => logger.warn(message))
  terminalManager().sendModes = sendModes
  terminalManager().checkpoints = checkpoints
  const worktreeHandlers = createWorktreeHandlers(paths.stateDir, () => hasActiveWork(), (root) => checkpoints.remove(root))
  const workspaceHandlers = createWorkspaceHandlers(runs, { ...worktreeHandlers, ...checkpoints.handlers, ...replyPages.handlers, ...createHandoffHandlers(paths.stateDir, worktreeHandlers) })
  const clients = new Map<number, ClientSession>()
  const projectBridge = new ProjectBridge()
  const projectExtraDirs = new ProjectExtraDirs(paths.stateDir, (message) => logger.warn(message))
  const idleWaiters = new Map<number, number>()
  const broadcastAll = (frame: ServerMessage): void => {
    for (const session of clients.values()) {
      if (session.hello) session.conn.send(frame)
    }
  }
  // 未读状态由 daemon 统一记录：电脑与手机共用，一端看过另一端也算已读。
  const unread = new UnreadStore(paths.stateDir, (message) => logger.info(message))
  const attention = new ThreadAttention(paths.stateDir,
    (payload) => {
      if (payload.entry) later.set(payload.agent, payload.threadId, null)
      broadcastAll({ t: 'evt', name: 'thread.attention.changed', payload })
    }, (message) => logger.warn(message), Date.now,
    (threadId, cursor, limit) => {
      const host = hosts.codex.forThread(threadId) as CodexHost
      return host.requestManaged('thread/turns/list', { threadId, cursor, limit, sortDirection: 'asc', itemsView: 'full' })
    })
  const setUnread = (agent: AgentKind, threadId: string, value: boolean, failedAt?: number): boolean => {
    // 旧版客户端的已读回执仍能同步未读标记，只有看见过这次失败的回执可以清掉它。
    if (!value && failedAt !== undefined) attention.clearFailure(agent, threadId, failedAt)
    const changed = unread.set(agent, threadId, value)
    if (changed || (value && failedAt !== undefined)) {
      broadcastAll({ t: 'evt', name: 'thread.unread', payload: { agent, threadId, unread: value,
        ...(value && failedAt !== undefined ? { failedAt } : {}) } })
    }
    return changed
  }
  const translation = new TranslationService(paths.stateDir,
    () => broadcastAll({ t: 'evt', name: 'translation.changed', payload: {} }))
  const contentSearch = new ContentSearch(paths.stateDir, translation.history)
  const later = new LaterStore(paths.stateDir,
    (payload) => broadcastAll({ t: 'evt', name: 'thread.tools', payload }),
    (agent, threadId) => setUnread(agent, threadId, true),
    () => logger.warn('later.store.io'))
  const unfinished = new UnfinishedTurns(paths.stateDir, (message) => logger.warn(message))
  const reportLost = (turns: readonly UnfinishedTurn[]): void => {
    for (const { agent, threadId } of turns) {
      attention.interrupted(agent, threadId)
      setUnread(agent, threadId, true, attention.failureAt(agent, threadId))
    }
    if (turns.length) logger.warn(`${turns.length} 个轮次因进程意外退出未完成`) // i18n-ignore: 仅进日志
  }
  // 上次运行留下的进行中轮次：daemon 崩溃、被强制更新或整机重启。
  reportLost(unfinished.lose())
  const quota = new QuotaActivity()
  const replay = { codex: new ReplayBuffer(), claude: new ReplayBuffer(), pi: new ReplayBuffer() }
  const restarting = new Set<AgentKind>()
  // 同一 Agent 同时只跑一次安装或官方升级（agent.install 与 agent.update 共用），避免并发写同一全局目录。
  const installing = new Set<AgentKind>()
  // agent.updates 的最新版本缓存落盘在状态目录，同一 daemon 内共用并合并并发查询。
  // system.processes 的采样器：并发请求共用在途扫描，上一次快照作为 CPU 基线。
  const processSampler = createProcessSampler(defaultProcessSamplerDeps(
    (error) => logger.warn(`进程扫描失败: ${error instanceof Error ? error.message : 'unknown'}`), // i18n-ignore: 仅进日志
  ))
  const updatesDeps = defaultUpdatesDeps(paths.stateDir, (message) => logger.info(message))
  const agentUpdates = createUpdatesChecker(updatesDeps)
  const agentUpdateDeps = defaultUpdateDeps(agentUpdates, updatesDeps)
  const agentRuntimes: Partial<Record<AgentKind, ScheduleRuntime>> = {}
  // 每个 agent 的 codex.recv 必须带上自己的 agent（缺省等同 codex），否则客户端无法分流。
  const hubFor = (agent: AgentKind): AgentHostHub => ({
    checkpoints, translation, sendModes, replyPages, replay: replay[agent],
    lostTurn: (threadId) => unfinished.lost(agent, threadId),
    rejectedTurn: (threadId, turnId, snapshot) => {
      if (agent === 'claude') limitEvents.rejected(agent, threadId, turnId, snapshot)
    },
    send(clientId, msg) {
      // The final reply can release an idle waiter after the work-ended event.
      if (idleWaiters.size && msg.t === 'codex.recv' && msg.seq === null) queueMicrotask(notifyIdleWaiters)
      if (isScheduleClient(clientId) && msg.t === 'codex.recv') {
        runner.receiveResponse(agent, msg.msg)
        return
      }
      const started = msg.t === 'codex.recv' ? collaboration.runnerFor(clientId) : undefined
      if (started && msg.t === 'codex.recv') {
        started.receiveResponse(agent, msg.msg)
        return
      }
      if (msg.t === 'codex.recv' && msg.seq === null) attention.replied(agent, clientId, msg.msg)
      const session = clients.get(clientId)
      if (session?.hello) {
        if (session.origin === 'direct' && msg.t === 'codex.recv' && msg.seq !== null && !isRemoteAgentEvent(msg.msg)) return
        session.conn.send(
          agent === 'codex' || msg.t !== 'codex.recv' ? msg : { ...msg, agent },
        )
      }
    },
    broadcastRecv(seq, msg) {
      const eventThreadId = asRecord(msg.params)?.threadId
      const runtime = agent === 'codex' && hosts.codex.codexHost ? hosts.codex.codexHost.currentRuntime
        : typeof eventThreadId === 'string' ? allRunners.map((item) => item.runtimeForThread(agent, eventThreadId)).find(Boolean) : undefined
      // 先撤销已过期的发送授权，再处理本次限额引起的停止。
      if (msg.method === 'account/rateLimits/updated') limitEvents.receive(agent, msg, runtime ?? agentRuntimes[agent] ?? {})
      for (const item of allRunners) item.receive(agent, msg)
      collaboration.observe(agent, msg)
      if (msg.method !== 'account/rateLimits/updated') limitEvents.receive(agent, msg, runtime ?? agentRuntimes[agent] ?? {})
      if (msg.method === 'thread/archived' || msg.method === 'thread/deleted' ||
          (msg.method === 'item/started' && asRecord(asRecord(msg.params)?.item)?.type === 'userMessage')) {
        const threadId = asRecord(msg.params)?.threadId
        if (typeof threadId === 'string') later.set(agent, threadId, null)
      }
      attention.observe(agent, msg)
      unfinished.observe(agent, msg)
      // 先广播未读事件再转发 turn/completed，正在查看该会话的客户端随后会回写已读。
      if (msg.method === 'turn/completed') {
        const params = asRecord(msg.params)
        if (typeof params?.threadId === 'string' && params.threadId) {
          const failedAt = asRecord(params.turn)?.status === 'failed' ? attention.failureAt(agent, params.threadId) : undefined
          setUnread(agent, params.threadId, true, failedAt)
        }
      }
      const frame: ServerMessage =
        agent === 'codex'
          ? { t: 'codex.recv', seq, msg }
          : { t: 'codex.recv', seq, msg, agent }
      for (const session of clients.values()) {
        if (session.hello && session.attached.has(agent) && !session.replaying.has(agent) &&
            (session.origin === 'ipc' || isRemoteAgentEvent(msg))) {
          session.conn.send(frame)
        }
      }
      const activity = quota.observe(agent, msg.method, hosts[agent])
      if (activity) broadcastAll(activity)
      if (msg.method === 'turn/completed' || msg.method === 'turn/aborted' ||
        msg.method === 'thread/goal/updated' || msg.method === 'thread/goal/cleared' ||
        msg.method === 'qingcode/backgroundTasks/updated') notifyIdleWaiters()
    },
    broadcastEvt(name, payload) {
      if (name === 'codex.exited') {
        const exit = asRecord(payload)
        const code = typeof exit?.code === 'number' ? exit.code : '-'
        const signal = typeof exit?.signal === 'string' && /^SIG[A-Z0-9]+$/.test(exit.signal) ? exit.signal : '-'
        const restarting = exit?.restarting === true
        const event = `agent.exit agent=${agent} code=${code} signal=${signal} restarting=${restarting}`
        if (code === 0 || restarting) logger.info(event)
        else logger.warn(event)
        attention.exited(agent)
        // 强制重启 Agent 是用户主动结束，不提示继续。
        if (restarting) unfinished.forget(agent)
        else reportLost(unfinished.lose(agent))
        quota.clear(agent)
        limitEvents.clear(agent)
        for (const item of allRunners) item.exited(agent)
        collaboration.exited(agent)
      }
      broadcastAll({ t: 'evt', name, payload: payload ?? null })
      if (name === 'codex.exited') notifyIdleWaiters()
    },
    log(message, level) {
      if (level === 'warn') logger.warn(message)
      else logger.info(message)
    },
  })
  const runtimeFor: Partial<Record<AgentKind, typeof sessionRuntime>> = {}
  const makeHost = (agent: AgentKind, runtime: typeof sessionRuntime) => (hub: AgentHostHub) => {
    if (agent === 'claude' && options.createClaudeHost) return options.createClaudeHost(hub)
    return runtime.create(agent, hub, {
      stateDir: paths.stateDir, extraDirs: projectExtraDirs,
      recentUpgrade: () => {
        const record = readReplaceRecord(paths.runDir)
        return !!record?.from && replaceCooling(record, options.version, Date.now(), 45_000)
      },
      onRateLimits: (response) => {
        schedule.observeCredits(response)
        const rateLimits = asRecord(asRecord(response)?.rateLimits)
        if (rateLimits && hosts.codex.codexHost) {
          limitEvents.receive(agent, { method: 'account/rateLimits/updated', params: { rateLimits } }, hosts.codex.codexHost.currentRuntime)
        }
      },
    })
  }
  const createHost = (agent: AgentKind): SessionRouter =>
    new SessionRouter(agent, hubFor(agent), makeHost(agent, runtimeFor[agent] ?? sessionRuntime), (threads) => {
      attention.exited(agent, threads)
      reportLost(unfinished.lose(agent, threads))
      for (const item of allRunners) item.exited(agent, threads)
      collaboration.exited(agent, threads)
      notifyIdleWaiters()
    })
  const hosts: Record<AgentKind, SessionRouter> = {
    codex: createHost('codex'), claude: createHost('claude'), pi: createHost('pi'),
  }
  let staged: BuildInfo | undefined
  const previousTerminals = new Set<string>()
  let staging = false
  let pendingStage: { build: BuildInfo; sha256: string } | undefined
  const stage = (build: BuildInfo, sha256: string) => {
    if (staging || shuttingDown || staged || replaceDecision(options, build) !== 'upgrade') return
    if (pendingStage && isOlderBuild(build, pendingStage.build)) return
    // An idle probe can race the first turn after reconnect. Prefer a full
    // replacement while idle, but retain the candidate if work starts first.
    if (!blocksUpgrade() || restarting.size || installing.size) {
      pendingStage = { build, sha256 }
      return
    }
    pendingStage = undefined
    staging = true
    // Respond to ensure before loading a bundle or starting any providers.
    setImmediate(async () => {
      try {
        if (shuttingDown || restarting.size || installing.size) return
        const runtime = loadSessionRuntime(paths.stateDir, build, sha256)
        const resolver = runtime.createDefaultResolver()
        staged = build
        for (const t of terminalManager().processRoots().terminals) previousTerminals.add(t.termId)
        terminalManager().setResolver(resolver)
        await Promise.all((['codex', 'claude', 'pi'] as const).map(async (agent) => {
          const host = hosts[agent]
          try {
            const create = makeHost(agent, runtime)
            let ready = await host.stage(create)
            // Another open during provider startup may have changed its configuration.
            if (!ready && !shuttingDown && host === hosts[agent]) ready = await host.stage(create)
            if (ready && host === hosts[agent]) runtimeFor[agent] = runtime
          } catch {
            logger.warn(`Server session upgrade deferred for ${agent}`)
          }
        }))
        logger.info(`Server session runtime ${build.version}: ${Object.keys(runtimeFor).join(',')}`)
      } catch {
        logger.warn('Server session bundle unavailable, keeping original runtime')
      } finally {
        staging = false
        notifyIdleWaiters()
      }
    })
  }
  const runner = new ScheduleRunner(hosts, () => notifyIdleWaiters(), createClaudeWarmup({
    run: (warmup) => terminalManager().warmupClaude(warmup),
    quota: (directory) => hosts.claude.claudeHost?.quotaSnapshot(directory),
    log: (message) => logger.warn(message),
  }))
  const collaboration = new CollaborationService(paths.stateDir, hosts, {
    changed: ({ agent, threadId }) => {
      for (const session of clients.values()) {
        if (session.hello && session.origin !== 'agent') session.conn.send({ t: 'evt', name: 'collaboration.changed', payload: { agent, threadId } })
      }
    },
    working: (agent, threadId) => unfinished.isActive(agent, threadId),
    unavailable: (agent) => restarting.has(agent) ? 'The Agent is restarting. Try again shortly' : undefined,
    workEnded: () => notifyIdleWaiters(),
    warn: () => logger.warn('collaboration.store.io'),
  })
  const allRunners = [runner, ...collaboration.runners]
  const schedule = new ScheduleService(paths.stateDir, runner,
    (cwd) => broadcastAll({ t: 'evt', name: 'schedule.changed', payload: { cwd } satisfies ScheduleChangedEvent }),
    (message) => logger.warn(message),
    new ExpiringCreditChecker({
      async open(runtime) {
        if (restarting.has('codex')) throw new AgentHostError('agent_restarting', 'Agent 正在重启，请稍后重试')
        await hosts.codex.open({ ...runtime, requireSameConfiguration: true })
      },
      async request(method, params) {
        const host = hosts.codex.codexHost
        if (!host) throw new AgentHostError('agent_unavailable', 'Codex 尚未运行')
        return host.requestManaged(method, params)
      },
    }), Date.now, {
      changed: (event) => broadcastAll({ t: 'evt', name: 'schedule.continuation.changed', payload: event }),
      busy: (agent, threadId) => unfinished.isActive(agent, threadId) || attention.list().some((entry) => entry.agent === agent && entry.threadId === threadId &&
        (entry.approvals > 0 || entry.questions > 0)) || terminalManager().list().terminals.some((term) =>
        term.alive && term.agent?.kind === agent && term.agent.sessionId === threadId),
    })
  const limitEvents = new LimitEvents(schedule)
  const direct = new DirectListener({
    stateDir: paths.stateDir,
    log: (message) => logger.info(message),
    onSocket: (socket, peer) => acceptSocket(socket, 'direct', peer),
    onRevoked: (ids) => closeDirectSessions((session) => session.grantId !== undefined && ids.has(session.grantId), '授权已撤销'),
  })
  let nextClientId = 1
  let shuttingDown = false
  const chatActive = (includeTerminals: boolean) => Object.values(hosts).some((host) => host.activeTurns > 0)
    || (includeTerminals && terminalManager().hasWorkingAgent)
  const node = new NodeService({
    pauseProjectSchedules: (cwd) => {
      collaboration.disableProject(cwd)
      schedule.request('schedule.pauseProject', { cwd })
    },
    chatActive: () => chatActive(true),
    stateDir: paths.stateDir,
    customStateDir: paths.customStateDir,
    runDir: paths.runDir,
    ...(options.nodeScript ? { script: options.nodeScript } : {}),
    ...(options.nodeAutostartHost ? { autostartHost: options.nodeAutostartHost } : {}),
    log: (level, message) => (level === 'warn' ? logger.warn(message) : logger.info(message)),
    broadcast(name, payload, directPayload) {
      for (const session of clients.values()) {
        if (!session.hello || session.origin === 'agent') continue
        session.conn.send({ t: 'evt', name, payload: session.origin === 'direct' ? directPayload ?? payload : payload })
      }
    },
    send(clientId, name, payload) {
      const session = clients.get(clientId)
      if (!session?.hello) return false
      session.conn.send({ t: 'evt', name, payload })
      return true
    },
    directMembers: () => [...clients.values()].flatMap((session) => session.hello && session.nodeMember ? [session.nodeMember] : []),
    closeSessions: (match, reason) => closeDirectSessions(
      (session) => session.nodeMember !== undefined && match(session.nodeMember), reason),
  })

  const sendOk = (session: ClientSession, id: number, result: unknown): void => {
    if (!clients.has(session.id)) return
    session.conn.send({ t: 'res', id, ok: true, result: result === undefined ? null : result })
  }
  const sendErr = (session: ClientSession, id: number, code: string, message: string): void => {
    if (!clients.has(session.id)) return
    session.conn.send({ t: 'res', id, ok: false, error: { code, message } })
  }

  const replayDesktop = async (session: ClientSession, agent: AgentKind, id: number, sinceSeq: number): Promise<void> => {
    const host = hosts[agent]
    session.replaying.add(agent)
    try {
      const activity = quota.snapshot(agent, host, true)
      if (activity) session.conn.send(activity)
      let cursor: AgentReplayCursor | null = { sinceSeq }
      let truncated = false
      let sent = 0
      const replayedApprovals = new Set<number>()
      while (cursor) {
        const page = host.replayPage(cursor)
        truncated ||= page.truncated
        for (const { seq, msg } of page.events) {
          if (session.origin === 'direct' && !isRemoteAgentEvent(msg)) continue
          if (classifyJsonRpc(msg) === 'request') {
            if (replayedApprovals.has(seq)) continue
            replayedApprovals.add(seq)
          }
          if (!(await session.conn.whenWritable())) return
          session.conn.send({ t: 'codex.recv', seq, msg, replay: true, ...(agent === 'codex' ? {} : { agent }) })
          if (++sent % 64 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
        }
        if (!clients.has(session.id)) return
        if (hosts[agent] !== host || restarting.has(agent)) {
          return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
        }
        cursor = page.next ?? (host.lastSeq > page.lastSeq ? { sinceSeq: page.lastSeq } : null)
      }
      const snapshot = host.backgroundTaskSnapshot?.()
      if (snapshot) session.conn.send({ t: 'codex.recv', seq: null, msg: snapshot, agent, replay: true })
      session.attached.add(agent)
      sendOk(session, id, { lastSeq: host.lastSeq, truncated, accessModes: AGENT_CAPABILITIES[agent].accessModes })
    } finally {
      session.replaying.delete(agent)
    }
  }

  /** 错误帧必须写出后再 destroy，否则客户端只看得到断连。 */
  const fail = (session: ClientSession, code: string, message: string): void => {
    session.conn.send({ t: 'error', code, message })
    setTimeout(() => session.conn.close(), 40).unref()
  }

  /** 节点网关只转发提醒，无法确认下游手机是否在线，单独计数。 */
  const broadcastUi = <M extends 'ui.notify' | 'ui.open'>(name: M, payload: ServerParams<M>): ServerResult<M> => {
    let delivered = 0
    let forwarded = 0
    for (const session of clients.values()) {
      if (!session.hello || session.origin === 'agent') continue
      if (session.headless && name !== 'ui.notify') continue
      session.conn.send({ t: 'evt', name, payload })
      if (session.headless) forwarded++
      else delivered++
    }
    return forwarded > 0 ? { delivered, forwarded } : { delivered }
  }

  const workspaceContext = (session: ClientSession): WorkspaceContext => {
    session.workspace ??= {
      clientId: session.id,
      protocol: session.protocol,
      resolveRg: () => rgPlugin.executables(),
      claudeSessionId: (id, directory) => (hosts.claude.forThread(id) as ClaudeBridge).nativeSessionId?.(id, directory) ?? id,
      emit(name, payload) {
        if (clients.has(session.id)) session.conn.send({ t: 'evt', name, payload: payload ?? null })
      },
      onClose(cleanup) {
        session.cleanups.push(cleanup)
      },
      log(message) {
        logger.info(message)
      },
    }
    return session.workspace
  }

  const restartAgent = async (agent: AgentKind, openOptions: AgentOpenOptions, runtime: ScheduleRuntime, accountChanged = false) => {
    if (restarting.has(agent)) throw new AgentHostError('agent_restarting', 'Agent 正在重启，请稍后重试')
    schedule.cancelProfile(agent)
    limitEvents.clear(agent)
    restarting.add(agent)
    try {
      const stoppedPids = await hosts[agent].retire(accountChanged)
      if (shuttingDown) throw new AgentHostError('server_busy', 'daemon 正在退出')
      const next = createHost(agent)
      try {
        await next.open(openOptions)
        agentRuntimes[agent] = runtime
      } finally {
        if (shuttingDown) next.shutdown()
        else hosts[agent] = next
      }
      const { pid } = next.status()
      return { stoppedPids, ...(pid === undefined ? {} : { pid }) }
    } finally {
      restarting.delete(agent)
      notifyIdleWaiters()
    }
  }

  const handleReq = async (session: ClientSession, req: Req): Promise<void> => {
    const { id, method, params } = req
    // 关停期间升级器仍用 ping 等待旧实例退出。
    if (shuttingDown && method !== 'ping') return sendErr(session, id, 'server_busy', 'daemon 正在退出')
    const p = asRecord(params)
    // term.* 的 agent 是终端里要启动的 Agent 描述（对象），由终端模块自行校验，不参与 Agent 路由。
    const agent = method.startsWith('term.') ? parseAgent(undefined) : parseAgent(p?.agent)
    if (agent === null) {
      return sendErr(session, id, 'params', 'agent 只能是 codex、claude 或 pi')
    }
    if (session.origin === 'direct' && (ADMIN_METHODS.has(method) || isPluginManagementMethod(method))) {
      return sendErr(session, id, 'forbidden', `直连客户端不能调用 ${method}`)
    }
    if (session.origin === 'agent' && !AGENT_REQ_METHODS.has(method)) {
      return sendErr(session, id, 'forbidden', `qn 不允许调用 ${method}：只开放查询与界面提醒，命令请用 Agent 自己的工具执行`)
    }
    try {
      // 私有运行时可能比用户安装的 nvm/fnm 更早启动。新建进程时补找用户目录，不重启已有会话。
      if ((method === 'term.open' || method === 'run.start' || method === 'agent.probe' || method === 'codex.open') &&
          isPrivateRuntime(process.execPath)) extendDaemonPath()
      if (method.startsWith('preview.')) {
        if (session.origin !== 'direct') return sendErr(session, id, 'forbidden', 'Direct connection required')
        session.previews ??= new PreviewChannels()
        return sendOk(session, id, await session.previews.request(method, p))
      }
      if (method.startsWith('node.')) return sendOk(session, id, await node.handle(method, p, session))
      switch (method) {
        case 'server.stage': {
          if (!session.ensureClient) return sendErr(session, id, 'forbidden', 'Internal update method')
          const version = session.clientVersion
          if (!version || p?.abi !== SESSION_ABI || typeof p.sha256 !== 'string') return sendErr(session, id, 'params', 'Invalid runtime')
          stage({ version, builtAt: session.clientBuiltAt }, p.sha256)
          return sendOk(session, id, {})
        }
        case 'ping':
          return sendOk(session, id, {
            serverVersion: options.version, protocol: PROTOCOL_VERSION,
            ...(session.ensureClient && !staged ? { sessionAbi: SESSION_ABI } : {}),
            ...(staged ? {
              sessionVersion: staged.version,
              sessionAgents: Object.keys(runtimeFor),
              previousTurns: Object.values(hosts).reduce((total, h) => total + h.previousTurns, 0),
              previousTerminals: terminalManager().processRoots().terminals.filter(t => previousTerminals.has(t.termId)).length,
            } : {}),
            ...(options.builtAt !== undefined ? { builtAt: options.builtAt } : {}),
          })
        case PROJECT_BRIDGE.open:
          return sendOk(session, id, projectBridge.open(session.id, (frame) => session.conn.send(frame), paths.stateDir))
        case PROJECT_BRIDGE.installSkill:
          if (p?.agent === undefined) return sendErr(session, id, 'params', '请选择要安装项目 Skill 的 Agent。')
          return sendOk(session, id, await installProjectSkill(agent))
        case PROJECT_BRIDGE.call:
          if (session.origin !== 'ipc') return sendErr(session, id, 'forbidden', '项目 CLI 只接受目标机上的本机连接。')
          return sendOk(session, id, await projectBridge.call(session.id, p ?? {}))
        case PROJECT_BRIDGE.reply:
          projectBridge.reply(session.id, p ?? {})
          return sendOk(session, id, {})
        case PROJECT_BRIDGE.directory:
          return sendOk(session, id, await resolveBridgeDirectory(p ?? {}))
        case PROJECT_EXTRA_DIRS_METHOD:
          // 只改变之后启动的 Agent 进程；直连客户端本就能选完全访问，不额外收紧。
          return sendOk(session, id, { entries: projectExtraDirs.set(p?.entries) })
        case 'server.update': {
          if (session.origin !== 'direct') return sendErr(session, id, 'forbidden', '仅支持已授权的直连更新')
          if (!updater) return sendOk(session, id, { status: 'disabled' })
          try {
            return sendOk(session, id, await updater.offer(p?.manifest, p?.archive, p?.runtime))
          } catch {
            return sendErr(session, id, 'invalid_update', 'Server 更新包校验或暂存失败')
          }
        }
        case 'server.awaitIdle':
          if (!blocksUpgrade()) {
            idleWaiters.delete(session.id)
            return sendOk(session, id, {})
          }
          // 每个连接只等待一次，任务结束时唤醒。
          idleWaiters.set(session.id, id)
          return
        case 'system.metrics':
          return sendOk(session, id, await readSystemMetrics())
        case 'system.processes':
          return sendOk(session, id, await processSampler.read(() => {
            const term = terminalManager().processRoots()
            return {
              daemonPid: process.pid,
              terminals: term.terminals,
              spare: term.spare,
              agents: (['codex', 'claude', 'pi'] as const).map((kind) => ({ agent: kind, ...(hosts[kind].processRoots?.() ?? { pids: [], unattributed: 0 }) })),
            }
          }))
        case 'plugins.rgStatus':
          return sendOk(session, id, await rgPlugin.status(true))
        case 'plugins.ccusageRead': {
          const directory = session.origin === 'direct' || agent === 'pi' ? undefined
            : parseAgentConfigDir(p?.configDir, agent === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR')
          if (directory?.includes(',')) return sendOk(session, id, null)
          return sendOk(session, id, await readCcusage(agent, directory, p?.refresh === true, parseUsageTimeZone(p?.timeZone)))
        }
        case 'plugins.rgInstall':
          return sendOk(session, id, await rgPlugin.install(p?.info, p?.binary))
        case 'plugins.rgRemove':
          return sendOk(session, id, await rgPlugin.remove())
        case 'plugins.ccusageStatus':
          return sendOk(session, id, await ccusagePlugin.status(true))
        case 'plugins.ccusageInstall':
        case 'plugins.ccusageRemove': {
          const status = method === 'plugins.ccusageInstall'
            ? await ccusagePlugin.install(p?.info, p?.binary)
            : await ccusagePlugin.remove()
          // 安装后立即补读，避免沿用安装前的空结果。
          readCcusage = createManagedCcusageReader(ccusagePlugin, paths.runDir)
          return sendOk(session, id, status)
        }
        case 'plugins.codexInstalled': {
          if (restarting.has('codex')) return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
          const host = hosts.codex.codexHost
          if (!host) return sendErr(session, id, 'agent_unavailable', 'Codex 尚未运行')
          return sendOk(session, id, await host.listInstalledPlugins(p?.codexHome))
        }
        case 'fs.home':
          return sendOk(session, id, await fsHome())
        case 'fs.list': {
          if (typeof p?.path !== 'string' || p.path.length === 0) {
            return sendErr(session, id, 'params', 'fs.list 需要 path')
          }
          const result = await fsList({ path: p.path, ...(p.dirsOnly === true ? { dirsOnly: true } : {}) })
          return sendOk(session, id, result)
        }
        case 'codex.probe':
          return sendOk(session, id, { available: isCodexAvailable(p?.codexPath) })
        case 'agent.authStatus':
          return sendOk(session, id, await probeAgentAuth(agent, p ?? {}, session.origin === 'direct',
            hosts.codex.codexHost))
        case 'agent.install': {
          const params = parseInstallParams(p)
          if (!params) return sendErr(session, id, 'params', 'agent.install 需要有效的 agent 与安装源')
          if (installing.has(params.agent)) return sendErr(session, id, 'install_busy', '该 Agent 正在安装，请稍候')
          installing.add(params.agent)
          logger.info(`用户发起安装 ${params.agent}（${params.method ?? params.source}）`) // i18n-ignore: 仅进日志
          try {
            return sendOk(session, id, await installAgent(params))
          } catch (error) {
            if (!(error instanceof AgentInstallError)) throw error
            logger.warn(`安装 ${params.agent} 失败: ${error.code}`) // i18n-ignore: 仅进日志，不含安装程序原始输出
            return sendErr(session, id, error.code, error.message)
          } finally {
            installing.delete(params.agent)
            notifyIdleWaiters()
          }
        }
        case 'agent.update': {
          const params = parseUpdateParams(p)
          if (!params) return sendErr(session, id, 'params', 'agent.update 需要有效的 agent 与安装源')
          if (installing.has(params.agent)) return sendErr(session, id, 'update_busy', '该 Agent 正在安装或升级，请稍候')
          installing.add(params.agent)
          logger.info(`用户发起升级 ${params.agent}`) // i18n-ignore: 仅进日志
          try {
            const result = await updateAgent(params, agentUpdateDeps)
            logger.info(`升级 ${params.agent} ${result.ok ? '完成' : '未达到最新版本'}`) // i18n-ignore: 仅进日志，不含命令输出
            return sendOk(session, id, result)
          } catch (error) {
            if (!(error instanceof AgentUpdateError)) throw error
            logger.warn(`升级 ${params.agent} 失败: ${error.code}`) // i18n-ignore: 仅进日志，不含命令输出
            return sendErr(session, id, error.code, error.message)
          } finally {
            installing.delete(params.agent)
            notifyIdleWaiters()
          }
        }
        case 'agent.updates': {
          const params = parseUpdatesParams(p)
          if (!params) return sendErr(session, id, 'params', 'agent.updates 参数无效')
          // 与 agent.authStatus 一致：直连客户端不能指定要运行的程序路径。
          if (session.origin === 'direct' && Object.keys(params.paths).length > 0) {
            return sendErr(session, id, 'forbidden', '直连客户端不能指定 Agent 程序路径')
          }
          return sendOk(session, id, await agentUpdates.check(params))
        }
        case 'codex.accountSync': {
          const host = hosts.codex.codexHost
          if (agent !== 'codex' || !host) return sendErr(session, id, 'params', 'Invalid agent')
          const check = await host.checkAccount()
          if (p?.confirm === undefined || check.state !== 'changed' || p.confirm !== check.confirmation) {
            return sendOk(session, id, check)
          }
          // 复查后再判空闲，到标记重启之间不能让出事件循环。
          if (shuttingDown || host !== hosts.codex.codexHost || hosts.codex.draining || allRunners.some((item) => item.busyFor(agent)) || installing.has(agent) || !host.canRestartForAccount) {
            return sendErr(session, id, 'agent_busy', 'Codex 正在运行，请在任务结束后重试')
          }
          await restartAgent('codex', host.restartOptions, host.currentRuntime, true)
          return sendOk(session, id, { state: 'restarted' })
        }
        case 'agent.restart':
        case 'codex.open': {
          const restart = method === 'agent.restart'
          const sdk = agent === 'claude' && p?.claudeSdk === true
          if (restart && agent === 'claude' && !sdk) return sendErr(session, id, 'chat_unavailable', CLAUDE_CHAT_UNAVAILABLE)
          if (restart && p?.agent === undefined) return sendErr(session, id, 'params', '请选择要重启的 Agent')
          if (restarting.has(agent)) return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
          const codexPath = typeof p?.codexPath === 'string' ? p.codexPath : undefined
          const claudePath = typeof p?.claudePath === 'string' ? p.claudePath : undefined
          const piPath = typeof p?.piPath === 'string' ? p.piPath : undefined
          // 首次只读访问可能来自其他客户端，只有明确切换模式才撤销已有授权。
          const leavesSdk = agent === 'claude' && !sdk && (session.claudeSdk === true || p?.claudeSdk === false)
          const openOptions = {
            codexPath,
            claudePath,
            ...(piPath ? { piPath } : {}),
            ...(agent === 'codex' ? {
              codexHome: p?.codexHome,
              codexPromptSuggestions: session.origin === 'ipc' && p?.codexPromptSuggestions === true,
              codexBackgroundTasks: session.origin === 'ipc' && p?.codexBackgroundTasks === true,
            } : {}),
            ...(agent === 'claude' ? { claudeConfigDir: p?.claudeConfigDir, metadataOnly: !sdk, keepSdkMode: !sdk && !leavesSdk } : {}),
          }
          // 先校验目录，避免因无效设置中断正在运行的对话。
          const codexHome = parseAgentConfigDir(openOptions.codexHome, 'CODEX_HOME')
          const claudeConfigDir = parseAgentConfigDir(openOptions.claudeConfigDir, 'CLAUDE_CONFIG_DIR')
          const runtime = { codexPath, claudePath, piPath, codexHome, claudeConfigDir }
          if (restart) return sendOk(session, id, await restartAgent(agent, openOptions, runtime))
          if (!allRunners.every((item) => item.matchesOpen(agent, runtime))) {
            return sendErr(session, id, 'config_dir_busy', '后台发起的对话正在运行，请稍后切换 Agent 配置')
          }
          const host = hosts[agent]
          const structured = agent !== 'claude' || sdk
          if (structured && !sameScheduleRuntime(agent, agentRuntimes[agent] ?? {}, runtime)) limitEvents.clear(agent)
          const opened = await host.open(openOptions)
          if (structured) {
            schedule.cancelProfile(agent, runtime)
            agentRuntimes[agent] = runtime
          } else if (leavesSdk) {
            schedule.disableClaudeSdk()
          }
          if (agent === 'claude') session.claudeSdk = sdk
          return sendOk(session, id, {
            initialize: opened.initialize ?? null,
            lastSeq: opened.lastSeq,
            // codexVersion 是旧字段；agentVersion 对三个 agent 统一给出。
            ...(agent === 'codex' && opened.codexVersion
              ? { codexVersion: opened.codexVersion }
              : {}),
            ...(opened.agentVersion ? { agentVersion: opened.agentVersion } : {}),
            capabilities: host.codexHost
              ? { ...AGENT_CAPABILITIES.codex, promptSuggestions: host.codexHost.promptSuggestionsAvailable, backgroundTasks: host.codexHost.backgroundTasksAvailable }
              : host.claudeHost
                ? { ...AGENT_CAPABILITIES.claude, chat: sdk, historyPreview: sdk ? AGENT_CAPABILITIES.claude.historyPreview : undefined, ephemeralFork: host.claudeHost.ephemeralForkAvailable }
                : AGENT_CAPABILITIES[agent],
          })
        }
        case 'codex.attach': {
          if (restarting.has(agent)) return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
          if (typeof p?.sinceSeq !== 'number' || !Number.isFinite(p.sinceSeq)) {
            return sendErr(session, id, 'params', 'codex.attach 需要 sinceSeq')
          }
          const sinceSeq = Math.floor(p.sinceSeq)
          const previous = session.attachFlights.get(agent) ?? Promise.resolve()
          const task = previous.catch(() => undefined).then(() => {
            if (clients.has(session.id)) return replayDesktop(session, agent, id, sinceSeq)
          })
          session.attachFlights.set(agent, task)
          try {
            return await task
          } finally {
            if (session.attachFlights.get(agent) === task) session.attachFlights.delete(agent)
          }
        }
        case 'codex.replay': {
          if (restarting.has(agent)) return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
          if (typeof p?.sinceSeq !== 'number' || !Number.isSafeInteger(p.sinceSeq) ||
              (p.throughSeq !== undefined && !Number.isSafeInteger(p.throughSeq)) ||
              (p.approvalsAfter !== undefined && !Number.isSafeInteger(p.approvalsAfter))) {
            return sendErr(session, id, 'params', 'codex.replay 游标无效')
          }
          session.attached.add(agent)
          if (p.throughSeq === undefined) {
            const activity = quota.snapshot(agent, hosts[agent], true)
            if (activity) session.conn.send(activity)
          }
          // 手机网关逐页向目标请求，扩大 RPC 页以减少 WAN 往返。桌面仍逐条流式补发。
          const page = hosts[agent].replayPage({ sinceSeq: p.sinceSeq,
            ...(typeof p.throughSeq === 'number' ? { throughSeq: p.throughSeq } : {}),
            ...(typeof p.approvalsAfter === 'number' ? { approvalsAfter: p.approvalsAfter } : {}),
          }, 2 * 1024 * 1024)
          return sendOk(session, id, {
            ...page,
            events: session.origin === 'ipc' ? page.events : page.events.filter(({ msg }) => isRemoteAgentEvent(msg)),
            accessModes: AGENT_CAPABILITIES[agent].accessModes,
            ...(p.throughSeq === undefined ? { pendingInteractionIds: hosts[agent].pendingInteractionIds() } : {}),
            ...(p.throughSeq === undefined && hosts[agent].primary.backgroundTaskSnapshot
              ? { backgroundTaskSnapshot: hosts[agent].backgroundTaskSnapshot() } : {}),
          })
        }
        case 'codex.status': {
          const host = hosts[agent]
          const notifications = p?.notifications === true ? host.notificationSnapshot?.() : undefined
          const question = asRecord(p?.notificationQuestion)
          if (notifications && typeof question?.threadId === 'string' && typeof question.id === 'string') {
            notifications.questionPending = attention.questionPending(agent, question.threadId, question.id)
          }
          return sendOk(session, id, {
            ...(notifications ? { notifications } : {}),
            ...(agent === 'claude' && !session.claudeSdk && !host.activeTurns ? { running: false, activeTurns: 0 } : host.status()),
            ...(p?.chatActivity ? { chatActive: chatActive(p.chatActivity === 'all') } : {}),
            ...(host.codexHost && { threadRecovery: true as const }),
            ...(host.codexHost && host.codexHost.backgroundTasksAvailable ? { backgroundTasks: true } : {}),
          })
        }
        case 'codex.mcpReload': {
          const host = hosts.codex.codexHost
          if (restarting.has('codex') || !host) {
            return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
          }
          return sendOk(session, id, await host.reloadMcp(p?.codexHome))
        }
        case 'schedule.capabilities':
        case 'schedule.list':
        case 'schedule.preview':
        case 'schedule.upsert':
        case 'schedule.setEnabled':
        case 'schedule.runNow':
        case 'schedule.runs':
        case 'schedule.delete':
        case 'schedule.pauseProject':
        case 'schedule.continuation.get':
        case 'schedule.continuation.enable':
        case 'schedule.continuation.cancel':
          if (agent === 'claude' && !session.claudeSdk && (method === 'schedule.continuation.enable' ||
            (method === 'schedule.upsert' && asRecord(p?.cadence)?.frequency === 'once' && p?.claudeSdk !== true))) {
            return sendErr(session, id, 'chat_unavailable', CLAUDE_CHAT_UNAVAILABLE)
          }
          // Withdrawing trust from a project also ends what its chats may start.
          if (method === 'schedule.pauseProject') collaboration.disableProject(p?.cwd)
          return sendOk(session, id, schedule.request(method, p ?? {}))
        case 'collaboration.get':
          return sendOk(session, id, collaboration.get(agent, p?.threadId))
        case 'collaboration.set':
          if (agent === 'claude' && p?.enabled === true && !session.claudeSdk) return sendErr(session, id, 'chat_unavailable', CLAUDE_CHAT_UNAVAILABLE)
          return sendOk(session, id, collaboration.set(agent, p ?? {}))
        case 'collaboration.start':
          return sendOk(session, id, await collaboration.start(p ?? {}))
        case 'collaboration.read':
          return sendOk(session, id, await collaboration.read(p ?? {}))
        case 'collaboration.list':
          return sendOk(session, id, collaboration.list(p ?? {}))
        case 'translation.reply':
          return sendOk(session, id, translation.translateReply(agent, p ?? {}, note => {
            hubFor(agent).broadcastRecv(replay[agent].push(note).seq, note)
          }))
        case 'translation.read':
        case 'translation.configure':
        case 'translation.models':
        case 'translation.test':
        case 'translation.toggle':
        case 'translation.skip':
        case 'translation.clear':
        case 'translation.cancel':
          return sendOk(session, id, await translation.request(method, agent, p ?? {}, session.origin === 'ipc' && !session.headless))
        case 'thread.search':
        case 'thread.search.cancel':
          return sendOk(session, id, await contentSearch.request(session.id, p ?? {}, method === 'thread.search.cancel', {
            codexHome: parseAgentConfigDir(p?.codexHome, 'CODEX_HOME'),
            claudeConfigDir: parseAgentConfigDir(p?.claudeConfigDir, 'CLAUDE_CONFIG_DIR'),
          }))
        case 'thread.unread.list':
          return sendOk(session, id, { threads: unread.list(), tools: later.snapshot() })
        case 'thread.later.set': {
          if (typeof p?.threadId !== 'string' || !p.threadId || p.threadId.length > 1024 ||
              (p.at !== null && typeof p.at !== 'number')) return sendErr(session, id, 'params', '稍后处理参数无效')
          if (p.at !== null && (attention.list().some((item) => item.agent === agent && item.threadId === p.threadId) ||
            terminalManager().list().terminals.some((term) => term.agent?.kind === agent && term.agent.sessionId === p.threadId &&
              (term.status?.state === 'blocked' || term.status?.state === 'error')))) {
            return sendErr(session, id, 'params', '请先处理对话中的待办事项')
          }
          later.set(agent, p.threadId, p.at)
          return sendOk(session, id, later.snapshot())
        }
        case 'thread.attention.list':
          return sendOk(session, id, { threads: attention.list(), dismissed: attention.dismissed() })
        case 'thread.attention.dismiss': {
          const ids = Array.isArray(p?.questionIds) ? p.questionIds : []
          if (typeof p?.threadId !== 'string' || !p.threadId || !ids.length || ids.length > 64 ||
            !ids.every((id): id is string => typeof id === 'string' && !!id && id.length <= 1024)) {
            return sendErr(session, id, 'params', 'thread.attention.dismiss 需要 threadId 与 questionIds')
          }
          attention.dismiss(agent, p.threadId, ids)
          return sendOk(session, id, {})
        }
        case 'thread.unread.set': {
          if (typeof p?.threadId !== 'string' || !p.threadId || typeof p.unread !== 'boolean') {
            return sendErr(session, id, 'params', 'thread.unread.set 需要 threadId 与 unread')
          }
          const failedAt = typeof p.failedAt === 'number' && Number.isSafeInteger(p.failedAt) && p.failedAt > 0 ? p.failedAt : undefined
          return sendOk(session, id, { changed: setUnread(agent, p.threadId, p.unread, failedAt) })
        }
        case 'claude.statusline.publish': {
          const directory = parseAgentConfigDir(p?.directory, 'CLAUDE_CONFIG_DIR')
          if (!directory) return sendErr(session, id, 'params', 'claude.statusline.publish 需要配置目录')
          for (const host of hosts.claude.all) (host as ClaudeBridge).ingestStatusLine?.(directory, p?.windows)
          const context = statusLineContext(p?.context)
          if (context) terminalManager().ingestStatusLine(context)
          return sendOk(session, id, {})
        }
        case 'direct.reload':
          return sendOk(session, id, await direct.reload().then(afterDirectReload))
        case 'direct.status':
          return sendOk(session, id, direct.status())
        case 'ui.notify': {
          const body = typeof p?.body === 'string' ? p.body.trim().slice(0, 2000) : ''
          if (!body) return sendErr(session, id, 'params', 'ui.notify 需要 body')
          const title = typeof p?.title === 'string' ? p.title.trim().slice(0, 120) : ''
          return sendOk(session, id, broadcastUi('ui.notify', { body, ...(title ? { title } : {}) }))
        }
        case 'ui.open': {
          if (typeof p?.path !== 'string' || p.path.length === 0) {
            return sendErr(session, id, 'params', 'ui.open 需要 path')
          }
          return sendOk(session, id, broadcastUi('ui.open', {
            path: p.path,
            ...(positiveInt(p.line) ? { line: p.line } : {}),
            ...(positiveInt(p.column) ? { column: p.column } : {}),
          }))
        }
        case 'server.shutdown': {
          const requester = session.clientVersion
          // 多台电脑版本不同时，旧版会把新版 daemon 降级，双方随后来回替换，所有连接反复断开。
          const self: BuildInfo = options.builtAt === undefined
            ? { version: options.version } : { version: options.version, builtAt: options.builtAt }
          const candidate: BuildInfo = session.clientBuiltAt === undefined
            ? { version: requester ?? '' } : { version: requester ?? '', builtAt: session.clientBuiltAt }
          if (requester && isOlderBuild(candidate, staged ?? self)) {
            logger.info(`拒绝 v${requester} 替换当前 Server`) // i18n-ignore: 仅进日志
            return sendErr(session, id, 'server_newer', `目标机 Server v${options.version} 比请求方 v${requester} 新，已拒绝降级`)
          }
          const whenIdle = p?.whenIdle === true
          if (whenIdle && blocksUpgrade()) {
            return sendErr(session, id, 'server_busy', '有进行中的对话或终端，或有正在运行的配置，稍后可再次升级')
          }
          sendOk(session, id, {})
          const notice = requester && requester !== options.version
            ? `目标机 Server 正在从 v${options.version} 切换到 v${requester}`
            : '目标机 Server 正在重启'
          // i18n-ignore: 退出原因仅进日志
          scheduleShutdown(`server.shutdown${requester ? ` 请求方 v${requester}` : ''}`, whenIdle, { requester: session.id, notice })
          return
        }
        default: {
          const handler = workspaceHandlers.get(method)
          if (!handler) return sendErr(session, id, 'method', `未知方法: ${method}`)
          return sendOk(session, id, await handler(p ?? {}, workspaceContext(session)))
        }
      }
    } catch (err) {
      const code =
        err instanceof AgentHostError || err instanceof WorkspaceError || err instanceof NodeError ? err.code : 'internal'
      return sendErr(session, id, code, describe(err))
    }
  }

  const cleanup = (): void => {
    if (paths.socketFile) {
      try {
        fs.rmSync(paths.socketFile, { force: true })
      } catch {
        // socket 已不存在。
      }
    }
    removeDaemonJson(paths)
  }

  const shutdown = async (reason: string, farewell?: ShutdownFarewell): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info(`daemon 退出: ${reason}`) // i18n-ignore: 仅进日志
    if (farewell) {
      // 先告知其他客户端断开原因，后面的清理留出写出时间；请求方已收到 res，无需再通知。
      for (const session of clients.values()) {
        if (session.hello && session.id !== farewell.requester) {
          session.conn.send({ t: 'error', code: 'server_restart', message: farewell.notice })
        }
      }
    }
    updater?.stop()
    clearInterval(idleTimer)
    stopLogMaintenance()
    stopEventLoopProbe()
    // 尽早结束网关，接替的 daemon 才能沿用原端口。
    node.dispose()
    schedule.stop()
    runner.stop()
    collaboration.stop()
    // ensure 通过 IPC 判断旧服务是否退出。释放监听前等 Codex 交还写锁，避免新旧进程并发恢复。
    const codex = hosts.codex
    const stoppingCodex = farewell
      ? codex.shutdownForUpgrade().catch(() => logger.warn('升级时未能确认旧 Codex 进程退出')) // i18n-ignore: 仅进日志
      : codex.shutdown()
    hosts.claude.shutdown()
    hosts.pi.shutdown()
    later.close()
    terminalManager().onThreadReturn = undefined
    clearInterval(dailyCleanup)
    terminalManager().sendModes = undefined
    terminalManager().checkpoints = undefined
    terminalManager().setWorkEndedListener(undefined)
    terminalManager().shutdown()
    closeProcessScanner()
    await Promise.all([runs.shutdown(), stoppingCodex])
    server.close()
    void direct.close()
    for (const session of clients.values()) session.conn.close()
    clients.clear()
    cleanup()
    // 等 res/error 帧写出；定时器不引用事件循环，进程可自然退出。
    const timer = setTimeout(() => process.exit(0), 40)
    timer.unref()
  }

  const hasOtherWork = (): boolean =>
    staging || checkpoints.writing || allRunners.some((item) => item.blocksUpgrade) || restarting.size > 0 || installing.size > 0 ||
    Object.values(hosts).some((host) => host.activeTurns > 0 || host.hasPendingTurns || host.hasScheduledWork || !!host.backgroundTasks) ||
    runs.activeCount() > 0
  // 只有升级才允许回收已完成、可续接的 Agent，断线和工作树清理仍保护所有存活终端。
  const hasActiveWork = (): boolean => hasOtherWork() || terminalManager().activeCount > 0
  const blocksUpgrade = (): boolean => hasOtherWork() || terminalManager().blocksUpgrade || Object.values(hosts).some(h => h.hasPrivateSessions)

  const notifyIdleWaiters = (): void => {
    if (shuttingDown || idleWaiters.size === 0 || blocksUpgrade()) return
    for (const [clientId, requestId] of idleWaiters) {
      const session = clients.get(clientId)
      if (session) sendOk(session, requestId, {})
    }
    idleWaiters.clear()
  }
  terminalManager().onThreadReturn = (agent, threadId) => {
    later.set(agent, threadId, null)
    schedule.cancelConversation(agent, threadId)
  }
  terminalManager().setWorkEndedListener(notifyIdleWaiters)
  if (options.prepareTerminalHost && process.platform === 'win32') void conptyHost().prepare()

  const scheduleShutdown = (reason: string, whenIdle = false, farewell?: ShutdownFarewell): void => {
    // 先让 shutdown 的 res 帧送达调用方（ensure --replace 会等这个响应）。
    setTimeout(() => {
      if (!whenIdle || !blocksUpgrade()) void shutdown(reason, farewell)
    }, 100).unref()
  }

  const updater = options.nodeScript && updatePublicKey ? new ServerUpdater({
    paths, script: options.nodeScript, trusted: updatePublicKey,
    current: { version: options.version, builtAt: options.builtAt },
    enabled: () => !shuttingDown && (direct.listening || node.enabled),
    busy: blocksUpgrade, stage,
    warn: (message) => logger.warn(message),
  }) : undefined
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  let idleSince: number | null = null
  const idleTimer = setInterval(() => {
    // 少数待启动任务失败时没有结束事件，复用原有定时器补查。
    notifyIdleWaiters()
    if (pendingStage && blocksUpgrade()) stage(pendingStage.build, pendingStage.sha256)
    if (staged && !staging && !shuttingDown) {
      for (const host of Object.values(hosts)) if (!allRunners.some((item) => item.busyFor(host.agent))) host.drain()
    }
    updater?.tick()
    // 开着直连时 daemon 就是对外服务，不能空闲退出（否则远端客户端无处可连）。
    // 终端和运行配置归 daemon 所有，断线期间也要保留。
    // 账户节点启用时本机同样要对外服务。
    const idle = clients.size === 0 && !direct.listening && !node.enabled && !schedule.keepAlive && !hasActiveWork()
    if (!idle) {
      idleSince = null
      return
    }
    if (idleSince === null) {
      idleSince = Date.now()
      return
    }
    if (Date.now() - idleSince >= idleTimeoutMs) void shutdown('空闲超时')
  }, options.idleCheckMs ?? DEFAULT_IDLE_CHECK_MS)
  idleTimer.unref()

  server.on('error', (err: Error) => logger.warn(`IPC server error: ${err.message}`))
  const acceptSocket = (socket: net.Socket, origin: 'ipc' | 'direct', peer?: string): void => {
    const id = nextClientId++
    let session!: ClientSession
    const conn = attachFramedStream(new SocketStream(socket), {
      onMessage(raw: unknown) {
        if (!session.hello) {
          let grantId: string | null = null
          let viaAgentToken = false
          let nodeMember: string | null = null
          const check = origin === 'ipc'
            ? checkHello(raw, {
                authorize: (candidate) => {
                  if (sameToken(candidate, token)) return true
                  viaAgentToken = sameToken(candidate, agentToken)
                  if (viaAgentToken) return true
                  // 节点网关把账户成员的直连原样接到本地管道，凭节点签发的授权按直连对待。
                  nodeMember = node.matchGrant(candidate)
                  return nodeMember !== null
                },
              })
            : checkHello(raw, {
                authorize: (candidate) => {
                  if (peer && direct.isLocked(peer)) return false
                  grantId = direct.authorize(candidate, peer ?? '')
                  return grantId !== null
                },
              })
          if (!check.ok) {
            if (origin === 'direct') logger.warn(`直连 ${peer ?? '?'} 握手失败: ${check.message}`) // i18n-ignore: 仅进日志
            else if (check.code === 'auth' && restoreToken(paths, token)) {
              logger.warn('token 文件缺失或不一致，已恢复') // i18n-ignore: 仅进日志
            }
            fail(session, check.code, check.message)
            return
          }
          if (grantId) session.grantId = grantId
          if (viaAgentToken) session.origin = 'agent'
          if (nodeMember !== null) {
            session.origin = 'direct'
            session.nodeMember = nodeMember
            logger.info(`节点直连已接入（成员 ${nodeMember}）`) // i18n-ignore: 仅进日志
          }
          if (session.origin === 'ipc' && check.client.name === NODE_GATEWAY_CLIENT) session.headless = true
          if (session.origin === 'ipc' && check.client.name === 'qingcode-next-ensure') session.ensureClient = true
          session.clientVersion = check.client.version
          if (check.client.builtAt !== undefined) session.clientBuiltAt = check.client.builtAt
          session.protocol = check.protocol
          if (origin === 'direct') logger.info(`直连 ${peer ?? '?'} 已接入（授权 ${grantId ?? '?'}）`) // i18n-ignore: 仅进日志
          session.hello = true
          if (session.nodeMember) node.linksChanged()
          // 只压缩下行：回复和历史都从这里发出，上行基本是短请求和已压缩的图片。
          const compressed = asRecord(raw)?.compression
          const compress = Array.isArray(compressed) && compressed.includes(COMPRESSION)
          session.conn.send({
            t: 'welcome',
            protocol: check.protocol,
            serverVersion: options.version,
            ...(options.builtAt !== undefined ? { builtAt: options.builtAt } : {}),
            pid: process.pid,
            ...(compress ? { compression: COMPRESSION } : {}),
          })
          if (compress) {
            session.conn.compress(deflateCodec)
            session.remote = true
          }
          return
        }
        const parsed = parseClientMessage(raw)
        if (!parsed) {
          fail(session, 'protocol', '无法识别的消息')
          return
        }
        if (parsed.t === 'hello') return
        if (parsed.t === 'req') {
          void handleReq(session, parsed)
          return
        }
        // qn 连接不经手 Agent 官方协议：codex.send 直接断开，避免借此代答审批或改会话参数。
        if (session.origin === 'agent') {
          fail(session, 'forbidden', 'qn 连接不能收发 Agent 协议消息')
          return
        }
        const agent = parsed.agent ?? 'codex'
        let msg = asRecord(parsed.msg)
        if (msg?.method === 'skills/list') {
          const params = asRecord(msg.params)
          msg = { ...msg, params: {
            ...params,
            // SSH 项目可能保存 `/D:/code/repo`，不转成本机路径就读不到项目技能，只剩用户级技能。
            ...(Array.isArray(params?.cwds)
              ? { cwds: params.cwds.map((cwd: unknown) => typeof cwd === 'string' ? nativeAgentCwd(cwd) : cwd) } : {}),
            // 同一个桥同时服务 SDK 和终端两种客户端，由 daemon 标明按哪种方式列技能，不采信客户端自带的值。
            ...(agent === 'claude' ? { qingcodeTerminal: !session.claudeSdk } : {}),
          } }
        }
        const turn = isJsonRpcRequest(msg) ? turnLogFields(msg) : undefined
        if (isJsonRpcRequest(msg)) {
          attention.submitting(agent, session.id, msg)
          const threadId = asRecord(msg.params)?.threadId
          if ((msg.method === 'turn/start' || msg.method === 'turn/steer') && typeof threadId === 'string') later.set(agent, threadId, null)
          if (typeof threadId === 'string' && (msg.method === 'turn/start' || msg.method === 'turn/steer' ||
            msg.method === 'thread/archive' || msg.method === 'thread/delete')) schedule.cancelConversation(agent, threadId)
        }
        if (isJsonRpcRequest(msg) && msg.method === 'turn/interrupt') {
          const threadId = asRecord(msg.params)?.threadId
          if (typeof threadId === 'string') {
            unfinished.forget(agent, threadId)
            limitEvents.interrupt(agent, threadId)
            collaboration.stopChildren(agent, threadId)
          }
        }
        if (turn) logger.info(`turn.received agent=${agent} ${turn} transport=${session.origin}`)
        if (agent === 'claude' && !session.claudeSdk && isJsonRpcRequest(msg) &&
            !metadataMethod(msg.method, asRecord(msg.params) ?? {})) {
          hubFor(agent).send(session.id, { t: 'codex.recv', seq: null, msg: { id: msg.id, error: UNAVAILABLE } })
        } else if (msg && classifyJsonRpc(msg) === 'request' && runner.blocksClientRequest(agent, msg)) {
          hubFor(agent).send(session.id, { t: 'codex.recv', seq: null, msg: {
            id: msg.id, error: { code: SCHEDULE_THREAD_BUSY, message: SCHEDULE_THREAD_BUSY_MESSAGE },
          } })
        } else hosts[agent].handleClientMessage(session.id, msg ? collaboration.withGuide(agent, msg) : parsed.msg, session.origin === 'direct', parsed.historyPageSize,
          session.remote ? REMOTE_HISTORY_PAGE_BYTES : undefined)
      },
      onClose() {
        clients.delete(id)
        session.previews?.close()
        node.clientClosed(id)
        if (session.nodeMember) node.linksChanged()
        projectBridge.close(id)
        idleWaiters.delete(id)
        for (const host of Object.values(hosts)) host.detach(id)
        contentSearch.close(session.id)
        for (const cleanup of session.cleanups.splice(0)) {
          try {
            cleanup()
          } catch (err) {
            logger.warn(`连接清理失败: ${describe(err)}`) // i18n-ignore: 仅进日志
          }
        }
      },
    })
    session = {
      id,
      socket,
      conn,
      hello: false,
      attached: new Set(),
      replaying: new Set(),
      attachFlights: new Map(),
      cleanups: [],
      origin,
      ...(peer !== undefined ? { peer } : {}),
    }
    clients.set(id, session)
    // 直连未完成握手的连接限时，避免空连接占位。
    if (origin === 'direct') {
      setTimeout(() => {
        if (clients.get(id) === session && !session.hello) fail(session, 'auth', 'hello 超时')
      }, HELLO_TIMEOUT_MS).unref()
    }
  }
  server.on('connection', (socket: net.Socket) => acceptSocket(socket, 'ipc'))

  const closeDirectSessions = (match: (session: ClientSession) => boolean, reason: string): void => {
    for (const session of clients.values()) {
      if (session.origin === 'direct' && match(session)) fail(session, 'auth', reason)
    }
  }
  const afterDirectReload = <T>(status: T): T => {
    // 节点网关转接的会话不受直连开关影响。
    if (!direct.listening) closeDirectSessions((session) => session.nodeMember === undefined, '直连已关闭')
    return status
  }
  await direct.reload().then(afterDirectReload)
  await node.start()

  process.on('SIGINT', () => { void shutdown('SIGINT') })
  process.on('SIGTERM', () => { void shutdown('SIGTERM') })
  return 'started'
}

async function listenSingleInstance(paths: ServerPaths): Promise<net.Server | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await canConnect(paths.endpoint, 600)) return null
    if (paths.socketFile) {
      try {
        fs.rmSync(paths.socketFile, { force: true })
      } catch {
        // 陈旧 socket 删除失败时让 listen 自己报错。
      }
    }
    const server = net.createServer()
    const result = await tryListen(server, paths.endpoint)
    if (result === true) return server
    if (result === 'inuse') {
      if (await canConnect(paths.endpoint, 600)) return null
      continue
    }
    throw new Error(`监听本地 IPC 失败: ${result}`)
  }
  throw new Error('监听本地 IPC 失败: 重试次数耗尽')
}

function tryListen(server: net.Server, endpoint: string): Promise<true | 'inuse' | string> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException): void => {
      server.removeListener('listening', onListening)
      resolve(err.code === 'EADDRINUSE' || err.code === 'EACCES' ? 'inuse' : err.message)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolve(true)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen({ path: endpoint })
  })
}

function canConnect(endpoint: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: boolean): void => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }
    const socket = net.createConnection({ path: endpoint })
    timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

/** 写 qn 启动脚本并把连接信息放进本进程环境：之后拉起的 Agent 与终端都会继承。 */
function prepareAgentCli(paths: ServerPaths, agentToken: string, logger: Logger): void {
  const script = process.argv[1]
  if (!script) return
  try {
    const { binDir, cli } = installShim(paths.runDir, {
      execPath: process.execPath,
      script,
      electronAsNode: process.env.ELECTRON_RUN_AS_NODE === '1',
    })
    applyAgentEnv(process.env, { endpoint: paths.endpoint, token: agentToken, binDir, cli })
  } catch (err) {
    logger.warn(`准备 qn 命令失败: ${describe(err)}`)
  }
}

function sameToken(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== 'string') return false
  const left = Buffer.from(candidate, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

function positiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
