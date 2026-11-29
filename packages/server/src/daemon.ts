import fs from 'node:fs'
import net from 'node:net'
import {
  PROTOCOL_VERSION,
  attachFramedStream,
  parseAgent,
  parseClientMessage,
  QUOTA_ACTIVITY_EVENT,
  type AgentKind,
  type FramedConnection,
  type QuotaActivityEvent,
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
import { CodexHost } from './codexHost'
import { ClaudeBridge, createClaudeHost } from './claude/bridge'
import { createPiHost } from './pi/host'
import { DirectListener } from './direct/listener'
import { fsHome, fsList } from './fs'
import { Logger } from './log'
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
import { checkHello } from './validation'
import { WorkspaceError, createWorkspaceHandlers, type WorkspaceContext } from './workspace/index'
import { RunManager } from './workspace/run/manager'
import { terminalManager } from './terminal/index'
import { UnreadStore } from './unreadStore'
import { isScheduleClient, ScheduleRunner } from './schedule/runner'
import { ScheduleService } from './schedule/service'
import { RgPlugin } from './rgPlugin'

export interface DaemonOptions {
  stateDir?: string
  version: string
  idleTimeoutMs?: number
  idleCheckMs?: number
  /** 测试钩子：注入带假 query 工厂的 Claude host，避免在 e2e 里拉起真实 claude。 */
  createClaudeHost?: (hub: AgentHostHub, version: string) => AgentHost
}

export type DaemonOutcome = 'started' | 'existing'

interface ClientSession {
  id: number
  socket: net.Socket
  conn: FramedConnection
  hello: boolean
  attached: Set<AgentKind>
  /** 文件/Git 处理函数登记的连接级清理（监听、搜索） */
  cleanups: Array<() => void>
  workspace?: WorkspaceContext
  /** ipc：本机命名管道/unix socket（持主 token）；direct：TLS 直连（持可撤销授权） */
  origin: 'ipc' | 'direct'
  peer?: string
  grantId?: string
}

// 管理方法和状态栏写入仅接受持有主 token 的 IPC 连接。
const ADMIN_METHODS = new Set([
  'server.shutdown', 'direct.reload', 'direct.status', 'claude.statusline.publish',
  'plugins.rgInstall', 'plugins.rgRemove',
])

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_IDLE_CHECK_MS = 5_000
const HELLO_TIMEOUT_MS = 10_000

export async function runDaemon(options: DaemonOptions): Promise<DaemonOutcome> {
  const paths = resolvePaths(options.stateDir)
  const rgPlugin = new RgPlugin(paths.stateDir)
  ensureRunDir(paths)
  const logger = new Logger(paths.daemonLog)
  const token = readOrCreateToken(paths)

  const server = await listenSingleInstance(paths, logger)
  if (!server) {
    logger.info('检测到已有 daemon 实例，本进程退出') // i18n-ignore: 仅进日志
    return 'existing'
  }

  writeDaemonJson(paths, { pid: process.pid, version: options.version, startedAt: Date.now() })
  logger.info(`daemon 启动 v${options.version}`) // i18n-ignore: 仅进日志

  const runs = new RunManager({ log: (message) => logger.info(message) })
  const workspaceHandlers = createWorkspaceHandlers(runs)
  const clients = new Map<number, ClientSession>()
  const broadcastAll = (frame: ServerMessage): void => {
    for (const session of clients.values()) {
      if (session.hello) session.conn.send(frame)
    }
  }
  // 未读状态由 daemon 统一记录：电脑与手机共用，一端看过另一端也算已读。
  const unread = new UnreadStore(paths.stateDir, (message) => logger.info(message))
  const setUnread = (agent: AgentKind, threadId: string, value: boolean): boolean => {
    if (!unread.set(agent, threadId, value)) return false
    broadcastAll({ t: 'evt', name: 'thread.unread', payload: { agent, threadId, unread: value } })
    return true
  }
  const quotaLastActivity = new Map<AgentKind, number>()
  const quotaBackgroundTasks = new Map<AgentKind, number>()
  const quotaActivity = (agent: AgentKind, attached: boolean): ServerMessage => {
    const host = hosts[agent]
    const last = quotaLastActivity.get(agent)
    return {
      t: 'evt', name: QUOTA_ACTIVITY_EVENT, payload: {
        agent, active: host.activeTurns > 0 || (host.backgroundTasks ?? 0) > 0,
        idleForMs: last === undefined ? null : performance.now() - last, attached,
      } satisfies QuotaActivityEvent,
    }
  }
  // 每个 agent 的 codex.recv 必须带上自己的 agent（缺省等同 codex），否则客户端无法分流。
  const hubFor = (agent: AgentKind): AgentHostHub => ({
    send(clientId, msg) {
      if (isScheduleClient(clientId) && msg.t === 'codex.recv') {
        runner.receiveResponse(agent, msg.msg)
        return
      }
      const session = clients.get(clientId)
      if (session?.hello) {
        session.conn.send(
          agent === 'codex' || msg.t !== 'codex.recv' ? msg : { ...msg, agent },
        )
      }
    },
    broadcastRecv(seq, msg) {
      runner.receive(agent, msg)
      // 先广播未读事件再转发 turn/completed，正在查看该会话的客户端随后会回写已读。
      if (msg.method === 'turn/completed') {
        const params = asRecord(msg.params)
        if (typeof params?.threadId === 'string' && params.threadId) setUnread(agent, params.threadId, true)
      }
      const frame: ServerMessage =
        agent === 'codex'
          ? { t: 'codex.recv', seq, msg }
          : { t: 'codex.recv', seq, msg, agent }
      for (const session of clients.values()) {
        if (session.hello && session.attached.has(agent)) session.conn.send(frame)
      }
      if (!AGENT_CAPABILITIES[agent].rateLimits) return
      if (msg.method === 'qingcode/backgroundTasks/updated') {
        const count = hosts[agent].backgroundTasks ?? 0
        const previous = quotaBackgroundTasks.get(agent) ?? 0
        if (count === previous) return
        quotaBackgroundTasks.set(agent, count)
        if (count === 0) quotaLastActivity.set(agent, performance.now())
      } else if (msg.method === 'turn/completed' || msg.method === 'turn/aborted') {
        quotaLastActivity.set(agent, performance.now())
      } else if (msg.method !== 'turn/started') return
      broadcastAll(quotaActivity(agent, false))
    },
    broadcastEvt(name, payload) {
      if (name === 'codex.exited') {
        quotaLastActivity.delete(agent)
        quotaBackgroundTasks.delete(agent)
        runner.exited(agent)
      }
      broadcastAll({ t: 'evt', name, payload: payload ?? null })
    },
    log(message) {
      logger.info(message)
    },
  })
  const hosts: Record<AgentKind, AgentHost> = {
    codex: new CodexHost(hubFor('codex'), options.version, { stateDir: paths.stateDir }),
    claude: options.createClaudeHost
      ? options.createClaudeHost(hubFor('claude'), options.version)
      : createClaudeHost(hubFor('claude'), options.version, { stateDir: paths.stateDir }),
    pi: createPiHost(hubFor('pi'), options.version, { stateDir: paths.stateDir }),
  }
  const allHosts = [hosts.codex, hosts.claude, hosts.pi]
  const runner = new ScheduleRunner(hosts)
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

  /** 错误帧必须写出后再 destroy，否则客户端只看得到断连。 */
  const fail = (session: ClientSession, code: string, message: string): void => {
    session.conn.send({ t: 'error', code, message })
    setTimeout(() => session.conn.close(), 40).unref()
  }

  const workspaceContext = (session: ClientSession): WorkspaceContext => {
    session.workspace ??= {
      clientId: session.id,
      resolveRg: () => rgPlugin.executables(),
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
    const agent = parseAgent(p?.agent)
    if (agent === null) {
      return sendErr(session, id, 'params', 'agent 只能是 codex、claude 或 pi')
    }
    if (session.origin === 'direct' && ADMIN_METHODS.has(method)) {
      return sendErr(session, id, 'forbidden', `直连客户端不能调用 ${method}`)
    }
    try {
      switch (method) {
        case 'ping':
          return sendOk(session, id, { serverVersion: options.version, protocol: PROTOCOL_VERSION })
        case 'system.metrics':
          return sendOk(session, id, await readSystemMetrics())
        case 'plugins.rgStatus':
          return sendOk(session, id, await rgPlugin.status(true))
        case 'plugins.rgInstall':
          return sendOk(session, id, await rgPlugin.install(p?.info, p?.binary))
        case 'plugins.rgRemove':
          return sendOk(session, id, await rgPlugin.remove())
        case 'fs.home':
          return sendOk(session, id, fsHome())
        case 'fs.list': {
          if (typeof p?.path !== 'string' || p.path.length === 0) {
            return sendErr(session, id, 'params', 'fs.list 需要 path')
          }
          const result = await fsList({ path: p.path, ...(p.dirsOnly === true ? { dirsOnly: true } : {}) })
          return sendOk(session, id, result)
        }
        case 'codex.open': {
          const codexPath = typeof p?.codexPath === 'string' ? p.codexPath : undefined
          const claudePath = typeof p?.claudePath === 'string' ? p.claudePath : undefined
          const piPath = typeof p?.piPath === 'string' ? p.piPath : undefined
          const openOptions = {
            codexPath,
            claudePath,
            ...(piPath ? { piPath } : {}),
            ...(agent === 'codex' ? { codexHome: p?.codexHome } : {}),
            ...(agent === 'claude' ? { claudeConfigDir: p?.claudeConfigDir } : {}),
          }
          if (!runner.matchesOpen(agent, {
            codexPath, claudePath, piPath,
            codexHome: parseAgentConfigDir(openOptions.codexHome, 'CODEX_HOME'),
            claudeConfigDir: parseAgentConfigDir(openOptions.claudeConfigDir, 'CLAUDE_CONFIG_DIR'),
          })) return sendErr(session, id, 'config_dir_busy', '定时任务正在运行，请稍后切换 Agent 配置')
          const opened = await hosts[agent].open(openOptions)
          return sendOk(session, id, {
            initialize: opened.initialize ?? null,
            lastSeq: opened.lastSeq,
            // codexVersion 是旧字段；agentVersion 对三个 agent 统一给出。
            ...(agent === 'codex' && opened.codexVersion
              ? { codexVersion: opened.codexVersion }
              : {}),
            ...(opened.agentVersion ? { agentVersion: opened.agentVersion } : {}),
            capabilities: AGENT_CAPABILITIES[agent],
          })
        }
        case 'codex.attach': {
          if (typeof p?.sinceSeq !== 'number' || !Number.isFinite(p.sinceSeq)) {
            return sendErr(session, id, 'params', 'codex.attach 需要 sinceSeq')
          }
          session.attached.add(agent)
          // 回放前同步真实状态，旧轮次通知不会被当成新活动。
          if (AGENT_CAPABILITIES[agent].rateLimits) session.conn.send(quotaActivity(agent, true))
          return sendOk(session, id, {
            ...hosts[agent].attach(session.id, p.sinceSeq),
            accessModes: AGENT_CAPABILITIES[agent].accessModes,
          })
        }
        case 'codex.status':
          return sendOk(session, id, hosts[agent].status())
        case 'schedule.list':
        case 'schedule.preview':
        case 'schedule.upsert':
        case 'schedule.setEnabled':
        case 'schedule.runNow':
        case 'schedule.runs':
        case 'schedule.delete':
        case 'schedule.pauseProject':
          return sendOk(session, id, schedule.request(method, p ?? {}))
        case 'thread.unread.list':
          return sendOk(session, id, { threads: unread.list() })
        case 'thread.unread.set': {
          if (typeof p?.threadId !== 'string' || !p.threadId || typeof p.unread !== 'boolean') {
            return sendErr(session, id, 'params', 'thread.unread.set 需要 threadId 与 unread')
          }
          return sendOk(session, id, { changed: setUnread(agent, p.threadId, p.unread) })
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
        case 'server.shutdown': {
          const whenIdle = p?.whenIdle === true
          if (whenIdle && hasActiveWork()) {
            return sendErr(session, id, 'server_busy', '有进行中的对话或终端，或有正在运行的配置，稍后可再次升级')
          }
          sendOk(session, id, {})
          scheduleShutdown('server.shutdown', whenIdle)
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

  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info(`daemon 退出: ${reason}`) // i18n-ignore: 仅进日志
    clearInterval(idleTimer)
    schedule.stop()
    runner.stop()
    for (const host of allHosts) host.shutdown()
    terminalManager().shutdown()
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
    runner.blocksUpgrade ||
    allHosts.some((host) => host.activeTurns > 0 || !!host.backgroundTasks) ||
    terminalManager().activeCount > 0 ||
    runs.activeCount() > 0

  const scheduleShutdown = (reason: string, whenIdle = false): void => {
    // 先让 shutdown 的 res 帧送达调用方（ensure --replace 会等这个响应）。
    setTimeout(() => {
      if (!whenIdle || !hasActiveWork()) void shutdown(reason)
    }, 100).unref()
  }

  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  let idleSince: number | null = null
  const idleTimer = setInterval(() => {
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
          const check = origin === 'ipc'
            ? checkHello(raw, { token })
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
          if (origin === 'direct') logger.info(`直连 ${peer ?? '?'} 已接入（授权 ${grantId ?? '?'}）`) // i18n-ignore: 仅进日志
          session.hello = true
          session.conn.send({
            t: 'welcome',
            protocol: PROTOCOL_VERSION,
            serverVersion: options.version,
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
        if (parsed.t === 'req') void handleReq(session, parsed)
        else hosts[parsed.agent ?? 'codex'].handleClientMessage(session.id, parsed.msg)
      },
      onClose() {
        clients.delete(id)
        for (const host of allHosts) host.detach(id)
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

async function listenSingleInstance(paths: ServerPaths, logger: Logger): Promise<net.Server | null> {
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
