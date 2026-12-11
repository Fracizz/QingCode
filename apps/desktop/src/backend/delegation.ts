import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, posix, win32 } from 'node:path'
import {
  AGENT_TOOL_GUIDE_END, AGENT_TOOL_GUIDE_START, DELEGATION, PROJECT_BRIDGE, PROJECT_BRIDGE_TIMEOUT_MS,
  isAbsoluteTargetPath, isAgentKind, isTerminalDelegationStatus, parseDelegationBridgeAction, parseDelegationTask,
  sameDelegationTaskState, scheduleAccessModes,
  type AgentKind, type DelegationBridgeAction, type DelegationRunParams, type DelegationTask,
} from '@qn/protocol'
import { agentRuntime } from '../shared/agentOpenConfig'
import type { DelegatedTask, DelegationSettings, DelegationWorker, Project, Target } from '../shared/backendApi'
import { appendBridgeGuide, bridgeCommand } from './agentProjects'
import { withFileMutation, writeFileAtomically } from './fileMutation'
import { readProjects } from './projectStore'
import { RouterError, toWireError, type BackendRouter } from './router'
import { withProjectMutation } from './scheduleProjects'
import { readAppSettings } from './settings/settingsStore'
import { readTargets } from './targetStore'
import type { TargetLink } from './types'

const TASK_LIMIT = 200
const MAX_RPC_TIME = 8000
const DEFAULT_SETTINGS: DelegationSettings = { enabled: false, coordinators: [], workers: [], maxRunning: 4 }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isTargetId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= 128 && !value.includes('\0')

function parseSettings(value: unknown): DelegationSettings | undefined {
  if (!isRecord(value) || typeof value.enabled !== 'boolean' || !Array.isArray(value.coordinators) ||
      !value.coordinators.every(isTargetId) || !Array.isArray(value.workers) ||
      typeof value.maxRunning !== 'number' || !Number.isInteger(value.maxRunning) ||
      value.maxRunning < 1 || value.maxRunning > 8) return
  const workers = new Map<string, DelegationWorker>()
  for (const worker of value.workers) {
    if (!isRecord(worker) || !isTargetId(worker.targetId) || workers.has(worker.targetId) ||
        !Array.isArray(worker.agents) || !worker.agents.every(isAgentKind) ||
        (worker.access !== undefined && !isRecord(worker.access))) return
    const agents = [...new Set(worker.agents)]
    const access: NonNullable<DelegationWorker['access']> = {}
    for (const agent of agents) {
      const mode = worker.access?.[agent]
      if (mode === undefined) continue
      const allowed = scheduleAccessModes(agent).find((item) => item === mode)
      if (!allowed) return
      access[agent] = allowed
    }
    workers.set(worker.targetId, { targetId: worker.targetId, agents, ...(Object.keys(access).length ? { access } : {}) })
  }
  return { enabled: value.enabled, coordinators: [...new Set(value.coordinators)], workers: [...workers.values()], maxRunning: value.maxRunning }
}

type StoredTask = { task: DelegatedTask; confirmed: boolean; sourceCwd?: string }
type State = { settings: DelegationSettings; tasks: StoredTask[] }
type Origin = { target: Target; thread?: string; agent: AgentKind; active: () => boolean }
type Worker = {
  ready(id: string): boolean
  request(id: string, method: string, params?: unknown, timeoutMs?: number): Promise<unknown>
}

function parseEntry(value: unknown): StoredTask | undefined {
  if (!isRecord(value) || !isRecord(value.task)) return
  const { originTargetId, originThreadId, originAgent, workerTargetId, prompt } = value.task
  const task = parseDelegationTask(value.task)
  if (!task || !isTargetId(originTargetId) || !isTargetId(workerTargetId) || typeof prompt !== 'string') return
  const sourceCwd = typeof value.sourceCwd === 'string' && isAbsoluteTargetPath(value.sourceCwd) ? value.sourceCwd : undefined
  return { confirmed: value.confirmed === true, sourceCwd, task: {
    ...task, originTargetId, workerTargetId, prompt: prompt.slice(0, 2000),
    ...(typeof originThreadId === 'string' ? { originThreadId } : {}),
    ...(isAgentKind(originAgent) ? { originAgent } : {}),
  } }
}

function transportError(error: unknown): boolean {
  return !(error instanceof RouterError) || ['closed', 'not_connected', 'timeout', 'server_restart'].includes(error.code)
}

export function withAgentToolContext(msg: Record<string, unknown>, tool: unknown): Record<string, unknown> {
  const thread = isRecord(msg.params) ? msg.params.threadId : undefined
  if (typeof thread !== 'string' || !thread.trim() || thread.length > 4096 || thread.includes('\0')) return msg
  const command = bridgeCommand(tool, 'agents', ['--thread', thread])
  if (!command.length) return msg
  return appendBridgeGuide(msg, [
    AGENT_TOOL_GUIDE_START,
    'To delegate work in QingCode Next, use this command prefix and append a command below.',
    ...command,
    'Use targets to discover ready workers and trusted project paths when needed. The same target and agent are allowed.',
    'start --wait --target TARGET --agent AGENT --cwd WORKER_PATH --worktree new --base SHARED_REF --prompt TASK',
    'read TASK_ID',
    'send TASK_ID --prompt FOLLOW_UP',
    'diff TASK_ID --out PATCH_FILE',
    'Use a worktree and a shared base for file edits. Omit --worktree and --base for read-only work in the shared project directory. Users handle approvals and questions in QingCode. Append skill for full help.',
    AGENT_TOOL_GUIDE_END,
  ])
}

function pathWithin(root: string, path: string, pathApi: typeof posix | typeof win32): boolean {
  if (pathApi === win32) {
    // 老的 Windows SSH 项目可能保存 SFTP 形式的绝对路径。
    root = root.replace(/^\/([a-z]:[\\/])/i, '$1')
    path = path.replace(/^\/([a-z]:[\\/])/i, '$1')
  }
  if (!pathApi.isAbsolute(root) || !pathApi.isAbsolute(path)) return false
  // Windows 的盘内路径依赖当前盘符，不能作为信任边界。
  if (pathApi === win32 && ![root, path].every((item) => /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(item))) return false
  const suffix = pathApi.relative(root, path)
  return suffix !== '..' && !suffix.startsWith('..' + pathApi.sep) && !pathApi.isAbsolute(suffix)
}

export class DesktopDelegation {
  private readonly file: string
  private readonly inFlight = new Set<string>()
  private readonly dispatching = new Map<string, Promise<unknown>>()

  constructor(private readonly userData: string, private readonly worker: Worker, private readonly router: BackendRouter) {
    this.file = join(userData, 'delegation.json')
  }

  register(): void {
    this.router.register('delegation.getSettings', async () => (await this.load()).settings)
    this.router.register('delegation.saveSettings', (params) => {
      const settings = parseSettings(params)
      if (!settings) throw new RouterError('invalid_params', '派发设置无效，并发上限必须是 1 到 8 的整数。')
      return this.mutate(async (state) => {
        state.settings = settings
        await this.save(state)
        return settings
      })
    })
    this.router.register('delegation.list', async () => (await this.load()).tasks.map(({ task }) => task))
    this.router.register('delegation.stop', async (params) => {
      await this.stop(await this.find(params?.id))
    })
    this.router.register('delegation.cleanup', async (params) => {
      const task = await this.find(params?.id)
      await this.accept(task, await this.worker.request(task.workerTargetId, DELEGATION.cleanup, { id: task.id }, 60_000))
    })
    this.router.onEmit((name, payload) => {
      if (name === 'target.state' && isRecord(payload) && payload.state === 'ready' && typeof payload.id === 'string') {
        void this.sync(payload.id).catch(() => undefined)
      }
    })
  }

  async enabled(target: Target, agent: AgentKind, thread: string): Promise<boolean> {
    if (target.kind === 'direct') return false
    const state = await this.load()
    return this.allowed(state.settings, target.id) && !state.tasks.some(({ task }) =>
      task.workerTargetId === target.id && task.agent === agent && task.threadId === thread)
  }

  update(targetId: string, payload: unknown): Promise<void> {
    return this.merge(targetId, [payload])
  }

  async receive(target: Target, link: TargetLink, payload: unknown, connected: () => boolean): Promise<void> {
    if (!isRecord(payload) || typeof payload.id !== 'string' || payload.kind !== 'delegation') return
    const { id, agent, thread } = payload
    const action = parseDelegationBridgeAction(payload.action)
    if (!action || !isAgentKind(agent)) return
    const deadline = Date.now() + PROJECT_BRIDGE_TIMEOUT_MS
    const origin = { target, agent, thread: typeof thread === 'string' ? thread : undefined,
      active: () => connected() && Date.now() < deadline }
    let reply: unknown
    try {
      reply = { id, ok: true, data: await this.apply(origin, action) }
    } catch (error) {
      reply = { id, ok: false, error: toWireError(error) }
    }
    if (connected()) await link.request(PROJECT_BRIDGE.reply, reply).catch(() => undefined)
  }

  private async apply(origin: Origin, action: DelegationBridgeAction): Promise<unknown> {
    const targets = await readTargets(this.userData)
    const current = targets.find(({ id }) => id === origin.target.id)
    if (!current || current.kind === 'direct' || current.kind !== origin.target.kind ||
        (current.kind === 'ssh' && (current.enabled === false || origin.target.kind !== 'ssh' ||
          current.host !== origin.target.host || current.port !== origin.target.port || current.username !== origin.target.username))) {
      throw new RouterError('forbidden', '主控目标已关闭或连接配置已改变。')
    }
    const state = await this.load()
    this.authorize(origin, state.settings)
    const from = origin.target.id
    if (action.operation === 'list') return state.tasks.flatMap(({ task }) => task.originTargetId === from ? [task] : [])
    if (action.operation === 'targets') {
      const [projects, prefs] = await Promise.all([readProjects(this.userData), readAppSettings(this.userData)])
      const ready = state.settings.workers.flatMap((worker) => {
        const target = targets.find(({ id }) => id === worker.targetId)
        if (!target || target.kind === 'direct' || (target.kind === 'ssh' && target.enabled === false) ||
            !this.worker.ready(target.id)) return []
        const agents = worker.agents.filter((agent) => prefs.agents[target.id]?.[agent]?.enabled !== false)
        return agents.length ? [{ id: target.id, name: target.name, agents }] : []
      })
      return Promise.all(ready.map(async (target) => ({
        ...target,
        ...(target.id === from ? { self: true } : {}),
        projects: await Promise.all(projects.filter((p) => p.targetId === target.id && p.trusted).map(async ({ name, path }) => {
          const directory = await this.worker.request(target.id, PROJECT_BRIDGE.directory, { path, native: true, git: true }, MAX_RPC_TIME)
            .catch(() => undefined)
          return { name, path, git: isRecord(directory) && directory.git === true }
        })),
      })))
    }
    if (action.operation === 'start') {
      const target = targets.find(({ id }) => id === action.target)
      const names = target ? [target] : targets.filter(({ name }) => name === action.target)
      if (!names.length) throw new RouterError('not_found', '没有找到执行目标。')
      if (names.length !== 1) throw new RouterError('ambiguous_target', '有多个目标使用此名称，请使用目标 id。')
      const workerTarget = names[0]!
      if (workerTarget.kind === 'direct') throw new RouterError('forbidden', '派发执行需要本机或 SSH 的 IPC 通道。')
      if (workerTarget.kind === 'ssh' && workerTarget.enabled === false) throw new RouterError('not_connected', '执行目标未启用。')
      return this.start(origin, workerTarget.id, action)
    }
    const task = await this.find(action.id, from)
    if (action.operation === 'read') return this.read(task)
    if (action.operation === 'stop') return this.stop(task)
    if (action.operation === 'diff') return this.worker.request(task.workerTargetId, DELEGATION.diff, { id: task.id }, PROJECT_BRIDGE_TIMEOUT_MS - 1500)
    return this.send(origin, task, action.prompt)
  }

  private async start(origin: Origin, workerTargetId: string, action: Extract<DelegationBridgeAction, { operation: 'start' }>) {
    const id = randomUUID()
    this.inFlight.add(id)
    try {
      // 项目校验与发起远端请求沿用定时任务的项目变更队列。
      const { task, request } = await withProjectMutation(async () => {
        this.workerAllowed((await this.load()).settings, workerTargetId, action.agent)
        const cwd = await this.trustedDirectory(workerTargetId, action.cwd, action.worktree !== undefined)
        const runtime = await this.runtime(workerTargetId, action.agent)
        return this.mutate(async (state) => {
          this.authorize(origin, state.settings)
          const worker = this.workerAllowed(state.settings, workerTargetId, action.agent)
          this.checkCapacity(state, id)
          const now = Date.now()
          const task: DelegatedTask = {
            id, agent: action.agent, cwd, prompt: action.prompt.slice(0, 2000), status: 'starting', turns: 0,
            originTargetId: origin.target.id, originAgent: origin.agent, originThreadId: origin.thread, workerTargetId,
            createdAt: now, updatedAt: now,
          }
          state.tasks.unshift({ task, confirmed: false, ...(action.worktree ? { sourceCwd: cwd } : {}) })
          await this.save(state)
          const params: DelegationRunParams = { id, agent: task.agent, cwd, prompt: action.prompt,
            runtime, access: worker.access?.[task.agent], model: null, effort: null,
            ...(action.worktree ? { worktree: action.worktree } : {}) }
          // 先保存路由记录，再发起请求，避免接收先于 RPC 回执到达的状态时找不到任务。
          const request = this.dispatch(task, DELEGATION.run, params, MAX_RPC_TIME, origin, state.settings)
          this.router.emit('delegation.changed', { task })
          return { task, request }
        })
      })
      const reply = await request
      if ('error' in reply) {
        if (!transportError(reply.error) || (reply.error instanceof RouterError && reply.error.code === 'not_connected')) {
          await this.failPending(task, 'dispatch_failed')
          throw reply.error
        }
        throw new RouterError('dispatch_unconfirmed', `无法确认任务 ${id} 是否已送达，请用 list 或 read 查询。`)
      }
      return this.accept(task, reply.value)
    } finally {
      this.inFlight.delete(id)
      this.dispatching.delete(id)
    }
  }

  private async send(origin: Origin, task: DelegatedTask, prompt: string): Promise<DelegatedTask> {
    if (this.inFlight.has(task.id)) throw new RouterError('busy', '派发任务正忙。')
    this.inFlight.add(task.id)
    try {
      const { request } = await withProjectMutation(async () => {
        const { task: latest, sourceCwd } = await this.findEntry(task.id)
        if (!isTerminalDelegationStatus(latest.status)) throw new RouterError('busy', '派发任务正忙。')
        this.workerAllowed((await this.load()).settings, latest.workerTargetId, latest.agent)
        const cwd = sourceCwd ?? latest.cwd
        if (await this.trustedDirectory(latest.workerTargetId, cwd) !== cwd) {
          throw new RouterError('forbidden', '执行会话的工作目录已改变。')
        }
        const runtime = await this.runtime(latest.workerTargetId, latest.agent)
        const state = await this.load()
        const worker = this.workerAllowed(state.settings, latest.workerTargetId, latest.agent)
        this.checkCapacity(state, latest.id)
        return { request: this.dispatch(latest, DELEGATION.send, {
          id: latest.id, prompt, runtime, access: worker.access?.[latest.agent], model: null, effort: null,
        }, PROJECT_BRIDGE_TIMEOUT_MS - MAX_RPC_TIME, origin, state.settings) }
      })
      const reply = await request
      if ('error' in reply) throw reply.error
      return this.accept(task, reply.value)
    } finally {
      this.inFlight.delete(task.id)
      this.dispatching.delete(task.id)
    }
  }

  private async read(task: DelegatedTask): Promise<DelegatedTask & { stale?: true }> {
    if (this.worker.ready(task.workerTargetId)) {
      try {
        return await this.accept(task, await this.worker.request(task.workerTargetId, DELEGATION.read, { id: task.id }, MAX_RPC_TIME))
      } catch (error) {
        if (!transportError(error) && !(error instanceof RouterError && error.code === 'not_found')) throw error
      }
    }
    return { ...await this.find(task.id), stale: true }
  }

  private async stop(task: DelegatedTask): Promise<DelegatedTask> {
    await this.dispatching.get(task.id)
    if (!this.worker.ready(task.workerTargetId)) {
      const latest = await this.find(task.id)
      if (isTerminalDelegationStatus(latest.status) && !this.inFlight.has(task.id)) return latest
      throw new RouterError('not_connected', '执行目标离线，请连接后停止任务。')
    }
    return this.accept(task, await this.worker.request(task.workerTargetId, DELEGATION.stop, { id: task.id }, MAX_RPC_TIME))
  }

  private async runtime(targetId: string, agent: AgentKind) {
    const prefs = (await readAppSettings(this.userData)).agents[targetId]?.[agent]
    if (prefs?.enabled === false) throw new RouterError('forbidden', '执行目标上的该 Agent 已停用。')
    // 定时任务未明确选择模型时跟随目标机 Agent 配置，派发沿用该默认行为。
    return agentRuntime(agent, prefs?.path, prefs?.configDir)
  }

  private dispatch(task: DelegatedTask, method: string, params: unknown, timeout: number, origin: Origin, settings: DelegationSettings) {
    const request = Promise.resolve().then(() => {
      this.authorize(origin, settings)
      return this.worker.request(task.workerTargetId, method, params, timeout)
    }).then((value) => ({ value }), (error: unknown) => ({ error }))
    this.dispatching.set(task.id, request)
    return request
  }

  private async trustedDirectory(targetId: string, path: string, worktree = false): Promise<string> {
    const projects = (await readProjects(this.userData)).filter((p) => p.targetId === targetId && p.trusted)
    if (!projects.length) throw new RouterError('forbidden', '执行目录必须属于该目标上的受信任项目。')
    const directory = await this.worker.request(targetId, PROJECT_BRIDGE.directory, { path, native: true, ...(worktree ? { git: true } : {}) }, MAX_RPC_TIME)
    if (!isRecord(directory) || typeof directory.path !== 'string' || typeof directory.windows !== 'boolean') {
      throw new RouterError('invalid_response', '执行目标未返回有效的工作目录。')
    }
    const actual = directory.path
    const pathApi = directory.windows ? win32 : posix
    // 同时检查传入路径和目标机解析后的路径，避免目录链接把信任扩到项目外。
    const contains = (project: Project) => pathWithin(project.path, path, pathApi) && pathWithin(project.path, actual, pathApi)
    if (!projects.some(contains)) throw new RouterError('forbidden', '执行目录必须属于该目标上的受信任项目。')
    if (worktree && typeof directory.git !== 'boolean') throw new RouterError('method', '请升级执行目标的服务后再派发独立工作区任务。')
    if (worktree && !directory.git) throw new RouterError('not_git_repo', '派发工作目录不在 Git 仓库内。')
    return actual
  }

  private workerAllowed(settings: DelegationSettings, targetId: string, agent: AgentKind): DelegationWorker {
    const worker = settings.workers.find((item) => item.targetId === targetId)
    if (!worker) throw new RouterError('forbidden', '该目标未配置为执行方。')
    if (!this.worker.ready(targetId)) throw new RouterError('not_connected', '执行目标未连接。')
    if (!worker.agents.includes(agent)) throw new RouterError('forbidden', '该执行目标未为所选 Agent 开放派发。')
    return worker
  }

  private checkCapacity(state: State, id: string): void {
    const running = state.tasks.filter(({ task }) => task.id !== id &&
      (!isTerminalDelegationStatus(task.status) || this.inFlight.has(task.id))).length
    if (running >= state.settings.maxRunning) throw new RouterError('busy', '电脑已达到派发任务并发上限。')
  }

  private allowed(settings: DelegationSettings, id: string): boolean {
    return settings.enabled && settings.coordinators.includes(id)
  }

  private authorize(origin: Origin, settings: DelegationSettings): void {
    if (!origin.active() || !this.allowed(settings, origin.target.id)) {
      throw new RouterError('forbidden', '电脑未授权该主控目标派发，或当前路由已失效。')
    }
  }

  private async find(id: unknown, originId?: string): Promise<DelegatedTask> {
    return (await this.findEntry(id, originId)).task
  }

  private async findEntry(id: unknown, originId?: string): Promise<StoredTask> {
    const entry = (await this.load()).tasks.find(({ task }) =>
      task.id === id && (originId === undefined || task.originTargetId === originId))
    if (!entry) throw new RouterError('not_found', '派发任务不存在。')
    return entry
  }

  private async accept(task: DelegatedTask, remote: unknown): Promise<DelegatedTask> {
    if (parseDelegationTask(remote)?.id !== task.id) throw new RouterError('invalid_response', '执行目标未返回该任务的有效记录。')
    await this.merge(task.workerTargetId, [remote])
    return this.find(task.id)
  }

  private async sync(id: string): Promise<void> {
    const prior = (await this.load()).tasks.filter(({ task }) => task.workerTargetId === id)
    if (!prior.length) return
    const remote = await this.worker.request(id, DELEGATION.list, {}, MAX_RPC_TIME)
    if (!Array.isArray(remote)) return
    await this.merge(id, remote, prior)
  }

  private async merge(targetId: string, values: unknown[], prior?: StoredTask[]): Promise<void> {
    const remote = new Map(values.flatMap((value) => {
      const task = parseDelegationTask(value)
      return task ? [[task.id, task] as const] : []
    }))
    if (!remote.size && !prior?.length) return
    await this.mutate(async (state) => {
      const changed: DelegatedTask[] = []
      let dirty = false
      for (const entry of state.tasks) {
        const { task } = entry
        if (task.workerTargetId !== targetId) continue
        const next = remote.get(task.id)
        if (next && next.agent === task.agent && (!entry.confirmed || next.updatedAt > task.updatedAt)) {
          entry.task = { ...task, ...next, worktree: next.worktree, changes: next.changes }
          entry.confirmed = true
          dirty = true
          if (!sameDelegationTaskState(task, next)) changed.push(entry.task)
        } else if (!next && prior?.some((before) => before.task.id === task.id && before.task.updatedAt === task.updatedAt) &&
            !isTerminalDelegationStatus(task.status) && !this.inFlight.has(task.id)) {
          entry.task = { ...task, status: 'failed', error: 'worker_task_missing' }
          changed.push(entry.task)
          dirty = true
        }
      }
      if (dirty) await this.writeThenEmit(state, changed)
    })
  }

  private failPending(task: DelegatedTask, error: string): Promise<void> {
    return this.mutate(async (state) => {
      const entry = state.tasks.find((item) => item.task.id === task.id)
      if (!entry || entry.confirmed) return
      entry.task = { ...entry.task, status: 'failed', error }
      await this.writeThenEmit(state, [entry.task])
    })
  }

  private async load(): Promise<State> {
    try {
      const value: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      if (isRecord(value)) return {
        settings: parseSettings(value.settings) ?? DEFAULT_SETTINGS,
        tasks: Array.isArray(value.tasks) ? value.tasks.map(parseEntry).filter((entry) => entry !== undefined).slice(0, TASK_LIMIT) : [],
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return { settings: DEFAULT_SETTINGS, tasks: [] }
  }

  private mutate<T>(change: (state: State) => Promise<T>): Promise<T> {
    return withFileMutation(this.file, async () => change(await this.load()))
  }

  private async writeThenEmit(state: State, changed: DelegatedTask[]): Promise<void> {
    await this.save(state)
    for (const task of changed) this.router.emit('delegation.changed', { task })
  }

  private save(state: State): Promise<void> {
    state.tasks.sort((a, b) => b.task.createdAt - a.task.createdAt)
    while (state.tasks.length > TASK_LIMIT) {
      const index = state.tasks.findLastIndex(({ task }) => isTerminalDelegationStatus(task.status) && !this.inFlight.has(task.id))
      if (index < 0) break
      state.tasks.splice(index, 1)
    }
    return writeFileAtomically(this.file, JSON.stringify(state))
  }
}
