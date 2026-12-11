import { timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import {
  PROTOCOL_VERSION,
  DELEGATION,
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
  type ServerMessage,
  AGENT_CAPABILITIES,
} from '@qn/protocol'
import {
  AgentHostError,
  parseAgentConfigDir,
  type AgentHost,
  type AgentHostHub,
} from './agentHost'
import { CodexHost, isCodexAvailable } from './codexHost'
import { applyAgentEnv, installShim, newAgentToken } from './agentctl/env'
import { AGENT_REQ_METHODS } from './agentctl/policy'
import { SCHEDULE_THREAD_BUSY, SCHEDULE_THREAD_BUSY_MESSAGE } from './agentRpcError'
import { ClaudeBridge, CLAUDE_CHAT_UNAVAILABLE } from './claude/bridge'
import { createCcusagePlugin, createManagedCcusageReader } from './ccusage'
import { createPiHost } from './pi/host'
import { DirectListener } from './direct/listener'
import { fsHome, fsList } from './fs'
import { Logger, turnLogFields } from './log'
import {
  ensureRunDir,
  readOrCreateToken,
  removeDaemonJson,
  resolvePaths,
  writeDaemonJson,
  type ServerPaths,
} from './paths'
import { SocketStream } from './socketStream'
import { readSystemMetrics } from './systemMetrics'
import { closeProcessScanner, createProcessSampler, defaultProcessSamplerDeps } from './processScan'
import { checkHello } from './validation'
import { isOlderBuild, type BuildInfo } from './versionOrder'
import { WorkspaceError, createWorkspaceHandlers, type WorkspaceContext } from './workspace/index'
import { RunManager } from './workspace/run/manager'
import { createWorktreeService } from './workspace/git/worktree'
import { terminalManager } from './terminal/index'
import { createTerminalDelegationTools, terminalDelegationReleaseCommand } from './terminal/delegationTools'
import { conptyHost } from './terminal/windowsConptyHost'
import { UnreadStore } from './unreadStore'
import { ThreadAttention } from './threadAttention'
import { isScheduleClient, ScheduleRunner } from './schedule/runner'
import { ScheduleService } from './schedule/service'
import { createDelegationGit } from './delegation/gitOps'
import { DelegationRunner, isDelegationClient } from './delegation/runner'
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
import { ProjectExtraDirs } from './projectDirs'
import { installProjectSkill } from './projectSkill'

export interface DaemonOptions {
  stateDir?: string
  version: string
  /** 构建时间（毫秒）；源码直跑时没有 */
  builtAt?: number
  idleTimeoutMs?: number
  idleCheckMs?: number
  /** Windows 上启动后在后台编译终端宿主 exe，让首次打开终端也不必等 PowerShell 编译；测试不开启。 */
  prepareTerminalHost?: boolean
}

export type DaemonOutcome = 'started' | 'existing'

interface ClientSession {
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
  /** hello 中声明的客户端版本与构建时间，用于拒绝旧版发起的降级替换。 */
  clientVersion?: string
  clientBuiltAt?: number
  /** 本连接协商后的协议号；以后升协议时按它决定对旧客户端的行为。 */
  protocol?: number
}

// 管理方法和状态栏写入仅接受持有主 token 的 IPC 连接。
const ADMIN_METHODS = new Set([
  'server.shutdown', 'direct.reload', 'direct.status', 'claude.statusline.publish',
  'codex.mcpReload',
  'agent.restart', 'agent.install', 'agent.update',
  PROJECT_BRIDGE.installSkill,
])

// 派发方法默认只给本机 IPC；桌面经 SSH 开启直连时自建的授权带 delegation，可经 TLS 直连调用。
const DELEGATION_METHODS: ReadonlySet<string> = new Set([
  DELEGATION.run, DELEGATION.send, DELEGATION.stop, DELEGATION.read, DELEGATION.list, DELEGATION.diff, DELEGATION.cleanup,
  DELEGATION.repo, DELEGATION.bundle, DELEGATION.importBundle, DELEGATION.applyPatch, DELEGATION.applyAtWorker,
  DELEGATION.approve,
])

interface ShutdownFarewell {
  /** 发起替换的连接，已经收到 res，不再重复通知。 */
  requester: number
  notice: string
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_IDLE_CHECK_MS = 5_000
const HELLO_TIMEOUT_MS = 10_000

export async function runDaemon(options: DaemonOptions): Promise<DaemonOutcome> {
  const paths = resolvePaths(options.stateDir)
  const rgPlugin = new RgPlugin(paths.stateDir)
  const ccusagePlugin = createCcusagePlugin(paths.stateDir)
  let readCcusage = createManagedCcusageReader(ccusagePlugin)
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
  const worktrees = createWorktreeService(paths.stateDir, () => hasActiveWork())
  const workspaceHandlers = createWorkspaceHandlers(runs, worktrees.handlers)
  const clients = new Map<number, ClientSession>()
  const projectBridge = new ProjectBridge()
  terminalManager().setDelegationTools(async (agent, handle, version) => {
    const extras = await createTerminalDelegationTools(paths.stateDir, agent, handle, version).catch(() => undefined)
    return {
      ...extras,
      args: extras?.args ?? [],
      env: { ...extras?.env, QINGCODE_TERMINAL_DELEGATION: handle },
      onExit: terminalDelegationReleaseCommand(paths.stateDir),
    }
  })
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
    (payload) => broadcastAll({ t: 'evt', name: 'thread.attention.changed', payload }), (message) => logger.warn(message), Date.now,
    (threadId, cursor, limit) => {
      const host = hosts.codex
      if (!(host instanceof CodexHost)) return Promise.resolve(null)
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
  const quota = new QuotaActivity()
  const replay = { codex: new ReplayBuffer(), claude: new ReplayBuffer(), pi: new ReplayBuffer() }
  const restarting = new Set<AgentKind>()
  // 同一 Agent 同时只跑一次 npm 安装或官方升级（agent.install 与 agent.update 共用），避免并发写同一全局目录。
  const installing = new Set<AgentKind>()
  // agent.updates 的最新版本缓存落盘在状态目录，同一 daemon 内共用并合并并发查询。
  // system.processes 的采样器：并发请求共用在途扫描，上一次快照作为 CPU 基线。
  const processSampler = createProcessSampler(defaultProcessSamplerDeps(
    (error) => logger.warn(`进程扫描失败: ${error instanceof Error ? error.message : 'unknown'}`), // i18n-ignore: 仅进日志
  ))
  const updatesDeps = defaultUpdatesDeps(paths.stateDir, (message) => logger.info(message))
  const agentUpdates = createUpdatesChecker(updatesDeps)
  const agentUpdateDeps = defaultUpdateDeps(agentUpdates, updatesDeps)
  // 每个 agent 的 codex.recv 必须带上自己的 agent（缺省等同 codex），否则客户端无法分流。
  const hubFor = (agent: AgentKind): AgentHostHub => ({
    replay: replay[agent],
    send(clientId, msg) {
      if (isScheduleClient(clientId) && msg.t === 'codex.recv') {
        runner.receiveResponse(agent, msg.msg)
        return
      }
      if (isDelegationClient(clientId) && msg.t === 'codex.recv') {
        delegation.receiveResponse(clientId, agent, msg.msg)
        return
      }
      const session = clients.get(clientId)
      if (session?.hello) {
        if (session.origin === 'direct' && msg.t === 'codex.recv' && msg.seq !== null && !isRemoteAgentEvent(msg.msg)) return
        session.conn.send(
          agent === 'codex' || msg.t !== 'codex.recv' ? msg : { ...msg, agent },
        )
      }
    },
    broadcastRecv(seq, msg) {
      runner.receive(agent, msg)
      delegation.receive(agent, msg)
      attention.observe(agent, msg)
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
        quota.clear(agent)
        runner.exited(agent)
        delegation.exited(agent)
      }
      broadcastAll({ t: 'evt', name, payload: payload ?? null })
      if (name === 'codex.exited') notifyIdleWaiters()
    },
    log(message, level) {
      if (level === 'warn') logger.warn(message)
      else logger.info(message)
    },
  })
  const createHost = (agent: AgentKind): AgentHost => {
    const hub = hubFor(agent)
    const hostOptions = { stateDir: paths.stateDir, extraDirs: projectExtraDirs }
    if (agent === 'codex') return new CodexHost(hub, hostOptions)
    if (agent === 'pi') return createPiHost(hub, hostOptions)
    return new ClaudeBridge(hub, paths.stateDir)
  }
  const hosts: Record<AgentKind, AgentHost> = {
    codex: createHost('codex'), claude: createHost('claude'), pi: createHost('pi'),
  }
  const runner = new ScheduleRunner(hosts, () => notifyIdleWaiters())
  const delegation = new DelegationRunner(paths.stateDir, hosts,
    (task) => broadcastUi(DELEGATION.update, task),
    () => logger.warn('派发任务记录读写失败'),
    worktrees, () => notifyIdleWaiters(), terminalManager())
  const delegationGit = createDelegationGit(paths.stateDir)
  const schedule = new ScheduleService(paths.stateDir, runner,
    (cwd) => broadcastAll({ t: 'evt', name: 'schedule.changed', payload: { cwd } satisfies ScheduleChangedEvent }),
    (message) => logger.warn(message))
  const direct = new DirectListener({
    stateDir: paths.stateDir,
    log: (message) => logger.info(message),
    onSocket: (socket, peer) => acceptSocket(socket, 'direct', peer),
    onRevoked: (ids) => closeDirectSessions((session) => session.grantId !== undefined && ids.has(session.grantId), '授权已撤销'),
  })
  let nextClientId = 1
  let shuttingDown = false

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

  /** 界面事件只发给真正的界面客户端（桌面/直连），不回发给 qn 连接。 */
  const broadcastUi = (name: string, payload: unknown): number => {
    let delivered = 0
    for (const session of clients.values()) {
      if (!session.hello || session.origin === 'agent') continue
      session.conn.send({ t: 'evt', name, payload })
      delivered++
    }
    return delivered
  }

  const workspaceContext = (session: ClientSession): WorkspaceContext => {
    session.workspace ??= {
      clientId: session.id,
      resolveRg: () => rgPlugin.executables(),
      terminalDelegationOwner: () => projectBridge.terminalOwner(session.id),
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
    if (session.origin === 'direct' && (ADMIN_METHODS.has(method) || isPluginManagementMethod(method) ||
        (DELEGATION_METHODS.has(method) && !direct.allowsDelegation(session.grantId)))) {
      return sendErr(session, id, 'forbidden', `直连客户端不能调用 ${method}`)
    }
    if (session.origin === 'agent' && !AGENT_REQ_METHODS.has(method)) {
      return sendErr(session, id, 'forbidden', `qn 不允许调用 ${method}：只开放查询与界面提醒，命令请用 Agent 自己的工具执行`)
    }
    try {
      switch (method) {
        case 'ping':
          return sendOk(session, id, {
            serverVersion: options.version, protocol: PROTOCOL_VERSION,
            ...(options.builtAt !== undefined ? { builtAt: options.builtAt } : {}),
          })
        case PROJECT_BRIDGE.open:
          if (p?.terminalOwner !== undefined) {
            return sendOk(session, id, projectBridge.openTerminal(session.id, (frame) => session.conn.send(frame), p.terminalOwner))
          }
          if (p?.delegation === true && p.agent === undefined) return sendErr(session, id, 'params', '请选择主控 Agent。')
          return sendOk(session, id, projectBridge.open(session.id, (frame) => session.conn.send(frame), paths.stateDir,
            p?.delegation === true ? agent : undefined))
        case PROJECT_BRIDGE.installSkill:
          if (p?.agent === undefined) return sendErr(session, id, 'params', '请选择要安装项目 Skill 的 Agent。')
          return sendOk(session, id, await installProjectSkill(agent))
        case PROJECT_BRIDGE.call:
          if (session.origin !== 'ipc') return sendErr(session, id, 'forbidden', '项目 CLI 只接受目标机上的本机连接。')
          if (p?.kind === 'terminalDelegationRelease' && typeof p.terminal === 'string') {
            terminalManager().releaseTerminalDelegation(p.terminal)
            return sendOk(session, id, {})
          }
          return sendOk(session, id, await projectBridge.call(session.id, p ?? {}, (handle) => terminalManager().terminalDelegation(handle)))
        case PROJECT_BRIDGE.reply:
          projectBridge.reply(session.id, p ?? {})
          return sendOk(session, id, {})
        case PROJECT_BRIDGE.directory:
          return sendOk(session, id, await resolveBridgeDirectory(p ?? {}))
        case PROJECT_EXTRA_DIRS_METHOD:
          // 只改变之后启动的 Agent 进程；直连客户端本就能选完全访问，不额外收紧。
          return sendOk(session, id, { entries: projectExtraDirs.set(p?.entries) })
        case 'server.awaitIdle':
          if (!hasActiveWork()) {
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
          readCcusage = createManagedCcusageReader(ccusagePlugin)
          return sendOk(session, id, status)
        }
        case 'plugins.codexInstalled': {
          if (restarting.has('codex')) return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
          const host = hosts.codex
          if (!(host instanceof CodexHost)) return sendErr(session, id, 'agent_unavailable', 'Codex 尚未运行')
          return sendOk(session, id, await host.listInstalledPlugins(p?.codexHome))
        }
        case 'fs.home':
          return sendOk(session, id, fsHome())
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
            hosts.codex instanceof CodexHost ? hosts.codex : undefined))
        case 'agent.install': {
          const params = parseInstallParams(p)
          if (!params) return sendErr(session, id, 'params', 'agent.install 需要有效的 agent 与安装源')
          if (installing.has(params.agent)) return sendErr(session, id, 'install_busy', '该 Agent 正在安装，请稍候')
          installing.add(params.agent)
          logger.info(`用户发起安装 ${params.agent}（${params.source}）`) // i18n-ignore: 仅进日志
          try {
            return sendOk(session, id, await installAgent(params))
          } catch (error) {
            if (!(error instanceof AgentInstallError)) throw error
            logger.warn(`安装 ${params.agent} 失败: ${error.code}`) // i18n-ignore: 仅进日志，不含 npm 原始输出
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
        case 'agent.restart':
        case 'codex.open': {
          const restart = method === 'agent.restart'
          if (restart && agent === 'claude') return sendErr(session, id, 'chat_unavailable', CLAUDE_CHAT_UNAVAILABLE)
          if (restart && p?.agent === undefined) return sendErr(session, id, 'params', '请选择要重启的 Agent')
          if (restarting.has(agent)) return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
          const codexPath = typeof p?.codexPath === 'string' ? p.codexPath : undefined
          const claudePath = typeof p?.claudePath === 'string' ? p.claudePath : undefined
          const piPath = typeof p?.piPath === 'string' ? p.piPath : undefined
          const openOptions = {
            codexPath,
            claudePath,
            ...(piPath ? { piPath } : {}),
            ...(agent === 'codex' ? {
              codexHome: p?.codexHome,
              codexPromptSuggestions: session.origin === 'ipc' && p?.codexPromptSuggestions === true,
              codexBackgroundTasks: session.origin === 'ipc' && p?.codexBackgroundTasks === true,
            } : {}),
            ...(agent === 'claude' ? { claudeConfigDir: p?.claudeConfigDir } : {}),
          }
          // 先校验目录，避免因无效设置中断正在运行的对话。
          const codexHome = parseAgentConfigDir(openOptions.codexHome, 'CODEX_HOME')
          const claudeConfigDir = parseAgentConfigDir(openOptions.claudeConfigDir, 'CLAUDE_CONFIG_DIR')
          if (restart) {
            restarting.add(agent)
            try {
              await hosts[agent].retire()
              if (shuttingDown) return sendErr(session, id, 'server_busy', 'daemon 正在退出')
              const next = createHost(agent)
              try {
                await next.open(openOptions)
              } finally {
                if (shuttingDown) next.shutdown()
                else hosts[agent] = next
              }
              return sendOk(session, id, {})
            } finally {
              restarting.delete(agent)
              notifyIdleWaiters()
            }
          }
          if (!runner.matchesOpen(agent, {
            codexPath, claudePath, piPath, codexHome, claudeConfigDir,
          })) return sendErr(session, id, 'config_dir_busy', '定时任务正在运行，请稍后切换 Agent 配置')
          if (!delegation.matchesOpen(agent, { codexPath, claudePath, piPath, codexHome, claudeConfigDir })) {
            return sendErr(session, id, 'config_dir_busy', '派发任务正在运行，请稍后切换 Agent 配置')
          }
          const host = hosts[agent]
          const opened = await host.open(openOptions)
          return sendOk(session, id, {
            initialize: opened.initialize ?? null,
            lastSeq: opened.lastSeq,
            // codexVersion 是旧字段；agentVersion 对三个 agent 统一给出。
            ...(agent === 'codex' && opened.codexVersion
              ? { codexVersion: opened.codexVersion }
              : {}),
            ...(opened.agentVersion ? { agentVersion: opened.agentVersion } : {}),
            capabilities: host instanceof CodexHost
              ? { ...AGENT_CAPABILITIES.codex, promptSuggestions: host.promptSuggestionsAvailable, backgroundTasks: host.backgroundTasksAvailable }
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
            ...(p.throughSeq === undefined && hosts[agent].backgroundTaskSnapshot
              ? { backgroundTaskSnapshot: hosts[agent].backgroundTaskSnapshot() } : {}),
          })
        }
        case 'codex.status': {
          const host = hosts[agent]
          return sendOk(session, id, {
            ...(agent === 'claude' ? { running: false, activeTurns: 0 } : host.status()),
            ...(host instanceof CodexHost && host.backgroundTasksAvailable ? { backgroundTasks: true } : {}),
          })
        }
        case 'codex.mcpReload': {
          const host = hosts.codex
          if (restarting.has('codex') || !(host instanceof CodexHost)) {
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
          return sendOk(session, id, schedule.request(method, p ?? {}))
        case DELEGATION.run:
          if (restarting.has(agent)) return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
          return sendOk(session, id, await delegation.run(p ?? {}))
        case DELEGATION.terminalGuide: {
          const owner = projectBridge.terminalOwner(session.id)
          if (!owner || typeof p?.termId !== 'string' || !terminalManager().terminalDelegationHandle(p.termId, owner)) {
            return sendErr(session, id, 'forbidden', '请重新打开已授权连接上的 Agent 终端。')
          }
          return sendOk(session, id, {
            argv: [process.execPath, process.argv[1]!, 'agents', '--state-dir', paths.stateDir, '--current-terminal'],
            shell: process.platform === 'win32' ? 'powershell' : 'posix',
            ...(process.env.ELECTRON_RUN_AS_NODE === '1' ? { electronAsNode: true } : {}),
          })
        }
        case DELEGATION.send:
          if (restarting.has(delegation.read(p?.id).agent)) return sendErr(session, id, 'agent_restarting', 'Agent 正在重启，请稍后重试')
          return sendOk(session, id, await delegation.send(p ?? {}))
        case DELEGATION.stop:
          return sendOk(session, id, delegation.stop(p?.id))
        case DELEGATION.read:
          return sendOk(session, id, delegation.read(p?.id))
        case DELEGATION.list:
          return sendOk(session, id, delegation.list())
        case DELEGATION.diff:
          return sendOk(session, id, await delegation.diff(p?.id))
        case DELEGATION.cleanup:
          return sendOk(session, id, await delegation.cleanup(p?.id))
        case DELEGATION.approve:
          return sendOk(session, id, delegation.approve(p ?? {}))
        case DELEGATION.repo:
          return sendOk(session, id, await delegationGit.repo(p ?? {}))
        case DELEGATION.bundle:
          return sendOk(session, id, await delegationGit.bundle(p ?? {}))
        case DELEGATION.importBundle:
          return sendOk(session, id, await delegationGit.importBundle(p ?? {}))
        case DELEGATION.applyPatch:
          return sendOk(session, id, await delegationGit.applyPatch(p ?? {}))
        case DELEGATION.applyAtWorker:
          return sendOk(session, id, await delegation.applyAtWorker(p ?? {}, delegationGit.applyPatch))
        case 'thread.unread.list':
          return sendOk(session, id, { threads: unread.list() })
        case 'thread.attention.list':
          return sendOk(session, id, { threads: attention.list() })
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
          if (hosts.claude instanceof ClaudeBridge) hosts.claude.ingestStatusLine(directory, p?.windows)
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
          return sendOk(session, id, {
            delivered: broadcastUi('ui.notify', { body, ...(title ? { title } : {}) }),
          })
        }
        case 'ui.open': {
          if (typeof p?.path !== 'string' || p.path.length === 0) {
            return sendErr(session, id, 'params', 'ui.open 需要 path')
          }
          return sendOk(session, id, {
            delivered: broadcastUi('ui.open', {
              path: p.path,
              ...(positiveInt(p.line) ? { line: p.line } : {}),
              ...(positiveInt(p.column) ? { column: p.column } : {}),
            }),
          })
        }
        case 'server.shutdown': {
          const requester = session.clientVersion
          // 多台电脑版本不同时，旧版会把新版 daemon 降级，双方随后来回替换，所有连接反复断开。
          const self: BuildInfo = options.builtAt === undefined
            ? { version: options.version } : { version: options.version, builtAt: options.builtAt }
          const candidate: BuildInfo = session.clientBuiltAt === undefined
            ? { version: requester ?? '' } : { version: requester ?? '', builtAt: session.clientBuiltAt }
          if (requester && isOlderBuild(candidate, self)) {
            logger.info(`拒绝 v${requester} 替换当前 Server`) // i18n-ignore: 仅进日志
            return sendErr(session, id, 'server_newer', `目标机 Server v${options.version} 比请求方 v${requester} 新，已拒绝降级`)
          }
          const whenIdle = p?.whenIdle === true
          if (whenIdle && hasActiveWork()) {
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
        err instanceof AgentHostError || err instanceof WorkspaceError ? err.code : 'internal'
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
    clearInterval(idleTimer)
    stopLogMaintenance()
    stopEventLoopProbe()
    schedule.stop()
    runner.stop()
    delegation.shutdown()
    for (const host of Object.values(hosts)) host.shutdown()
    terminalManager().setWorkEndedListener(undefined)
    terminalManager().shutdown()
    closeProcessScanner()
    await runs.shutdown()
    server.close()
    void direct.close()
    for (const session of clients.values()) session.conn.close()
    clients.clear()
    cleanup()
    // 等 res/error 帧写出；定时器不引用事件循环，进程可自然退出。
    const timer = setTimeout(() => process.exit(0), 40)
    timer.unref()
  }

  const hasActiveWork = (): boolean =>
    runner.blocksUpgrade || delegation.busy || restarting.size > 0 || installing.size > 0 ||
    Object.values(hosts).some((host) => host.activeTurns > 0 || host.hasPendingTurns || !!host.backgroundTasks) ||
    terminalManager().activeCount > 0 ||
    runs.activeCount() > 0

  const notifyIdleWaiters = (): void => {
    if (shuttingDown || idleWaiters.size === 0 || hasActiveWork()) return
    for (const [clientId, requestId] of idleWaiters) {
      const session = clients.get(clientId)
      if (session) sendOk(session, requestId, {})
    }
    idleWaiters.clear()
  }
  terminalManager().setWorkEndedListener(notifyIdleWaiters)
  if (options.prepareTerminalHost && process.platform === 'win32') void conptyHost().prepare()

  const scheduleShutdown = (reason: string, whenIdle = false, farewell?: ShutdownFarewell): void => {
    // 先让 shutdown 的 res 帧送达调用方（ensure --replace 会等这个响应）。
    setTimeout(() => {
      if (!whenIdle || !hasActiveWork()) void shutdown(reason, farewell)
    }, 100).unref()
  }

  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  let idleSince: number | null = null
  const idleTimer = setInterval(() => {
    // 少数待启动任务失败时没有结束事件，复用原有定时器补查。
    notifyIdleWaiters()
    // 开着直连时 daemon 就是对外服务，不能空闲退出（否则远端客户端无处可连）。
    // 终端和运行配置归 daemon 所有，断线期间也要保留。
    const idle = clients.size === 0 && !direct.listening && !schedule.keepAlive && !hasActiveWork()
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
          const check = origin === 'ipc'
            ? checkHello(raw, {
                authorize: (candidate) => {
                  if (sameToken(candidate, token)) return true
                  viaAgentToken = sameToken(candidate, agentToken)
                  return viaAgentToken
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
            fail(session, check.code, check.message)
            return
          }
          if (grantId) session.grantId = grantId
          if (viaAgentToken) session.origin = 'agent'
          session.clientVersion = check.client.version
          if (check.client.builtAt !== undefined) session.clientBuiltAt = check.client.builtAt
          session.protocol = check.protocol
          if (origin === 'direct') logger.info(`直连 ${peer ?? '?'} 已接入（授权 ${grantId ?? '?'}）`) // i18n-ignore: 仅进日志
          session.hello = true
          session.conn.send({
            t: 'welcome',
            protocol: check.protocol,
            serverVersion: options.version,
            ...(options.builtAt !== undefined ? { builtAt: options.builtAt } : {}),
            pid: process.pid,
          })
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
        const msg = asRecord(parsed.msg)
        const turn = isJsonRpcRequest(msg) ? turnLogFields(msg) : undefined
        if (turn) logger.info(`turn.received agent=${agent} ${turn} transport=${origin}`)
        if (msg && classifyJsonRpc(msg) === 'request' && runner.blocksClientRequest(agent, msg)) {
          hubFor(agent).send(session.id, { t: 'codex.recv', seq: null, msg: {
            id: msg.id, error: { code: SCHEDULE_THREAD_BUSY, message: SCHEDULE_THREAD_BUSY_MESSAGE },
          } })
        } else hosts[agent].handleClientMessage(session.id, parsed.msg, origin === 'direct')
      },
      onClose() {
        clients.delete(id)
        projectBridge.close(id)
        idleWaiters.delete(id)
        for (const host of Object.values(hosts)) host.detach(id)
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
    if (!direct.listening) closeDirectSessions(() => true, '直连已关闭')
    return status
  }
  await direct.reload().then(afterDirectReload)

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
