import { createHash, randomUUID } from 'node:crypto'
import { isAgentSessionId, type AgentKind, type MobileTerminalMethod } from '@qn/protocol'
import { configuredAgentRuntime } from '../../shared/agentOpenConfig'
import { RouterError } from '../router'
import { mobileProject } from './projectAccess'

type RecordValue = Record<string, unknown>
const isRecord = (value: unknown): value is RecordValue => typeof value === 'object' && value !== null && !Array.isArray(value)
type Invoke = (method: string, params: unknown) => Promise<unknown>
type Subscription = { deviceId: string; projectId: string; targetId: string }
type Project = { id: string; targetId: string; root: string }
const termKey = (targetId: string, termId: string) => JSON.stringify([targetId, termId])
const eventNames = new Set(['term.data', 'term.exit', 'term.resized', 'term.error'])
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

type AgentLaunch = { kind: AgentKind; from?: string; fork?: boolean }

function parseAgent(value: unknown): AgentLaunch | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || !AGENT_KINDS.includes(value.kind as AgentKind)) throw new RouterError('invalid_params', 'Agent 类型无效')
  const launch: AgentLaunch = { kind: value.kind as AgentKind }
  if (value.from !== undefined) {
    if (!isAgentSessionId(value.from)) throw new RouterError('invalid_params', '会话 id 无效')
    launch.from = value.from
  }
  if (value.fork !== undefined) {
    if (typeof value.fork !== 'boolean' || (value.fork && !launch.from)) throw new RouterError('invalid_params', '分支参数无效')
    if (value.fork) launch.fork = true
  }
  return launch
}

/** 上传文件名只保留最后一段，并替换 Windows 与 Shell 中有特殊含义的字符。 */
export function safeUploadName(name: unknown): string {
  const base = typeof name === 'string' ? name.split(/[\\/]/).at(-1) ?? '' : ''
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*'`$!&;(){}[\]\s]+/g, '_').replace(/^[.\-_]+/, '').slice(-100)
  return cleaned || 'file'
}

export function uploadStamp(date: Date): string {
  const pad = (value: number, size = 2) => String(value).padStart(size, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
}

/** 拼目标机路径：沿用项目根的分隔符，SFTP 风格 `/D:/x` 去掉前导斜杠。 */
export function joinTargetPath(root: string, ...parts: string[]): string {
  const base = root.replace(/^\/(?=[A-Za-z]:\/)/, '').replace(/[\\/]+$/, '')
  const sep = base.includes('\\') ? '\\' : '/'
  return [base, ...parts].join(sep)
}

export class MobileTerminals {
  private enabled = false
  private readonly subscriptions = new Map<string, Subscription>()
  /** 按 (设备, 目标, 项目) 记下已核实可接管的 Agent 终端，写入等高频操作不必每次查询列表。 */
  private readonly shared = new Map<string, Set<string>>()
  private revision = 0
  private readonly now: () => Date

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
  }

  disconnectDevice(deviceId: string): void {
    for (const [key, subscription] of this.subscriptions) {
      if (subscription.deviceId === deviceId) this.subscriptions.delete(key)
    }
    for (const key of this.shared.keys()) {
      if ((JSON.parse(key) as string[])[0] === deviceId) this.shared.delete(key)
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
        return { terminals: await listTerminals() }
      case 'mobile.term.open': {
        const agent = parseAgent(project.params.agent)
        return req('term.open', {
          termId: `${prefix}${randomUUID().replace(/-/g, '')}`,
          cwd: project.root,
          cols,
          rows,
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
      case 'mobile.term.write':
        return req('term.write', { termId, data })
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
    if (Buffer.byteLength(content, 'base64') > MOBILE_UPLOAD_BYTES) throw new RouterError('too_large', '文件超过手机上传上限')
    const name = safeUploadName(params.name)
    const base = joinTargetPath(project.root, '.qingcode', 'terminal-paste')
    const stamp = uploadStamp(this.now())
    let directory = joinTargetPath(base, stamp)
    for (let attempt = 1; ; attempt++) {
      try {
        await req('fs.stat', { path: directory })
      } catch {
        break
      }
      // 同一毫秒的批次加序号，避免覆盖。
      if (attempt > 20) throw new RouterError('conflict', '上传目录已存在，请重试')
      directory = joinTargetPath(base, `${stamp}-${attempt}`)
    }
    await req('fs.mkdir', { path: directory, recursive: true })
    // 粘贴的临时文件不应进入版本库。
    await req('fs.write', { path: joinTargetPath(base, '.gitignore'), content: '*\n', create: true })
    const path = joinTargetPath(directory, name)
    await req('fs.write', { path, content, encoding: 'base64', create: true })
    return { path }
  }
}
