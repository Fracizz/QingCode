import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  defaultScheduleAccess, formatScheduleSkillTokens, isAgentKind, LIMIT_CONTINUATION_PROMPT, parseScheduleAccess, parseScheduleKind, parseScheduleModel,
  SCHEDULE_WARMUP_PROMPT, scheduleSkillsInPrompt,
  type AgentKind, type ScheduleAccessMode, type ScheduleInput, type ScheduleKind, type ScheduleRun, type ScheduleRuntime,
  type LimitContinuation, type LimitContinuationChangedEvent, type ScheduleSummary,
} from '@qn/protocol'
import { nativeAgentCwd, normalizePathForCompare } from '../workspace/paths'
import { WorkspaceError } from '../workspace/index'
import { nextScheduleAt, onceScheduleAt, parseCadence } from './cadence'
import { nextCreditExpiry, REDEEM_LEAD, RedeemUnconfirmedError, type CreditCheck, type ExpiringCreditChecker } from './expiringCredits'
import { runtimeConfig, runtimePath, sameScheduleRuntime, type ScheduleRunner } from './runner'

const MAX_TASKS = 100
const MAX_PROJECT_PATH_LENGTH = 4096
const KEEP_RUNS = 50
const MAX_SLEEP = 60_000
const LATE_GRACE = 90_000
const ONE_OFF_GRACE = 12 * 60 * 60_000
const RETRY_WHEN_BUSY = 5_000
const CONTINUATION_RESET_LAG = 30_000
const KEEP_CONTINUATIONS = 250
/** 没有临近过期的卡时，多久核对一次新发放或已用掉的重置卡。 */
const CREDIT_CHECK_INTERVAL = 24 * 60 * 60_000
/** 读不到重置卡或其明细时的重试间隔；卡即将过期时改用短间隔。 */
const CREDIT_RETRY = 60 * 60_000
const CREDIT_URGENT_RETRY = 5_000
/** 按间隔预热时，窗口重置后再等这么久才发下一次，避免请求仍落在旧窗口里。 */
const WINDOW_RESET_LAG = 60_000
/** 计划时刻比窗口重置早不超过这么久时顺延到重置之后，更早的跳过。 */
const WINDOW_SLACK = 10 * 60_000

type Json = Record<string, unknown>
type Task = Omit<ScheduleInput,
  'id' | 'piAcknowledged' | 'fullAccessAcknowledged' | 'resetCreditAcknowledged' | 'threadId' | 'access'> & {
  id: string
  kind: ScheduleKind
  access: ScheduleAccessMode
  threadId?: string
  realCwd: string
  runtime: ScheduleRuntime
  claudeSdk?: true
  nextRunAt: number | null
  retryAt?: number
  runs: ScheduleRun[]
  /** 下次核对重置卡的时间，仅重置卡任务有。 */
  creditCheckAt?: number
  /** 最近一张会过期的卡的过期时间；null 表示没有，省略表示还没读到。 */
  creditExpiresAt?: number | null
}
type Store = {
  version: 1 | 2 | 3 | 4
  tasks: Task[]
  blockedUntil: Partial<Record<AgentKind, number | null>>
  continuations?: Continuation[]
}

type Continuation = LimitContinuationChangedEvent & LimitContinuation & {
  runtime: ScheduleRuntime
  seen: string[]
  cwd?: string
  realCwd?: string
  retryAt?: number
  hidden?: true
}

type ContinuationOptions = {
  changed: (event: LimitContinuationChangedEvent) => void
  busy: (agent: AgentKind, threadId: string) => boolean
}

const asRecord = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}

const samePath = (a: string, b: string, platform = process.platform): boolean => platform === 'win32'
  ? normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform)
  : a === b

const unfinished = (run: ScheduleRun): boolean => run.status === 'running' || run.status === 'waiting'

const continuationId = ({ agent, threadId, turnId }: Continuation): string => JSON.stringify([agent, threadId, turnId])

const validThreadId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\s\0]/.test(id)

export class ScheduleService {
  private readonly file: string
  private data: Store = { version: 1, tasks: [], blockedUntil: {} }
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private storageFailed = false
  private checkingCredits = false

  constructor(
    stateDir: string,
    private readonly runner: Pick<ScheduleRunner, 'busy' | 'start' | 'stop'> & { readonly preparingTaskId?: string },
    private readonly changed: (cwd: string) => void,
    private readonly log: (message: string) => void,
    private readonly credits?: Pick<ExpiringCreditChecker, 'check'>,
    private readonly now: () => number = Date.now,
    private readonly continuationOptions?: ContinuationOptions,
  ) {
    this.file = path.join(stateDir, 'schedules.json')
    try {
      this.recover()
    } catch {
      this.failStorage()
    }
    this.arm()
  }

  get keepAlive(): boolean {
    return !this.storageFailed && (this.data.tasks.some((task) => task.enabled) ||
      this.data.continuations?.some((record) => record.status === 'scheduled' || record.status === 'sending') === true)
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
  }

  request(method: string, params: Json): unknown {
    if (method === 'schedule.capabilities') {
      return { continueThread: true, listAll: true, skills: true, warmup: true, warmupInterval: true, resetCredit: true,
        once: true, limitContinuation: true }
    }
    if (method === 'schedule.preview') {
      const cadence = parseCadence(params.cadence)
      if (!cadence) throw new WorkspaceError('params', '定时规则无效')
      let after = this.now()
      if (cadence.frequency === 'once') return [this.futureOnce(cadence)]
      return Array.from({ length: 3 }, () => (after = nextScheduleAt(cadence, after)))
    }
    if (this.storageFailed) throw new WorkspaceError('internal', '定时任务存储不可用')
    if (method.startsWith('schedule.continuation.')) return this.continuationRequest(method, params)
    // 集中管理页一次取目标上的全部任务，其余方法仍按项目定位任务。
    if (method === 'schedule.list' && params.cwd === undefined) return this.data.tasks.map((task) => this.summary(task))
    // 移除项目或撤销信任只需匹配已存记录。POSIX 目标上也可能留有 Windows 项目，不能用它启动任务。
    const platform = method === 'schedule.pauseProject' && isForeignWindowsPath(params.cwd) ? 'win32' : process.platform
    const cwd = projectPath(params.cwd, platform)
    const tasks = this.data.tasks.filter((task) => samePath(task.cwd, cwd, platform))
    if (method === 'schedule.list') return tasks.map((task) => this.summary(task))
    if (method === 'schedule.pauseProject') {
      const inProject = (record: Continuation) => !!record.cwd && samePath(record.cwd, cwd, platform)
      const continuations = (this.data.continuations ?? []).filter(inProject)
      if (!tasks.length && !continuations.length) return { paused: 0 }
      this.cancelContinuations(inProject)
      const enabled = tasks.filter((task) => task.enabled)
      if (enabled.length) {
        const ids = new Set(enabled.map((task) => task.id))
        this.commit({
          ...this.data, tasks: this.data.tasks.map((task) =>
            ids.has(task.id) ? { ...task, enabled: false, nextRunAt: null, retryAt: undefined } : task),
        }, cwd)
      }
      this.runner.stop(new Set([...tasks.map(({ id }) => id), ...continuations.map(continuationId)]))
      return { paused: enabled.length }
    }
    const task = tasks.find(({ id }) => id === params.id)
    if (method === 'schedule.upsert' && params.id === undefined) return this.saveTask(cwd, params)
    if (!task) throw new WorkspaceError('not_found', '定时任务不存在')
    switch (method) {
      case 'schedule.runs':
        return task.runs
      case 'schedule.upsert':
        return this.saveTask(cwd, params, task)
      case 'schedule.delete':
        if (task.runs.some(unfinished)) throw new WorkspaceError('conflict', '任务正在运行，请等待结束后再删除')
        this.commit({ ...this.data, tasks: this.data.tasks.filter(({ id }) => id !== task.id) }, task.cwd)
        return {}
      case 'schedule.setEnabled': {
        if (typeof params.enabled !== 'boolean') throw new WorkspaceError('params', '缺少任务启用状态')
        if (!params.enabled && task.cadence?.frequency === 'once' && task.runs.some(unfinished)) {
          // 到点已先落盘停用。启动宿主、读会话期间仍可撤销，发出之后不能承诺取消。
          if (this.runner.preparingTaskId !== task.id) throw new WorkspaceError('conflict', '任务正在运行，请等待结束后再编辑')
          this.runner.stop(new Set([task.id]))
          return this.summary(this.data.tasks.find(({ id }) => id === task.id)!)
        }
        if (params.enabled && task.agent === 'claude' && task.cadence?.frequency === 'once' && !task.claudeSdk) {
          throw new WorkspaceError('conflict', '请在 Claude SDK 对话模式下重新保存单次任务')
        }
        if (params.enabled) this.checkProject(task)
        if (params.enabled && task.cadence?.frequency === 'once' && !task.enabled) this.futureOnce(task.cadence)
        const updated = {
          ...task, enabled: params.enabled, nextRunAt: params.enabled
            ? task.cadence?.frequency === 'once' && task.enabled ? task.nextRunAt : this.next(task)
            : null,
          ...(params.enabled ? {} : { retryAt: undefined }),
          ...(task.kind === 'resetCredit' ? { creditCheckAt: this.now() } : {}),
        }
        this.put(updated, params.enabled)
        return this.summary(updated)
      }
      case 'schedule.runNow':
        if (task.cadence?.frequency === 'once') throw new WorkspaceError('params', '单次任务按指定时间运行')
        // 用卡时间由卡的过期时间决定，提前用卡请走额度详情里的手动兑换。
        if (task.kind === 'resetCredit') throw new WorkspaceError('params', '使用重置卡的任务不能立即运行')
        if (this.runner.busy) throw new WorkspaceError('conflict', '当前目标已有定时任务运行')
        if (this.blockedUntil(task.agent) || this.data.blockedUntil[task.agent] === null) {
          throw new WorkspaceError('conflict', 'Agent 额度尚未恢复')
        }
        this.checkProject(task)
        return { runId: this.dispatch(task, null) }
      default:
        throw new WorkspaceError('params', '未知定时任务方法')
    }
  }

  /** 只记录已经结束且由官方拒绝的轮次。记录本身没有任何发送授权。 */
  recordLimit(agent: 'codex' | 'claude', threadId: string, turnId: string, resetsAt: number | null, runtime: ScheduleRuntime): void {
    if (this.stopped || this.storageFailed || !validThreadId(threadId) || !validThreadId(turnId)) return
    let configured: ScheduleRuntime
    try {
      configured = parseRuntime(agent, runtime)
    } catch {
      // 不能可靠重建的运行配置不提供自动继续。
      return
    }
    const current = this.findContinuation(agent, threadId)
    if (current?.seen.includes(turnId)) {
      // Codex 的额度快照可以晚于错误通知。只补齐还没有授权的同一轮次。
      if (current.turnId === turnId && current.status === 'available' && current.resetsAt === null && resetsAt !== null) {
        try {
          this.putContinuation({ ...current, resetsAt, sendAt: resetsAt + CONTINUATION_RESET_LAG })
        } catch {
          this.failStorage()
        }
      }
      return
    }
    try {
      this.putContinuation({
        agent, threadId, turnId, resetsAt, status: 'available', sendAt: resetsAt === null ? null : resetsAt + CONTINUATION_RESET_LAG,
        runtime: configured, seen: [turnId, ...current?.seen ?? []].slice(0, 16),
      })
    } catch {
      this.failStorage()
    }
  }

  private pendingContinuation(record: Continuation): boolean {
    // sending 在启动宿主前已写盘；真正发出后收到自身的 turn/started 不应撤销。
    return record.status === 'scheduled' || (record.status === 'sending' && this.runner.preparingTaskId === continuationId(record))
  }

  /** 同一配置出现更晚或无法确定的限额时，原时间的确认失效，必须重新确认。 */
  observeCodexLimit(resetsAt: number | null, runtime: ScheduleRuntime): void {
    if (this.stopped || this.storageFailed) return
    const now = this.now()
    const targets = (this.data.continuations ?? []).filter((record) => record.agent === 'codex' &&
      (record.status === 'available' || this.pendingContinuation(record)) &&
      (record.sendAt === null || record.sendAt + ONE_OFF_GRACE > now) &&
      (record.resetsAt === null ? !!record.cwd && resetsAt !== null : resetsAt === null || resetsAt > record.resetsAt) &&
      sameScheduleRuntime('codex', record.runtime, runtime))
    if (!targets.length) return
    try {
      this.commit({ ...this.data, continuations: this.data.continuations?.map((record) => targets.includes(record)
        ? { ...record, status: 'available', resetsAt, sendAt: resetsAt === null ? null : resetsAt + CONTINUATION_RESET_LAG,
          retryAt: undefined } : record) })
      this.runner.stop(new Set(targets.map(continuationId)))
      for (const target of targets) this.publishContinuation(target)
    } catch {
      this.failStorage()
    }
  }

  cancelConversation(agent: AgentKind, threadId: string): void {
    this.cancelContinuations((record) => record.agent === agent && record.threadId === threadId)
  }

  cancelProfile(agent: AgentKind, runtime?: ScheduleRuntime): void {
    this.cancelContinuations((record) => record.agent === agent && (!runtime || !sameScheduleRuntime(agent, record.runtime, runtime)))
  }

  /** 从 SDK 切回终端时撤销尚未发送的授权，重启后也不能沿用。 */
  disableClaudeSdk(): void {
    if (this.stopped || this.storageFailed) return
    this.cancelProfile('claude')
    const targets = this.data.tasks.filter((task) => task.agent === 'claude' && task.claudeSdk && task.cadence?.frequency === 'once')
    if (!targets.length) return
    const tasks = this.data.tasks.map((task) => targets.includes(task)
      ? { ...task, enabled: false, nextRunAt: null, retryAt: undefined, claudeSdk: undefined } : task)
    this.commit({ ...this.data, tasks }, ...new Set(targets.map(({ cwd }) => cwd)))
    if (targets.some(({ id }) => id === this.runner.preparingTaskId)) this.runner.stop()
  }

  private cancelContinuations(matches: (record: Continuation) => boolean): void {
    if (this.stopped || this.storageFailed) return
    const targets = (this.data.continuations ?? []).filter((record) => matches(record) &&
      (this.pendingContinuation(record) || record.status === 'available'))
    if (!targets.length) return
    try {
      this.write({ ...this.data, continuations: this.data.continuations?.map((record) => targets.includes(record)
        ? { ...record, status: 'cancelled', retryAt: undefined, ...(record.status === 'available' ? { hidden: true } : {}) } : record) })
      this.arm()
      this.runner.stop(new Set(targets.map(continuationId)))
      for (const target of targets) this.publishContinuation(target)
    } catch {
      this.failStorage()
    }
  }

  private findContinuation(agent: AgentKind, threadId: string): Continuation | undefined {
    return this.data.continuations?.find((record) => record.agent === agent && record.threadId === threadId)
  }

  private continuationRequest(method: string, params: Json): LimitContinuation | null {
    const { agent, threadId, turnId } = params
    if ((agent !== 'codex' && agent !== 'claude') || !validThreadId(threadId)) {
      throw new WorkspaceError('params', '所选对话不支持重置后继续')
    }
    const current = this.findContinuation(agent, threadId)
    if (method === 'schedule.continuation.get') {
      if (!current || current.hidden || (current.status === 'available' && current.sendAt !== null && current.sendAt + ONE_OFF_GRACE <= this.now())) return null
      return continuationSummary(current)
    }
    if (method === 'schedule.continuation.cancel') {
      if (current && current.turnId === turnId && this.pendingContinuation(current)) {
        const updated: Continuation = { ...current, status: 'cancelled', retryAt: undefined }
        this.putContinuation(updated)
        this.runner.stop(new Set([continuationId(current)]))
        return continuationSummary(updated)
      }
      return current ? continuationSummary(current) : null
    }
    if (method !== 'schedule.continuation.enable') throw new WorkspaceError('params', '未知定时任务方法')
    if (!current || current.turnId !== turnId || current.resetsAt !== params.resetsAt || current.sendAt === null ||
      current.sendAt + ONE_OFF_GRACE <= this.now() || (current.status !== 'available' && current.status !== 'scheduled')) {
      throw new WorkspaceError('conflict', '本次限额已变化，请重新查看')
    }
    const cwd = projectPath(params.cwd)
    const realCwd = resolveProject(cwd)
    if (params.runtime !== undefined && !sameScheduleRuntime(agent, current.runtime, parseRuntime(agent, params.runtime))) {
      throw new WorkspaceError('conflict', 'Agent 配置已变化，请重新打开对话')
    }
    if (current.status === 'scheduled') return continuationSummary(current)
    if ((this.data.continuations ?? []).filter((record) => record.status === 'scheduled').length >= MAX_TASKS) {
      throw new WorkspaceError('conflict', '当前目标的定时任务已达上限')
    }
    const updated: Continuation = { ...current, cwd, realCwd, status: 'scheduled' }
    this.putContinuation(updated)
    return continuationSummary(updated)
  }

  private putContinuation(record: Continuation): void {
    const others = (this.data.continuations ?? []).filter(({ agent, threadId }) => record.agent !== agent || record.threadId !== threadId)
    const records = [record, ...others]
    const active = records.filter((item) => item.status === 'scheduled' || item.status === 'sending')
    this.commit({ ...this.data, continuations: [...active, ...records.filter((item) => !active.includes(item)).slice(0, KEEP_CONTINUATIONS)] })
    this.publishContinuation(record)
  }

  private publishContinuation({ agent, threadId }: LimitContinuationChangedEvent): void {
    this.continuationOptions?.changed({ agent, threadId })
  }

  private saveTask(cwd: string, params: Json, previous?: Task): ScheduleSummary {
    const name = typeof params.name === 'string' ? params.name.trim() : ''
    let cadence = parseCadence(params.cadence)
    const { agent, enabled } = params
    if (!name || name.length > 120 || !isAgentKind(agent) || typeof enabled !== 'boolean') {
      throw new WorkspaceError('params', '请填写有效的任务名称、Agent、提示词与定时规则')
    }
    const kind = parseScheduleKind(agent, params.kind ?? previous?.kind)
    const custom = kind === 'prompt'
    // 间隔只为衔接五小时窗口，提示词任务不按间隔重复发送。
    if (custom && cadence) cadence = { ...cadence, intervalHours: undefined }
    const resetCredit = kind === 'resetCredit'
    // 预热固定发送最小提示词，只为提前启动额度窗口；重置卡任务不发提示词。
    const prompt = kind === 'warmup' ? SCHEDULE_WARMUP_PROMPT
      : custom && typeof params.prompt === 'string' ? params.prompt.trim() : ''
    if (!resetCredit && (!cadence || !prompt || prompt.length > 16_000)) {
      throw new WorkspaceError('params', '请填写有效的任务名称、Agent、提示词与定时规则')
    }
    if (!custom && cadence?.frequency === 'once') throw new WorkspaceError('params', '只有提示词任务支持单次运行')
    if (agent === 'pi' && params.piAcknowledged !== true) {
      throw new WorkspaceError('params', '请确认 pi 的工具执行权限')
    }
    // 预热只发一句话，固定按该 Agent 的默认档位运行，也不选模型。
    const access = custom ? parseScheduleAccess(agent, params.access) : defaultScheduleAccess(agent)
    const model = custom ? parseScheduleModel(params.model) : null
    // 没选模型时思考程度无从校验，一并跟随 Agent 自身配置。
    const effort = model ? parseScheduleModel(params.effort) : null
    // 无人值守地跳过审批风险最大，每次保存都要重新确认。
    if (access === 'fullAccess' && params.fullAccessAcknowledged !== true) {
      throw new WorkspaceError('params', '请确认定时任务使用完全访问')
    }
    // 兑换会用掉账户里的重置卡，每次保存都要重新确认。
    if (resetCredit && params.resetCreditAcknowledged !== true) {
      throw new WorkspaceError('params', '请确认在重置卡过期前自动使用')
    }
    // 预热每次都用临时对话，不占用项目里的会话。
    const selection = !custom ? null : params.threadId === undefined ? previous?.threadId : params.threadId
    if ((selection != null && !validThreadId(selection)) ||
      (custom && params.threadId === undefined && previous?.threadId && previous.agent !== agent)) {
      throw new WorkspaceError('params', '请选择此 Agent 的已有对话')
    }
    const chatSend = params.chatSend === true
    if (chatSend && (cadence?.frequency !== 'once' || !validThreadId(selection))) {
      throw new WorkspaceError('params', '定时发送需要选定对话和单次运行时间')
    }
    if (chatSend) {
      const matching = this.data.tasks.find((task) => task.chatSend && task.agent === agent && task.threadId === selection && samePath(cwd, task.cwd))
      if (previous && previous.id !== matching?.id) throw new WorkspaceError('conflict', '此对话已有单次定时发送')
      previous ??= matching
    }
    if (cadence?.frequency === 'once') this.futureOnce(cadence)
    if (!previous && this.data.tasks.length >= MAX_TASKS) throw new WorkspaceError('conflict', '当前目标的定时任务已达上限')
    if (previous?.runs.some(unfinished)) throw new WorkspaceError('conflict', '任务正在运行，请等待结束后再编辑')
    const realCwd = resolveProject(cwd)
    const runtime = parseRuntime(agent, params.runtime)
    const skills = custom
      ? scheduleSkillsInPrompt(prompt, params.skills ?? (previous?.agent === agent ? previous.skills : undefined))
      : []
    const task: Task = {
      id: previous?.id ?? randomUUID(), cwd, realCwd, name, agent, kind, enabled, access,
      // daemon 在保存单次任务前核对 SDK 模式。旧存储里的任务不补授权。
      ...(agent === 'claude' && cadence?.frequency === 'once' ? { claudeSdk: true } : {}),
      ...(resetCredit ? { creditCheckAt: this.now() } : { cadence: cadence! }),
      prompt: formatScheduleSkillTokens(prompt, skills, '/'), ...(chatSend ? { chatSend: true } : {}),
      model, effort,
      ...(skills.length ? { skills } : {}),
      threadId: selection ?? undefined, runtime, nextRunAt: null, runs: previous?.runs ?? [],
    }
    task.nextRunAt = enabled ? this.next(task) : null
    this.put(task, enabled)
    return this.summary(task)
  }

  private summary(task: Task): ScheduleSummary {
    const { id, cwd, name, agent, threadId, prompt, cadence, enabled, nextRunAt, runs } = task
    const resetCredit = task.kind === 'resetCredit'
    return {
      id, cwd, name, agent, threadId, prompt, cadence, enabled, nextRunAt, access: parseScheduleAccess(agent, task.access),
      ...(task.chatSend ? { chatSend: true } : {}), ...(task.retryAt ? { waitingForIdle: true } : {}),
      kind: parseScheduleKind(agent, task.kind),
      ...(resetCredit && enabled && task.creditExpiresAt !== undefined ? { resetCreditExpiresAt: task.creditExpiresAt } : {}),
      model: parseScheduleModel(task.model), effort: parseScheduleModel(task.effort),
      ...(task.skills?.length ? { skills: task.skills } : {}),
      // 重置卡任务不消耗额度，限额期间照常核对。
      rateLimitedUntil: resetCredit ? null : this.blockedUntil(agent),
      requiresManualResume: !resetCredit && cadence?.frequency !== 'once' && this.data.blockedUntil[agent] === null,
      activeRun: runs.find(unfinished), lastRun: runs[0],
    }
  }

  private blockedUntil(agent: AgentKind): number | null {
    const until = this.data.blockedUntil[agent] ?? 0
    return until > this.now() ? until : null
  }

  /** 重置卡任务没有定时规则，返回 null。 */
  private next(task: Task): number | null {
    if (!task.cadence) return null
    if (task.cadence.frequency === 'once') return onceScheduleAt(task.cadence)
    const after = Math.max(this.now(), this.blockedUntil(task.agent) ?? 0)
    const ready = task.cadence.intervalHours ? windowReadyAt(task) : 0
    return ready > after ? Math.max(nextScheduleAt(task.cadence, ready - WINDOW_SLACK), ready) : nextScheduleAt(task.cadence, after)
  }

  private futureOnce(cadence: NonNullable<Task['cadence']>): number {
    const at = onceScheduleAt(cadence)
    if (at === null) throw new WorkspaceError('params', '所选时区没有这个日期或时间')
    if (at <= this.now()) throw new WorkspaceError('params', '单次定时任务需要未来的运行时间')
    return at
  }

  private checkProject(task: Task): void {
    if (!samePath(resolveProject(task.cwd), task.realCwd)) {
      throw new WorkspaceError('conflict', '项目路径已变更，请重新保存定时任务')
    }
  }

  private recover(): void {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    const parsed = asRecord(JSON.parse(raw))
    if (![1, 2, 3, 4].includes(parsed.version as number) || !Array.isArray(parsed.tasks)) throw new Error('Invalid schedule store version')
    for (const item of parsed.tasks) {
      const task = asRecord(item)
      if (typeof task.id !== 'string' || !isAgentKind(task.agent) ||
        (!parseCadence(task.cadence) && parseScheduleKind(task.agent, task.kind) !== 'resetCredit') ||
        typeof task.cwd !== 'string' || typeof task.realCwd !== 'string' || typeof task.name !== 'string' ||
        typeof task.prompt !== 'string' || typeof task.enabled !== 'boolean' || !Array.isArray(task.runs) ||
        (task.threadId !== undefined && !validThreadId(task.threadId)) ||
        (task.nextRunAt !== null && typeof task.nextRunAt !== 'number')) throw new Error('Invalid schedule store contents')
    }
    const blockedUntil: Store['blockedUntil'] = {}
    for (const [agent, until] of Object.entries(asRecord(parsed.blockedUntil))) {
      if (isAgentKind(agent) && (until === null || (typeof until === 'number' && Number.isFinite(until)))) blockedUntil[agent] = until
    }
    if (parsed.continuations !== undefined && !Array.isArray(parsed.continuations)) throw new Error('Invalid continuation store')
    const continuations = (parsed.continuations as Continuation[] | undefined)?.map((record) => {
      if (!record || (record.agent !== 'codex' && record.agent !== 'claude') || !validThreadId(record.threadId) ||
        !validThreadId(record.turnId) || !Array.isArray(record.seen) || !record.seen.every(validThreadId) ||
        (record.sendAt !== null && !Number.isFinite(record.sendAt)) || (record.resetsAt !== null && !Number.isFinite(record.resetsAt))) {
        throw new Error('Invalid continuation entry')
      }
      return { ...record, runtime: parseRuntime(record.agent, record.runtime),
        status: record.status === 'sending' ? 'unknown' as const : record.status }
    })
    this.data = { version: parsed.version as Store['version'], tasks: parsed.tasks, blockedUntil, continuations }
    const now = this.now()
    const recovered = this.data.tasks.flatMap((task): Task[] => {
      const runs = task.runs.map((run): ScheduleRun => unfinished(run)
        ? { ...run, status: 'interrupted', reason: 'daemonRestarted', finishedAt: now }
        : run)
      const nextRunAt = task.cadence?.frequency !== 'once' && task.enabled && task.nextRunAt !== null && task.nextRunAt <= now
        ? this.next(task) : task.nextRunAt
      // 旧存储没有任务类型，按提示词任务补齐。
      const kind = parseScheduleKind(task.agent, task.kind)
      const missed = nextRunAt !== task.nextRunAt && task.nextRunAt !== null
        ? [this.makeRun(task.agent, kind, task.nextRunAt, 'missed')]
        : []
      const creditCheckAt = Number.isFinite(task.creditCheckAt) ? task.creditCheckAt : now
      if (kind === 'resetCredit') return [{ ...task, kind, creditCheckAt, runs, nextRunAt: null }]
      // 旧版把过期前自动用卡放在 Codex 预热任务里，恢复时拆成独立任务，沿用用户已确认的授权。
      const split = kind === 'warmup' && task.agent === 'codex' && asRecord(task).redeemExpiringResetCredit === true
      const isCreditRun = (run: ScheduleRun) => split && !!run.reason?.startsWith('resetCredit')
      const own: Task = {
        ...task, kind,
        // 旧版「额度耗尽时自动使用」的授权不适用于过期前自动使用，恢复时清除。
        ...{ autoRedeemResetCredit: undefined, redeemExpiringResetCredit: undefined },
        creditCheckAt: undefined, creditExpiresAt: undefined,
        runs: [...missed, ...runs.filter((run) => !isCreditRun(run))].slice(0, KEEP_RUNS), nextRunAt,
      }
      return split ? [own, {
        id: randomUUID(), cwd: task.cwd, realCwd: task.realCwd, name: task.name, agent: task.agent, kind: 'resetCredit',
        prompt: '', enabled: task.enabled, access: defaultScheduleAccess(task.agent), runtime: task.runtime, nextRunAt: null,
        runs: runs.filter(isCreditRun).map((run) => ({ ...run, kind: 'resetCredit' })),
        creditCheckAt, creditExpiresAt: task.creditExpiresAt,
      }] : [own]
    })
    this.write({ ...this.data, tasks: recovered })
  }

  private arm(): void {
    clearTimeout(this.timer)
    if (this.stopped || this.storageFailed) return
    const next = Math.min(...this.data.tasks.map((task) =>
      Math.min(task.nextRunAt === null ? Infinity : Math.max(task.nextRunAt, task.retryAt ?? 0),
        this.checkingCredits ? Infinity : this.creditCheckAt(task))),
      ...(this.data.continuations ?? []).filter((record) => record.status === 'scheduled' && record.sendAt !== null)
        .map((record) => Math.max(record.sendAt!, record.retryAt ?? 0)))
    if (!Number.isFinite(next)) return
    this.timer = setTimeout(() => {
      try {
        this.tick()
        this.arm()
      } catch {
        this.failStorage()
      }
    }, Math.max(1, Math.min(MAX_SLEEP, next - this.now()))).unref()
  }

  private tick(): void {
    const now = this.now()
    this.checkCredits(now)
    for (const record of this.data.continuations ?? []) this.tickContinuation(record, now)
    for (const task of this.data.tasks) {
      const at = task.nextRunAt
      if (!task.enabled || at === null || at > now || (task.retryAt ?? 0) > now) continue
      if (task.cadence?.frequency === 'once') {
        this.tickOnce(task, at, now)
        continue
      }
      if (this.blockedUntil(task.agent)) {
        this.put({ ...task, nextRunAt: this.next(task) })
      } else if (now - at > LATE_GRACE || this.runner.busy) {
        const status = now - at > LATE_GRACE ? 'missed' : 'skipped'
        const run = this.makeRun(task.agent, task.kind, at, status, status === 'skipped' ? 'busy' : undefined)
        this.put({ ...this.withRun(task, run), nextRunAt: this.next(task) })
      } else {
        try {
          this.checkProject(task)
        } catch {
          const run = this.makeRun(task.agent, task.kind, at, 'failed', 'projectUnavailable')
          this.put({ ...this.withRun(task, run), enabled: false, nextRunAt: null })
          continue
        }
        this.dispatch(task, at)
      }
    }
  }

  private tickContinuation(record: Continuation, now: number): void {
    const { agent, threadId, turnId, cwd, realCwd, sendAt, runtime } = record
    if (record.status !== 'scheduled' || sendAt === null || sendAt > now || (record.retryAt ?? 0) > now) return
    const expiresAt = sendAt + ONE_OFF_GRACE
    const busy = () => this.continuationOptions?.busy(agent, threadId) === true
    const defer = (current: Continuation) => this.putContinuation({ ...current,
      status: 'scheduled', retryAt: Math.min(this.now() + RETRY_WHEN_BUSY, expiresAt) })
    if (now >= expiresAt) {
      this.putContinuation({ ...record, status: 'missed' })
      return
    }
    if (this.runner.busy || busy()) {
      record.retryAt = Math.min(now + RETRY_WHEN_BUSY, expiresAt)
      return
    }
    try {
      if (!cwd || !realCwd || !samePath(resolveProject(cwd), realCwd)) throw new Error('Project changed')
    } catch {
      this.putContinuation({ ...record, status: 'failed' })
      return
    }
    // 先持久化已登记的发送。重启时保留结果未知，只有明确忙碌拒绝才允许再等空闲。
    this.putContinuation({ ...record, status: 'sending', retryAt: undefined })
    this.runner.start({
      taskId: continuationId(record), agent, kind: 'prompt', cwd: realCwd, continueThreadId: threadId,
      ...(agent === 'claude' ? { claudeSdk: true } : {}),
      prompt: LIMIT_CONTINUATION_PROMPT, runtime, access: 'default',
      limited: (limitedThreadId, limitedTurnId, resetsAt) => this.recordLimit(agent, limitedThreadId, limitedTurnId, resetsAt, runtime),
      sendBlocked: () => {
        const current = this.findContinuation(agent, threadId)
        if (current?.turnId !== turnId || current.status !== 'sending') return 'cancelled'
        if (this.now() >= expiresAt) return 'missed'
        if (this.now() < sendAt || busy()) return 'threadBusy'
      },
      accepted: () => {
        if (this.stopped || this.storageFailed) return
        const current = this.findContinuation(agent, threadId)
        if (current?.turnId !== turnId || current.status !== 'sending') return
        try {
          this.putContinuation({ ...current, status: 'sent' })
        } catch {
          this.failStorage()
        }
      },
      update: (update, resetAt) => {
        if (this.stopped || this.storageFailed) return false
        try {
          const current = this.findContinuation(agent, threadId)
          if (!current || current.turnId !== turnId || current.status !== 'sending') return false
          if (unfinishedStatus(update.status)) return true
          if (update.status === 'skipped' && update.reason === 'threadBusy') defer(current)
          else if (update.status === 'rateLimited') {
            // 新轮次的官方事件另行产生可开启记录。这里只结清旧授权，禁止自循环。
            this.putContinuation({ ...current, status: 'failed', resetsAt: resetAt ?? null, sendAt: null })
          } else this.putContinuation({ ...current,
            status: update.reason === 'timeout' || update.reason === 'agentExited' ? 'unknown'
              : update.reason === 'profileChanged' ? 'cancelled'
              : update.status === 'succeeded' ? 'sent' : update.status === 'missed' ? 'missed' : 'failed' })
          return true
        } catch {
          this.failStorage()
          return false
        }
      },
    })
  }

  private tickOnce(task: Task, at: number, now: number): void {
    if (now - at >= ONE_OFF_GRACE) {
      this.completeOnce(task, this.makeRun(task.agent, 'prompt', at, 'missed'))
    } else if (this.blockedUntil(task.agent)) {
      // 重置时间未知的标记不会过期，只用来暂停周期任务。单次发送由用户逐次确认，额度是否恢复以官方回执为准。
      this.completeOnce(task, this.makeRun(task.agent, 'prompt', at, 'rateLimited'))
    } else if (this.runner.busy) {
      this.deferOnce(task, at)
    } else {
      try {
        this.checkProject(task)
      } catch {
        this.completeOnce(task, this.makeRun(task.agent, 'prompt', at, 'failed', 'projectUnavailable'))
        return
      }
      this.dispatch(task, at)
    }
  }

  private completeOnce(task: Task, run: ScheduleRun): void {
    this.put({ ...this.withRun(task, run), enabled: false, nextRunAt: null, retryAt: undefined })
  }

  private deferOnce(task: Task, at: number): void {
    const retryAt = Math.min(this.now() + RETRY_WHEN_BUSY, at + ONE_OFF_GRACE)
    if (task.enabled && task.retryAt !== undefined) task.retryAt = retryAt
    else this.put({ ...task, enabled: true, nextRunAt: at, retryAt })
  }

  private dispatch(task: Task, scheduledAt: number | null): string {
    const once = task.cadence?.frequency === 'once'
    const access = parseScheduleAccess(task.agent, task.access)
    const run = { ...this.makeRun(task.agent, task.kind, scheduledAt, 'running'), access }
    // 游标和运行记录先在同一原子写入里落盘，再调用 Agent。
    this.put({ ...this.withRun(task, run), ...(once ? { enabled: false, nextRunAt: null, retryAt: undefined }
      : { nextRunAt: scheduledAt === null ? task.nextRunAt : this.next(task) }) })
    this.runner.start({
      taskId: task.id, agent: task.agent, kind: task.kind, cwd: task.realCwd, continueThreadId: task.threadId,
      ...(once && task.claudeSdk === true ? { claudeSdk: true } : {}),
      prompt: task.prompt, skills: task.skills, runtime: task.runtime, access,
      ...(once && scheduledAt !== null ? { sendBlocked: () => {
        const now = this.now()
        if (now >= scheduledAt + ONE_OFF_GRACE) return 'missed'
        if (now < scheduledAt || (task.threadId && this.continuationOptions?.busy(task.agent, task.threadId))) return 'threadBusy'
      } } : {}),
      model: parseScheduleModel(task.model), effort: parseScheduleModel(task.effort),
      ...(task.kind === 'prompt' ? { limited: (threadId: string, turnId: string, resetsAt: number) => {
        if (task.agent !== 'pi') this.recordLimit(task.agent, threadId, turnId, resetsAt, task.runtime)
      } } : {}),
      update: (update, resetAt) => {
        if (this.stopped || this.storageFailed) return false
        try {
          const current = this.data.tasks.find(({ id }) => id === task.id)
          const latest = current?.runs.find(({ id }) => id === run.id)
          if (!current || !latest || !unfinished(latest)) return false
          if (once && scheduledAt !== null && update.status === 'skipped' && update.reason === 'threadBusy' &&
            (task.agent !== 'claude' || current.claudeSdk)) {
            // 宿主明确拒绝了本次输入，可以继续等。启动回执不明或已经送达时绝不重排。
            this.deferOnce({ ...current, runs: current.runs.filter(({ id }) => id !== run.id) }, scheduledAt)
            return true
          }
          const result = { ...latest, ...update, finishedAt: unfinished({ ...latest, ...update }) ? null : this.now() }
          const updated = { ...current, runs: current.runs.map((item) => item.id === run.id ? result : item) }
          if (result.status === 'rateLimited') this.rateLimit(updated, resetAt)
          // 按间隔预热时，窗口从请求发出才计时，下一次要按实际读到的重置时间核对。
          else this.put(result.warmup && updated.enabled ? { ...updated, nextRunAt: this.next(updated) } : updated)
          return true
        } catch {
          this.failStorage()
          return false
        }
      },
    })
    return run.id
  }

  private creditCheckAt(task: Task): number {
    return this.credits && task.enabled && task.kind === 'resetCredit' ? task.creditCheckAt ?? Infinity : Infinity
  }

  /**
   * 客户端读取额度时顺带比对重置卡。与任务记录不一致（新发放、已手动用掉、换了账号）时立即重新核对，
   * 不必等到每天一次的核对，任务行也就与额度详情一致。
   */
  observeCredits(response: unknown): void {
    if (this.stopped || this.storageFailed || !this.credits || this.checkingCredits) return
    const now = this.now()
    const expiresAt = nextCreditExpiry(response, now)
    // 一分钟内过期的卡已由定时核对处理，这里再触发会对同一张卡重复用卡。
    if (expiresAt === undefined || (expiresAt !== null && expiresAt - now <= REDEEM_LEAD)) return
    const stale = (task: Task) => task.enabled && task.kind === 'resetCredit' && task.creditExpiresAt !== expiresAt
    if (!this.data.tasks.some(stale)) return
    try {
      this.commit({ ...this.data, tasks: this.data.tasks.map((task) => stale(task) ? { ...task, creditCheckAt: now } : task) })
    } catch {
      this.failStorage()
    }
  }

  /** 逐个核对到期的任务。与定时运行互不占用，任务正在运行也不耽误在过期前用卡。 */
  private checkCredits(now: number): void {
    if (this.checkingCredits || !this.credits) return
    const task = this.data.tasks.filter((item) => this.creditCheckAt(item) <= now)
      .sort((a, b) => this.creditCheckAt(a) - this.creditCheckAt(b))[0]
    if (!task) return
    this.checkingCredits = true
    void this.credits.check(task.runtime).then(
      (check) => this.settleCredits(task, now, check),
      (error: unknown) => this.settleCredits(task, now, undefined, error),
    ).catch(() => this.failStorage()).finally(() => {
      this.checkingCredits = false
      this.arm()
    })
  }

  private settleCredits(checked: Task, startedAt: number, check?: CreditCheck, error?: unknown): void {
    if (this.stopped || this.storageFailed) return
    const current = this.data.tasks.find(({ id }) => id === checked.id)
    if (!current) return
    const now = this.now()
    let expiresAt: number | null | undefined
    let checkAt: number
    let run: ScheduleRun | undefined
    if (check) {
      expiresAt = check.nextExpiresAt
      checkAt = Math.min(now + (expiresAt === undefined ? CREDIT_RETRY : CREDIT_CHECK_INTERVAL), (expiresAt ?? Infinity) - REDEEM_LEAD)
      if (check.outcome) {
        run = this.makeRun(current.agent, current.kind, null, check.outcome === 'reset' ? 'succeeded' : 'skipped',
          check.outcome === 'reset' ? 'resetCreditRedeemed'
            : check.outcome === 'notNeeded' ? 'resetCreditNotNeeded' : 'resetCreditUnavailable')
      } else if (checked.creditExpiresAt && checked.creditExpiresAt <= startedAt) {
        run = this.makeRun(current.agent, current.kind, null, 'missed', 'resetCreditMissed')
      }
    } else {
      expiresAt = error instanceof RedeemUnconfirmedError ? error.expiresAt : checked.creditExpiresAt
      if (expiresAt && expiresAt - now > REDEEM_LEAD) checkAt = Math.min(now + CREDIT_RETRY, expiresAt - REDEEM_LEAD)
      else if (expiresAt && expiresAt - now > 2 * CREDIT_URGENT_RETRY) checkAt = now + CREDIT_URGENT_RETRY
      else {
        if (expiresAt) run = this.makeRun(current.agent, current.kind, null, 'failed', 'resetCreditUnconfirmed')
        expiresAt = undefined
        checkAt = now + CREDIT_RETRY
      }
    }
    // 核对期间任务被重新保存或启用时，保留它新排的核对时间。
    const rescheduled = current.creditCheckAt !== checked.creditCheckAt
    const updated: Task = {
      ...(run ? this.withRun(current, run) : current),
      ...(rescheduled || current.kind !== 'resetCredit' ? {} : { creditCheckAt: checkAt, creditExpiresAt: expiresAt }),
    }
    if (check?.outcome === 'reset' && this.blockedUntil(current.agent)) this.resumeAfterReset(updated)
    else this.put(updated)
  }

  /** 用卡后额度已经重置，因限额推迟的任务回到原计划。 */
  private resumeAfterReset(updated: Task): void {
    const blockedUntil = { ...this.data.blockedUntil }
    delete blockedUntil[updated.agent]
    const tasks = this.data.tasks.map((existing) => {
      const task = existing.id === updated.id ? updated : existing
      return task.agent === updated.agent && task.enabled && task.cadence && task.cadence.frequency !== 'once'
        ? { ...task, nextRunAt: nextScheduleAt(task.cadence, this.now()) } : task
    })
    this.commit({ ...this.data, blockedUntil, tasks },
      ...new Set(tasks.filter(({ agent }) => agent === updated.agent).map(({ cwd }) => cwd)))
  }

  private rateLimit(updated: Task, resetAt: number | null | undefined): void {
    const blockedUntil = { ...this.data.blockedUntil }
    blockedUntil[updated.agent] = resetAt ?? null
    const tasks = this.data.tasks.map((existing) => {
      const task = existing.id === updated.id ? updated : existing
      // 重置卡任务不受限额影响，否则限额期间过期的卡会作废。
      if (task.agent !== updated.agent || !task.enabled || !task.cadence || task.cadence.frequency === 'once') return task
      if (!resetAt) return { ...task, enabled: false, nextRunAt: null }
      return { ...task, nextRunAt: nextScheduleAt(task.cadence, resetAt) }
    })
    this.commit({ ...this.data, blockedUntil, tasks }, ...new Set(tasks.filter(({ agent }) => agent === updated.agent).map(({ cwd }) => cwd)))
  }

  private makeRun(
    agent: AgentKind, kind: ScheduleKind, scheduledAt: number | null,
    status: ScheduleRun['status'], reason?: ScheduleRun['reason'],
  ): ScheduleRun {
    const now = this.now()
    return {
      id: randomUUID(), agent, scheduledAt, status, reason,
      // 提示词任务不写该字段，旧记录也按提示词显示。
      ...(kind === 'prompt' ? {} : { kind }),
      startedAt: status === 'running' ? now : null, finishedAt: status === 'running' ? null : now,
    }
  }

  private withRun(task: Task, run: ScheduleRun): Task {
    // 运行中的记录可能被较新的跳过记录挤到后面，结束前必须保留。
    const records = [run, ...task.runs]
    const overflow = records.slice(KEEP_RUNS).find(unfinished)
    return { ...task, runs: overflow ? [...records.slice(0, KEEP_RUNS - 1), overflow] : records.slice(0, KEEP_RUNS) }
  }

  private put(task: Task, resume = false): void {
    const present = this.data.tasks.some(({ id }) => id === task.id)
    const tasks = present ? this.data.tasks.map((other) => other.id === task.id ? task : other) : [...this.data.tasks, task]
    // 启用重置卡任务不代表用户确认额度已恢复。
    if (resume && task.kind !== 'resetCredit' && this.data.blockedUntil[task.agent] === null) {
      const blockedUntil = { ...this.data.blockedUntil }
      delete blockedUntil[task.agent]
      this.commit({ ...this.data, tasks, blockedUntil },
        ...new Set(tasks.filter(({ agent }) => agent === task.agent).map(({ cwd }) => cwd)))
    } else {
      this.commit({ ...this.data, tasks }, task.cwd)
    }
  }

  private commit(data: Store, ...paths: string[]): void {
    this.write(data)
    this.arm()
    for (const cwd of paths) this.changed(cwd)
  }

  private write(data: Store): void {
    // 旧 daemon 遇到不认识的续用任务或重置卡任务时应拒绝读取，避免降级后把它们当作新建对话任务运行。
    const version = data.continuations?.length || data.tasks.some(({ cadence }) => cadence?.frequency === 'once') ? 4
      : data.tasks.some(({ kind }) => kind === 'resetCredit') ? 3 : data.tasks.some(({ threadId }) => !!threadId) ? 2 : 1
    data = { ...data, version }
    const tmp = `${this.file}.${process.pid}.tmp`
    try {
      const fd = fs.openSync(tmp, 'w', 0o600)
      try {
        fs.writeFileSync(fd, JSON.stringify(data), 'utf8')
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(tmp, this.file)
      this.data = data
    } catch {
      this.failStorage()
      throw new WorkspaceError('internal', '定时任务保存失败')
    }
  }

  private failStorage(): void {
    if (this.storageFailed) return
    this.storageFailed = true
    clearTimeout(this.timer)
    this.log('定时任务存储不可用，调度已停止') // i18n-ignore: 仅进日志
  }
}

function unfinishedStatus(status: ScheduleRun['status']): boolean { return status === 'running' || status === 'waiting' }

function continuationSummary({ turnId, resetsAt, sendAt, status }: Continuation): LimitContinuation {
  return { turnId, resetsAt, sendAt, status }
}

/** 最近一次预热读到的五小时窗口重置后，何时可以再预热。没读到时为 0，按计划时刻运行。 */
function windowReadyAt(task: Task): number {
  const run = task.runs.find(({ agent, warmup }) => agent === task.agent && !!warmup)
  const { primary = null, secondary = null } = run?.warmup ?? {}
  const window = [primary, secondary].find((item) => item?.windowDurationMins === 300) ??
    (primary?.windowDurationMins === null ? primary : null)
  return window?.resetsAt ? window.resetsAt * 1000 + WINDOW_RESET_LAG : 0
}

function isForeignWindowsPath(raw: unknown): boolean {
  // 只接受带盘符的绝对路径或完整 UNC 根，保留本机绝对路径的语义。
  return typeof raw === 'string' && raw.length <= MAX_PROJECT_PATH_LENGTH && !path.isAbsolute(raw) &&
    path.win32.isAbsolute(raw) && path.win32.parse(raw).root.length > 1
}

export function projectPath(raw: unknown, platform = process.platform): string {
  if (typeof raw !== 'string' || !raw || raw.includes('\0') || raw.length > MAX_PROJECT_PATH_LENGTH) {
    throw new WorkspaceError('params', '项目路径无效')
  }
  const paths = platform === 'win32' ? path.win32 : path.posix
  const native = nativeAgentCwd(raw, platform)
  const full = platform === 'win32' && /^[a-z]:$/i.test(native) ? `${native}\\` : native
  if (!paths.isAbsolute(full)) throw new WorkspaceError('params', '定时任务需要绝对项目路径')
  const normalized = paths.normalize(full)
  const root = paths.parse(normalized).root
  return normalized === root ? root : normalized.replace(platform === 'win32' ? /[\\/]+$/ : /\/+$/, '')
}

export function resolveProject(cwd: string): string {
  try {
    const resolved = fs.realpathSync.native(cwd)
    if (fs.statSync(resolved).isDirectory()) return resolved
  } catch {
    // 项目目录不存在或已失去访问权。
  }
  throw new WorkspaceError('not_found', '定时任务的项目目录不可用')
}

export function parseRuntime(agent: AgentKind, value: unknown): ScheduleRuntime {
  const raw = asRecord(value)
  const options: ScheduleRuntime = {}
  const keys = agent === 'codex' ? ['codexPath', 'codexHome'] as const
    : agent === 'claude' ? ['claudePath', 'claudeConfigDir'] as const : ['piPath'] as const
  for (const key of keys) {
    const item = raw[key]
    if (item === undefined) continue
    if (typeof item !== 'string' || item.length > 1024 || item.includes('\0')) {
      throw new WorkspaceError('params', 'Agent 路径配置无效')
    }
    options[key] = item
  }
  const executable = runtimePath(agent, options)
  if (executable && !path.isAbsolute(executable)) throw new WorkspaceError('params', 'Agent 可执行文件需要绝对路径')
  runtimeConfig(agent, options)
  return options
}
