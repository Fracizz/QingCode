import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  defaultScheduleAccess, formatScheduleSkillTokens, isAgentKind, parseScheduleAccess, parseScheduleKind, parseScheduleModel,
  SCHEDULE_WARMUP_PROMPT, scheduleSkillsInPrompt,
  type AgentKind, type ScheduleAccessMode, type ScheduleInput, type ScheduleKind, type ScheduleRun, type ScheduleRuntime,
  type ScheduleSummary,
} from '@qn/protocol'
import { nativeAgentCwd, normalizePathForCompare } from '../workspace/paths'
import { WorkspaceError } from '../workspace/index'
import { nextScheduleAt, parseCadence } from './cadence'
import { nextCreditExpiry, REDEEM_LEAD, RedeemUnconfirmedError, type CreditCheck, type ExpiringCreditChecker } from './expiringCredits'
import { runtimeConfig, runtimePath, type ScheduleRunner } from './runner'

const MAX_TASKS = 100
const KEEP_RUNS = 50
const MAX_SLEEP = 60_000
const LATE_GRACE = 90_000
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
  nextRunAt: number | null
  runs: ScheduleRun[]
  /** 下次核对重置卡的时间，仅重置卡任务有。 */
  creditCheckAt?: number
  /** 最近一张会过期的卡的过期时间；null 表示没有，省略表示还没读到。 */
  creditExpiresAt?: number | null
}
type Store = {
  version: 1 | 2 | 3
  tasks: Task[]
  blockedUntil: Partial<Record<AgentKind, number | null>>
}

const asRecord = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}

const samePath = (a: string, b: string): boolean => process.platform === 'win32'
  ? normalizePathForCompare(a) === normalizePathForCompare(b)
  : a === b

const unfinished = (run: ScheduleRun): boolean => run.status === 'running' || run.status === 'waiting'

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
    private readonly runner: Pick<ScheduleRunner, 'busy' | 'start' | 'stop'>,
    private readonly changed: (cwd: string) => void,
    private readonly log: (message: string) => void,
    private readonly credits?: Pick<ExpiringCreditChecker, 'check'>,
    private readonly now: () => number = Date.now,
  ) {
    this.file = path.join(stateDir, 'schedules.json')
    try {
      this.recover()
    } catch {
      this.failStorage()
    }
    this.arm()
  }

  get keepAlive(): boolean { return !this.storageFailed && this.data.tasks.some((task) => task.enabled) }

  stop(): void {
    this.stopped = true
    clearTimeout(this.timer)
  }

  request(method: string, params: Json): unknown {
    if (method === 'schedule.capabilities') {
      return { continueThread: true, listAll: true, skills: true, warmup: true, warmupInterval: true, resetCredit: true }
    }
    if (method === 'schedule.preview') {
      const cadence = parseCadence(params.cadence)
      if (!cadence) throw new WorkspaceError('params', '定时规则无效')
      let after = this.now()
      return Array.from({ length: 3 }, () => (after = nextScheduleAt(cadence, after)))
    }
    if (this.storageFailed) throw new WorkspaceError('internal', '定时任务存储不可用')
    // 集中管理页一次取目标上的全部任务，其余方法仍按项目定位任务。
    if (method === 'schedule.list' && params.cwd === undefined) return this.data.tasks.map((task) => this.summary(task))
    const cwd = projectPath(params.cwd)
    const tasks = this.data.tasks.filter((task) => samePath(task.cwd, cwd))
    if (method === 'schedule.list') return tasks.map((task) => this.summary(task))
    if (method === 'schedule.pauseProject') {
      const enabled = tasks.filter((task) => task.enabled)
      if (enabled.length) {
        const ids = new Set(enabled.map((task) => task.id))
        this.commit({
          ...this.data, tasks: this.data.tasks.map((task) =>
            ids.has(task.id) ? { ...task, enabled: false, nextRunAt: null } : task),
        }, cwd)
      }
      this.runner.stop(new Set(tasks.map(({ id }) => id)))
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
        if (params.enabled) this.checkProject(task)
        const updated = {
          ...task, enabled: params.enabled, nextRunAt: params.enabled ? this.next(task) : null,
          ...(task.kind === 'resetCredit' ? { creditCheckAt: this.now() } : {}),
        }
        this.put(updated, params.enabled)
        return this.summary(updated)
      }
      case 'schedule.runNow':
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
    if (!previous && this.data.tasks.length >= MAX_TASKS) throw new WorkspaceError('conflict', '当前目标的定时任务已达上限')
    if (previous?.runs.some(unfinished)) throw new WorkspaceError('conflict', '任务正在运行，请等待结束后再编辑')
    const realCwd = resolveProject(cwd)
    const runtime = parseRuntime(agent, params.runtime)
    const skills = custom
      ? scheduleSkillsInPrompt(prompt, params.skills ?? (previous?.agent === agent ? previous.skills : undefined))
      : []
    const task: Task = {
      id: previous?.id ?? randomUUID(), cwd, realCwd, name, agent, kind, enabled, access,
      ...(resetCredit ? { creditCheckAt: this.now() } : { cadence: cadence! }),
      prompt: formatScheduleSkillTokens(prompt, skills, '/'),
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
      kind: parseScheduleKind(agent, task.kind),
      ...(resetCredit && enabled && task.creditExpiresAt !== undefined ? { resetCreditExpiresAt: task.creditExpiresAt } : {}),
      model: parseScheduleModel(task.model), effort: parseScheduleModel(task.effort),
      ...(task.skills?.length ? { skills: task.skills } : {}),
      // 重置卡任务不消耗额度，限额期间照常核对。
      rateLimitedUntil: resetCredit ? null : this.blockedUntil(agent),
      requiresManualResume: !resetCredit && this.data.blockedUntil[agent] === null,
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
    const after = Math.max(this.now(), this.blockedUntil(task.agent) ?? 0)
    const ready = task.cadence.intervalHours ? windowReadyAt(task) : 0
    return ready > after ? Math.max(nextScheduleAt(task.cadence, ready - WINDOW_SLACK), ready) : nextScheduleAt(task.cadence, after)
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
    if (![1, 2, 3].includes(parsed.version as number) || !Array.isArray(parsed.tasks)) throw new Error('Invalid schedule store version')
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
    this.data = { version: parsed.version as Store['version'], tasks: parsed.tasks, blockedUntil }
    const now = this.now()
    const recovered = this.data.tasks.flatMap((task): Task[] => {
      const runs = task.runs.map((run): ScheduleRun => unfinished(run)
        ? { ...run, status: 'interrupted', reason: 'daemonRestarted', finishedAt: now }
        : run)
      const nextRunAt = task.enabled && task.nextRunAt !== null && task.nextRunAt <= now ? this.next(task) : task.nextRunAt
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
      Math.min(task.nextRunAt ?? Infinity, this.checkingCredits ? Infinity : this.creditCheckAt(task))))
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
    for (const task of this.data.tasks) {
      const at = task.nextRunAt
      if (!task.enabled || at === null || at > now) continue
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

  private dispatch(task: Task, scheduledAt: number | null): string {
    const access = parseScheduleAccess(task.agent, task.access)
    const run = { ...this.makeRun(task.agent, task.kind, scheduledAt, 'running'), access }
    // 游标和运行记录先在同一原子写入里落盘，再调用 Agent。
    this.put({ ...this.withRun(task, run), nextRunAt: scheduledAt === null ? task.nextRunAt : this.next(task) })
    this.runner.start({
      taskId: task.id, agent: task.agent, kind: task.kind, cwd: task.realCwd, continueThreadId: task.threadId,
      prompt: task.prompt, skills: task.skills, runtime: task.runtime, access,
      model: parseScheduleModel(task.model), effort: parseScheduleModel(task.effort),
      update: (update, resetAt) => {
        if (this.stopped || this.storageFailed) return false
        try {
          const current = this.data.tasks.find(({ id }) => id === task.id)
          const latest = current?.runs.find(({ id }) => id === run.id)
          if (!current || !latest || !unfinished(latest)) return false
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
      return task.agent === updated.agent && task.enabled && task.cadence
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
      if (task.agent !== updated.agent || !task.enabled || !task.cadence) return task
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
    const version = data.tasks.some(({ kind }) => kind === 'resetCredit') ? 3 : data.tasks.some(({ threadId }) => !!threadId) ? 2 : 1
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

/** 最近一次预热读到的五小时窗口重置后，何时可以再预热。没读到时为 0，按计划时刻运行。 */
function windowReadyAt(task: Task): number {
  const run = task.runs.find(({ agent, warmup }) => agent === task.agent && !!warmup)
  const { primary = null, secondary = null } = run?.warmup ?? {}
  const window = [primary, secondary].find((item) => item?.windowDurationMins === 300) ??
    (primary?.windowDurationMins === null ? primary : null)
  return window?.resetsAt ? window.resetsAt * 1000 + WINDOW_RESET_LAG : 0
}

function projectPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.includes('\0') || raw.length > 4096) {
    throw new WorkspaceError('params', '项目路径无效')
  }
  const native = nativeAgentCwd(raw)
  const full = process.platform === 'win32' && /^[a-z]:$/i.test(native) ? `${native}\\` : native
  if (!path.isAbsolute(full)) throw new WorkspaceError('params', '定时任务需要绝对项目路径')
  const normalized = path.normalize(full)
  const root = path.parse(normalized).root
  return normalized === root ? root : normalized.replace(process.platform === 'win32' ? /[\\/]+$/ : /\/+$/, '')
}

function resolveProject(cwd: string): string {
  try {
    const resolved = fs.realpathSync.native(cwd)
    if (fs.statSync(resolved).isDirectory()) return resolved
  } catch {
    // 项目目录不存在或已失去访问权。
  }
  throw new WorkspaceError('not_found', '定时任务的项目目录不可用')
}

function parseRuntime(agent: AgentKind, value: unknown): ScheduleRuntime {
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
