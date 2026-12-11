import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isAgentAuthStatus, type AgentAuthReadings } from '@qn/codex-client'
import { agentRuntime, configuredAgentRuntime } from '../shared/agentOpenConfig'
import { AGENT_CAPABILITIES, AGENT_INSTALL_TIMEOUT_MS, AGENT_UPDATE_TIMEOUT_MS, DELEGATION, PROJECT_BRIDGE, isAgentKind, type PluginManagementMethod } from '@qn/protocol'
import type { AgentKind, AppSettings, BackendMethods, DelegationDispatchRoute, SshNodeInstallPhase, SshTarget, Target, TargetProbe, TargetState, TargetStateEvent } from '../shared/backendApi'
import { loadTargetSecret, updateTargetSecret } from './credentials'
import { HostKeyGate, type HostKeyDecider } from './hostKeyGate'
import { connectDirectTarget } from './directTarget'
import { connectLocalTarget } from './localTarget'
import { redactToken } from './remoteCommands'
import { RouterError } from './router'
import { ServerClientError } from './serverClient'
import { upgradeWhenIdle } from './serverUpgrade'
import { readServerManifest } from './sshDeployment'
import { serverNeedsReplace, type BuildInfo } from '../../../../packages/server/src/versionOrder'
import { connectSshWithFallback } from './sshFallback'
import { installSshNode } from './sshNodeInstall'
import { connectSshPreview } from './sshPreview'
import { connectSshTarget, runRemoteServerCommands, testSshTarget } from './sshTarget'
import { withTargetMutation } from './targetStore'
import { authorizedProjectTarget, projectToolTurn, withProjectToolContext } from './agentProjects'
import { withAgentToolContext } from './delegation'
import type {
  BackendEmit,
  DirectLinkContext,
  LinkFactory,
  LinkHooks,
  LocalLinkContext,
  RemoteServerCommand,
  SshLinkContext,
  SshPreviewEndpoint,
  SshRemoteContext,
  SshTestContext,
  TargetCredentials,
  TargetLink,
} from './types'

function agentOf(params: unknown): AgentKind {
  const value = isRecord(params) ? params.agent : undefined
  return value === 'claude' ? 'claude' : value === 'pi' ? 'pi' : 'codex'
}

export interface TargetManagerOptions {
  userData: string
  resourcesPath: string
  electronPath: string
  appVersion: string
  emit: BackendEmit
  onRetry?: (id: string, attempt: number, delayMs: number, reason: string) => void
  onAgentProjectRequest?: (target: SshTarget, link: TargetLink, payload: unknown, connected: () => boolean) => Promise<void>
  delegationAllowed?: (target: Target, agent: AgentKind, thread: string) => Promise<boolean>
  terminalDelegationOwner?: (target: Target) => Promise<string | undefined>
  /** 主控代批开启时，说明块要附带 approve 用法。 */
  delegationApprovals?: () => Promise<boolean>
  /** 说明块是否带主控远程执行用法（T56）。 */
  delegationExec?: () => Promise<boolean>
  onAgentDelegationRequest?: (target: Target, link: TargetLink, payload: unknown, connected: () => boolean) => Promise<void>
  onDelegationUpdate?: (targetId: string, payload: unknown) => void
  /** 连接建立、标记就绪之前调用，用于同步目标机需要的项目设置。 */
  beforeReady?: (targetId: string, link: TargetLink) => Promise<void>
  autoAcceptHostKey?: boolean
  loadSecret?: (id: string, userData?: string) => Promise<TargetCredentials | null>
  saveSecret?: (id: string, credentials: TargetCredentials, userData?: string) => Promise<void>
  createSsh?: LinkFactory<SshLinkContext>
  createLocal?: LinkFactory<LocalLinkContext>
  createDirect?: LinkFactory<DirectLinkContext>
  testSsh?: (context: SshTestContext) => Promise<TargetProbe>
  runRemote?: (context: SshRemoteContext, commands: readonly RemoteServerCommand[]) => Promise<Array<Record<string, unknown>>>
  openSshPreview?: typeof connectSshPreview
  gate?: HostKeyDecider
}

const STARTUP_CONNECT_TIMEOUT_MS = 60_000
// 手动连接时，首次确认 SSH 指纹最长可等待两分钟。
const CONNECT_TIMEOUT_MS = 180_000
const STABLE_CONNECTION_MS = 30_000
const BEFORE_READY_TIMEOUT_MS = 3_000

export { directViewOf } from './sshFallback'

interface ReadyWaiter {
  resolve(): void
  reject(err: Error): void
  timer: ReturnType<typeof setTimeout>
}

interface ConnectionAttempt {
  target: Target
  credentials: TargetCredentials
  remember: boolean
  task: Promise<void>
}

interface ConnectionOptions {
  startup?: boolean
  forceReplace?: boolean
  autoRetry?: boolean
}

interface AuthProbeEntry {
  runtime: Record<string, unknown>
  reading?: AgentAuthReadings[AgentKind]
}

interface Session {
  id: string
  target: Target
  desired: boolean
  state: TargetState
  link: TargetLink | null
  server?: TargetLink['server']
  generation: number
  attempt: number
  retryTimer: ReturnType<typeof setTimeout> | null
  connectController: AbortController | null
  idleUpgrade?: AbortController
  credentials: TargetCredentials
  remember: TargetCredentials | null
  /** 渲染进程 open/attach 过的 agent；重连后逐个补 attach。 */
  codexOpened: Set<AgentKind>
  everReady: boolean
  readyAt?: number
  reconnectStartedAt?: number
  lastSeq: Record<AgentKind, number>
  lastError: string
  readyWaiters: ReadyWaiter[]
  /** 最近一次 open 的断线入口；唤醒探测失败时直接走断线路径，不依赖可能迟迟不触发的底层 close 事件。 */
  linkClosed?: (err?: Error) => void
  /** 唤醒探测失败后的第一次重连立即发起，不等退避。 */
  resumeRetry?: boolean
}

function requireToken(token: string | undefined): string {
  if (!token) throw new Error('缺少直连令牌，请重新粘贴连接码')
  return token
}

/** 断线重连退避：1s → 2s → 4s → … → 30s 封顶。 */
export function retryDelay(attempt: number): number {
  const exponent = Math.max(0, Math.min(attempt, 5))
  return Math.min(1000 * 2 ** exponent, 30_000)
}

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

function describe(err: unknown): string {
  return redactToken(err instanceof Error ? err.message : String(err))
}

const DISCONNECTED = '连接已断开'
const RESUME_DISCONNECTED = '系统唤醒后连接已失效'
const RESUME_PING_TIMEOUT_MS = 5_000

/** 诊断日志只记失败类别，不记原文：原文可能带地址等目标信息。 */
function failureCode(err: unknown): string {
  if (err === undefined || err === DISCONNECTED) return 'closed'
  const code = err instanceof ServerClientError ? err.code : (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? code : 'other'
}

/** id → TargetConnection：统一连接、重连、透传与事件加 targetId。 */
export class TargetManager {
  private readonly projectTools = new WeakMap<TargetLink, Promise<unknown>>()
  private readonly delegationTools = new WeakMap<TargetLink, Map<AgentKind, Promise<unknown>>>()
  private readonly projectSkills = new WeakMap<TargetLink, Map<AgentKind, Promise<string | undefined>>>()
  private readonly authReadings = new WeakMap<TargetLink, Map<AgentKind, AuthProbeEntry>>()
  private readonly sessions = new Map<string, Session>()
  private readonly connecting = new Map<string, ConnectionAttempt>()
  private readonly previews = new Map<string, { targetId: string; controller: AbortController }>()
  private readonly updating = new Set<string>()
  private readonly startupUpgrades = new Map<string, AbortController>()
  private readonly gate: HostKeyDecider
  private readonly createSsh: LinkFactory<SshLinkContext>
  private readonly createLocal: LinkFactory<LocalLinkContext>
  private readonly createDirect: LinkFactory<DirectLinkContext>
  private readonly testSsh: (context: SshTestContext) => Promise<TargetProbe>
  private readonly runRemote: NonNullable<TargetManagerOptions['runRemote']>
  private readonly openSshPreview: typeof connectSshPreview
  private readonly loadSecret: (id: string, userData?: string) => Promise<TargetCredentials | null>
  private readonly updateSecret: typeof updateTargetSecret
  private readonly bundledServerVersion?: string
  private readonly bundledServerBuild?: BuildInfo

  constructor(private readonly options: TargetManagerOptions) {
    try {
      const manifest = readServerManifest(options.resourcesPath)
      this.bundledServerVersion = manifest.runtimeVersion
      if (manifest.runtimeVersion) {
        this.bundledServerBuild = manifest.builtAt === undefined
          ? { version: manifest.runtimeVersion } : { version: manifest.runtimeVersion, builtAt: manifest.builtAt }
      }
    } catch {
      // 无法确认预期版本时，仍可连接已有直连 Server；部署会单独报告清单错误。
    }
    this.gate = options.gate ?? new HostKeyGate({
      userData: options.userData,
      emit: (prompt) => options.emit('hostKey.prompt', prompt),
      ...(options.autoAcceptHostKey !== undefined ? { autoAcceptNew: options.autoAcceptHostKey } : {}),
    })
    this.createSsh = options.createSsh ?? connectSshTarget
    this.createLocal = options.createLocal ?? connectLocalTarget
    this.createDirect = options.createDirect ?? connectDirectTarget
    this.testSsh = options.testSsh ?? testSshTarget
    this.runRemote = options.runRemote ?? runRemoteServerCommands
    this.openSshPreview = options.openSshPreview ?? connectSshPreview
    this.loadSecret = options.loadSecret ?? loadTargetSecret
    const save = options.saveSecret
    this.updateSecret = save ? async (id, update, userData) => {
      const previous = await this.readSecret(id, userData)
      await save(id, update(previous) ?? {}, userData)
      return previous
    } : updateTargetSecret
  }

  getState(id: string): TargetState {
    return this.sessions.get(id)?.state ?? 'idle'
  }

  /** 运行中的 Server 是否旧于本地携带的版本；目标机更新时不降级。 */
  private serverNeedsReplace(server: { version: string; builtAt?: number } | undefined): boolean {
    if (!server || !this.bundledServerBuild) return false
    const running: BuildInfo = server.builtAt === undefined ? { version: server.version } : { version: server.version, builtAt: server.builtAt }
    return serverNeedsReplace(running, this.bundledServerBuild)
  }

  getStateSnapshot(id: string): TargetStateEvent {
    const session = this.sessions.get(id)
    const state = session?.state ?? 'idle'
    const server = session?.link?.server
    let dispatchTransport: TargetStateEvent['dispatchTransport']
    if (state === 'ready' && session?.link) {
      if (session.target.kind === 'local') dispatchTransport = 'local'
      if (session.target.kind === 'ssh') {
        dispatchTransport = !session.link.viaDirect ? 'ssh' : session.target.direct?.delegation ? 'direct' : 'on-dispatch'
      }
    }
    return {
      id, state,
      ...(dispatchTransport ? { dispatchTransport } : {}),
      ...(state === 'ready' && session?.target.kind !== 'direct' && server?.version && this.bundledServerBuild
        ? { serverUpToDate: !this.serverNeedsReplace(server) } : {}),
    }
  }

  connect(target: Target, credentials: TargetCredentials, remember = false, startup = false): Promise<void> {
    const pending = this.connecting.get(target.id)
    if (pending && isDeepStrictEqual(pending.target, target) && (
      (!remember && Object.keys(credentials).length === 0) ||
      (pending.remember === remember && isDeepStrictEqual(pending.credentials, credentials))
    )) return pending.task

    const task = this.startConnection(target, credentials, remember, startup).finally(() => {
      if (this.connecting.get(target.id)?.task === task) this.connecting.delete(target.id)
    })
    this.connecting.set(target.id, { target, credentials, remember, task })
    return task
  }

  private async startConnection(target: Target, credentials: TargetCredentials, remember: boolean, startup: boolean): Promise<void> {
    let session = this.sessions.get(target.id)
    if (session?.connectController && this.updating.has(target.id)) return
    if (session?.desired && session.state === 'ready') {
      this.setState(session, 'ready', session.link?.notice)
      return
    }
    if (!session) {
      session = {
        id: target.id,
        target,
        desired: false,
        state: 'idle',
        link: null,
        generation: 0,
        attempt: 0,
        retryTimer: null,
        connectController: null,
        credentials: {},
        remember: null,
        codexOpened: new Set(),
        everReady: false,
        lastSeq: { codex: 0, claude: 0, pi: 0 },
        lastError: '',
        readyWaiters: [],
      }
      this.sessions.set(target.id, session)
    }
    session.target = target
    session.desired = true
    session.reconnectStartedAt = undefined
    session.remember = remember && Object.keys(credentials).length > 0 ? { ...credentials } : null
    session.attempt = 0
    this.clearRetry(session)
    this.cancelStartupUpgrade(target.id)
    this.cancelIdleUpgrade(session)
    const generation = ++session.generation
    const previousLink = session.link
    session.link = null
    this.closeBrowserPreviews(session.id)
    previousLink?.close()
    const current = session
    if (startup) this.setState(current, 'connecting', '正在后台连接…')
    else if (target.kind !== 'local') this.setState(current, 'connecting', '正在连接…')
    await this.runConnectionAttempt(current, generation, { startup }, async (signal) => {
      const saved = target.kind === 'local' ? null : await this.readSecret(target.id, this.options.userData)
      if (!signal.aborted) current.credentials = { ...saved, ...credentials }
    })
  }

  private async runConnectionAttempt(
    session: Session, generation: number, options: ConnectionOptions,
    prepare?: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const { startup, forceReplace } = options
    session.connectController?.abort()
    const controller = new AbortController()
    session.connectController = controller
    const { signal } = controller
    let stop!: () => void
    const stopped = new Promise<void>((resolve) => { stop = resolve })
    signal.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(() => {
      if (generation !== session.generation || signal.aborted) return
      controller.abort()
      const link = session.link
      session.link = null
      link?.close()
      const detail = startup ? '启动时连接或更新远端 Server 超时，请手动重试' : '目标连接或 Server 更新超时，请重试'
      this.handleFailure(session, detail, !startup && !forceReplace)
    }, startup ? STARTUP_CONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS)
    const open = async () => {
      if (prepare) await prepare(signal)
      if (signal.aborted) return
      await this.open(session, generation, options, signal, () => clearTimeout(timer))
    }
    try {
      await Promise.race([open(), stopped])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      if (session.connectController === controller) session.connectController = null
    }
  }

  async forceUpdate(id: string): Promise<BackendMethods['target.forceUpdate']['result']> {
    const session = this.sessions.get(id)
    if (!session?.desired) throw new RouterError('not_connected', '请先连接目标，再强制更新 Server')
    if (session.target.kind === 'direct') throw new RouterError('invalid_params', '强制更新 Server 需要本机或 SSH 连接')
    // 重试时可能仍在显示上次失败，避免新旧部署在目标机并行执行。
    const canUpdateAfterFailure = session.state === 'error' && !this.connecting.has(id)
    if (this.updating.has(id) || (session.state !== 'ready' && !canUpdateAfterFailure)) {
      throw new RouterError('target_busy', '目标正在连接或更新，请稍候')
    }
    const previousServer = session.link?.server
    // 目标机已是更新的版本时不降级，视同已是最新。
    if (session.state === 'ready' && previousServer && this.bundledServerBuild && !this.serverNeedsReplace(previousServer)) {
      return { version: previousServer.version, updated: false }
    }

    this.updating.add(id)
    session.reconnectStartedAt = undefined
    this.cancelStartupUpgrade(id)
    this.cancelIdleUpgrade(session)
    this.clearRetry(session)
    session.attempt = 0
    const generation = ++session.generation
    const previousLink = session.link
    session.link = null
    this.closeBrowserPreviews(id)
    previousLink?.close()
    this.setState(session, 'deploying', '正在准备强制更新 Server')
    try {
      await this.runConnectionAttempt(session, generation, { forceReplace: true })
      if (session.generation !== generation) {
        throw new RouterError('update_cancelled', '已取消强制更新 Server')
      }
      const server = session.server
      if (session.state !== 'ready' || !server?.version) {
        throw new RouterError('update_failed', session.lastError || '无法确认更新后的 Server 版本')
      }
      return { version: server.version, updated: previousServer?.pid !== server.pid || previousServer?.version !== server.version }
    } finally {
      this.updating.delete(id)
    }
  }

  /** 试连一次，不影响现有会话；凭据合并规则与 connect 一致。 */
  async test(target: SshTarget, credentials: TargetCredentials): Promise<TargetProbe> {
    const saved = target.id ? await this.readSecret(target.id, this.options.userData) : null
    return this.testSsh({
      target,
      credentials: { ...(saved ?? {}), ...credentials },
      gate: this.gate,
      resourcesPath: this.options.resourcesPath,
    })
  }

  async installNode(
    target: SshTarget,
    credentials: TargetCredentials,
    signal: AbortSignal,
    progress: (phase: SshNodeInstallPhase) => void,
  ): Promise<TargetProbe> {
    const saved = target.id ? await this.readSecret(target.id, this.options.userData) : null
    return installSshNode({
      target,
      credentials: { ...(saved ?? {}), ...credentials },
      gate: this.gate,
      resourcesPath: this.options.resourcesPath,
    }, signal, progress)
  }

  /** 经 SSH 执行 server 子命令；凭据合并规则与 connect 一致，结果可能含 token，调用方不得记录。 */
  async remoteServer(
    target: SshTarget,
    credentials: TargetCredentials,
    commands: readonly RemoteServerCommand[]
  ): Promise<Array<Record<string, unknown>>> {
    const saved = await this.readSecret(target.id, this.options.userData)
    return this.runRemote({
      target,
      credentials: { ...(saved ?? {}), ...credentials },
      gate: this.gate,
      resourcesPath: this.options.resourcesPath,
    }, commands)
  }

  /** 更新直连 token（undefined 为清除），保留其它已保存凭据。 */
  async setDirectToken(id: string, token: string | undefined): Promise<string | undefined> {
    const saved = await this.updateSecret(id, (current) => {
      const { directToken: _previous, ...rest } = current ?? {}
      return token ? { ...rest, directToken: token } : rest
    }, this.options.userData, token !== undefined)
    const session = this.sessions.get(id)
    if (session) {
      const { directToken: _stale, ...creds } = session.credentials
      session.credentials = token ? { ...creds, directToken: token } : creds
    }
    return saved?.directToken
  }

  /** 目标配置变更（如开启/关闭直连）后同步给现有会话，下次重连生效。 */
  updateTarget(target: Target): void {
    const session = this.sessions.get(target.id)
    if (session) {
      this.cancelStartupUpgrade(target.id)
      if (session.link?.viaDirect) this.cancelIdleUpgrade(session)
      session.target = target
    }
  }

  async forwardBrowserPreview(targetId: string, endpoint: SshPreviewEndpoint): Promise<BackendMethods['browserPreview.forward']['result']> {
    const session = this.sessions.get(targetId)
    const link = session?.link
    if (!session || session.state !== 'ready' || !link) throw new RouterError('not_connected', '请先连接目标')
    if (session.target.kind !== 'ssh') throw new RouterError('invalid_params', '预览转发仅支持 SSH 目标')

    // 本机端口是网页存储来源的一部分。关闭转发后重开时，优先复用同一端口。
    const { host, port: sshPort, username } = session.target
    const hash = createHash('sha256').update(JSON.stringify([targetId, host, sshPort, username, endpoint.host ?? 'localhost', endpoint.port])).digest()
    const route = { ...endpoint, localPort: 20_000 + hash.readUInt16BE() % 10_000 }
    const id = randomUUID()
    const controller = new AbortController()
    this.previews.set(id, { targetId, controller })
    const onDisconnect = () => this.closeBrowserPreview(id, true)
    try {
      let port: number
      if (link.openBrowserPreview) {
        port = await link.openBrowserPreview(route, controller.signal, onDisconnect)
      } else if (link.viaDirect) {
        port = await this.openSshPreview({
          target: session.target,
          credentials: session.credentials,
          gate: this.gate,
          resourcesPath: this.options.resourcesPath,
        }, route, controller.signal, onDisconnect)
      } else {
        throw new Error('当前连接无法打开网页')
      }
      controller.signal.throwIfAborted()
      return { id, port }
    } catch (error) {
      const detail = controller.signal.aborted ? '预览转发已关闭' : describe(error)
      this.closeBrowserPreview(id)
      throw new RouterError('preview_forward_failed', detail)
    }
  }

  closeBrowserPreview(id: string, notify = false): void {
    const preview = this.previews.get(id)
    if (!preview) return
    this.previews.delete(id)
    preview.controller.abort(new Error('预览转发已关闭'))
    if (notify) this.options.emit('browserPreview.closed', { id })
  }

  closeBrowserPreviews(targetId?: string): void {
    for (const [id, preview] of this.previews) {
      if (targetId === undefined || preview.targetId === targetId) this.closeBrowserPreview(id, targetId !== undefined)
    }
  }

  disconnect(id: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    session.desired = false
    session.remember = null
    session.everReady = false
    session.readyAt = undefined
    this.clearRetry(session)
    this.cancelStartupUpgrade(id)
    this.cancelIdleUpgrade(session)
    session.generation++
    this.connecting.delete(id)
    session.connectController?.abort()
    session.connectController = null
    const link = session.link
    session.link = null
    this.closeBrowserPreviews(id)
    link?.close()
    this.rejectWaiters(session, new Error(`目标 ${id} 已断开`))
    this.setState(session, 'idle')
  }

  async request(id: string, method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    const session = this.sessions.get(id)
    if (!session?.link) throw new RouterError('not_connected', `目标 ${id} 未连接`)
    const { link, target } = session
    // 只有渲染进程用过 codex 的目标，重连后才需要自动补一次 attach。
    if (method === 'codex.open' || method === 'codex.attach' || method === 'codex.replay') session.codexOpened.add(agentOf(params))
    if (method === 'codex.open' && target.kind === 'ssh' && target.agentProjects?.enabled &&
        await authorizedProjectTarget(this.options.userData, target).catch(() => undefined) && session.link === link) {
      // 先安装入口，再让 Agent 启动并扫描官方 Skill 目录。
      await this.ensureProjectSkill(id, link, agentOf(params))
    }
    if ((method === 'term.open' || method === 'term.prewarm') && isRecord(params)) {
      const { delegation: _delegation, ...args } = params
      const agent = isRecord(args.agent) ? args.agent : undefined
      const terminalAgents = method === 'term.open' ? isAgentKind(agent?.kind)
        : Array.isArray(args.agents) && args.agents.length > 0
      const threadAllowed = !terminalAgents || typeof agent?.from !== 'string' || !isAgentKind(agent.kind) || !this.options.delegationAllowed
        || await this.options.delegationAllowed(target, agent.kind, agent.from).catch(() => false)
      const delegation = terminalAgents && threadAllowed && await this.ensureTerminalDelegation(target, link)
      params = { ...args, ...(delegation ? { delegation: true } : {}) }
    }
    if (session.link !== link) throw new RouterError('not_connected', `目标 ${id} 未连接`)
    try {
      return await link.request(method, params, timeoutMs)
    } catch (err) {
      if (err instanceof ServerClientError) throw new RouterError(err.code, err.message)
      throw err
    }
  }

  private readonly terminalDelegationLinks = new WeakMap<TargetLink, Promise<boolean>>()

  private async ensureTerminalDelegation(target: Target, link: TargetLink): Promise<boolean> {
    const terminalOwner = await this.options.terminalDelegationOwner?.(target).catch(() => undefined)
    if (!terminalOwner) return false
    let opened = this.terminalDelegationLinks.get(link)
    if (!opened) {
      opened = link.request(PROJECT_BRIDGE.open, { terminalOwner }, 2000)
        .then((reply) => isRecord(reply) && reply.terminalDelegation === true)
        .catch(() => {
          this.terminalDelegationLinks.delete(link)
          return false
        })
      this.terminalDelegationLinks.set(link, opened)
    }
    return opened
  }

  async terminalDelegationGuide(id: string, termId: string): Promise<unknown> {
    const session = this.sessions.get(id)
    const link = session?.link
    if (!link || !await this.ensureTerminalDelegation(session.target, link) || session.link !== link) {
      throw new RouterError('forbidden', '请连接已授权的目标，并将目标服务升级到支持终端派发的版本。')
    }
    try {
      return await link.request(DELEGATION.terminalGuide, { termId }, 2000)
    } catch (error) {
      if (error instanceof ServerClientError) throw new RouterError(error.code, error.message)
      throw error
    }
  }

  manageToolPlugin(id: string, method: PluginManagementMethod, params?: unknown): Promise<unknown> {
    return this.requestManagement(id, method, params, '直连目标需要由主机管理员安装或移除插件')
  }

  readCcusage(id: string, agent: AgentKind, configDir?: string, refresh = false, timeZone?: string): Promise<unknown> {
    const params = { agent, ...(refresh ? { refresh } : {}), ...(timeZone ? { timeZone } : {}) }
    if (!configDir) return this.request(id, 'plugins.ccusageRead', params)
    // 直连授权不能查询客户端指定的目录，SSH 加速目标可通过现有管理通道使用配置。
    return this.requestManagement(id, 'plugins.ccusageRead', { ...params, configDir }, '请通过本机或 SSH 连接读取自定义配置的用量报表')
  }

  restartAgent(id: string, params: unknown): Promise<unknown> {
    return this.requestManagement(id, 'agent.restart', params, '请通过本机或 SSH 连接重启 Agent')
  }

  async probeAgentAuth(id: string, params: unknown, configured: boolean): Promise<unknown> {
    const session = this.sessions.get(id)
    const agent = agentOf(params)
    const args = isRecord(params) ? params : {}
    const entry: AuthProbeEntry = { runtime: {} }
    for (const field of Object.keys(agentRuntime(agent))) {
      if (args[field] !== undefined) entry.runtime[field] = args[field]
    }
    if (session?.link) {
      const entries = this.authReadings.get(session.link) ?? new Map<AgentKind, AuthProbeEntry>()
      this.authReadings.set(session.link, entries)
      entries.set(agent, entry)
    }
    // 纯 TLS 连接可查询目标默认配置。自定义路径只由本机 IPC 或 SSH 通道传入。
    const result = !configured || session?.target.kind === 'direct'
      ? await this.request(id, 'agent.authStatus', params)
      : await this.requestManagement(id, 'agent.authStatus', params, '请通过本机或 SSH 连接检测自定义 Agent')
    if (isRecord(result) && isAgentAuthStatus(result.status)) {
      const provider = agent === 'pi' && typeof args.provider === 'string' && /^[a-z\d][a-z\d._-]{0,127}$/i.test(args.provider) ? args.provider : undefined
      entry.reading = { status: result.status, ...(provider ? { provider } : {}) }
    }
    return result
  }

  lastAgentAuth(id: string, preferences: AppSettings['agents'][string] = {}): AgentAuthReadings {
    const link = this.sessions.get(id)?.link
    const readings: AgentAuthReadings = {}
    for (const [agent, entry] of (link && this.authReadings.get(link)) ?? []) {
      const prefs = preferences[agent]
      if (entry.reading && prefs?.enabled !== false && isDeepStrictEqual(entry.runtime, configuredAgentRuntime(agent, prefs ?? {}))) {
        readings[agent] = entry.reading
      }
    }
    return readings
  }

  /** 用户确认后执行官方升级命令，可能持续数分钟，单独放宽等待时间；直连目标不允许升级。 */
  updateAgent(id: string, params: unknown): Promise<unknown> {
    return this.requestManagement(id, 'agent.update', params, '请通过本机或 SSH 连接升级 Agent', AGENT_UPDATE_TIMEOUT_MS + 30_000)
  }

  /** npm 安装可能持续数分钟，单独放宽等待时间；直连目标不允许安装。 */
  installAgent(id: string, params: unknown): Promise<unknown> {
    return this.requestManagement(id, 'agent.install', params, '请通过本机或 SSH 连接安装 Agent', AGENT_INSTALL_TIMEOUT_MS + 30_000)
  }

  reloadMcp(id: string, params: unknown): Promise<unknown> {
    return this.requestManagement(id, 'codex.mcpReload', params, '请通过本机或 SSH 连接重新加载 MCP 配置')
  }

  async requestDelegation(id: string, method: string, params: unknown, timeoutMs?: number, onDispatchRoute?: (route: DelegationDispatchRoute) => void): Promise<unknown> {
    if (this.getStateSnapshot(id).state !== 'ready') throw new RouterError('not_connected', '执行目标未连接。')
    const deadline = Date.now() + (timeoutMs ?? 8000)
    const session = this.sessions.get(id)
    // 授权带派发权限时直接用现有 TLS 直连；远端仍是旧版 server（拒绝 forbidden）时改开临时 SSH 通道。
    if (session?.link?.viaDirect && session.target.kind === 'ssh' && session.target.direct?.delegation) {
      try {
        const result = await this.request(id, method, params, timeoutMs)
        onDispatchRoute?.('direct')
        return result
      } catch (error) {
        // i18n-ignore: 匹配 daemon 返回的原文，不展示给用户
        if (!(error instanceof RouterError && error.code === 'forbidden' && error.message.startsWith('直连客户端不能调用'))) throw error
      }
    }
    return this.requestManagement(id, method, params, '派发执行需要本机或 SSH 的 IPC 通道。', timeoutMs, deadline, onDispatchRoute)
  }

  private async requestManagement(
    id: string, method: string, params: unknown, forbidden: string, timeoutMs?: number, deadline?: number,
    onDispatchRoute?: (route: DelegationDispatchRoute) => void,
  ): Promise<unknown> {
    const session = this.sessions.get(id)
    if (!session?.link) throw new RouterError('not_connected', '请先连接目标')
    if (session.target.kind === 'direct') throw new RouterError('forbidden', forbidden)
    if (session.target.kind !== 'ssh' || !session.link.viaDirect) {
      onDispatchRoute?.(session.target.kind === 'local' ? 'local' : 'ssh')
      return this.request(id, method, params, timeoutMs)
    }
    const generation = session.generation
    const remaining = () => deadline === undefined ? timeoutMs : Math.max(0, deadline - Date.now())
    const signal = deadline === undefined ? undefined : AbortSignal.timeout(remaining()!)
    // 日常会话可能走 TLS 加速。管理写入经临时 SSH 通道执行，现有会话继续使用原通道。
    const link = await this.createSsh({
      target: session.target,
      credentials: session.credentials,
      userData: this.options.userData,
      resourcesPath: this.options.resourcesPath,
      appVersion: this.options.appVersion,
      gate: this.gate,
      signal,
      hooks: { onState() {}, onEvent() {}, onCodexRecv() {}, onClose() {} },
    })
    try {
      if (session.generation !== generation) throw new RouterError('not_connected', '请先连接目标')
      if (remaining() === 0) throw new RouterError('timeout', '等待 SSH 管理连接超时。')
      onDispatchRoute?.('ssh')
      return await link.request(method, params, remaining())
    } catch (error) {
      if (error instanceof ServerClientError) throw new RouterError(error.code, error.message)
      throw error
    } finally {
      link.close()
    }
  }

  codexSend(id: string, msg: unknown, agent: AgentKind = 'codex'): void | Promise<void> {
    if (!isRecord(msg)) throw new RouterError('invalid_params', 'codex.send 需要 JSON-RPC 对象')
    const session = this.sessions.get(id)
    if (!session?.link) throw new RouterError('not_connected', `目标 ${id} 未连接`)
    const { link, target } = session
    const projects = this.options.onAgentProjectRequest && target.kind === 'ssh' && target.agentProjects?.enabled ? target : undefined
    const delegation = this.options.delegationAllowed && target.kind !== 'direct'
    if ((projects || delegation) && projectToolTurn(msg)) {
      return this.sendWithTools(session, projects, link, msg, agent)
    }
    this.sendAgentMessage(link, msg, agent)
  }

  private async sendWithTools(session: Session, target: SshTarget | undefined, link: TargetLink, msg: Record<string, unknown>, agent: AgentKind): Promise<void> {
    if (target && await authorizedProjectTarget(this.options.userData, target).catch(() => undefined)) {
      const skill = session.link === link ? await this.ensureProjectSkill(target.id, link, agent) : undefined
      if (session.link !== link) throw new RouterError('not_connected', `目标 ${session.id} 未连接`)
      let tool = this.projectTools.get(link)
      if (skill && !tool) {
        tool = link.request(PROJECT_BRIDGE.open, {}, 2000).catch(() => {
          this.projectTools.delete(link)
          return undefined
        })
        this.projectTools.set(link, tool)
      }
      if (skill) msg = withProjectToolContext(msg, await tool)
    }
    const thread = isRecord(msg.params) ? msg.params.threadId : undefined
    if (session.link === link && typeof thread === 'string' &&
        await this.options.delegationAllowed?.(session.target, agent, thread).catch(() => false)) {
      let tools = this.delegationTools.get(link)
      if (!tools) {
        tools = new Map()
        this.delegationTools.set(link, tools)
      }
      let tool = tools.get(agent)
      if (!tool) {
        const byAgent = tools
        tool = link.request(PROJECT_BRIDGE.open, { agent, delegation: true }, 2000).catch(() => {
          byAgent.delete(agent)
          return undefined
        })
        tools.set(agent, tool)
      }
      msg = withAgentToolContext(msg, await tool, await this.options.delegationApprovals?.().catch(() => false),
        await this.options.delegationExec?.().catch(() => false))
    }
    if (session.link !== link) throw new RouterError('not_connected', `目标 ${session.id} 未连接`)
    this.sendAgentMessage(link, msg, agent)
  }

  private ensureProjectSkill(id: string, link: TargetLink, agent: AgentKind): Promise<string | undefined> {
    if (!AGENT_CAPABILITIES[agent].skills) return Promise.resolve(undefined)
    let skills = this.projectSkills.get(link)
    if (!skills) {
      skills = new Map()
      this.projectSkills.set(link, skills)
    }
    const existing = skills.get(agent)
    if (existing) return existing
    const installation = this.requestManagement(id, PROJECT_BRIDGE.installSkill, { agent }, '请通过 SSH 安装项目 Skill。', 5000)
      .then((result) => isRecord(result) && typeof result.path === 'string' ? result.path : undefined)
      .catch(() => {
        skills.delete(agent)
        return undefined
      })
    skills.set(agent, installation)
    return installation
  }

  private sendAgentMessage(link: TargetLink, msg: unknown, agent: AgentKind): void {
    try {
      link.codexSend(msg, agent)
    } catch (err) {
      if (err instanceof ServerClientError) throw new RouterError(err.code, err.message)
      throw err
    }
  }

  respondHostKey(promptId: string, accept: boolean): void {
    this.gate.respond(promptId, accept)
  }

  waitUntilReady(id: string, timeoutMs = 30_000): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) return Promise.reject(new Error(`目标 ${id} 不存在`))
    if (session.state === 'ready') return Promise.resolve()
    // 首次连接失败且不会再重试时立刻失败，避免集成脚本空等超时。
    if (session.state === 'error' && !session.retryTimer && !this.connecting.has(id)) {
      return Promise.reject(new Error(session.lastError || `目标 ${id} 连接失败`))
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.readyWaiters = session.readyWaiters.filter((w) => w.timer !== timer)
        reject(new Error(`等待目标 ${id} 就绪超时（${session.state}）`))
      }, timeoutMs)
      session.readyWaiters.push({ resolve, reject, timer })
    })
  }

  shutdown(): void {
    for (const id of [...this.sessions.keys()]) this.disconnect(id)
    this.gate.close()
  }

  private async readSecret(id: string, userData?: string): Promise<TargetCredentials | null> {
    try {
      return await this.loadSecret(id, userData)
    } catch {
      return null
    }
  }

  private async open(
    session: Session, generation: number, { forceReplace, autoRetry, startup }: ConnectionOptions,
    signal: AbortSignal, onReady: () => void,
  ): Promise<void> {
    const retryOnFailure = !startup && !forceReplace
    const isCurrent = () => generation === session.generation && session.desired && !signal.aborted
    let opened = false
    const connectedTarget = session.target
    let connectedLink: TargetLink | undefined
    const hooks: LinkHooks = {
      onState: (state, detail) => {
        // 自动重连期间保留当前提示，避免探测环境和部署的进度反复盖掉连接失败。
        if (isCurrent() && !autoRetry) this.setState(session, state, detail)
      },
      onEvent: (name, payload) => {
        if (name === PROJECT_BRIDGE.event) {
          const link = connectedLink
          const connected = () => isCurrent() && opened && session.link === link
          if (isRecord(payload) && payload.kind === 'delegation') {
            if (connectedTarget.kind !== 'direct' && link && connected()) {
              void this.options.onAgentDelegationRequest?.(connectedTarget, link, payload, connected)
            }
          } else if (connectedTarget.kind === 'ssh' && link && connected()) {
            void this.options.onAgentProjectRequest?.(connectedTarget, link, payload, connected)
          }
          return
        }
        if (isCurrent()) {
          if (name === DELEGATION.update) {
            // 只向界面发布本机拥有的任务，原始结果不进入通用事件总线。
            this.options.onDelegationUpdate?.(session.id, payload)
            return
          }
          this.options.emit('server.evt', { targetId: session.id, name, payload })
        }
      },
      onCodexRecv: (seq, msg, agent, replay) => {
        if (!isCurrent()) return
        if (typeof seq === 'number' && seq > session.lastSeq[agent]) session.lastSeq[agent] = seq
        this.options.emit('codex.recv', { targetId: session.id, agent, seq, msg, ...(replay ? { replay: true } : {}) })
      },
      onClose: (err) => {
        if (!isCurrent() || !opened) return
        opened = false
        this.cancelStartupUpgrade(session.id)
        this.cancelIdleUpgrade(session)
        session.link = null
        this.closeBrowserPreviews(session.id)
        const wasReady = session.state === 'ready'
        if (wasReady && session.readyAt !== undefined && Date.now() - session.readyAt >= STABLE_CONNECTION_MS) {
          session.attempt = 0
        }
        session.readyAt = undefined
        this.handleFailure(session, err ?? DISCONNECTED, wasReady || retryOnFailure, wasReady)
      },
    }

    session.linkClosed = hooks.onClose
    try {
      const link = session.target.kind === 'direct'
        ? await this.createDirect({
            target: session.target,
            token: requireToken(session.credentials.token),
            hooks,
            appVersion: this.options.appVersion,
            signal,
          })
        : session.target.kind === 'local'
        ? await this.createLocal({
            hooks,
            electronPath: this.options.electronPath,
            serverScript: join(this.options.resourcesPath, 'server', 'qn-server.cjs'),
            appVersion: this.options.appVersion,
            forceReplace,
            signal,
          })
        : await connectSshWithFallback({
            target: session.target,
            credentials: session.credentials,
            hooks,
            userData: this.options.userData,
            resourcesPath: this.options.resourcesPath,
            appVersion: this.options.appVersion,
            gate: this.gate,
            signal,
            startup,
            ...(forceReplace ? { forceReplace } : {}),
          }, this.createSsh, this.createDirect)

      if (!isCurrent()) {
        link.close()
        return
      }
      const runningVersion = link.server?.version
      if (forceReplace && (!runningVersion || this.serverNeedsReplace(link.server))) {
        link.close()
        throw new Error('无法确认更新后的 Server 版本')
      }
      opened = true
      connectedLink = link
      session.link = link
      if (link.server) {
        if (session.server && (session.server.pid !== link.server.pid || session.server.version !== link.server.version)) {
          // 事件序号按 daemon 进程计数，切到新进程时须在回放前通知客户端清除旧游标。
          session.lastSeq = { codex: 0, claude: 0, pi: 0 }
          this.options.emit('server.evt', { targetId: session.id, name: 'server.restarted', payload: {} })
        }
        session.server = link.server
      }
      if (this.options.beforeReady || this.options.terminalDelegationOwner) {
        // 就绪前同步项目设置，之后打开的对话立即可用；失败或超时不阻断连接。
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          Promise.all([
            this.options.beforeReady?.(session.id, link).catch(() => undefined),
            this.ensureTerminalDelegation(connectedTarget, link),
          ]),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, BEFORE_READY_TIMEOUT_MS) }),
        ])
        clearTimeout(timer)
      }
      // server 只向调用过 attach 的客户端广播 codex.recv，重连必须按 agent 各补一次。
      for (const agent of session.codexOpened) {
        if (!isCurrent() || !opened) break
        try {
          await link.request('codex.attach', agent === 'codex'
            ? { sinceSeq: session.lastSeq.codex }
            : { agent, sinceSeq: session.lastSeq[agent] })
        } catch {
          // attach 失败不阻断连接，渲染进程可再发一次。
        }
      }
      if (!isCurrent() || !opened) {
        link.close()
        return
      }
      onReady()
      session.everReady = true
      session.readyAt = Date.now()
      this.setState(session, 'ready', link.notice)
      this.resolveWaiters(session)
      if (link.retryUpgrade) this.queueIdleUpgrade(session, link, link.retryUpgrade)
      if (!forceReplace && session.target.kind === 'ssh' && link.viaDirect &&
          runningVersion && this.serverNeedsReplace(link.server)) {
        void this.upgradeRestoredSsh(session, session.target, link)
      }
      const remember = session.remember
      if (remember) {
        session.remember = null
        // 等保存完成再返回，target.connect 回包后渲染进程刷新列表即可看到"已保存"。
        const save = () => this.updateSecret(session.id, (current) => ({ ...current, ...remember }), this.options.userData, true)
        if (this.options.saveSecret) await save().catch(() => undefined)
        else await withTargetMutation(this.options.userData, async (targets) => {
          if (isCurrent() && targets.some((target) => target.id === session.id)) await save()
        }).catch(() => undefined)
      }
    } catch (err) {
      if (!isCurrent() || session.retryTimer) return
      this.handleFailure(session, err, retryOnFailure)
    }
  }

  private async upgradeRestoredSsh(session: Session, target: SshTarget, restored: TargetLink): Promise<void> {
    const controller = new AbortController()
    this.startupUpgrades.set(session.id, controller)
    const report = (detail: string) => {
      if (!controller.signal.aborted && session.link === restored && session.state === 'ready') {
        this.setState(session, 'ready', detail)
      }
    }
    const deploy = (signal: AbortSignal, replaceWhenIdle = false) => this.createSsh({
      target,
      credentials: session.credentials,
      resourcesPath: this.options.resourcesPath,
      userData: this.options.userData,
      appVersion: this.options.appVersion,
      gate: { verify: (host, port, fingerprint) => this.gate.verify(host, port, fingerprint, false) },
      hooks: { onState() {}, onEvent() {}, onCodexRecv() {}, onClose() {} },
      signal: AbortSignal.any([signal, AbortSignal.timeout(STARTUP_CONNECT_TIMEOUT_MS)]),
      replaceWhenIdle,
    })
    let pending = false
    try {
      // SSH 先准备新版，当前直连继续可用；替换后走既有重连逻辑。
      const link = await deploy(controller.signal)
      link.close()
      if (link.notice) report(link.notice)
      pending = !!link.retryUpgrade && link.server?.version === restored.server?.version
    } catch (err) {
      report(`远端 Server 更新未完成（${describe(err)}）`)
      pending = true
    } finally {
      if (this.startupUpgrades.get(session.id) === controller) this.startupUpgrades.delete(session.id)
    }
    if (!pending || controller.signal.aborted) return
    this.queueIdleUpgrade(session, restored, async (signal) => {
      const link = await deploy(signal, true)
      link.close()
      return !!link.server && link.server.version === this.bundledServerVersion && !link.retryUpgrade
    })
  }

  private cancelStartupUpgrade(id: string): void {
    this.startupUpgrades.get(id)?.abort()
    this.startupUpgrades.delete(id)
  }

  private queueIdleUpgrade(session: Session, link: TargetLink, retry: NonNullable<TargetLink['retryUpgrade']>): void {
    if (session.link !== link || session.idleUpgrade) return
    const controller = new AbortController()
    session.idleUpgrade = controller
    void upgradeWhenIdle(link, retry, controller.signal).finally(() => {
      if (session.idleUpgrade === controller) session.idleUpgrade = undefined
    })
  }

  private cancelIdleUpgrade(session: Session): void {
    session.idleUpgrade?.abort()
    session.idleUpgrade = undefined
  }

  private handleFailure(session: Session, err: unknown, retry: boolean, disconnected = false): void {
    if (!session.desired) return
    const detail = describe(err)
    session.lastError = detail
    // 只有建立过的连接才重试。短暂断线先显示重连，重连失败后再显示具体原因。
    const willRetry = retry && session.everReady
    if (willRetry) {
      this.scheduleRetry(session, failureCode(err))
      if (disconnected) {
        session.reconnectStartedAt = Date.now()
        // 普通断线只显示次数；对端说明了原因（如 Server 被替换）时一并显示，便于判断为何反复重连。
        this.setState(session, 'connecting', detail === DISCONNECTED
          ? `重新连接（第 ${session.attempt} 次）`
          : `重新连接（第 ${session.attempt} 次，上次断开：${detail}）`)
        return
      }
    }
    if (!willRetry) session.reconnectStartedAt = undefined
    this.setState(session, 'error', detail)
    if (!willRetry) this.rejectWaiters(session, new Error(detail))
  }

  private scheduleRetry(session: Session, reason: string): void {
    if (!session.desired || !session.everReady || session.retryTimer) return
    // 唤醒后探测失败的第一次重连不等退避。
    const delay = session.resumeRetry ? 0 : retryDelay(session.attempt)
    session.attempt++
    session.resumeRetry = false
    this.options.onRetry?.(session.id, session.attempt, delay, reason)
    const timer = setTimeout(() => {
      session.retryTimer = null
      this.startRetryAttempt(session)
    }, delay)
    timer.unref?.()
    session.retryTimer = timer
  }

  private startRetryAttempt(session: Session): void {
    if (!session.desired) return
    const task = this.runConnectionAttempt(session, ++session.generation, { autoRetry: true }).finally(() => {
      if (this.connecting.get(session.id)?.task === task) this.connecting.delete(session.id)
    })
    this.connecting.set(session.id, { target: session.target, credentials: session.credentials, remember: false, task })
    void task
  }

  /**
   * 系统从休眠唤醒后调用：休眠期间 TCP 多半已失效，但心跳要等数十秒才会发现。
   * 重连中的立即重试（跳过退避），已连接的发一次 ping，没响应就按断线处理并立即重连。
   */
  async checkAfterResume(pingTimeoutMs = RESUME_PING_TIMEOUT_MS): Promise<void> {
    await Promise.all([...this.sessions.values()].map(async (session) => {
      if (!session.desired || !session.everReady || this.updating.has(session.id)) return
      const link = session.link
      if (!link) {
        // 退避等待中，或休眠前发起的尝试可能卡在已失效的套接字上：废弃并立即重来。
        if (session.retryTimer || session.connectController) {
          this.clearRetry(session)
          session.attempt = 0
          this.startRetryAttempt(session)
        }
        return
      }
      if (session.state !== 'ready') return
      try {
        await link.request('ping', undefined, pingTimeoutMs)
        return
      } catch (err) {
        // 对端回了业务错误说明连接还活着；只有超时、关闭或非协议错误才算失效。
        if (err instanceof ServerClientError && err.code !== 'timeout' && err.code !== 'closed') return
      }
      if (session.link !== link || !session.desired) return
      // 下一次重连不沿用旧的退避档位。
      session.attempt = 0
      session.resumeRetry = true
      link.close()
      session.linkClosed?.(new Error(RESUME_DISCONNECTED))
    }))
  }

  private clearRetry(session: Session): void {
    if (session.retryTimer) clearTimeout(session.retryTimer)
    session.retryTimer = null
  }

  private setState(session: Session, state: TargetState, detail?: string): void {
    session.state = state
    if (state === 'ready') session.lastError = ''
    if (state === 'ready' || state === 'idle') session.reconnectStartedAt = undefined
    this.options.emit('target.state', {
      ...this.getStateSnapshot(session.id),
      ...(detail !== undefined ? { detail } : {}),
      ...(state === 'error' && session.reconnectStartedAt !== undefined ? { reconnectStartedAt: session.reconnectStartedAt } : {}),
    })
  }

  private resolveWaiters(session: Session): void {
    for (const waiter of session.readyWaiters) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
    session.readyWaiters = []
  }

  private rejectWaiters(session: Session, err: Error): void {
    for (const waiter of session.readyWaiters) {
      clearTimeout(waiter.timer)
      waiter.reject(err)
    }
    session.readyWaiters = []
  }
}
