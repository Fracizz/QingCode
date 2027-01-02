import { realpathSync } from 'node:fs'
import path from 'node:path'
import {
  classifyJsonRpc, defaultScheduleAccess, formatScheduleSkillTokens, scheduleSkillsInPrompt,
  type AgentKind, type JsonRpcId, type ScheduleAccessMode, type ScheduleKind, type ScheduleQuotaWindow,
  type ScheduleRun, type ScheduleRuntime, type ScheduleSkill, type ScheduleWarmupResult,
} from '@qn/protocol'
import type { TurnStartParams } from '../../../../vendor/codex-protocol/ts/v2/TurnStartParams'
import type { ThreadStartParams } from '../../../../vendor/codex-protocol/ts/v2/ThreadStartParams'
import { AgentHostError, parseAgentConfigDir, type AgentHost } from '../agentHost'
import { SCHEDULE_THREAD_BUSY } from '../agentRpcError'
import { nativeAgentCwd, normalizePathForCompare } from '../workspace/paths'
import type { ClaudeWarmup } from './claudeWarmup'
import { codexSandboxType, codexThreadSandbox, scheduleTurnAccess } from './access'

const SCHEDULE_CLIENT = -1
const START_TIMEOUT = 60_000
const RUN_TIMEOUT = 60 * 60_000
const INTERRUPT_TIMEOUT = 15_000
const CONFLICTING_METHODS = new Set([
  'turn/start', 'thread/compact/start', 'review/start', 'thread/archive', 'thread/delete', 'thread/unsubscribe', 'qingcode/thread/recover',
])

type Json = Record<string, unknown>
type RunUpdate = Pick<ScheduleRun, 'status' | 'reason' | 'threadId' | 'kind' | 'warmup'>
export type ScheduledExecution = {
  taskId: string
  agent: AgentKind
  /** 省略时按提示词任务运行；warmup 只发最小提示词，用临时对话启动额度窗口。 */
  kind?: ScheduleKind
  cwd: string
  continueThreadId?: string
  prompt: string
  skills?: ScheduleSkill[]
  runtime: ScheduleRuntime
  /** 已核对驱动的单次发送或限额续发。 */
  claudeSdk?: true
  /** 本次运行的权限档位；缺省按 Agent 的默认档位。 */
  access?: ScheduleAccessMode
  /** 模型与思考程度；为空时跟随 Agent 自身配置。 */
  model?: string | null
  effort?: string | null
  sendBlocked?: () => 'threadBusy' | 'missed' | 'cancelled' | undefined
  accepted?: (turnId: string) => void
  limited?: (threadId: string, turnId: string, resetsAt: number) => void
  update: (patch: RunUpdate, resetAt?: number | null) => boolean
}

type Active = ScheduledExecution & {
  threadId?: string
  turnId?: string
  stop?: 'timeout' | 'rateLimited' | 'interrupted'
  stopSent?: boolean
  uncertain?: boolean
  sending?: boolean
  resetAt?: number | null
  /** 预热期间读到的额度窗口，推送与主动读取共用。 */
  quota?: ScheduleWarmupResult
  deadline?: ReturnType<typeof setTimeout>
  earlyEvents: Json[]
  /** 在终端里执行的 Claude 预热，不经过对话通道；结束或停止时据此关闭 CLI。 */
  terminal?: AbortController
  waiting: Set<JsonRpcId>
}

class RequestError extends Error {
  constructor(readonly data?: unknown, readonly timedOut = false) { super('Scheduled agent request failed') }
}

const asRecord = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}

function matchesProject(reportedCwd: unknown, cwd: string): boolean {
  if (typeof reportedCwd !== 'string') return false
  const native = nativeAgentCwd(reportedCwd)
  if (!path.isAbsolute(native)) return false
  try {
    const reported = realpathSync.native(native)
    return process.platform === 'win32' ? normalizePathForCompare(reported) === normalizePathForCompare(cwd) : reported === cwd
  } catch {
    return false
  }
}

export function runtimeConfig(agent: AgentKind, options: ScheduleRuntime): string | undefined {
  if (agent === 'codex') return parseAgentConfigDir(options.codexHome, 'CODEX_HOME')
  if (agent === 'claude') return parseAgentConfigDir(options.claudeConfigDir, 'CLAUDE_CONFIG_DIR')
}

export function runtimePath(agent: AgentKind, options: ScheduleRuntime): string | undefined {
  return (agent === 'codex' ? options.codexPath : agent === 'claude' ? options.claudePath : options.piPath)?.trim() || undefined
}

export function sameScheduleRuntime(agent: AgentKind, a: ScheduleRuntime, b: ScheduleRuntime): boolean {
  return runtimeConfig(agent, a) === runtimeConfig(agent, b) && runtimePath(agent, a) === runtimePath(agent, b)
}

export class ScheduleRunner {
  private active?: Active
  private nextId = 0
  private readonly requests = new Map<number, (error?: RequestError, result?: unknown) => void>()

  constructor(private readonly hosts: Record<AgentKind, AgentHost>, private readonly onWorkEnded?: () => void,
    private readonly claudeWarmup?: ClaudeWarmup,
    /** Each runner needs its own negative id, so that replies return to the runner that asked. */
    private readonly clientId = SCHEDULE_CLIENT) {}

  get busy(): boolean { return this.active !== undefined }
  busyFor(agent: AgentKind): boolean { return this.active?.agent === agent && !this.active.terminal }
  get preparingTaskId(): string | undefined { return this.active?.sending ? undefined : this.active?.taskId }
  get blocksUpgrade(): boolean { return !!this.active && !this.active.uncertain }

  blocksClientRequest(agent: AgentKind, msg: Json): boolean {
    const params = asRecord(msg.params)
    const changesActiveGoal = msg.method === 'thread/goal/set' &&
      (params.status !== 'paused' || params.objective !== undefined || params.tokenBudget !== undefined)
    return !!this.active?.continueThreadId && this.active.agent === agent &&
      params.threadId === this.active.continueThreadId &&
      (changesActiveGoal || (typeof msg.method === 'string' && CONFLICTING_METHODS.has(msg.method)))
  }

  matchesOpen(agent: AgentKind, options: ScheduleRuntime): boolean {
    const current = this.active
    if (!current || current.agent !== agent || current.terminal) return true
    return sameScheduleRuntime(agent, current.runtime, options)
  }

  runtimeForThread(agent: AgentKind, threadId: string): ScheduleRuntime | undefined {
    const active = this.active
    return active?.agent === agent && (active.threadId === threadId || active.continueThreadId === threadId) ? active.runtime : undefined
  }

  start(options: ScheduledExecution): void {
    const active: Active = { ...options, earlyEvents: [], waiting: new Set() }
    this.active = active
    if (active.agent === 'claude' && active.kind === 'warmup' && this.claudeWarmup) void this.launchClaudeWarmup(active, this.claudeWarmup)
    else void this.launch(active)
  }

  stop(taskIds?: ReadonlySet<string>): void {
    if (this.active && (!taskIds || taskIds.has(this.active.taskId))) this.requestStop(this.active, 'interrupted')
  }

  receiveResponse(agent: AgentKind, msg: unknown): void {
    const { id, error, result } = asRecord(msg)
    if (this.active?.agent === agent && typeof id === 'number') {
      this.requests.get(id)?.(error ? new RequestError(error) : undefined, result)
    }
  }

  receive(agent: AgentKind, msg: Json): void {
    const active = this.active
    if (!active || active.agent !== agent || active.terminal) return
    const params = asRecord(msg.params)
    if (msg.method === 'account/rateLimits/updated') {
      const snapshot = asRecord(params.rateLimits)
      // 预热靠轮次中的推送就能拿到窗口，拿不到时再主动读一次。
      active.quota = warmupWindows(snapshot) ?? active.quota
      if (snapshot.rateLimitReachedType || snapshot.spendControlReached === true) {
        active.resetAt = limitReset(snapshot)
        this.requestStop(active, 'rateLimited')
      }
      return
    }
    if (!active.threadId || !active.sending) return
    if (active.continueThreadId && !active.turnId) {
      // 续用时同一会话也可能自行开轮。等回执确认轮次，再处理提前抵达的审批和结束事件。
      if (active.earlyEvents.length < 256 && (msg.method === 'serverRequest/resolved' ||
        (params.threadId === active.threadId && (msg.method === 'turn/completed' || classifyJsonRpc(msg) === 'request')))) {
        active.earlyEvents.push(msg)
      }
      return
    }
    if (msg.method === 'serverRequest/resolved') {
      const id = (params.requestId ?? params.id) as JsonRpcId
      if (active.waiting.delete(id) && !active.waiting.size && !active.stop) {
        active.update({ status: 'running', threadId: active.threadId })
      }
      return
    }
    if (params.threadId !== active.threadId) return
    if (active.turnId && typeof params.turnId === 'string' && params.turnId !== active.turnId) return
    if (classifyJsonRpc(msg) === 'request') {
      active.waiting.add(msg.id as JsonRpcId)
      if (!active.stop) active.update({ status: 'waiting', threadId: active.threadId })
      return
    }
    const turn = asRecord(params.turn)
    if (typeof turn.id !== 'string' || (active.turnId && turn.id !== active.turnId)) return
    if (msg.method === 'turn/started') {
      active.turnId = turn.id
      if (active.stop) this.requestStop(active, active.stop)
    } else if (msg.method === 'turn/completed') {
      this.completeTurn(active, turn)
    }
  }

  exited(agent: unknown, threads?: ReadonlySet<string>): void {
    if (this.active && this.active.agent === agent && !this.active.terminal) {
      const id = this.active.threadId ?? this.active.continueThreadId
      if (threads && (!id || !threads.has(id))) return
      this.finish(this.active, this.active.stop === 'rateLimited' ? 'rateLimited' : 'failed', 'agentExited')
    }
  }

  private async launchClaudeWarmup(active: Active, run: ClaudeWarmup): Promise<void> {
    active.terminal = new AbortController()
    const { status, reason, warmup, resetAt } = await run({
      runtime: active.runtime, prompt: active.prompt, signal: active.terminal.signal,
    }).catch(() => ({ status: 'failed' as const, reason: 'startFailed' as const, warmup: undefined, resetAt: undefined }))
    active.resetAt = resetAt
    this.finish(active, status, reason, warmup)
  }

  private async launch(active: Active): Promise<void> {
    const host = this.hosts[active.agent]
    active.deadline = setTimeout(() => this.finish(active, 'failed', 'timeout'), START_TIMEOUT).unref()
    try {
      await host.open({ ...active.runtime, requireSameConfiguration: true,
        ...(active.agent === 'claude' && active.claudeSdk ? { scheduledClaudeSdk: true } : {}) })
    } catch (error) {
      this.finish(active, 'failed', error instanceof AgentHostError && error.code === 'config_dir_busy'
        ? 'profileChanged' : 'agentUnavailable')
      return
    }
    clearTimeout(active.deadline)
    if (this.active !== active) return
    try {
      const threadId = active.continueThreadId
        ? await this.resumeThread(active, active.continueThreadId)
        : await this.createThread(active)
      if (this.active !== active || !threadId) return
      const blocked = active.sendBlocked?.()
      if (blocked) {
        if (blocked === 'threadBusy') this.finish(active, 'skipped', 'threadBusy')
        else this.finish(active, blocked === 'missed' ? 'missed' : 'interrupted')
        return
      }
      if (!active.update({ status: 'running', threadId })) {
        this.finish(active, 'failed', 'startFailed')
        return
      }
      const skills = scheduleSkillsInPrompt(active.prompt, active.skills)
      // Codex 由技能输入完成调用，正文与普通对话一样保留斜杠标记。Claude 和 pi 的桥根据技能输入补上原生斜杠前缀。
      const text = formatScheduleSkillTokens(active.prompt, skills, active.agent === 'codex' ? '/' : '')
      const input: TurnStartParams['input'] = skills.map((skill) => ({ type: 'skill', ...skill }))
      if (text) input.push({ type: 'text', text, text_elements: [] })
      active.sending = true
      const result = asRecord(await this.request(active, 'turn/start', {
        threadId, input,
        ...scheduleTurnAccess(active.agent, accessOf(active)),
        ...(active.model ? { model: active.model } : {}),
        ...(active.model && active.effort ? { effort: active.effort } : {}),
        ...(active.continueThreadId ? { qingcodeScheduledContinuation: true } : {}),
      }))
      if (this.active !== active) return
      const turn = asRecord(result.turn)
      if (typeof turn.id !== 'string') {
        this.requestStop(active, 'timeout')
        return
      }
      active.turnId = turn.id
      active.accepted?.(turn.id)
      for (const msg of active.earlyEvents.splice(0)) this.receive(active.agent, msg)
      if (this.active !== active) return
      if (turn.status !== 'inProgress') {
        this.completeTurn(active, turn)
      } else if (active.stop) {
        this.requestStop(active, active.stop)
      } else {
        active.deadline = setTimeout(() => this.requestStop(active, 'timeout'), RUN_TIMEOUT).unref()
      }
    } catch (error) {
      if (this.active !== active) return
      if (error instanceof RequestError && asRecord(error.data).code === SCHEDULE_THREAD_BUSY) {
        if (active.stop) this.finish(active, active.stop === 'rateLimited' ? 'rateLimited' : 'interrupted')
        else this.finish(active, 'skipped', 'threadBusy')
      } else if (error instanceof RequestError && active.sending && active.turnId) {
        this.requestStop(active, isRateLimited(error.data) ? 'rateLimited' : 'timeout')
      } else {
        this.finish(active, error instanceof RequestError && isRateLimited(error.data) ? 'rateLimited' : 'failed',
          error instanceof RequestError && error.timedOut ? 'timeout'
            : active.continueThreadId && !active.sending ? 'threadUnavailable' : 'startFailed')
      }
    }
  }

  private async createThread(active: Active): Promise<string | undefined> {
    const access = accessOf(active)
    const params: ThreadStartParams = {
      cwd: active.cwd, ephemeral: active.kind === 'warmup',
      ...(active.agent === 'codex'
        ? {
          sandbox: codexThreadSandbox(access),
          approvalPolicy: access === 'fullAccess' ? 'never' : 'on-request',
          approvalsReviewer: access === 'auto' ? 'auto_review' : 'user',
        }
        : {}),
    }
    const started = asRecord(await this.request(active, 'thread/start', params))
    if (this.active !== active) return
    const threadId = asRecord(started.thread).id
    if (typeof threadId !== 'string' || !threadId) throw new RequestError()
    active.threadId = threadId
    // 目标机未应用所选档位时不发送提示词，避免按更宽松的权限运行。
    if (active.agent === 'codex' && (asRecord(started.sandbox).type !== codexSandboxType(access) ||
      started.approvalPolicy !== (access === 'fullAccess' ? 'never' : 'on-request') ||
      started.approvalsReviewer !== (access === 'auto' ? 'auto_review' : 'user'))) {
      this.finish(active, 'failed', 'permissionsUnavailable')
      return
    }
    return threadId
  }

  private async resumeThread(active: Active, threadId: string): Promise<string | undefined> {
    // 先读取原会话的目录，避免通过 resume 的 cwd 覆盖把其他项目的会话带进来。
    const read = asRecord(await this.request(active, 'thread/read', { threadId, includeTurns: false }))
    if (this.active !== active || !this.canResume(active, threadId, read.thread)) return
    active.threadId = threadId
    if (active.agent === 'codex') {
      // 读取原生权限基线，后续手动发送会沿用该基线。Claude 和 pi 在 turn/start 内恢复。
      const resumed = asRecord(await this.request(active, 'thread/resume', { threadId, excludeTurns: true }))
      if (this.active !== active || !this.canResume(active, threadId, resumed.thread)) return
    }
    return threadId
  }

  private canResume(active: Active, threadId: string, value: unknown): boolean {
    const thread = asRecord(value)
    if (thread.id !== threadId || thread.ephemeral !== false || !matchesProject(thread.cwd, active.cwd)) {
      this.finish(active, 'failed', 'threadUnavailable')
      return false
    }
    if (asRecord(thread.status).type === 'active') {
      active.threadId = threadId
      this.finish(active, 'skipped', 'threadBusy')
      return false
    }
    return true
  }

  private request(active: Active, method: string, params: Json): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId
      const receive = (error?: RequestError, result?: unknown): void => {
        clearTimeout(timer)
        this.requests.delete(id)
        if (error) reject(error)
        else resolve(result)
      }
      const timer = setTimeout(() => {
        // 已发送的轮次可能仍在执行。保留启动回执，续用会话须凭它确定要中断的轮次。
        if (method === 'turn/start') this.requestStop(active, 'timeout')
        else receive(new RequestError(undefined, true))
      }, START_TIMEOUT).unref()
      this.requests.set(id, receive)
      try {
        this.hosts[active.agent].handleClientMessage(this.clientId, { id, method, params })
      } catch {
        receive(new RequestError())
      }
    })
  }

  private requestStop(active: Active, reason: NonNullable<Active['stop']>): void {
    if (this.active !== active) return
    const stopping = !!active.stop
    active.stop ??= reason
    if (!active.sending) {
      this.finish(active, reason === 'rateLimited' ? 'rateLimited' : 'interrupted')
      return
    }
    if (active.stopSent) return
    if (!stopping) {
      clearTimeout(active.deadline)
      active.deadline = setTimeout(() => {
        active.uncertain = true
        const status = active.stop === 'rateLimited' ? 'rateLimited' : 'interrupted'
        active.update(this.runUpdate(active, status, 'timeout'), active.resetAt)
        this.releaseWhenIdle(active)
      }, INTERRUPT_TIMEOUT).unref()
    }
    if (active.turnId) {
      active.stopSent = true
      void this.request(active, 'turn/interrupt', { threadId: active.threadId, turnId: active.turnId }).catch(() => undefined)
    }
  }

  // 回执或结束事件也可能彻底丢失。运行记录已经收尾，只有宿主明确空闲才能允许下一次调度。
  private releaseWhenIdle(active: Active): void {
    if (this.active !== active) return
    const host = this.hosts[active.agent]
    if (host.activeTurns === 0 && host.hasPendingTurns === false) {
      this.finish(active, 'interrupted', 'timeout')
      return
    }
    active.deadline = setTimeout(() => this.releaseWhenIdle(active), INTERRUPT_TIMEOUT).unref()
  }

  private completeTurn(active: Active, turn: Json): void {
    if (active.stop === 'rateLimited' || isRateLimited(turn.error)) {
      this.finish(active, 'rateLimited')
      if (active.threadId && active.turnId && active.resetAt != null) {
        active.limited?.(active.threadId, active.turnId, active.resetAt)
      }
    } else if (active.stop) this.finish(active, 'interrupted', active.stop === 'timeout' ? 'timeout' : undefined)
    else if (turn.status === 'completed') {
      if (active.kind === 'warmup') void this.finishWarmup(active)
      else this.finish(active, 'succeeded')
    } else if (turn.status === 'interrupted') this.finish(active, 'interrupted')
    else this.finish(active, 'failed', 'turnFailed')
  }

  /**
   * 预热的轮次已经启动了额度窗口，这里只补一次额度读取，把对齐到的窗口写进运行记录。
   * 读不到额度不影响预热本身，运行仍记为成功。
   */
  private async finishWarmup(active: Active): Promise<void> {
    if (active.quota) {
      this.finish(active, 'succeeded', undefined, active.quota)
      return
    }
    clearTimeout(active.deadline)
    try {
      // Claude 的读取只回缓存快照，Codex 直接读账号限额；两者都不改变账户状态。
      const response = await this.request(active, active.agent === 'claude'
        ? 'qingcode/claude/quota/read' : 'account/rateLimits/read', active.agent === 'claude' ? { mode: 'detail' } : {})
      active.quota = warmupWindows(asRecord(response).rateLimits ?? response) ?? active.quota
    } catch {
      // 读不到额度时只少一行窗口说明。
    }
    if (this.active !== active) return
    this.finish(active, 'succeeded', active.quota ? undefined : 'quotaUnavailable', active.quota)
  }

  private finish(
    active: Active, status: ScheduleRun['status'], reason?: ScheduleRun['reason'], warmup?: ScheduleWarmupResult,
  ): void {
    if (this.active !== active) return
    clearTimeout(active.deadline)
    this.active = undefined
    active.terminal?.abort()
    this.hosts[active.agent].detach(this.clientId)
    for (const receive of this.requests.values()) receive(new RequestError())
    if (!active.uncertain) active.update(this.runUpdate(active, status, reason, warmup), active.resetAt)
    this.onWorkEnded?.()
  }

  /** 运行记录的补充字段：任务类型与预热读到的窗口。 */
  private runUpdate(
    active: Active, status: ScheduleRun['status'], reason?: ScheduleRun['reason'], warmup?: ScheduleWarmupResult,
  ): RunUpdate {
    return {
      status, threadId: active.threadId, reason,
      ...(active.kind === 'warmup' ? { kind: 'warmup' as const } : {}),
      ...(warmup ? { warmup } : {}),
    }
  }
}

function accessOf(active: Pick<ScheduledExecution, 'agent' | 'access'>): ScheduleAccessMode {
  return active.access ?? defaultScheduleAccess(active.agent)
}

export function isScheduleClient(clientId: number): boolean { return clientId === SCHEDULE_CLIENT }

export function isRateLimited(value: unknown): boolean {
  const fields = asRecord(value)
  const info = fields.codexErrorInfo ?? asRecord(fields.data).codexErrorInfo
  if (typeof info === 'string' && /^(usageLimitExceeded|rateLimitExceeded|(?:apiKey|project|organization)SpendLimitExceeded)$/i.test(info)) return true
  return typeof fields.message === 'string' && /\b(?:429|rate.limit(?:ed| exceeded)?|usage limit|quota exceeded)\b/i.test(fields.message)
}

function quotaWindow(value: unknown): ScheduleQuotaWindow | null {
  const window = asRecord(value)
  const number = (raw: unknown): number | null => typeof raw === 'number' && Number.isFinite(raw) ? raw : null
  const usedPercent = number(window.usedPercent)
  // 没有已用比例的稀疏窗口无法独立成立。
  if (usedPercent === null) return null
  return { usedPercent, resetsAt: number(window.resetsAt), windowDurationMins: number(window.windowDurationMins) }
}

/**
 * 从额度读数或推送里取出五小时与每周窗口。读取响应按限额桶分组，推送是单个快照。
 * 两个窗口都读不到时返回 undefined，调用方据此说明暂无窗口数据。
 */
export function warmupWindows(value: unknown): ScheduleWarmupResult | undefined {
  const source = asRecord(value)
  const byId = asRecord(source.rateLimitsByLimitId)
  const snapshot = [byId.codex, byId.claude, source.rateLimits]
    .map(asRecord).find((item) => item.primary || item.secondary) ?? source
  const primary = quotaWindow(snapshot.primary)
  const secondary = quotaWindow(snapshot.secondary)
  return primary || secondary ? { primary, secondary } : undefined
}

export function limitReset(snapshot: Json, now = Date.now()): number | null {
  const rejection = typeof snapshot.rejectionResetsAt === 'number' ? snapshot.rejectionResetsAt * 1000 : 0
  if (Number.isFinite(rejection) && rejection > now) return rejection
  const windows = [asRecord(snapshot.primary), asRecord(snapshot.secondary)]
  // 两个窗口都用完时要等较晚的窗口。缺少确定的重置时间则由用户恢复。
  const blocked = windows.filter(({ usedPercent }) => typeof usedPercent === 'number' && usedPercent >= 100)
  const seconds = blocked.map(({ resetsAt }) => typeof resetsAt === 'number' ? resetsAt * 1000 : NaN)
  if (!seconds.length || seconds.some((at) => !Number.isFinite(at) || at <= now)) return null
  return Math.max(...seconds)
}
