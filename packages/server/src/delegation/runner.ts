import {
  classifyJsonRpc, isTerminalDelegationStatus, parseDelegationBridgeAction, sameDelegationTaskState,
  type AgentKind, type DelegationApprovalKind, type DelegationDiff, type DelegationRunParams, type DelegationStatus, type DelegationTask,
  type JsonRpcId, type ScheduleRuntime,
} from '@qn/protocol'
import { DELEGATION_RELEASE_METHOD } from '../adapterSessions'
import { AgentHostError, type AgentHost } from '../agentHost'
import { SCHEDULE_THREAD_BUSY } from '../agentRpcError'
import { asRecord } from '../agentV2'
import { resolveBridgeDirectory } from '../projectBridge'
import { codexSandboxType, codexScheduleAccess, codexThreadSandbox, scheduleTurnAccess } from '../schedule/access'
import { runtimeConfig, runtimePath } from '../schedule/runtime'
import { WorkspaceError } from '../workspace/index'
import { gitRoot, runGit } from '../workspace/git/run'
import type { createWorktreeService } from '../workspace/git/worktree'
import { nativeAgentCwd, normalizePathForCompare } from '../workspace/paths'
import { ACTIVITY_INTERVAL_MS, approvalRequest, approvalResult, itemActivity, requestActivity } from './activity'
import { DelegationStore, executionOptions, type ExecutionOptions } from './store'
import { countWorktreeChanges, diffWorktree } from './worktreeDiff'

const MAX_ACTIVE = 4
const START_TIMEOUT = 60_000
const RUN_TIMEOUT = 60 * 60_000
const INTERRUPT_TIMEOUT = 15_000
const RESULT_LIMIT = 8000
const CLOSE_SESSION_TIMEOUT = 3000

type Json = Record<string, unknown>
type Active = {
  task: DelegationTask
  options: ExecutionOptions
  client: number
  pending: Map<number, (error?: Error, result?: unknown) => void>
  waiting: Set<JsonRpcId>
  /** 待处理请求的详情；approval 只在可代批的工具审批上有值。 */
  requests: Map<string, PendingRequest>
  earlyEvents: Json[]
  sending: boolean
  resuming?: boolean
  manual?: boolean
  preparing?: boolean
  finishing?: boolean
  turnId?: string
  lastMessage?: string
  stop?: 'interrupted' | 'timeout'
  interruptSent?: boolean
  interruptUnconfirmed?: boolean
  deadline?: ReturnType<typeof setTimeout>
  /** 动态节流：上次推送时间、节流窗口内最新的待推送摘要及其定时器。 */
  activityAt?: number
  pendingActivity?: string
  activityTimer?: ReturnType<typeof setTimeout>
}

type PendingRequest = {
  id: JsonRpcId
  method: string
  params: Json
  activity: string
  approval?: { kind: DelegationApprovalKind; summary: string }
}

class RequestError extends Error {
  constructor(readonly code: unknown) { super('Agent 请求失败') }
}

/** 工作区有未提交的改动时提交到任务分支；仓库没配置身份时用 QingCode 的身份，不跑钩子以免被用户钩子拦住。 */
async function snapshotWorktree(path: string, id: string): Promise<void> {
  const status = await runGit(path, ['status', '--porcelain', '--untracked-files=all'], { readOnly: true })
  if (!status.stdout.trim()) return
  await runGit(path, ['add', '-A'])
  const email = await runGit(path, ['config', 'user.email'], { readOnly: true, okCodes: [0, 1] })
  const identity = email.stdout.trim() ? [] : ['-c', 'user.name=QingCode', '-c', 'user.email=qingcode@localhost']
  await runGit(path, [...identity, 'commit', '--no-verify', '--quiet', '-m', `QingCode 派发任务 ${id} 丢弃前的改动`]) // i18n-ignore: 写进 git 提交说明
}

// -1 留给 ScheduleRunner，普通连接的 id 为正数。
export function isDelegationClient(id: number): boolean { return id < -1 }

export class DelegationRunner {
  private readonly store: DelegationStore
  private readonly active = new Map<number, Active>()
  private readonly cleaning = new Set<string>()
  private readonly diffs = new Map<string, Promise<DelegationDiff>>()
  private nextClient = -1
  private nextRequest = 0

  constructor(
    stateDir: string,
    private readonly hosts: Record<AgentKind, AgentHost>,
    private readonly update: (task: DelegationTask) => void,
    warn: () => void,
    private readonly worktrees: ReturnType<typeof createWorktreeService>,
    private readonly onWorkEnded?: () => void,
  ) {
    this.store = new DelegationStore(stateDir, warn)
  }

  get busy(): boolean { return this.active.size > 0 }

  matchesOpen(agent: AgentKind, runtime: ScheduleRuntime): boolean {
    return [...this.active.values()].every(({ task, options, manual }) => manual || task.agent !== agent ||
      (runtimeConfig(agent, options.runtime) === runtimeConfig(agent, runtime) &&
       runtimePath(agent, options.runtime) === runtimePath(agent, runtime)))
  }

  list(): DelegationTask[] { return this.store.list() }

  read(id: unknown): DelegationTask { return this.entry(id).task }

  async run(params: Json): Promise<DelegationTask> {
    const action = parseDelegationBridgeAction({ ...params, operation: 'start', target: 'worker' })
    const read = parseDelegationBridgeAction({ operation: 'read', id: params.id })
    if (action?.operation !== 'start' || !asRecord(params.runtime) || read?.operation !== 'read') {
      throw new WorkspaceError('params', '派发需要 id、Agent、绝对工作目录、提示词与运行配置。')
    }
    const { id } = read
    const existing = this.store.get(id)
    if (existing) return existing.task
    const options = executionOptions(action.agent, params)
    const { path: cwd } = await resolveBridgeDirectory({ path: action.cwd })
    if (action.worktree) {
      try {
        await gitRoot(cwd)
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === 'not_repo') {
          throw new AgentHostError('not_git_repo', '派发工作目录不在 Git 仓库内。')
        }
        throw error
      }
    }
    const raced = this.store.get(id)
    if (raced) return raced.task
    const now = Date.now()
    const task: DelegationTask = {
      id, agent: action.agent, cwd, status: 'starting', turns: 0, createdAt: now, updatedAt: now,
      stage: action.worktree ? 'worktree' : 'agent',
    }
    const active = this.reserve(task, options)
    if (!this.store.set(task, options, true)) {
      this.release(active)
      throw new AgentHostError('storage', '无法保存执行目标的派发记录。')
    }
    this.update(task)
    const title = threadTitle(params.title, action.prompt)
    if (action.worktree) void this.prepareWorktree(active, action.prompt, action.worktree, title)
    else void this.launch(active, action.prompt, false, title)
    return task
  }

  async send(params: Json): Promise<DelegationTask> {
    const action = parseDelegationBridgeAction({ operation: 'send', id: params.id, prompt: params.prompt })
    if (action?.operation !== 'send') throw new WorkspaceError('params', '追问需要任务 id 与提示词。')
    const { task, options } = this.entry(action.id)
    this.requireIdle(task)
    if (!task.threadId) throw new WorkspaceError('not_found', '任务还没有可继续的会话。')
    const worktree = task.worktree && this.requireWorktree(task)
    const active = this.reserve(task, asRecord(params.runtime) ? executionOptions(task.agent, params) : options)
    active.resuming = true
    if (worktree) {
      try {
        await this.worktrees.verify(task.id, worktree.path)
      } catch (error) {
        if (this.active.has(active.client)) this.release(active)
        throw error
      }
      if (!this.active.has(active.client)) return this.read(action.id)
    }
    await this.launch(active, action.prompt, true)
    return this.read(action.id)
  }

  async diff(id: unknown): Promise<DelegationDiff> {
    const { task } = this.entry(id)
    // 只读取差异：同一任务的并发读取（托盘和侧栏同时打开审阅等）共用一次结果，不报忙。
    const pending = this.diffs.get(task.id)
    if (pending) return pending
    this.requireIdle(task)
    const worktree = this.requireWorktree(task)
    const run = (async () => {
      try {
        await this.worktrees.verify(task.id, worktree.path)
        return await diffWorktree(worktree.path, worktree.base)
      } finally {
        this.diffs.delete(task.id)
      }
    })()
    this.diffs.set(task.id, run)
    return run
  }

  async cleanup(id: unknown): Promise<DelegationTask> {
    const { task, options } = this.entry(id)
    this.requireIdle(task)
    if (task.worktree?.path === '') return task
    const worktree = this.requireWorktree(task)
    this.cleaning.add(task.id)
    try {
      // 执行会话的 Agent 进程（如 Claude CLI）以工作区为当前目录常驻；Windows 上目录被占用就删不掉，先关掉会话。
      await this.closeSession(task, options)
      await this.worktrees.verify(task.id, worktree.path)
      // 丢弃前把未提交的改动存成分支上的一个提交，之后仍能从 qn/<id> 找回；被忽略的文件（依赖、构建产物）随工作区删除。
      await snapshotWorktree(worktree.path, task.id)
      await this.worktrees.remove(task.id, undefined, worktree.path, true)
      return this.patch(task, options, { worktree: { ...worktree, path: '' } })
    } finally {
      this.cleaning.delete(task.id)
    }
  }

  stop(id: unknown): DelegationTask {
    const { task } = this.entry(id)
    const active = this.findActive(task.id)
    if (active) this.interrupt(active, 'interrupted')
    return this.read(id)
  }

  exited(agent: unknown): void {
    for (const active of this.active.values()) {
      if (active.task.agent !== agent || active.preparing) continue
      if (active.interruptUnconfirmed) this.finish(active, 'failed', active.task.error, active.task.result)
      else this.finish(active, 'failed', 'agent_exited')
    }
  }

  shutdown(): void {
    // 重启后的恢复统一结算仍在执行的记录。
    for (const active of this.active.values()) this.release(active)
  }

  receiveResponse(client: number, agent: AgentKind, msg: unknown): void {
    const active = this.active.get(client)
    const reply = asRecord(msg)
    if (!active || active.task.agent !== agent || typeof reply?.id !== 'number') return
    const error = asRecord(reply.error)
    active.pending.get(reply.id)?.(error ? new RequestError(error.code) : undefined, reply.result)
  }

  receive(agent: AgentKind, msg: Json): void {
    const params = asRecord(msg.params)
    if (msg.method === 'turn/started' && typeof params?.threadId === 'string') {
      const turnId = asRecord(params.turn)?.id
      if (typeof turnId === 'string' && turnId) this.followManualTurn(agent, params.threadId, turnId)
    }
    for (const active of this.active.values()) {
      if (active.task.agent !== agent || !(active.sending || active.resuming) || active.finishing) continue
      if (msg.method !== 'serverRequest/resolved' && params?.threadId !== active.task.threadId) continue
      // Claude、pi 和 Codex 都可能先发事件再回 turn/start。回执确认轮次后才归档这些事件。
      if (!active.turnId) {
        if (msg.method === 'turn/started' || msg.method === 'turn/completed' || msg.method === 'turn/aborted' ||
            msg.method === 'item/completed' || msg.method === 'serverRequest/resolved' || classifyJsonRpc(msg) === 'request') {
          if (active.earlyEvents.length >= 256) active.earlyEvents.shift()
          active.earlyEvents.push(msg)
        }
      } else {
        this.observe(active, msg)
      }
    }
  }

  /** 用户从执行方原对话继续时，沿同一任务记录新轮次。 */
  private followManualTurn(agent: AgentKind, threadId: string, turnId: string): void {
    const current = [...this.active.values()].find(({ task }) => task.agent === agent && task.threadId === threadId)
    if (current && (!current.finishing || current.turnId === turnId)) return
    const entry = current ?? this.store.findThread(agent, threadId)
    if (!entry || this.cleaning.has(entry.task.id) || entry.task.worktree?.path === '') return
    if (!current && !isTerminalDelegationStatus(entry.task.status)) return
    const active = this.track(entry.task, entry.options)
    active.manual = true
    active.sending = true
    active.turnId = turnId
    // 上一轮仍在统计改动时，以新轮次为准，旧统计完成后不得再覆盖记录。
    if (current) this.release(current)
    this.markRunning(active)
  }

  private observe(active: Active, msg: Json): void {
    const params = asRecord(msg.params)
    if (!params) return
    if (active.interruptUnconfirmed) {
      if (params.threadId === active.task.threadId &&
          (msg.method === 'turn/completed' || msg.method === 'turn/aborted') &&
          (params.turnId === active.turnId || asRecord(params.turn)?.id === active.turnId)) {
        this.finish(active, 'failed', active.task.error, active.task.result)
      }
      return
    }
    if (msg.method === 'serverRequest/resolved') {
      const id = (params.requestId ?? params.id) as JsonRpcId
      if (active.waiting.delete(id)) {
        active.requests.delete(String(id))
        if (!active.waiting.size) this.updateActive(active, { status: 'running', activity: undefined, pendingApproval: undefined })
        else this.updateActive(active, this.requestView(active))
      }
      return
    }
    if (params.threadId !== active.task.threadId ||
        (typeof params.turnId === 'string' && params.turnId !== active.turnId)) return
    if (classifyJsonRpc(msg) === 'request') {
      const id = msg.id as JsonRpcId
      active.waiting.add(id)
      active.requests.set(String(id), {
        // 用户直接开启的轮次由用户处理审批，不沿用原派发轮次的代批授权。
        id, method: String(msg.method), params, activity: requestActivity(msg), approval: active.manual ? undefined : approvalRequest(msg),
      })
      // 待审批内容立即推送，不受动态节流限制；审批期间不再接收节流窗口内的旧动态。
      this.clearActivityTimer(active)
      this.updateActive(active, { status: 'waiting', ...this.requestView(active) })
      return
    }
    if (msg.method === 'item/completed') {
      const item = asRecord(params.item)
      if (item?.type === 'agentMessage' && typeof item.text === 'string') active.lastMessage = item.text.slice(0, RESULT_LIMIT)
    }
    if (msg.method === 'item/started' || msg.method === 'item/completed') {
      const summary = itemActivity(params.item)
      if (summary) this.noteActivity(active, summary)
    }
    const turn = asRecord(params.turn)
    if (msg.method === 'turn/completed' && turn && turn.id === active.turnId) this.complete(active, turn)
    if (msg.method === 'turn/aborted' && (params.turnId === active.turnId || turn?.id === active.turnId)) {
      this.complete(active, { status: 'interrupted' })
    }
  }

  /** waiting 期间对外展示的内容：最早的可代批审批优先，其次是最新的请求。 */
  private requestView(active: Active): Pick<DelegationTask, 'activity' | 'pendingApproval'> {
    const requests = [...active.requests.values()]
    const first = requests.find(({ approval }) => approval)
    return {
      activity: (first ?? requests.at(-1))?.activity,
      pendingApproval: first?.approval && { requestId: first.id, ...first.approval },
    }
  }

  /**
   * 主控代批：经 Agent 官方的审批应答通道回复单次批准或拒绝。
   * 只放行工具审批，提问与 elicitation 没有 approval 信息，一律视为不可代批；
   * 用户先答复时请求已从 requests 里清掉，返回 already_resolved。
   */
  approve(params: Json): DelegationTask {
    const { id, requestId, decision } = params
    if (typeof id !== 'string' || (decision !== 'accept' && decision !== 'decline') ||
        (typeof requestId !== 'string' && typeof requestId !== 'number')) {
      throw new WorkspaceError('params', '代批需要任务 id、请求 id 和 accept 或 decline。')
    }
    const { task } = this.entry(id)
    const active = this.findActive(task.id)
    const request = active?.requests.get(String(requestId))
    if (!active || !request?.approval || active.interruptUnconfirmed || active.finishing) {
      throw new AgentHostError('already_resolved', '该审批已被处理或已失效。')
    }
    // 先移除再应答：同一请求只放行一次。等 serverRequest/resolved 到达后任务才回到 running。
    active.requests.delete(String(requestId))
    this.updateActive(active, this.requestView(active))
    this.hosts[active.task.agent].handleClientMessage(active.client, {
      id: request.id, result: approvalResult(request.method, request.params, decision),
    })
    return active.task
  }

  /** 动态至少间隔 ACTIVITY_INTERVAL_MS 推送一次，窗口内只保留最新一条。waiting 时保留审批摘要。 */
  private noteActivity(active: Active, summary: string): void {
    if (active.task.status !== 'running' || active.finishing) return
    const wait = (active.activityAt ?? 0) + ACTIVITY_INTERVAL_MS - Date.now()
    if (wait <= 0) {
      this.publishActivity(active, summary)
      return
    }
    active.pendingActivity = summary
    active.activityTimer ??= setTimeout(() => {
      active.activityTimer = undefined
      const next = active.pendingActivity
      active.pendingActivity = undefined
      if (next && this.active.has(active.client) && !active.finishing && active.task.status === 'running') this.publishActivity(active, next)
    }, wait).unref()
  }

  private publishActivity(active: Active, summary: string): void {
    active.activityAt = Date.now()
    active.pendingActivity = undefined
    this.updateActive(active, { activity: summary })
  }

  private clearActivityTimer(active: Active): void {
    clearTimeout(active.activityTimer)
    active.activityTimer = undefined
    active.pendingActivity = undefined
  }

  private async prepareWorktree(active: Active, prompt: string, { base }: NonNullable<DelegationRunParams['worktree']>, title: string): Promise<void> {
    active.preparing = true
    try {
      const worktree = await this.worktrees.create({ id: active.task.id, cwd: active.task.cwd, base })
      if (!this.active.has(active.client)) return
      this.updateActive(active, {
        cwd: worktree.projectCwd ?? worktree.cwd,
        worktree: { path: worktree.cwd, branch: worktree.branch, base: worktree.base },
        stage: 'agent',
      })
    } catch (error) {
      if (!this.active.has(active.client)) return
      const code = error instanceof WorkspaceError ? error.code : 'worktree_failed'
      this.finish(active, 'failed', code === 'not_repo' ? 'not_git_repo' : code)
      return
    } finally {
      active.preparing = false
    }
    if (active.stop) this.finish(active, 'interrupted')
    else await this.launch(active, prompt, false, title)
  }

  private async launch(active: Active, prompt: string, continuing: boolean, title?: string): Promise<void> {
    const { agent, cwd } = active.task
    const { runtime, model, effort, access = 'default' } = active.options
    const host = this.hosts[agent]
    let opened = false
    try {
      await host.open({ ...runtime, requireSameConfiguration: true })
      if (!this.active.has(active.client)) return
      opened = true
      if (continuing) {
        const threadId = active.task.threadId!
        const thread = asRecord(asRecord(await this.request(active, 'thread/read', { threadId, includeTurns: false }))?.thread)
        if (asRecord(thread?.status)?.type === 'active') throw this.busyError()
        if (thread?.id !== threadId || typeof thread.cwd !== 'string') throw new RequestError('thread_unavailable')
        const reported = await resolveBridgeDirectory({ path: nativeAgentCwd(thread.cwd) })
        const sameDirectory = reported.windows
          ? normalizePathForCompare(reported.path) === normalizePathForCompare(cwd)
          : reported.path === cwd
        if (!sameDirectory) throw new RequestError('thread_unavailable')
        if (agent === 'codex') {
          await this.request(active, 'thread/resume', { threadId, excludeTurns: true })
        }
      } else {
        const policy = codexScheduleAccess(access)
        const created = asRecord(await this.request(active, 'thread/start', {
          cwd, ephemeral: false,
          ...(agent === 'codex' ? {
            sandbox: codexThreadSandbox(access), approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer,
          } : {}),
          ...(model ? { model } : {}),
        }))
        if (!this.active.has(active.client)) return
        const threadId = asRecord(created?.thread)?.id
        if (typeof threadId !== 'string' || !threadId) throw new RequestError('start_failed')
        this.updateActive(active, { threadId })
        if (agent === 'codex' && (asRecord(created?.sandbox)?.type !== codexSandboxType(access) ||
            created?.approvalPolicy !== policy.approvalPolicy || created.approvalsReviewer !== policy.approvalsReviewer)) {
          this.finish(active, 'failed', 'permissions_unavailable')
          return
        }
        // Claude 首轮由 SDK 的 title 选项落盘，pi 在运行中改名不可靠，都在首轮前写入。
        if (title && agent !== 'codex') await this.request(active, 'thread/name/set', { threadId, name: title })
      }
      if (!this.active.has(active.client)) return
      active.sending = true
      const turn = asRecord(asRecord(await this.request(active, 'turn/start', {
        threadId: active.task.threadId, cwd,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        ...scheduleTurnAccess(agent, access),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        // 三种 host 都能拒绝活动轮次，避免把派发追加到用户或定时任务的消息里。
        qingcodeScheduledContinuation: true,
      }))?.turn)
      if (!this.active.has(active.client)) return
      if (typeof turn?.id !== 'string') throw new RequestError('start_failed')
      active.turnId = turn.id
      // Codex 在第一轮开始前不落盘会话，名称要等会话建立后再写；改名失败不影响任务本身。
      if (title && agent === 'codex' && !continuing) void this.request(active, 'thread/name/set', { threadId: active.task.threadId, name: title }).catch(() => undefined)
      this.markRunning(active)
      for (const msg of active.earlyEvents.splice(0)) {
        if (!this.active.has(active.client) || active.finishing) break
        this.observe(active, msg)
      }
      if (!this.active.has(active.client) || active.finishing) return
      if (turn.status !== 'inProgress') this.complete(active, turn)
      else if (active.stop) this.interrupt(active, active.stop)
      else active.deadline = setTimeout(() => this.interrupt(active, 'timeout'), RUN_TIMEOUT).unref()
    } catch (error) {
      if (!this.active.has(active.client)) return
      if (continuing && ((error instanceof RequestError && error.code === SCHEDULE_THREAD_BUSY) ||
          (error instanceof AgentHostError && error.code === 'busy'))) {
        this.release(active)
        // 用户的续跑可能刚好发生在「继续修改」的会话检查期间。
        for (const event of active.earlyEvents) this.receive(agent, event)
        throw this.busyError()
      }
      if (active.stop === 'interrupted') this.finish(active, 'interrupted')
      else this.finish(active, 'failed',
        error instanceof AgentHostError && error.code === 'config_dir_busy' ? 'profile_changed' :
          error instanceof RequestError && error.code === 'timeout' ? 'timeout' : opened ? 'start_failed' : 'agent_unavailable')
    }
  }

  private request(active: Active, method: string, params: Json): Promise<unknown> {
    if (!this.active.has(active.client)) return Promise.reject(new RequestError('stopped'))
    return new Promise((resolve, reject) => {
      const id = ++this.nextRequest
      const receive = (error?: Error, result?: unknown) => {
        clearTimeout(timer)
        active.pending.delete(id)
        if (error) reject(error)
        else resolve(result)
      }
      const timer = setTimeout(() => receive(new RequestError('timeout')), START_TIMEOUT).unref()
      active.pending.set(id, receive)
      try {
        this.hosts[active.task.agent].handleClientMessage(active.client, { id, method, params })
      } catch {
        receive(new RequestError('start_failed'))
      }
    })
  }

  private interrupt(active: Active, reason: NonNullable<Active['stop']>): void {
    if (active.finishing) return
    active.stop ??= reason
    if (active.preparing) return // 创建结束后登记工作区，便于用户清理。
    if (!active.sending) {
      this.finish(active, 'interrupted')
      return
    }
    if (active.interruptSent) return
    clearTimeout(active.deadline)
    if (!active.turnId) return // 等回执给出轮次 id，避免误中断同一会话中其他轮次。
    active.interruptSent = true
    active.deadline = setTimeout(() => {
      // 还没收到结束事件时继续占用并发槽，不能假定执行进程已停。
      active.interruptUnconfirmed = true
      this.clearActivityTimer(active)
      this.updateActive(active, { status: 'failed', result: active.lastMessage, activity: undefined, pendingApproval: undefined, error: active.stop === 'timeout'
        ? 'timeout' : 'interrupt_unconfirmed' })
    }, INTERRUPT_TIMEOUT).unref()
    void this.request(active, 'turn/interrupt', { threadId: active.task.threadId, turnId: active.turnId }).catch(() => undefined)
  }

  private complete(active: Active, turn: Json): void {
    let result = active.lastMessage
    if (Array.isArray(turn.items)) {
      const last = turn.items.findLast((item: unknown) => asRecord(item)?.type === 'agentMessage')
      const text = asRecord(last)?.text
      if (typeof text === 'string') result = text.slice(0, RESULT_LIMIT)
    }
    if (active.stop === 'timeout') this.finish(active, 'failed', 'timeout', result)
    else if (turn.status === 'interrupted') this.finish(active, 'interrupted', undefined, result)
    else if (turn.status === 'completed') this.finish(active, 'completed', undefined, result)
    else this.finish(active, 'failed', 'turn_failed', result)
  }

  private updateActive(active: Active, patch: Partial<DelegationTask>): void {
    active.task = this.patch(active.task, active.options, patch)
  }

  private markRunning(active: Active): void {
    this.updateActive(active, {
      status: 'running', turns: active.task.turns + 1, result: undefined, error: undefined, stage: undefined,
      activity: undefined, pendingApproval: undefined,
    })
  }

  private patch(task: DelegationTask, options: ExecutionOptions, patch: Partial<DelegationTask>): DelegationTask {
    const next = { ...task, ...patch }
    const unchanged = sameDelegationTaskState(task, next)
    if (unchanged && task.cwd === next.cwd && task.threadId === next.threadId) return task
    next.updatedAt = Math.max(Date.now(), task.updatedAt + 1)
    // 只有阶段或动态变化时不落盘：动态每 2 秒一条，重启后未结束的任务也会被统一标记为失败。
    const transient = !unchanged && task.cwd === next.cwd && task.threadId === next.threadId &&
      sameDelegationTaskState({ ...task, stage: next.stage, activity: next.activity, pendingApproval: next.pendingApproval }, next)
    this.store.set(next, options, false, !transient)
    if (!unchanged) this.update(next)
    return next
  }

  private finish(active: Active, status: DelegationStatus, error?: string, result?: string): void {
    if (active.finishing) return
    const worktree = active.task.worktree
    const patch = { status, error, result, stage: undefined, activity: undefined, pendingApproval: undefined }
    this.clearActivityTimer(active)
    if (!worktree?.path || !active.turnId) {
      this.updateActive(active, patch)
      this.release(active)
      return
    }
    // 统计结束后一次发布终态，主控看到终态时即可取补丁。
    active.finishing = true
    clearTimeout(active.deadline)
    void this.worktrees.verify(active.task.id, worktree.path)
      .then(() => countWorktreeChanges(worktree.path, worktree.base))
      .catch(() => undefined)
      .then((changes) => {
        if (!this.active.has(active.client)) return
        this.updateActive(active, { ...patch, changes })
        this.release(active)
      })
  }

  /** 清理前关闭执行会话；会话未加载、Agent 未打开或忙时都直接跳过，不影响清理本身的安全检查。 */
  private async closeSession(task: DelegationTask, options: ExecutionOptions): Promise<void> {
    if (!task.threadId) return
    let active: Active
    try {
      active = this.reserve(task, options)
    } catch {
      return
    }
    try {
      await Promise.race([
        this.request(active, DELEGATION_RELEASE_METHOD, { threadId: task.threadId }),
        new Promise((resolve) => setTimeout(resolve, CLOSE_SESSION_TIMEOUT).unref()),
      ])
    } catch {
      // 会话已不在或 Agent 不支持时无需关闭。
    } finally {
      if (this.active.has(active.client)) this.release(active)
    }
  }

  private release(active: Active): void {
    clearTimeout(active.deadline)
    this.clearActivityTimer(active)
    this.active.delete(active.client)
    this.hosts[active.task.agent].detach(active.client)
    for (const receive of active.pending.values()) receive(new RequestError('stopped'))
    this.onWorkEnded?.()
  }

  private reserve(task: DelegationTask, options: ExecutionOptions): Active {
    if (this.active.size >= MAX_ACTIVE || this.findActive(task.id)) throw this.busyError()
    if (!this.matchesOpen(task.agent, options.runtime)) {
      throw new AgentHostError('config_dir_busy', '该 Agent 正在用其他配置执行派发任务。')
    }
    return this.track(task, options)
  }

  private track(task: DelegationTask, options: ExecutionOptions): Active {
    const active: Active = { task, options, client: --this.nextClient, waiting: new Set(), requests: new Map(), pending: new Map(), earlyEvents: [], sending: false }
    this.active.set(active.client, active)
    return active
  }

  private findActive(id: string): Active | undefined {
    return [...this.active.values()].find(({ task }) => task.id === id)
  }

  private entry(id: unknown) {
    if (typeof id !== 'string' || !this.store.get(id)) throw new WorkspaceError('not_found', '派发任务不存在。')
    return this.store.get(id)!
  }

  private requireIdle(task: DelegationTask): void {
    if (!isTerminalDelegationStatus(task.status) || this.findActive(task.id) ||
        this.cleaning.has(task.id) || this.diffs.has(task.id)) throw this.busyError()
  }

  private requireWorktree(task: DelegationTask): NonNullable<DelegationTask['worktree']> {
    if (!task.worktree?.path) throw new WorkspaceError('not_found', '派发任务没有可用的独立工作区。')
    return task.worktree
  }

  private busyError(): AgentHostError { return new AgentHostError('busy', '任务会话正忙，或目标已达到派发并发上限。') }
}

/** 会话名优先用桌面传来的标题，否则取提示词第一行。 */
function threadTitle(title: unknown, prompt: string): string {
  const text = typeof title === 'string' && title.trim()
    ? Array.from(title.trim()).slice(0, 60).join('')
    : '派发：' + Array.from(prompt.split(/\r?\n/, 1)[0] ?? '').slice(0, 40).join('')
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()
}
