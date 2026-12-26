// daemon 侧的账户节点：node.* RPC、状态落盘、网关子进程看护、直连授权、加入请求转交和自启。
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {
  ACCOUNT_ROOT_MEMBER_ID, mergeStatements, parseAccountStatements,
  type AccountEnrollRequest, type AccountKeyRequest, type AccountStatement, type NodeLink, type NodeProject, type NodeProjectOp, type NodeStatus,
} from '@qn/protocol'
import { loadOrCreateCert } from '../direct/listener'
import {
  autostartSupported, defaultAutostartHost, installAutostart, removeAutostart, writeAutostartScript,
  type AutostartHost, type AutostartTarget,
} from './autostart'
import type { DaemonToGateway, NodeGatewayRequest, NodeGatewayState } from './control'
import { accountIdOf, statementVerifier } from './crypto'
import { applyProjectOps, comparablePath, parseProjectFields, parseProjectOps } from './projects'
import { NodeStore, parseGatewayConfig, type NodeConfig } from './store'
import { GatewaySupervisor, type GatewaySupervisorOptions } from './supervisor'

export class NodeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'NodeError'
  }
}

export type NodeSession = { id: number; origin: 'ipc' | 'direct' | 'agent' }

export type NodeServiceOptions = {
  stateDir: string
  customStateDir: boolean
  runDir: string
  /** qn-server.cjs 的路径；源码直跑（测试）时缺省，节点网关与自启不可用。 */
  script?: string
  log(level: 'info' | 'warn', message: string): void
  /** 发给全部界面会话；直连会话收到 directPayload。 */
  broadcast(name: string, payload: unknown, directPayload?: unknown): void
  send(clientId: number, name: string, payload: unknown): boolean
  /** 经节点转接的直连会话所属成员。 */
  directMembers?(): string[]
  pauseProjectSchedules?(path: string): void
  /** 供未直连这台机器的电脑刷新关系图，只传目标忙闲。 */
  chatActive?(): boolean
  /** 关闭经节点转接的直连会话。 */
  closeSessions(match: (memberId: string) => boolean, reason: string): void
  autostartHost?: AutostartHost
  createSupervisor?(options: GatewaySupervisorOptions): Pick<GatewaySupervisor, 'start' | 'stop' | 'dispose' | 'send'>
}

/** 直连会话可调用的方法。 */
const DIRECT_METHODS = new Set(['node.status', 'node.projects.list', 'node.projects.apply'])
const ENROLL_TIMEOUT_MS = 30_000
const ENROLL_LIMIT = 8
const ENROLL_CODES = new Set(['invalid_code', 'forbidden', 'unavailable', 'invalid_params'])
const PREFS_LIMIT = 512 * 1024
const START_WAIT_MS = 10_000
/** 撤销名单先送达发起方，再停掉网关。 */
const SELF_REVOKE_DELAY_MS = 500

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

type PendingEnroll = { client: number; resolve(value: unknown): void; reject(error: NodeError): void }

export class NodeService {
  private readonly store: NodeStore
  private readonly supervisor: Pick<GatewaySupervisor, 'start' | 'stop' | 'dispose' | 'send'> | null
  private readonly host: AutostartHost
  private config: NodeConfig | null
  private gateway: NodeGatewayState = { running: false, hub: 'connecting', lan: [] }
  private fingerprint: string | undefined
  private autostartError: string | undefined
  private listener: number | undefined
  private readonly enrolls = new Map<string, PendingEnroll>()
  private readonly startWaiters = new Set<() => void>()
  private queue: Promise<unknown> = Promise.resolve()
  private lastStatus = ''
  private disposed = false

  constructor(private readonly options: NodeServiceOptions) {
    this.store = new NodeStore(options.stateDir)
    this.host = options.autostartHost ?? defaultAutostartHost()
    this.config = this.store.readConfig()
    const { script } = options
    this.supervisor = script === undefined && !options.createSupervisor ? null : (options.createSupervisor ??
      ((value: GatewaySupervisorOptions) => new GatewaySupervisor(value)))({
      stateDir: options.stateDir,
      script: script ?? '',
      stderrFile: path.join(options.runDir, 'node-stderr.log'),
      init: () => this.initMessage(),
      request: (request) => this.gatewayRequest(request),
      state: (state) => this.onGatewayState(state),
      log: options.log,
    })
  }

  /** 节点启用期间 daemon 不空闲退出。 */
  get enabled(): boolean {
    return this.config?.enabled === true
  }

  async start(): Promise<void> {
    if (!this.enabled) return
    try {
      await this.loadFingerprint()
      // 升级后程序路径会变，每次启动都重写脚本。
      const target = this.autostartTarget()
      if (target) writeAutostartScript(target, this.host.platform)
    } catch (error) {
      this.options.log('warn', `节点启动准备失败: ${describe(error)}`) // i18n-ignore: 仅进日志
    }
    this.supervisor?.start()
  }

  dispose(): void {
    this.disposed = true
    this.supervisor?.dispose()
    this.failEnrolls(() => true)
  }

  /** IPC 握手里的直连授权；节点停用时一律不认。 */
  matchGrant(token: unknown): string | null {
    return this.enabled ? this.store.matchGrant(token) : null
  }

  clientClosed(id: number): void {
    if (this.listener === id) this.listener = undefined
    this.failEnrolls((pending) => pending.client === id)
  }

  async handle(method: string, params: unknown, session: NodeSession): Promise<unknown> {
    if (session.origin !== 'ipc' && !(session.origin === 'direct' && DIRECT_METHODS.has(method))) {
      throw new NodeError('forbidden', '此操作只能通过本机或 SSH 连接执行')
    }
    const p = isRecord(params) ? params : {}
    switch (method) {
      case 'node.prepare': {
        const fingerprint = await this.loadFingerprint()
        return { fingerprint, hostname: os.hostname(), platform: process.platform }
      }
      case 'node.enable': return this.exclusive(() => this.enable(p))
      case 'node.disable': return this.exclusive(() => this.disable())
      case 'node.autostart': return this.exclusive(() => this.setAutostart(p.enabled))
      case 'node.status': return session.origin === 'ipc' ? this.status() : withoutError(await this.status())
      case 'node.roster.merge': {
        const statements = parseAccountStatements(p.statements)
        if (!statements) throw new NodeError('params', '账户名单格式无效')
        return this.exclusive(async () => ({ statements: this.mergeRoster(statements) }))
      }
      case 'node.prefs.put': return this.putPrefs(p.settings)
      case 'node.projects.list': {
        const { projects, removedByMobile } = this.store.readProjects()
        if (session.origin === 'ipc' && removedByMobile.length) return { projects, removedByMobile }
        // 直连电脑只核对自己快照里的路径，不下发其他已移除目录。
        if (removedByMobile.length && Array.isArray(p.knownPaths)) {
          const keys = new Set(removedByMobile.map(comparablePath))
          const matches = p.knownPaths.filter((path) => typeof path === 'string' && keys.has(comparablePath(path)))
          if (matches.length) return { projects, removedByMobile: matches }
        }
        return { projects }
      }
      case 'node.projects.add': {
        const fields = parseProjectFields({ path: p.path, trusted: p.trusted, lastOpenedAt: Date.now() })
        if (!fields || typeof p.trusted !== 'boolean') throw new NodeError('params', '项目路径或信任选择无效')
        const state = this.store.readProjects()
        const existing = state.projects.find((project) => comparablePath(project.path) === comparablePath(fields.path))
        const { id: _id, hidden: _hidden, ...project } = existing ?? { ...fields, id: '' }
        return { projects: this.applyProjects([{ op: 'upsert', project: {
          ...project, addedFromMobile: true, ...(!existing && fields.trusted ? { trustedFromMobile: true } : {}),
        } }], false, state) }
      }
      case 'node.projects.manage': {
        const { projects, removedByMobile } = this.store.readProjects()
        const current = projects.find((item) => item.id === p.id && item.path === p.path && !item.hidden)
        if (!current) throw new NodeError('not_found', '电脑上找不到该项目，请刷新项目列表')
        if (p.action === 'remove') {
          if (current.trusted) this.options.pauseProjectSchedules?.(current.path)
          removedByMobile.push(current.path)
          projects.splice(projects.indexOf(current), 1)
        } else if (p.action === 'hide') {
          current.hidden = true
        } else if (p.action === 'trust') {
          if (current.trustedFromMobile) return { ok: true }
          current.trusted = true
          current.trustedFromMobile = true
        } else throw new NodeError('params', '项目操作无效')
        this.store.writeProjects(projects, removedByMobile)
        this.options.broadcast('node.projects.changed', { projects })
        return { ok: true }
      }
      case 'node.projects.apply': {
        const ops = parseProjectOps(p.ops)
        if (!ops) throw new NodeError('params', '项目操作无效')
        return { projects: this.applyProjects(ops, session.origin === 'direct', this.store.readProjects()) }
      }
      case 'node.enroll.listen':
        this.listener = session.id
        if (!this.store.readState().enrollHost) this.store.writeState({ ...this.store.readState(), enrollHost: true })
        return { ok: true }
      case 'node.enroll.reply': return this.enrollReply(p, session.id)
      default: throw new NodeError('method', `未知方法: ${method}`)
    }
  }

  /** 直连会话增减后刷新在线成员。 */
  linksChanged(): void {
    if (!this.disposed && this.enabled) void this.emitStatus().catch(() => undefined)
  }

  private links(): NodeLink[] {
    const links = new Map((this.gateway.links ?? []).map((link) => [link.memberId, link]))
    for (const memberId of this.options.directMembers?.() ?? []) if (!links.has(memberId)) links.set(memberId, { memberId })
    return [...links.values()].sort((a, b) => a.memberId.localeCompare(b.memberId))
  }

  async status(): Promise<NodeStatus> {
    const config = this.config
    const revoked = this.store.readState().revoked === true
    if (config && !this.fingerprint) await this.loadFingerprint().catch(() => undefined)
    const enabled = this.enabled
    const error = this.autostartError ?? (enabled ? this.gateway.error : undefined)
    return {
      enabled,
      running: enabled && this.gateway.running,
      hub: revoked ? 'revoked' : enabled ? this.gateway.hub : 'disabled',
      ...(config ? {
        accountId: accountIdOf(config.accountPublicKey), memberId: config.memberId, name: config.name,
        ...(this.fingerprint ? { fingerprint: this.fingerprint } : {}),
      } : {}),
      autostart: config?.autostart === true,
      autostartSupported: this.autostartTarget() !== null && autostartSupported(this.host.platform),
      lan: enabled ? this.gateway.lan : [],
      links: enabled ? this.links() : [],
      ...(error ? { error } : {}),
    }
  }

  private async enable(params: Record<string, unknown>): Promise<NodeStatus> {
    const gateway = parseGatewayConfig(params)
    const incoming = parseAccountStatements(params.statements)
    if (!gateway || !incoming || typeof params.autostart !== 'boolean') throw new NodeError('params', '节点启用参数无效')
    if (!this.supervisor) throw new NodeError('unavailable', '当前运行方式不支持节点网关')
    const previous = this.config
    const sameAccount = previous?.accountPublicKey === gateway.accountPublicKey
    const merged = this.merge(gateway.accountPublicKey, [sameAccount ? this.store.readStatements() : [], incoming])
    if (merged.roster.revoked.includes(gateway.memberId)) {
      throw new NodeError('forbidden', '该节点已从账户撤销，请重新加入账户')
    }
    await this.loadFingerprint()
    await this.supervisor.stop()
    if (previous && (!sameAccount || previous.memberId !== gateway.memberId)) {
      // 换账户后旧授权与回执一律作废。
      this.store.remove('devices.json', 'operations', 'grants.json')
      this.options.closeSessions(() => true, '授权已撤销')
    }
    const revoked = new Set(merged.roster.revoked)
    this.store.removeGrants(revoked)
    this.store.writeStatements(merged.statements)
    this.config = { ...gateway, enabled: true, autostart: false }
    this.store.writeConfig(this.config)
    const { revoked: _revoked, ...state } = this.store.readState()
    this.store.writeState(state)
    this.gateway = { running: false, hub: 'connecting', lan: [] }
    await this.applyAutostart(params.autostart)
    const started = this.waitForGateway()
    this.supervisor.start()
    await started
    return this.emitStatus()
  }

  private async disable(): Promise<NodeStatus> {
    await this.supervisor?.stop()
    await this.applyAutostart(false)
    this.config = null
    this.store.remove('config.json', 'roster.json', 'grants.json', 'devices.json', 'operations', 'gateway.pid')
    const { port } = this.store.readState()
    this.store.writeState(port ? { port } : {})
    this.gateway = { running: false, hub: 'connecting', lan: [] }
    this.failEnrolls(() => true)
    this.options.closeSessions(() => true, '授权已撤销')
    return this.emitStatus()
  }

  private async selfRevoke(memberId: string): Promise<void> {
    const config = this.config
    if (!config?.enabled || config.memberId !== memberId) return
    this.options.log('warn', '本节点已从账户撤销，停止节点网关') // i18n-ignore: 仅进日志
    await this.supervisor?.stop()
    await this.applyAutostart(false)
    this.config = { ...config, enabled: false, autostart: false }
    this.store.writeConfig(this.config)
    this.store.writeState({ ...this.store.readState(), revoked: true })
    this.store.remove('grants.json', 'devices.json', 'gateway.pid')
    this.options.closeSessions(() => true, '授权已撤销')
    await this.emitStatus()
  }

  private async setAutostart(enabled: unknown): Promise<NodeStatus> {
    if (typeof enabled !== 'boolean') throw new NodeError('params', '节点启用参数无效')
    if (!this.enabled) throw new NodeError('node_disabled', '这台设备尚未启用账户节点')
    await this.applyAutostart(enabled)
    return this.emitStatus()
  }

  /** 安装或移除自启，结果记入配置；失败只记录原因。 */
  private async applyAutostart(enabled: boolean): Promise<void> {
    const target = this.autostartTarget()
    this.autostartError = undefined
    let installed = false
    try {
      if (!target) {
        if (enabled) throw new Error('当前运行方式不支持开机自启')
      } else if (enabled) {
        this.autostartError = await installAutostart(this.host, target)
        installed = true
      } else {
        await removeAutostart(this.host, target)
        // 节点仍启用时保留脚本，重新开启自启不必等下次启动。
        if (this.enabled) writeAutostartScript(target, this.host.platform)
      }
    } catch (error) {
      this.autostartError = describe(error)
    }
    if (this.config) {
      this.config = { ...this.config, autostart: installed }
      this.store.writeConfig(this.config)
    }
  }

  private autostartTarget(): AutostartTarget | null {
    const { script, stateDir, customStateDir } = this.options
    if (!script) return null
    return {
      stateDir, customStateDir, script, program: process.execPath,
      electronAsNode: process.env.ELECTRON_RUN_AS_NODE === '1',
    }
  }

  private merge(publicKey: string, lists: AccountStatement[][]) {
    try {
      return mergeStatements(accountIdOf(publicKey), lists, statementVerifier(publicKey))
    } catch (error) {
      if (error instanceof RangeError) throw new NodeError('params', '账户名单超过上限')
      throw error
    }
  }

  private mergeRoster(incoming: AccountStatement[]): AccountStatement[] {
    const config = this.config
    if (!config) throw new NodeError('node_disabled', '这台设备尚未启用账户节点')
    const stored = this.store.readStatements()
    const merged = this.merge(config.accountPublicKey, [stored, incoming])
    if (JSON.stringify(merged.statements) === JSON.stringify(stored)) return merged.statements
    this.store.writeStatements(merged.statements)
    const revoked = new Set(merged.roster.revoked)
    this.store.removeGrants(revoked)
    this.options.closeSessions((memberId) => revoked.has(memberId), '授权已撤销')
    this.supervisor?.send({ t: 'roster', statements: merged.statements })
    if (config.enabled && revoked.has(config.memberId)) {
      setTimeout(() => {
        if (!this.disposed) void this.exclusive(() => this.selfRevoke(config.memberId)).catch(() => undefined)
      }, SELF_REVOKE_DELAY_MS).unref()
    }
    return merged.statements
  }

  private putPrefs(settings: unknown): { ok: true } {
    if (!isRecord(settings) || Buffer.byteLength(JSON.stringify(settings)) > PREFS_LIMIT) {
      throw new NodeError('params', '节点设置无效')
    }
    this.store.writePrefs(settings)
    this.supervisor?.send({ t: 'prefs', prefs: settings })
    return { ok: true }
  }

  private applyProjects(ops: readonly NodeProjectOp[], direct: boolean,
    { projects: current, removedByMobile }: ReturnType<NodeStore['readProjects']>): NodeProject[] {
    let projects: NodeProject[]
    try {
      projects = applyProjectOps(current, ops, direct)
    } catch (error) {
      if (error instanceof RangeError) throw new NodeError('params', '项目数量超过上限')
      throw error
    }
    if (JSON.stringify(projects) !== JSON.stringify(current)) {
      this.store.writeProjects(projects, removedByMobile)
      this.options.broadcast('node.projects.changed', { projects })
    }
    return projects
  }

  private initMessage(): Extract<DaemonToGateway, { t: 'init' }> | null {
    const config = this.config
    if (!config?.enabled) return null
    const { enabled: _enabled, autostart: _autostart, ...gateway } = config
    const { port } = this.store.readState()
    return { t: 'init', config: gateway, statements: this.store.readStatements(), prefs: this.store.readPrefs(), ...(port ? { port } : {}) }
  }

  private async gatewayRequest(request: NodeGatewayRequest): Promise<unknown> {
    if (!this.enabled) throw new NodeError('node_disabled', '这台设备尚未启用账户节点')
    switch (request.method) {
      case 'roster.merge':
        return this.exclusive(async () => ({ statements: this.mergeRoster(request.params.statements) }))
      case 'grant': {
        const { memberId } = request.params
        if (memberId !== ACCOUNT_ROOT_MEMBER_ID) this.requireDesktop(memberId)
        return { token: this.store.addGrant(memberId) }
      }
      case 'enroll':
        if (request.params.request.kind === 'key') this.requireDesktop(request.params.request.memberId)
        return this.forwardEnroll(request.params.request)
      case 'links': {
        const links = this.links()
        return { links: this.options.chatActive?.() ? links.map((link) => ({ ...link, chatActive: true })) : links }
      }
      default:
        throw new NodeError('method', '未知请求')
    }
  }

  private requireDesktop(memberId: string): void {
    const { roster } = this.merge(this.config!.accountPublicKey, [this.store.readStatements()])
    if (!roster.members.some((member) => member.id === memberId && member.kind === 'desktop')) {
      throw new NodeError('forbidden', '该成员不能使用直连授权')
    }
  }

  private forwardEnroll(request: AccountEnrollRequest | AccountKeyRequest): Promise<unknown> {
    const listener = this.listener
    if (listener === undefined) {
      throw this.store.readState().enrollHost
        ? new NodeError('unavailable', '对方电脑上的 QingCode 未在运行，请打开后重试')
        : new NodeError('forbidden', '请使用电脑上「添加电脑」生成的加入链接')
    }
    if (this.enrolls.size >= ENROLL_LIMIT) throw new NodeError('unavailable', '加入请求过多，请稍后重试')
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer)
        this.enrolls.delete(id)
      }
      const timer = setTimeout(() => {
        done()
        reject(new NodeError('unavailable', '对方电脑处理加入请求超时'))
      }, ENROLL_TIMEOUT_MS)
      this.enrolls.set(id, {
        client: listener,
        resolve: (value) => { done(); resolve(value) },
        reject: (error) => { done(); reject(error) },
      })
      if (!this.options.send(listener, 'node.enroll.request', { id, request })) {
        this.enrolls.get(id)?.reject(new NodeError('unavailable', '对方电脑上的 QingCode 未在运行，请打开后重试'))
      }
    })
  }

  private enrollReply(params: Record<string, unknown>, clientId: number): { ok: true } {
    const pending = typeof params.id === 'string' ? this.enrolls.get(params.id) : undefined
    if (!pending || pending.client !== clientId) throw new NodeError('not_found', '加入请求已失效')
    if (params.ok === true) {
      pending.resolve(params.result)
    } else {
      const error = isRecord(params.error) ? params.error : {}
      const code = typeof error.code === 'string' && ENROLL_CODES.has(error.code) ? error.code : 'unavailable'
      const message = typeof error.message === 'string' ? error.message.slice(0, 300) : ''
      pending.reject(new NodeError(code, message || '对方电脑未能处理加入请求'))
    }
    return { ok: true }
  }

  private failEnrolls(match: (pending: PendingEnroll) => boolean): void {
    for (const pending of [...this.enrolls.values()]) {
      if (match(pending)) pending.reject(new NodeError('unavailable', '对方电脑上的 QingCode 未在运行，请打开后重试'))
    }
  }

  private onGatewayState(state: NodeGatewayState): void {
    if (this.disposed) return
    this.gateway = state
    if (state.port && state.port !== this.store.readState().port) {
      this.store.writeState({ ...this.store.readState(), port: state.port })
    }
    if (state.running || state.error) for (const done of [...this.startWaiters]) done()
    void this.emitStatus().catch(() => undefined)
  }

  private waitForGateway(): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.startWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, START_WAIT_MS)
      this.startWaiters.add(done)
    })
  }

  private async emitStatus(): Promise<NodeStatus> {
    const status = await this.status()
    const serialized = JSON.stringify(status)
    if (serialized !== this.lastStatus) {
      this.lastStatus = serialized
      this.options.broadcast('node.status', status, withoutError(status))
    }
    return status
  }

  private async loadFingerprint(): Promise<string> {
    this.fingerprint ??= (await loadOrCreateCert(this.options.stateDir)).fingerprint
    return this.fingerprint
  }

  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const task = this.queue.then(action, action)
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }
}

function withoutError(status: NodeStatus): NodeStatus {
  const { error: _error, ...rest } = status
  return rest
}

const describe = (error: unknown): string => error instanceof Error ? error.message : String(error)
