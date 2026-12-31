import { createHash, randomUUID } from 'node:crypto'
import { TerminalPasteConflictError, uploadTerminalPaste } from '@qn/codex-client'
import { AGENT_CAPABILITIES, agentSdkSelected, agentConversationMode, isAgentSessionId, isTerminalForkPoint, isTerminalModelId, isTerminalPanelAction, normalizeTerminalForkName, TERMINAL_EFFORT_LEVELS, type AgentKind, type MobileTerminalMethod, type TermAgentLaunch, type TerminalThreadInfo } from '@qn/protocol'
import { configuredAgentRuntime } from '../../shared/agentOpenConfig'
import { readTerminalPrewarm, terminalPrewarmEnabled } from '../../shared/terminalPrewarm'
import { RouterError } from '../router'
import { mobileProject } from './projectAccess'

// 上传目录与文件名的纯逻辑共用给电脑渲染端，网关只保留手机端专属的 700 KB 上限校验。
export { safeUploadName, uploadStamp, joinTargetPath } from '@qn/codex-client'

type RecordValue = Record<string, unknown>
const isRecord = (value: unknown): value is RecordValue => typeof value === 'object' && value !== null && !Array.isArray(value)
type Invoke = (method: string, params: unknown) => Promise<unknown>
type Subscription = { deviceId: string; projectId: string; targetId: string }
type Project = { id: string; targetId: string; root: string }
const termKey = (targetId: string, termId: string) => JSON.stringify([targetId, termId])
// term.activity 与输出事件一样按已接回的终端定向发给手机，其余终端在重新读列表时同步。
const eventNames = new Set(['term.url', 'term.data', 'term.exit', 'term.resized', 'term.error', 'term.activity', 'term.chatChanged'])
const AGENT_KINDS: readonly AgentKind[] = ['codex', 'claude', 'pi']
/** 网关请求体上限为 1 MiB，base64 膨胀后原始内容需留出余量。 */
export const MOBILE_UPLOAD_BYTES = 700 * 1024
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

function terminalPrefix(deviceId: string, project: Project): string {
  const digest = createHash('sha256').update(JSON.stringify([deviceId, project.targetId, project.id, project.root])).digest('hex')
  return `qm-${digest.slice(0, 24)}-`
}

function ownedTerminal(value: unknown, prefix: string): value is string {
  return typeof value === 'string' && value.startsWith(prefix) && /^[a-f0-9]{32}$/.test(value.slice(prefix.length))
}

/** 与桌面终端面板一致的目录比较：Windows 忽略大小写与分隔符差异，POSIX 只做 . 与 .. 规整。 */
export function terminalPathKey(path: string, windows: boolean): string {
  const value = windows ? path.replace(/^\/(?=[A-Za-z]:[\\/])/, '').replace(/\\/g, '/') : path
  const parts: string[] = []
  for (const part of value.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return windows ? parts.join('/').toLowerCase() : '/' + parts.join('/')
}

/** 同项目里以终端对话模式启动的 Agent 终端：电脑和任意已授权手机都可接管。 */
function sharedAgentTerminal(value: unknown, root: string): value is RecordValue & { termId: string } {
  if (!isRecord(value) || typeof value.termId !== 'string' || !isRecord(value.agent) || typeof value.cwd !== 'string') return false
  const windows = value.backend === 'conpty'
  return terminalPathKey(value.cwd, windows) === terminalPathKey(root, windows)
}

type LaunchModel = Pick<TermAgentLaunch, 'model' | 'effort'>

/** 手机随列表带来的 Claude 新会话模型与强度，只用于让预热规格与随后的 term.open 一致；无效值忽略，不影响读列表。 */
function parseLaunchModel(value: unknown): LaunchModel {
  if (!isRecord(value)) return {}
  return {
    ...(typeof value.model === 'string' && isTerminalModelId(value.model) ? { model: value.model } : {}),
    ...(typeof value.effort === 'string' && TERMINAL_EFFORT_LEVELS.includes(value.effort) ? { effort: value.effort } : {}),
  }
}

function parseAgent(value: unknown): Omit<TermAgentLaunch, 'runtime'> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || !AGENT_KINDS.includes(value.kind as AgentKind)) throw new RouterError('invalid_params', 'Agent 类型无效')
  const launch: Omit<TermAgentLaunch, 'runtime'> = { kind: value.kind as AgentKind }
  if (value.from !== undefined) {
    if (!isAgentSessionId(value.from)) throw new RouterError('invalid_params', '会话 id 无效')
    launch.from = value.from
  }
  if (value.fork !== undefined) {
    if (typeof value.fork !== 'boolean' || (value.fork && !launch.from)) throw new RouterError('invalid_params', '分支参数无效')
    if (value.fork) {
      launch.fork = true
      const name = normalizeTerminalForkName(value.forkName)
      if (name) launch.forkName = name
    }
  }
  if (value.forkAt !== undefined) {
    if (launch.kind !== 'claude' || !launch.fork || !isTerminalForkPoint(value.forkAt)) throw new RouterError('invalid_params', '分支参数无效')
    launch.forkAt = value.forkAt
  }
  if (value.newChat === true && !launch.from && AGENT_CAPABILITIES[launch.kind].terminalChat) launch.newChat = true
  // 新建 Claude 会话可带手机记住的模型与强度；续接沿用原会话配置。daemon 会再按版本决定是否传 --effort。
  if (value.model !== undefined || value.effort !== undefined) {
    if (launch.kind !== 'claude' || launch.from) throw new RouterError('invalid_params', '只有新建 Claude 会话可以指定模型')
    if (value.model !== undefined) {
      if (typeof value.model !== 'string' || !isTerminalModelId(value.model)) throw new RouterError('invalid_params', '模型 ID 无效')
      launch.model = value.model
    }
    if (value.effort !== undefined) {
      if (typeof value.effort !== 'string' || !TERMINAL_EFFORT_LEVELS.includes(value.effort)) throw new RouterError('invalid_params', '思考强度无效')
      launch.effort = value.effort
    }
  }
  return launch
}

/** 预热声明在 daemon 里保留 10 分钟；手机每 15 秒读一次列表，这里最多每 4 分钟续一次。 */
export const MOBILE_PREWARM_RENEW_MS = 4 * 60 * 1000

export type MobilePrewarmDeclaration = { cwd: string; shell: boolean; agents: TermAgentLaunch[] }

/**
 * 手机所在项目的预热声明，规则同电脑 useTerminalPrewarm：按连接开关，一个 Shell，
 * 加上已启用、默认对话方式为终端的 Agent 各一个；runtime、Claude 模型与强度和手机 term.open 的一致，才能领取到。
 * 未开启预热时返回 null，不撤销电脑可能为同一目录做的声明。
 */
export function mobilePrewarmDeclaration(settings: unknown, targetId: string, cwd: string, claudeModel: LaunchModel = {}): MobilePrewarmDeclaration | null {
  if (!isRecord(settings)) return null
  if (!terminalPrewarmEnabled(readTerminalPrewarm(settings.terminalPrewarm), targetId)) return null
  const all = isRecord(settings.agents) && Object.hasOwn(settings.agents, targetId) && isRecord(settings.agents[targetId]) ? settings.agents[targetId] : {}
  const agents = AGENT_KINDS.flatMap((kind): TermAgentLaunch[] => {
    const prefs = Object.hasOwn(all, kind) && isRecord(all[kind]) ? all[kind] : {}
    const capabilities = AGENT_CAPABILITIES[kind]
    if (prefs.enabled === false || !capabilities.terminalMode) return []
    if (agentSdkSelected(kind, { terminalView: typeof prefs.terminalView === 'string' ? prefs.terminalView : undefined })) return []
    if (capabilities.chat && agentConversationMode(kind, prefs.conversationMode) !== 'terminal') return []
    const runtime = configuredAgentRuntime(kind, {
      path: typeof prefs.path === 'string' ? prefs.path : undefined,
      configDir: typeof prefs.configDir === 'string' ? prefs.configDir : undefined,
    })
    return [{ kind, ...(kind === 'claude' ? claudeModel : {}), ...(Object.keys(runtime).length ? { runtime } : {}) }]
  })
  return { cwd, shell: true, agents }
}

export class MobileTerminals {
  private enabled = false
  private readonly subscriptions = new Map<string, Subscription>()
  /** 按 (设备, 目标, 项目) 记下已核实可接管的 Agent 终端，写入等高频操作不必每次查询列表。 */
  private readonly shared = new Map<string, Set<string>>()
  private revision = 0
  private readonly now: () => Date
  /** (设备, 目标, 项目根) → 上次替手机声明预热的时间与模型。按设备记录，两台手机模型不同时不会在每次读列表时互相替换。 */
  private readonly prewarmed = new Map<string, { at: number; model: string }>()

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date())
  }

  get terminalEnabled(): boolean {
    return this.enabled
  }

  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return
    this.enabled = enabled
    this.clear()
  }

  clear(): void {
    this.revision += 1
    this.subscriptions.clear()
    this.shared.clear()
    this.prewarmed.clear()
  }

  disconnectDevice(deviceId: string): void {
    for (const [key, subscription] of this.subscriptions) {
      if (subscription.deviceId === deviceId) this.subscriptions.delete(key)
    }
    for (const key of this.shared.keys()) {
      if ((JSON.parse(key) as string[])[0] === deviceId) this.shared.delete(key)
    }
    for (const key of this.prewarmed.keys()) {
      if ((JSON.parse(key) as string[])[0] === deviceId) this.prewarmed.delete(key)
    }
  }

  toDevice(raw: unknown): { deviceId: string; event: { name: string; payload: unknown } } | null {
    if (!this.enabled || !isRecord(raw) || typeof raw.targetId !== 'string' ||
      typeof raw.name !== 'string' || !eventNames.has(raw.name) || !isRecord(raw.payload) ||
      typeof raw.payload.termId !== 'string') return null
    const key = termKey(raw.targetId, raw.payload.termId)
    const subscription = this.subscriptions.get(key)
    if (!subscription) return null
    return {
      deviceId: subscription.deviceId,
      event: { name: 'mobile.terminal', payload: {
        targetId: subscription.targetId,
        projectId: subscription.projectId,
        name: raw.name,
        payload: raw.payload,
      } },
    }
  }

  async run(invoke: Invoke, deviceId: string, method: MobileTerminalMethod, raw: unknown): Promise<unknown> {
    if (!this.enabled) throw new RouterError('terminal_disabled', '请在电脑的手机连接设置中启用手机终端')
    const revision = this.revision
    // 空项目还没有对话分组。按目标只读一次，避免为每个未打开的目录声明预热或登记接管权限。
    if (method === 'mobile.term.list' && isRecord(raw) && Array.isArray(raw.projectIds)) {
      const { targetId } = raw
      if (typeof targetId !== 'string' || !targetId) throw new RouterError('invalid_params', '缺少目标')
      const ids = new Set(raw.projectIds)
      const saved = await invoke('projects.list', { targetId })
      const projects = Array.isArray(saved) ? saved.filter((item) => isRecord(item) && item.targetId === targetId
        && ids.has(item.id) && item.hidden !== true && typeof item.path === 'string' && item.path) : []
      if (revision !== this.revision) throw new RouterError('terminal_disabled', '手机终端授权已变化，请重试')
      if (!projects.length) return { chats: [] }
      const result = await invoke('server.req', { targetId, method: 'term.list', params: {} })
      if (revision !== this.revision) throw new RouterError('terminal_disabled', '手机终端授权已变化，请重试')
      const list = isRecord(result) && Array.isArray(result.terminals) ? result.terminals : []
      const chats = projects.flatMap(({ id, path }) => {
        const terminals = list.filter((item) => sharedAgentTerminal(item, path) && item.terminalChat === true && item.alive === true)
          .map(({ termId, agent, cwd, startedAt, alive, busy, status, terminalChat }): TerminalThreadInfo =>
            ({ termId, agent, cwd, startedAt, alive, busy, status, terminalChat }))
        return terminals.length ? [{ projectId: id, terminals }] : []
      })
      return { chats }
    }
    const project = await mobileProject(invoke, raw)
    if (revision !== this.revision) throw new RouterError('terminal_disabled', '手机终端授权已变化，请重试')
    const prefix = terminalPrefix(deviceId, project)
    const sharedKey = JSON.stringify([deviceId, project.targetId, project.id])
    const req = (name: string, params: unknown) => invoke('server.req', { targetId: project.targetId, method: name, params })
    const { termId, sinceSeq, cols, rows, data } = project.params
    const listTerminals = async (): Promise<unknown[]> => {
      const result = await req('term.list', {})
      const list = isRecord(result) && Array.isArray(result.terminals) ? result.terminals : []
      const sharedIds = new Set(list.flatMap((value) =>
        !ownedTerminal(isRecord(value) ? value.termId : undefined, prefix) && sharedAgentTerminal(value, project.root) ? [value.termId] : []))
      if (revision === this.revision) this.shared.set(sharedKey, sharedIds)
      return list.filter((value) => isRecord(value) && (ownedTerminal(value.termId, prefix) ||
        (typeof value.termId === 'string' && sharedIds.has(value.termId))))
    }
    switch (method) {
      case 'mobile.term.list':
        // 手机看项目时定期读列表，顺带声明预热，电脑不在这个项目上时手机新建终端也能领取预热进程。
        this.declarePrewarm(invoke, req, project, deviceId)
        return { terminals: await listTerminals() }
      case 'mobile.term.open': {
        const account = parseAgent(project.params.accountTerminal)
        const agent = account ? undefined : parseAgent(project.params.agent)
        return req('term.open', {
          termId: `${prefix}${randomUUID().replace(/-/g, '')}`,
          cwd: project.root,
          cols,
          rows,
          ...(account ? { accountTerminal: { kind: account.kind, runtime: await this.agentRuntime(invoke, project.targetId, account.kind) } } : {}),
          ...(agent ? { agent: { ...agent, runtime: await this.agentRuntime(invoke, project.targetId, agent.kind) } } : {}),
        })
      }
      case 'mobile.term.upload':
        return this.upload(req, project, project.params)
    }

    if (typeof termId !== 'string') throw new RouterError('forbidden', '终端不属于当前设备或项目')
    if (!ownedTerminal(termId, prefix) && !this.shared.get(sharedKey)?.has(termId)) {
      // 网关重启或尚未列出时按需核实一次；不是同项目的 Agent 终端一律拒绝。
      await listTerminals()
      if (!this.shared.get(sharedKey)?.has(termId)) throw new RouterError('forbidden', '终端不属于当前设备或项目')
    }
    const key = termKey(project.targetId, termId)
    switch (method) {
      case 'mobile.term.attach': {
        // 单设备订阅：后接回的手机接管事件流；电脑端经自己的连接订阅，不受影响。
        const prior = this.subscriptions.get(key)
        const next = { deviceId, projectId: project.id, targetId: project.targetId }
        this.subscriptions.set(key, next)
        try {
          return await req('term.attach', { termId, sinceSeq })
        } catch (error) {
          if (this.subscriptions.get(key) === next) {
            if (prior) this.subscriptions.set(key, prior)
            else this.subscriptions.delete(key)
          }
          throw error
        }
      }
      case 'mobile.term.detach':
        // 已被其他手机接管时不取消对方的订阅。
        if (this.subscriptions.get(key)?.deviceId === deviceId) this.subscriptions.delete(key)
        return req('term.detach', { termId })
      case 'mobile.term.chatQueue': {
        if (revision !== this.revision) throw new RouterError('terminal_disabled', '手机终端授权已变化，请重试')
        const { sessionId, action, version, items, index, turn } = project.params
        const result = await req('term.chatQueue', { termId, sessionId, projectRoot: project.root, action, version, items,
          ...(turn === undefined ? {} : { turn }),
          ...(action === 'claimItem' ? { index } : {}) })
        if (revision !== this.revision) throw new RouterError('terminal_disabled', '手机终端授权已变化，请重试')
        return result
      }
      case 'mobile.term.chatRead':
      case 'mobile.term.chatInput': {
        if (revision !== this.revision) throw new RouterError('terminal_disabled', '手机终端授权已变化，请重试')
        const { sessionId, before, after, subagentCursor, includeImages, includeSkills, action, text, revision: inputRevision, sendId } = project.params
        const binding = { termId, sessionId, projectRoot: project.root }
        const result = method === 'mobile.term.chatRead'
          ? await req('term.chatRead', { ...binding, before, after, subagentCursor, queueVersion: project.params.queueVersion,
            includeImages: includeImages === true || undefined, includeSkills: includeSkills === true || undefined,
            quick: project.params.quick === true || undefined })
          : await req('term.chatInput', { ...binding, action, text, revision: inputRevision, sendId, decisionSeq: project.params.decisionSeq,
            ...(action === 'clearRestoredPrompt' || action === 'stashPrompt' || action === 'clearSentPrompt' || isTerminalPanelAction(action) ? { screenSeq: project.params.screenSeq } : {}) })
        if (revision !== this.revision) throw new RouterError('terminal_disabled', '手机终端授权已变化，请重试')
        return result
      }
      case 'mobile.term.chatRestart': {
        if (revision !== this.revision) throw new RouterError('terminal_disabled', '手机终端授权已变化，请重试')
        const { sessionId, access, revision: inputRevision } = project.params
        return req('term.chatRestart', { termId, sessionId, projectRoot: project.root, access, revision: inputRevision })
      }
      case 'mobile.term.write':
        return req('term.write', { termId, data, shortcut: project.params.shortcut })
      case 'mobile.term.resize':
        return req('term.resize', { termId, cols, rows })
      case 'mobile.term.close':
        this.subscriptions.delete(key)
        this.shared.get(sharedKey)?.delete(termId)
        return req('term.close', { termId })
      default:
        throw new RouterError('invalid_params', '未知手机终端操作')
    }
  }

  /** 沿用电脑为该目标保存的 Agent 路径与配置目录；手机不能指定目标机上的程序。 */
  private declarePrewarm(invoke: Invoke, req: (name: string, params: unknown) => Promise<unknown>, project: Project & { params: RecordValue }, deviceId: string): void {
    const key = JSON.stringify([deviceId, project.targetId, project.root])
    const claudeModel = parseLaunchModel(project.params.launchModel)
    const next = { at: this.now().getTime(), model: JSON.stringify(claudeModel) }
    const last = this.prewarmed.get(key)
    // 手机换了默认模型时立即重新声明，否则新建时规格对不上，领取不到。
    if (last && last.model === next.model && next.at - last.at < MOBILE_PREWARM_RENEW_MS) return
    this.prewarmed.set(key, next)
    void (async () => {
      const declaration = mobilePrewarmDeclaration(await invoke('settings.get', {}), project.targetId, project.root, claudeModel)
      if (declaration) await req('term.prewarm', declaration)
    })().catch(() => {
      // 旧版 server 不支持预热或设置读取失败时静默忽略，下次读列表再试。
      if (this.prewarmed.get(key) === next) this.prewarmed.delete(key)
    })
  }

  private async agentRuntime(invoke: Invoke, targetId: string, kind: AgentKind) {
    let settings: unknown = null
    try {
      settings = await invoke('settings.get', {})
    } catch {
      // 旧版本没有设置接口时按目标机默认解析。
    }
    const agents = isRecord(settings) && isRecord(settings.agents) && Object.hasOwn(settings.agents, targetId) ? settings.agents[targetId] : null
    const prefs = isRecord(agents) && Object.hasOwn(agents, kind) && isRecord(agents[kind]) ? agents[kind] : null
    if (prefs?.enabled === false) throw new RouterError('forbidden', '该 Agent 已在电脑设置中关闭')
    return configuredAgentRuntime(kind, {
      path: typeof prefs?.path === 'string' ? prefs.path : undefined,
      configDir: typeof prefs?.configDir === 'string' ? prefs.configDir : undefined,
    })
  }

  /** 把手机选的图片或文件写到项目的 .qingcode/terminal-paste 下，返回目标机路径供粘贴进终端。 */
  private async upload(req: (name: string, params: unknown) => Promise<unknown>, project: Project, params: RecordValue): Promise<{ path: string }> {
    const content = params.data
    if (typeof content !== 'string' || content.length === 0 || content.length % 4 !== 0 || !BASE64_RE.test(content)) {
      throw new RouterError('invalid_params', '上传内容无效')
    }
    // 手机网关继续维持单文件 700 KB 上限；电脑端由调用方用 MAX_TERMINAL_ATTACHMENT_BYTES 把关。
    if (Buffer.byteLength(content, 'base64') > MOBILE_UPLOAD_BYTES) throw new RouterError('too_large', '文件超过手机上传上限')
    try {
      const paths = await uploadTerminalPaste(req, project.root, [
        { name: typeof params.name === 'string' ? params.name : '', data: content },
      ], this.now())
      return { path: paths[0]! }
    } catch (err) {
      if (err instanceof TerminalPasteConflictError) throw new RouterError('conflict', '上传目录已存在，请重试')
      throw err
    }
  }
}
