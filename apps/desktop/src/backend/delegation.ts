import { createHash, randomUUID } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { join, posix, win32 } from 'node:path'
import {
  AGENT_TOOL_GUIDE_END, AGENT_TOOL_GUIDE_START, DELEGATION, PROJECT_BRIDGE, PROJECT_BRIDGE_TIMEOUT_MS,
  DELEGATION_MODEL_LIMIT, defaultDelegationAccess, defaultScheduleAccess, delegationAccessModes, isAbsoluteTargetPath, isAgentKind, isDelegationTerminalId, isGitObjectId, isTerminalDelegationStatus,
  parseDelegationBridgeAction, parseDelegationTask, sameDelegationTaskState, scheduleAccessModes,
  type AgentKind, type DelegationBridgeAction, type DelegationExecOutput, type DelegationRepoInfo, type DelegationRunParams, type DelegationTask,
  type ManagedGitWorktree, type ScheduleAccessMode,
} from '@qn/protocol'
import { agentRuntime } from '../shared/agentOpenConfig'
import type {
  DelegatedTask, DelegationApplyMode, DelegationApplyResult, DelegationCandidate, DelegationDispatchRoute, DelegationReview, DelegationSettings,
  DelegationBaseParams, DelegationGrantParams, DelegationStartParams, DelegationWorker, Project, Target,
} from '../shared/backendApi'
import { delegationAttentionKey } from '../shared/delegationAttention'
import { appendBridgeGuide, bridgeCommand } from './agentProjects'
import { workerBrief, workerThreadTitle } from './delegationBrief'
import { pickMirror } from './delegationMirror'
import { splitPatch } from './delegationReview'
import { withFileMutation, writeFileAtomically } from './fileMutation'
import { readProjects } from './projectStore'
import { RouterError, toWireError, type BackendRouter } from './router'
import { withProjectMutation } from './scheduleProjects'
import { readAppSettings } from './settings/settingsStore'
import { readTargets } from './targetStore'
import type { TargetLink } from './types'

const TASK_LIMIT = 200
const MAX_TASK_PROMPT = 32000
const MAX_RPC_TIME = 8000
const REPO_CACHE_MS = 30_000
/** 「交给当前对话安排」时用户为执行方确认的档位，留给主控随后的派发使用。 */
const GRANT_MS = 30 * 60_000
const DEFAULT_SETTINGS: DelegationSettings = { enabled: false, coordinators: [], workers: [], maxRunning: 4 }
const DISPATCH_AGENTS: readonly AgentKind[] = ['codex', 'claude', 'pi']

function dispatchAccess(agent: AgentKind): ScheduleAccessMode {
  return scheduleAccessModes(agent).includes('fullAccess') ? 'fullAccess' : defaultDelegationAccess(agent) ?? defaultScheduleAccess(agent)
}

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
      // 旧设置里的 plan 档不再用于派发：执行方要自主做完，丢弃后按缺省档位。
      if (mode === undefined || mode === 'plan') continue
      const allowed = scheduleAccessModes(agent).find((item) => item === mode)
      if (!allowed) return
      access[agent] = allowed
    }
    workers.set(worker.targetId, { targetId: worker.targetId, agents, ...(Object.keys(access).length ? { access } : {}) })
  }
  if ((value.coordinatorApprovals !== undefined && typeof value.coordinatorApprovals !== 'boolean') ||
      (value.remoteExec !== undefined && typeof value.remoteExec !== 'boolean') ||
      (value.useConnectedTargets !== undefined && typeof value.useConnectedTargets !== 'boolean')) return
  return {
    enabled: value.enabled, coordinators: [...new Set(value.coordinators)], workers: [...workers.values()], maxRunning: value.maxRunning,
    ...(value.coordinatorApprovals === true ? { coordinatorApprovals: true } : {}),
    ...(value.remoteExec === true ? { remoteExec: true } : {}),
    ...(value.useConnectedTargets === true ? { useConnectedTargets: true } : {}),
  }
}

/** granted：档位来自用户在派发对话框里的确认，追问沿用它，不再按设置重新取。 */
type DispatchOperation = { key: string; digest: string }
type StoredTask = { task: DelegatedTask; confirmed: boolean; sourceCwd?: string; terminalScope?: string; access?: ScheduleAccessMode; granted?: true;
  operation?: DispatchOperation }
type AccessGrant = { access: ScheduleAccessMode; expires: number; remaining: number }
type State = { settings: DelegationSettings; tasks: StoredTask[]; terminalDesktopId?: string }
type TerminalOrigin = { id: string; scope: string; cwd: string }
type Origin = { target: Target; thread?: string; agent: AgentKind; terminal?: TerminalOrigin; active: () => boolean }
type Worker = {
  ready(id: string): boolean
  request(id: string, method: string, params?: unknown, timeoutMs?: number, onDispatchRoute?: (route: DelegationDispatchRoute) => void): Promise<unknown>
}

// 旧版经 Agent CLI X 中转或回退时记录的路由，底层都是 SSH。
const LEGACY_SSH_ROUTES = new Set(['agent-cli-x', 'agent-cli-x-bundled', 'ssh-fallback', 'missing', 'no-peer', 'peers-unavailable'])

export function parseEntry(value: unknown): StoredTask | undefined {
  if (!isRecord(value) || !isRecord(value.task)) return
  const { originTargetId, originThreadId, originTerminalId, originAgent, workerTargetId, dispatchedAt, dispatchRoute,
    prompt, title, initiator, originCwd, workerBranch, groupId, applied, coordinatorApproved, dismissed, attentionIgnored } = value.task
  const task = parseDelegationTask(value.task)
  if (!task || !isTargetId(originTargetId) || !isTargetId(workerTargetId) || typeof prompt !== 'string') return
  const sourceCwd = typeof value.sourceCwd === 'string' && isAbsoluteTargetPath(value.sourceCwd) ? value.sourceCwd : undefined
  const operation = isRecord(value.operation) && typeof value.operation.key === 'string' && /^[a-f0-9]{64}$/.test(value.operation.key) &&
    typeof value.operation.digest === 'string' && /^[a-f0-9]{64}$/.test(value.operation.digest)
    ? { key: value.operation.key, digest: value.operation.digest } : undefined
  const route = dispatchRoute === 'local' || dispatchRoute === 'direct' || dispatchRoute === 'ssh' ? dispatchRoute
    : LEGACY_SSH_ROUTES.has(String(dispatchRoute)) ? 'ssh' : undefined
  return { confirmed: value.confirmed === true, sourceCwd,
    ...(operation ? { operation } : {}),
    ...(scheduleAccessModes(task.agent).find((mode) => mode === value.access) ? { access: value.access as ScheduleAccessMode } : {}),
    ...(value.granted === true ? { granted: true as const } : {}),
    ...(isTargetId(value.terminalScope) ? { terminalScope: value.terminalScope } : {}), task: {
    ...task, originTargetId, workerTargetId, prompt: prompt.slice(0, MAX_TASK_PROMPT),
    dispatchedAt: typeof dispatchedAt === 'number' && Number.isFinite(dispatchedAt) ? dispatchedAt : task.createdAt,
    ...(route ? { dispatchRoute: route } : {}),
    ...(typeof title === 'string' && title.trim() ? { title: title.trim().slice(0, 80) } : {}),
    ...(typeof originThreadId === 'string' ? { originThreadId } : {}),
    ...(isDelegationTerminalId(originTerminalId) ? { originTerminalId } : {}),
    ...(isAgentKind(originAgent) ? { originAgent } : {}),
    ...(initiator === 'user' ? { initiator } : {}),
    ...(typeof originCwd === 'string' && isAbsoluteTargetPath(originCwd) ? { originCwd } : {}),
    ...(typeof workerBranch === 'string' && workerBranch ? { workerBranch } : {}),
    ...(isTargetId(groupId) ? { groupId } : {}),
    ...(parseApplied(applied) ? { applied: parseApplied(applied) } : {}),
    ...(typeof coordinatorApproved === 'number' && Number.isSafeInteger(coordinatorApproved) && coordinatorApproved > 0 ? { coordinatorApproved } : {}),
    ...(typeof dismissed === 'number' && Number.isFinite(dismissed) ? { dismissed } : {}),
    ...(attentionIgnored === true ? { attentionIgnored: true as const } : {}),
  } }
}

function parseApplied(value: unknown): DelegatedTask['applied'] {
  if (!isRecord(value) || (value.mode !== 'branch' && value.mode !== 'current' && value.mode !== 'worker') ||
      typeof value.at !== 'number' || !Number.isFinite(value.at)) return
  return {
    mode: value.mode, at: value.at,
    ...(typeof value.branch === 'string' ? { branch: value.branch } : {}),
    ...(typeof value.path === 'string' ? { path: value.path } : {}),
  }
}

function errorCode(error: unknown): string {
  return error instanceof RouterError ? error.code : 'dispatch_failed'
}

function windowsPath(path: string): boolean {
  return /^[a-z]:[\\/]|^[\\/]{2}[^\\/]/i.test(path)
}

function parseRepoInfo(value: unknown): DelegationRepoInfo {
  if (!isRecord(value) || typeof value.root !== 'string' || typeof value.prefix !== 'string' || !Array.isArray(value.remotes) ||
      !Array.isArray(value.remoteHeads) || !Array.isArray(value.has)) {
    throw new RouterError('invalid_response', '目标未返回有效的仓库信息。')
  }
  return {
    root: value.root, prefix: value.prefix,
    head: isGitObjectId(value.head) ? value.head : null,
    branch: typeof value.branch === 'string' ? value.branch : null,
    remotes: value.remotes.flatMap((item) => isRecord(item) && typeof item.name === 'string' && typeof item.url === 'string'
      ? [{ name: item.name, url: item.url }] : []),
    remoteHeads: value.remoteHeads.filter(isGitObjectId),
    has: value.has.filter(isGitObjectId),
  }
}

function parseManagedWorktree(value: unknown): ManagedGitWorktree {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.cwd !== 'string' || typeof value.root !== 'string' ||
      typeof value.branch !== 'string') throw new RouterError('invalid_response', '发起目标未返回有效的独立工作区。')
  return { id: value.id, cwd: value.cwd, root: value.root, branch: value.branch,
    ...(typeof value.projectCwd === 'string' ? { projectCwd: value.projectCwd } : {}) }
}

/**
 * 应用补丁用的独立工作区 id。执行方与发起方是同一目标时，任务自己的工作区已占用以任务 id 命名的目录和分支，
 * 这里改用由任务 id 派生的另一个 id，避免“新分支”其实指向已有补丁的执行工作区。
 */
export function applyWorktreeId(task: Pick<DelegatedTask, 'id'>, originTargetId: string, workerTargetId = originTargetId): string {
  if (originTargetId !== workerTargetId) return task.id
  const hash = createHash('sha1').update('qn-apply:' + task.id).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`
}

/** 派发对话框单次可附的图片数，与渲染端一致。 */
const MAX_DELEGATION_IMAGES = 8

function parseStartParams(value: unknown): DelegationStartParams | undefined {
  if (!isRecord(value) || !isTargetId(value.originTargetId) || typeof value.originCwd !== 'string' ||
      value.originCwd.length > 4096 || !isAbsoluteTargetPath(value.originCwd) ||
      (value.originThreadId !== undefined && (typeof value.originThreadId !== 'string' || !value.originThreadId.trim() ||
        value.originThreadId.length > 4096 || value.originThreadId.includes('\0'))) ||
      (value.originTerminalId !== undefined && !isDelegationTerminalId(value.originTerminalId)) ||
      typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > MAX_TASK_PROMPT || value.prompt.includes('\0') ||
      (value.mode !== 'worker' && value.mode !== 'worktree' && value.mode !== 'shared') ||
      !Array.isArray(value.workers) || value.workers.length < 1 || value.workers.length > 4) return
  if (value.base !== undefined && (value.mode === 'worker' || typeof value.base !== 'string' || !value.base || value.base.length > 250 ||
      value.base.startsWith('-') || value.base.includes('\0'))) return
  const workers: DelegationStartParams['workers'] = []
  for (const item of value.workers) {
    if (!isRecord(item) || !isTargetId(item.targetId) || !isAgentKind(item.agent)) return
    if (item.cwd !== undefined && (typeof item.cwd !== 'string' || item.cwd.length > 4096 || !isAbsoluteTargetPath(item.cwd))) return
    const access = delegationAccessModes(item.agent).find((mode) => mode === item.access)
    if (item.access !== undefined && !access) return
    if (item.label !== undefined && (typeof item.label !== 'string' || item.label.length > 200 || /[\u0000-\u001f]/.test(item.label))) return
    const label = typeof item.label === 'string' ? item.label.trim() : ''
    for (const option of [item.model, item.effort, item.serviceTier]) {
      if (option !== undefined && (typeof option !== 'string' || !option.trim() || option.length > DELEGATION_MODEL_LIMIT ||
        /[\u0000-\u001f\u007f]/.test(option))) return
    }
    const model = typeof item.model === 'string' ? item.model.trim() : ''
    // 推理强度依附于所选模型，未选模型时不单独传。
    const effort = model && typeof item.effort === 'string' ? item.effort.trim() : ''
    // 服务档位（快速模式）只有 Codex 支持，其他 Agent 丢弃。
    const serviceTier = item.agent === 'codex' && typeof item.serviceTier === 'string' ? item.serviceTier.trim() : ''
    if (item.images !== undefined && (!Array.isArray(item.images) || item.images.length > MAX_DELEGATION_IMAGES ||
      item.images.some((path) => typeof path !== 'string' || path.length > 4096 || !isAbsoluteTargetPath(path) || /[\u0000-\u001f\u007f]/.test(path)))) return
    const images = (item.images ?? []) as string[]
    workers.push({ targetId: item.targetId, agent: item.agent, ...(item.cwd ? { cwd: item.cwd } : {}), ...(access ? { access } : {}),
      ...(label ? { label } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(serviceTier ? { serviceTier } : {}),
      ...(images.length ? { images } : {}) })
  }
  return {
    originTargetId: value.originTargetId, originCwd: value.originCwd, prompt: value.prompt, mode: value.mode, workers,
    ...(value.originThreadId ? { originThreadId: value.originThreadId } : {}),
    ...(isDelegationTerminalId(value.originTerminalId) ? { originTerminalId: value.originTerminalId } : {}),
    ...(value.base && value.mode === 'worktree' ? { base: value.base } : {}),
    ...(value.fullAccessAcknowledged === true ? { fullAccessAcknowledged: true } : {}),
  }
}

function parseGrantParams(value: unknown): DelegationGrantParams | undefined {
  if (!isRecord(value) || !isTargetId(value.originTargetId) || !Array.isArray(value.workers) ||
      value.workers.length < 1 || value.workers.length > 4) return
  // 档位只给发起这次安排的会话：普通对话或 Agent 终端，二选一。
  const thread = value.originThreadId
  const terminal = value.originTerminalId
  const threadId = typeof thread === 'string' && thread.trim() && thread.length <= 4096 && !thread.includes('\0') ? thread : undefined
  const terminalId = isDelegationTerminalId(terminal) ? terminal : undefined
  if ((thread !== undefined && !threadId) || (terminal !== undefined && !terminalId) || !threadId === !terminalId) return
  const workers: DelegationGrantParams['workers'] = []
  for (const item of value.workers) {
    if (!isRecord(item) || !isTargetId(item.targetId) || !isAgentKind(item.agent)) return
    const access = delegationAccessModes(item.agent).find((mode) => mode === item.access)
    if (!access) return
    workers.push({ targetId: item.targetId, agent: item.agent, access })
  }
  return {
    originTargetId: value.originTargetId, ...(terminalId ? { originTerminalId: terminalId } : { originThreadId: threadId! }), workers,
    ...(value.fullAccessAcknowledged === true ? { fullAccessAcknowledged: true } : {}),
  }
}

function validRef(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.length <= 250 && !value.startsWith('-') && !value.includes('\0')
}

function parseBaseParams(value: unknown): DelegationBaseParams | undefined {
  if (!isRecord(value) || !isTargetId(value.originTargetId) || typeof value.originCwd !== 'string' || value.originCwd.length > 4096 ||
      !isAbsoluteTargetPath(value.originCwd) || !Array.isArray(value.workers) || value.workers.length < 1 || value.workers.length > 4 ||
      (value.base !== undefined && !validRef(value.base))) return
  const workers: DelegationBaseParams['workers'] = []
  for (const item of value.workers) {
    if (!isRecord(item) || !isTargetId(item.targetId) || !isAgentKind(item.agent) || typeof item.cwd !== 'string' ||
        item.cwd.length > 4096 || !isAbsoluteTargetPath(item.cwd)) return
    workers.push({ targetId: item.targetId, agent: item.agent, cwd: item.cwd })
  }
  return { originTargetId: value.originTargetId, originCwd: value.originCwd, workers, ...(validRef(value.base) ? { base: value.base } : {}) }
}

/** 档位登记的会话范围：Agent 终端按终端 id，普通对话按会话 id。 */
const grantScope = ({ originThreadId, originTerminalId }: { originThreadId?: string; originTerminalId?: string }) =>
  originTerminalId !== undefined ? `terminal:${originTerminalId}` : originThreadId !== undefined ? `thread:${originThreadId}` : undefined
const grantKey = (origin: string, scope: string, target: string, agent: AgentKind) => `${origin}\0${scope}\0${target}\0${agent}`

function transportError(error: unknown): boolean {
  return !(error instanceof RouterError) || ['closed', 'not_connected', 'timeout', 'server_restart'].includes(error.code)
}

export function withAgentToolContext(msg: Record<string, unknown>, tool: unknown, approvals = false, exec = false): Record<string, unknown> {
  const thread = isRecord(msg.params) ? msg.params.threadId : undefined
  if (typeof thread !== 'string' || !thread.trim() || thread.length > 4096 || thread.includes('\0')) return msg
  const command = bridgeCommand(tool, 'agents', ['--thread', thread])
  if (!command.length) return msg
  return appendBridgeGuide(msg, agentGuide(command, approvals, exec))
}

export function terminalAgentToolGuide(tool: unknown, approvals: boolean, exec = false): string {
  const command = bridgeCommand(tool, 'agents')
  if (!command.length) throw new RouterError('invalid_response', '目标未返回可用的终端派发命令。')
  return agentGuide(command, approvals, exec).join('\n')
}

function agentGuide(command: string[], approvals: boolean, exec = false): string[] {
  return [
    AGENT_TOOL_GUIDE_START,
    'To delegate work in QingCode Next, use this command prefix and append a command below.',
    ...command,
    'Use targets to discover ready workers and trusted project paths when needed. The same target and agent are allowed.',
    'start --wait --target TARGET --agent AGENT --cwd WORKER_PATH --worktree worker --title SHORT_NAME [--model MODEL] [--effort EFFORT] [--service-tier TIER] [--operation-id OPERATION_ID] [--expect-patch] --prompt TASK',
    'read TASK_ID',
    'send TASK_ID --prompt FOLLOW_UP',
    'diff TASK_ID --out PATCH_FILE',
    'receipt OPERATION_ID (generate a unique ID before start; after a lost reply, query the receipt or repeat the same start with that ID)',
    ...(approvals ? ['approve TASK_ID --request REQUEST_ID --decision accept|decline'] : []),
    ...(exec ? ['exec --target TARGET --cwd WORKER_PATH [--timeout SECONDS] [--detach] --command COMMAND', 'output EXEC_ID [--wait]', 'kill EXEC_ID'] : []),
    'Use --worktree worker to finish on the worker, or --worktree new --base SHARED_REF to bring the changes back as a patch. Omit --worktree for read-only work in the shared project directory. Users handle approvals and questions in QingCode.' +
      (approvals ? ' The user allowed you to approve tool requests of delegated tasks; when wait exits with code 4, decide with approve. Questions stay with the user.' : '') +
      (exec ? ' To only build, test or inspect on another machine without a second agent, run a shell command there with exec; it prints the output and exits with the remote exit code.' : '') +
      ' Append skill for full help.',
    AGENT_TOOL_GUIDE_END,
  ]
}

function parseTerminalOrigin(value: unknown): TerminalOrigin | undefined {
  if (!isRecord(value) || !isDelegationTerminalId(value.id) || !isTargetId(value.scope)
    || typeof value.cwd !== 'string' || !isAbsoluteTargetPath(value.cwd)) return
  return { id: value.id, scope: value.scope, cwd: value.cwd }
}

/** 远程命令按发起连接、Agent 终端或会话归属。 */
const execOwner = (origin: Origin) => [origin.target.id, origin.agent, origin.terminal?.scope ?? '', origin.terminal?.id ?? '', origin.thread ?? ''].join('\0')
// Windows 的 cmd 只执行单行；换行和其他控制字符一律拒绝。
const EXEC_COMMAND_INVALID = /[\u0000-\u0008\u000a-\u001f\u007f]/
const EXEC_JOB_TTL_MS = 24 * 60 * 60 * 1000

function ownsTask(entry: StoredTask, origin: Origin): boolean {
  const { task, terminalScope } = entry
  if (task.originTargetId !== origin.target.id) return false
  if (!origin.terminal) return task.originTerminalId === undefined
  return terminalScope === origin.terminal.scope && task.originTerminalId === origin.terminal.id &&
    task.originAgent === origin.agent && (task.originThreadId === undefined || task.originThreadId === origin.thread)
}

const operationKey = (origin: Origin, id: string) => createHash('sha256')
  .update(JSON.stringify([origin.target.id, origin.agent, origin.thread, origin.terminal?.scope, origin.terminal?.id, id])).digest('hex')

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
  private readonly grants = new Map<string, AccessGrant>()
  private readonly execJobs = new Map<string, { targetId: string; cwd: string; command: string; owner: string; at: number }>()
  private readonly dispatching = new Map<string, Promise<unknown>>()
  private readonly jobs = new Set<Promise<void>>()
  private readonly repoCache = new Map<string, { at: number; info: Promise<DelegationRepoInfo> }>()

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
    this.router.register('delegation.decide', async (params) => {
      await this.decide(params)
    })
    this.router.register('delegation.dismiss', (params) => this.dismiss(params))
    this.router.register('delegation.ignoreAttention', (params) => this.ignoreAttention(params))
    this.router.register('delegation.candidates', (params) => this.candidates(params))
    this.router.register('delegation.start', (params) => this.startFromUser(params))
    this.router.register('delegation.grantAccess', async (params) => this.grantAccess(params))
    this.router.register('delegation.revokeAccess', async (params) => this.revokeAccess(params))
    this.router.register('delegation.prepareBase', (params) => this.prepareBase(params))
    this.router.register('delegation.send', (params) => this.sendFromUser(params))
    this.router.register('delegation.review', (params) => this.review(params))
    this.router.register('delegation.apply', (params) => this.applyPatch(params))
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

  async terminalOwner(target: Target): Promise<string | undefined> {
    if (target.kind === 'direct' || (target.kind === 'ssh' && target.enabled === false)) return
    const state = await this.load()
    if (!this.allowed(state.settings, target.id)) return
    const desktopId = state.terminalDesktopId ?? await this.mutate(async (latest) => {
      if (!this.allowed(latest.settings, target.id)) return
      if (latest.terminalDesktopId) return latest.terminalDesktopId
      latest.terminalDesktopId = randomUUID()
      await this.save(latest)
      return latest.terminalDesktopId
    })
    // 同一个 daemon 可以从多个连接访问，每条桌面记录的终端路由分别绑定。
    if (desktopId) return createHash('sha256').update(desktopId).update('\0').update(target.id).digest('hex')
  }

  /** 说明块是否带 exec 用法：总开关和主控远程执行都开启。 */
  async coordinatorExec(): Promise<boolean> {
    const { settings } = await this.load()
    return settings.enabled && settings.remoteExec === true
  }

  /** 说明块是否带 approve 用法：总开关和主控代批都开启。 */
  async coordinatorApprovals(): Promise<boolean> {
    const { settings } = await this.load()
    return settings.enabled && settings.coordinatorApprovals === true
  }

  /** 等待后台的界面派发流程（传基线、发起运行）结束，主要给测试用。 */
  async idle(): Promise<void> {
    while (this.jobs.size) await Promise.all([...this.jobs])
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
    const terminal = parseTerminalOrigin(payload.terminal)
    const origin = { target, agent, thread: typeof thread === 'string' ? thread : undefined,
      terminal, active: () => connected() && Date.now() < deadline }
    let reply: unknown
    try {
      if (payload.terminal !== undefined && !terminal) throw new RouterError('invalid_params', '终端派发来源无效。')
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
    if (origin.terminal && origin.thread && state.tasks.some(({ task }) =>
      task.workerTargetId === from && task.agent === origin.agent && task.threadId === origin.thread)) {
      throw new RouterError('forbidden', '执行方不能再次派发任务。')
    }
    const { settings } = state
    if (action.operation === 'list') {
      return state.tasks.filter((entry) => ownsTask(entry, origin)).map(({ task }) => this.forCoordinator(task, settings))
    }
    if (action.operation === 'targets') {
      const [projects, prefs] = await Promise.all([readProjects(this.userData), readAppSettings(this.userData)])
      const ready = this.workers(state.settings, targets, false).flatMap((worker) => {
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
    if (action.operation === 'start' || action.operation === 'startTracked') {
      return this.forCoordinator(await this.start(origin, targets, action), settings)
    }
    if (action.operation === 'receipt') {
      const key = operationKey(origin, action.operationId)
      const entry = state.tasks.find(({ operation }) => operation?.key === key)
      if (!entry) {
        await this.checkOperationRetired(key)
        throw new RouterError('not_found', '没有找到这次派发的回执。')
      }
      return this.forCoordinator(await this.dispatchReceipt(entry.task, action.operationId), settings)
    }
    if (action.operation === 'exec' || action.operation === 'output' || action.operation === 'kill') {
      return this.remoteExec(origin, action, settings, targets)
    }
    const task = state.tasks.find((entry) => entry.task.id === action.id && ownsTask(entry, origin))?.task
    if (!task) throw new RouterError('not_found', '派发任务不存在。')
    if (action.operation === 'read') return this.forCoordinator(await this.read(task), settings)
    if (action.operation === 'stop') return this.forCoordinator(await this.stop(task), settings)
    if (action.operation === 'diff') return this.worker.request(task.workerTargetId, DELEGATION.diff, { id: task.id }, PROJECT_BRIDGE_TIMEOUT_MS - 1500)
    if (action.operation === 'approve') return this.forCoordinator(await this.approve(task, action, settings), settings)
    return this.forCoordinator(await this.send(origin, task, action.prompt), settings)
  }

  /**
   * T56 主控远程命令：复用执行机的运行配置接口，命令出现在执行机的运行列表里，用户可查看或停止。
   * 命令 id 只在内存里按主控来源登记，其他主控读不到；桌面重启后失效。
   */
  private async remoteExec(origin: Origin, action: Extract<DelegationBridgeAction, { operation: 'exec' | 'output' | 'kill' }>,
    settings: DelegationSettings, targets: Target[]): Promise<DelegationExecOutput | Record<string, never>> {
    if (settings.remoteExec !== true) throw new RouterError('forbidden', '未开启主控远程执行。')
    if (action.operation === 'exec') {
      const target = targets.find(({ id }) => id === action.target)
      const names = target ? [target] : targets.filter(({ name }) => name === action.target)
      if (!names.length) throw new RouterError('not_found', '没有找到执行目标。')
      if (names.length !== 1) throw new RouterError('ambiguous_target', '有多个目标使用此名称，请使用目标 id。')
      const worker = names[0]!
      if (worker.kind === 'direct') throw new RouterError('forbidden', '派发执行需要本机或 SSH 的 IPC 通道。')
      if (worker.kind === 'ssh' && worker.enabled === false) throw new RouterError('not_connected', '执行目标未启用。')
      // 在主控自己的连接上执行等于绕过主控自身的沙箱。
      if (worker.id === origin.target.id) throw new RouterError('forbidden', '不能在主控自己的连接上运行命令。')
      if (!this.workers(settings, targets, false).some(({ targetId }) => targetId === worker.id)) {
        throw new RouterError('forbidden', '该目标未配置为执行方。')
      }
      if (!this.worker.ready(worker.id)) throw new RouterError('not_connected', '执行目标未连接。')
      if (EXEC_COMMAND_INVALID.test(action.command)) throw new RouterError('invalid_params', '命令须为单行文本。')
      const cwd = await this.trustedDirectory(worker.id, action.cwd)
      const started = await this.worker.request(worker.id, 'run.start', {
        cwd, task: { type: 'command', target: action.command }, label: `exec: ${action.command}`, key: `qn-exec/${origin.target.id}`,
      }, MAX_RPC_TIME)
      if (!isRecord(started) || typeof started.runId !== 'string') throw new RouterError('invalid_response', '执行目标未返回有效的运行 id。')
      for (const [id, job] of this.execJobs) if (Date.now() - job.at > EXEC_JOB_TTL_MS) this.execJobs.delete(id)
      this.execJobs.set(started.runId, { targetId: worker.id, cwd, command: action.command, owner: execOwner(origin), at: Date.now() })
      return this.execOutput(started.runId, 0)
    }
    const job = this.execJobs.get(action.id)
    if (!job || job.owner !== execOwner(origin)) throw new RouterError('not_found', '远程命令不存在或已过期。')
    if (action.operation === 'kill') {
      await this.worker.request(job.targetId, 'run.stop', { runId: action.id }, MAX_RPC_TIME)
      return {}
    }
    return this.execOutput(action.id, action.since ?? 0)
  }

  private async execOutput(id: string, since: number): Promise<DelegationExecOutput> {
    const job = this.execJobs.get(id)!
    const output = await this.worker.request(job.targetId, 'run.output', { runId: id, sinceSeq: since }, MAX_RPC_TIME)
    if (!isRecord(output) || !Array.isArray(output.chunks) || typeof output.lastSeq !== 'number' || typeof output.running !== 'boolean') {
      throw new RouterError('invalid_response', '执行目标未返回有效的命令输出。')
    }
    const chunks = output.chunks.flatMap((chunk): DelegationExecOutput['chunks'] =>
      isRecord(chunk) && typeof chunk.seq === 'number' && (chunk.stream === 'stdout' || chunk.stream === 'stderr') && typeof chunk.data === 'string'
        ? [{ seq: chunk.seq, stream: chunk.stream, data: chunk.data }] : [])
    const result: DelegationExecOutput = { id, target: job.targetId, cwd: job.cwd, command: job.command, running: output.running,
      chunks, lastSeq: output.lastSeq, truncated: output.truncated === true }
    if (!output.running) {
      // run.output 不带退出码，结束后从运行列表补上。
      const list = await this.worker.request(job.targetId, 'run.list', {}, MAX_RPC_TIME)
      const info = isRecord(list) && Array.isArray(list.runs) ? list.runs.find((run) => isRecord(run) && run.runId === id) : undefined
      if (isRecord(info)) {
        result.exitCode = typeof info.exitCode === 'number' ? info.exitCode : null
        result.signal = typeof info.signal === 'string' ? info.signal : null
      }
    }
    return result
  }

  /** 待审批内容只给已获授权的主控：设置开启、Agent 发起且有主控对话。其他情况一律不暴露。 */
  private forCoordinator<T extends DelegatedTask>(task: T, settings: DelegationSettings): T {
    // 旧执行机没有交付报告。仅用它已经上报的改动数确认空补丁，其余显示为未核验。
    if (task.expectPatch && isTerminalDelegationStatus(task.status) && !task.completion?.patch) {
      task = { ...task, completion: { verification: task.completion?.verification ?? 'unreported',
        patch: { status: task.changes === 0 ? 'missing' : 'unavailable' } } }
    }
    if (!task.pendingApproval || this.mayApprove(task, settings)) return task
    const { pendingApproval: _hidden, ...rest } = task
    return rest as T
  }

  private mayApprove(task: DelegatedTask, settings: DelegationSettings): boolean {
    return settings.enabled && settings.coordinatorApprovals === true && task.initiator !== 'user' &&
      (task.originThreadId !== undefined || task.originTerminalId !== undefined)
  }

  /**
   * 主控代批：只放行单次批准或拒绝。以执行方的最新状态为准，用户已先答复时执行方返回 already_resolved。
   * 日志之外的记录只有计数；摘要正文不落盘到任何日志。
   */
  private async approve(task: DelegatedTask, action: Extract<DelegationBridgeAction, { operation: 'approve' }>, settings: DelegationSettings) {
    if (!this.mayApprove(task, settings)) throw new RouterError('forbidden', '未开启主控代批，或该任务不能由主控代批。')
    const latest = await this.read(task)
    if ('stale' in latest) throw new RouterError('not_connected', '执行目标离线，无法代批。')
    const pending = latest.pendingApproval
    if (latest.status !== 'waiting' || !pending || String(pending.requestId) !== action.requestId) {
      throw new RouterError('already_resolved', '该审批已被处理或已失效。')
    }
    const reply = await this.worker.request(task.workerTargetId, DELEGATION.approve,
      { id: task.id, requestId: pending.requestId, decision: action.decision }, MAX_RPC_TIME)
    await this.mutate(async (state) => {
      const entry = state.tasks.find((item) => item.task.id === task.id)
      if (!entry) return
      entry.task = { ...entry.task, coordinatorApproved: (entry.task.coordinatorApproved ?? 0) + 1 }
      await this.writeThenEmit(state, [entry.task])
    })
    return this.accept(task, reply)
  }

  /**
   * 用户在派发卡片上批准或拒绝执行方的待审批项（Claude 终端执行方没有对话页可审批）。
   * 以执行方的最新状态为准：请求 id 不匹配或已被处理时返回 already_resolved；数字请求 id 原样转发。
   */
  private async decide(params: unknown): Promise<DelegatedTask> {
    const input = isRecord(params) ? params : {}
    const { targetId, id, requestId, decision } = input
    if (typeof targetId !== 'string' || typeof id !== 'string' || typeof requestId !== 'string' || (decision !== 'accept' && decision !== 'decline')) {
      throw new RouterError('invalid_params', '审批参数无效。')
    }
    const task = await this.find(id)
    if (task.workerTargetId !== targetId) throw new RouterError('not_found', '派发任务不存在。')
    const latest = await this.read(task)
    if ('stale' in latest && latest.stale) throw new RouterError('not_connected', '执行目标离线，请连接后再审批。')
    const pending = latest.pendingApproval
    if (latest.status !== 'waiting' || !pending || String(pending.requestId) !== requestId) {
      throw new RouterError('already_resolved', '该审批已被处理或已失效。')
    }
    return this.accept(task, await this.worker.request(task.workerTargetId, DELEGATION.approve,
      { id: task.id, requestId: pending.requestId, decision }, MAX_RPC_TIME))
  }

  private async start(origin: Origin, targets: Target[], action: Extract<DelegationBridgeAction, { operation: 'start' | 'startTracked' }>) {
    const id = randomUUID()
    const operationId = action.operationId
    const operation = operationId && { key: operationKey(origin, operationId),
      digest: createHash('sha256').update(JSON.stringify({ ...action, operation: 'start' })).digest('hex') }
    this.inFlight.add(id)
    try {
      // 项目校验与发起远端请求沿用定时任务的项目变更队列。
      const { task, request } = await withProjectMutation(async () => {
        const state = await this.load()
        this.authorize(origin, state.settings)
        if (operation) {
          const previous = state.tasks.find((entry) => entry.operation?.key === operation.key)
          if (previous) {
            if (previous.operation?.digest !== operation.digest) throw new RouterError('operation_conflict', '这个派发操作 ID 已用于不同的任务内容。')
            return { task: previous.task, request: undefined }
          }
          await this.checkOperationRetired(operation.key)
        }
        const exact = targets.find(({ id }) => id === action.target)
        const matches = exact ? [exact] : targets.filter(({ name }) => name === action.target)
        if (!matches.length) throw new RouterError('not_found', '没有找到执行目标。')
        if (matches.length !== 1) throw new RouterError('ambiguous_target', '有多个目标使用此名称，请使用目标 id。')
        const target = matches[0]!
        if (target.kind === 'direct') throw new RouterError('forbidden', '派发执行需要本机或 SSH 的 IPC 通道。')
        if (target.kind === 'ssh' && target.enabled === false) throw new RouterError('not_connected', '执行目标未启用。')
        const workerTargetId = target.id
        this.workerAllowed(state.settings, workerTargetId, action.agent)
        const cwd = await this.trustedDirectory(workerTargetId, action.cwd, action.worktree !== undefined)
        const workerBase = action.worktree?.delivery === 'worker' ? await this.workerBase(workerTargetId, cwd) : undefined
        const runtime = await this.runtime(workerTargetId, action.agent)
        return this.mutate(async (state) => {
          this.authorize(origin, state.settings)
          const worker = this.workerAllowed(state.settings, workerTargetId, action.agent)
          // 先过并发检查再取用档位，免得 busy 时白白用掉一次确认。
          this.checkCapacity(state, id)
          const scope = grantScope({ originThreadId: origin.thread, originTerminalId: origin.terminal?.id })
          const granted = scope ? this.takeGrant(origin.target.id, scope, workerTargetId, action.agent) : undefined
          // 优先用用户在派发对话框里确认的档位；否则按设置，没有设置时执行方以「替我批准」自主做完。
          const access = granted ?? worker.access?.[action.agent] ??
            (state.settings.useConnectedTargets ? dispatchAccess(action.agent) : defaultDelegationAccess(action.agent))
          const now = Date.now()
          const task: DelegatedTask = {
            id, agent: action.agent, cwd, prompt: action.prompt, ...(action.title ? { title: action.title } : {}), status: 'starting', turns: 0,
            originTargetId: origin.target.id, originAgent: origin.agent, originThreadId: origin.thread, workerTargetId,
            ...(origin.terminal ? { originTerminalId: origin.terminal.id, originCwd: origin.terminal.cwd } : {}),
            ...(workerBase ? { workerBranch: workerBase.branch } : {}),
            ...(action.expectPatch ? { expectPatch: action.expectPatch } : {}),
            dispatchedAt: now, createdAt: now, updatedAt: now,
          }
          state.tasks.unshift({ task, confirmed: false, access, ...(granted ? { granted: true as const } : {}), ...(action.worktree ? { sourceCwd: cwd } : {}),
            ...(origin.terminal ? { terminalScope: origin.terminal.scope } : {}), ...(operation ? { operation } : {}) })
          await this.save(state)
          const params: DelegationRunParams = { id, agent: task.agent, cwd,
            prompt: workerBrief({ prompt: action.prompt, agent: task.agent, worker: target.name, worktree: action.worktree !== undefined }),
            title: workerThreadTitle(action.title ?? action.prompt), runtime, access, model: action.model ?? null, effort: action.effort ?? null,
            ...(action.serviceTier && action.agent === 'codex' ? { serviceTier: action.serviceTier } : {}),
            ...(action.expectPatch ? { expectPatch: action.expectPatch } : {}),
            ...(action.worktree ? { worktree: workerBase ? { base: workerBase.head } : action.worktree } : {}) }
          // 先保存路由记录，再发起请求，避免接收先于 RPC 回执到达的状态时找不到任务。
          const request = this.dispatch(task, DELEGATION.run, params, MAX_RPC_TIME, origin, state.settings)
          this.router.emit('delegation.changed', { task })
          return { task, request }
        })
      })
      if (!request) return operationId ? this.dispatchReceipt(task, operationId) : task
      const reply = await request
      if ('error' in reply) {
        if (operationId) {
          if (!transportError(reply.error)) await this.failPending(task, errorCode(reply.error))
          return this.dispatchReceipt(task, operationId, false)
        }
        if (!transportError(reply.error) || (reply.error instanceof RouterError && reply.error.code === 'not_connected')) {
          await this.failPending(task, 'dispatch_failed')
          throw reply.error
        }
        throw new RouterError('dispatch_unconfirmed', `无法确认任务 ${id} 是否已送达，请用 list 或 read 查询。`)
      }
      const accepted = await this.accept(task, reply.value)
      return operationId ? { ...accepted, receipt: { operationId, delivery: 'confirmed' } } : accepted
    } finally {
      this.inFlight.delete(id)
      this.dispatching.delete(id)
    }
  }

  private async dispatchReceipt(task: DelegatedTask, operationId: string, refresh = true) {
    const active = refresh && this.dispatching.has(task.id)
    const latest = refresh && !active ? await this.read(task) : task
    const entry = await this.findEntry(task.id)
    const delivery = entry.confirmed ? 'confirmed' : active ? 'pending'
      : entry.task.status === 'failed' && entry.task.error !== 'worker_task_missing' ? 'rejected' : 'unconfirmed'
    return { ...entry.task, ...('stale' in latest && latest.stale ? { stale: true } : {}), receipt: { operationId, delivery } }
  }

  private async send(origin: Origin | undefined, task: DelegatedTask, prompt: string): Promise<DelegatedTask> {
    if (this.inFlight.has(task.id)) throw new RouterError('busy', '派发任务正忙。')
    this.inFlight.add(task.id)
    try {
      const { request } = await withProjectMutation(async () => {
        const { task: latest, sourceCwd, access, granted } = await this.findEntry(task.id)
        if (!isTerminalDelegationStatus(latest.status)) throw new RouterError('busy', '派发任务正忙。')
        if (latest.applied?.mode === 'worker') throw new RouterError('already_applied', '改动已应用到执行机，请在执行机项目中继续。')
        const manual = latest.initiator === 'user'
        this.workerAllowed((await this.load()).settings, latest.workerTargetId, latest.agent, manual)
        const cwd = sourceCwd ?? latest.cwd
        if (await this.trustedDirectory(latest.workerTargetId, cwd) !== cwd) {
          throw new RouterError('forbidden', '执行会话的工作目录已改变。')
        }
        const runtime = await this.runtime(latest.workerTargetId, latest.agent)
        const state = await this.load()
        const worker = this.workerAllowed(state.settings, latest.workerTargetId, latest.agent, manual)
        this.checkCapacity(state, latest.id)
        return { request: this.dispatch(latest, DELEGATION.send, {
          id: latest.id, prompt, runtime, access: manual || granted ? access ?? worker.access?.[latest.agent]
            : worker.access?.[latest.agent] ?? (state.settings.useConnectedTargets ? access : undefined) ?? defaultDelegationAccess(latest.agent),
          model: null, effort: null,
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

  /** origin 缺省表示用户在界面发起，不受 coordinators 约束。 */
  private dispatch(task: DelegatedTask, method: string, params: unknown, timeout: number, origin: Origin | undefined, settings: DelegationSettings) {
    const request = Promise.resolve().then(async () => {
      if (origin) this.authorize(origin, settings)
      if (method !== DELEGATION.run) return this.worker.request(task.workerTargetId, method, params, timeout)
      let recording: Promise<void> | undefined
      try {
        return await this.worker.request(task.workerTargetId, method, params, timeout, (route) => {
          // 连接选定后尽早保存，执行方之后的状态变化沿用这条记录。
          recording = this.recordDispatchRoute(task.id, route).catch(() => undefined)
        })
      } finally {
        await recording
      }
    }).then((value) => ({ value }), (error: unknown) => ({ error }))
    this.dispatching.set(task.id, request)
    return request
  }

  private recordDispatchRoute(id: string, route: DelegationDispatchRoute): Promise<void> {
    return this.mutate(async (state) => {
      const entry = state.tasks.find(({ task }) => task.id === id)
      if (!entry || entry.task.dispatchRoute) return
      entry.task = { ...entry.task, dispatchRoute: route }
      await this.writeThenEmit(state, [entry.task])
    })
  }

  private async trustedDirectory(targetId: string, path: string, worktree = false): Promise<string> {
    return (await this.projectDirectory(targetId, path, true, worktree)).path
  }

  /** 目录必须在该目标的项目内（trusted 时只算受信任项目）；同时检查传入路径和目标机解析后的路径。 */
  private async projectDirectory(targetId: string, path: string, trusted: boolean, git = false) {
    const message = trusted ? '执行目录必须属于该目标上的受信任项目。' : '目录必须属于该目标上已登记的项目。'
    const projects = (await readProjects(this.userData)).filter((p) => p.targetId === targetId && (!trusted || p.trusted))
    if (!projects.length) throw new RouterError('forbidden', message)
    const directory = await this.worker.request(targetId, PROJECT_BRIDGE.directory, { path, native: true, ...(git ? { git: true } : {}) }, MAX_RPC_TIME)
    if (!isRecord(directory) || typeof directory.path !== 'string' || typeof directory.windows !== 'boolean') {
      throw new RouterError('invalid_response', '执行目标未返回有效的工作目录。')
    }
    const actual = directory.path
    const pathApi = directory.windows ? win32 : posix
    // 同时检查传入路径和目标机解析后的路径，避免目录链接把信任扩到项目外。
    const project = projects.find((item) => pathWithin(item.path, path, pathApi) && pathWithin(item.path, actual, pathApi))
    if (!project) throw new RouterError('forbidden', message)
    if (git && typeof directory.git !== 'boolean') throw new RouterError('method', '请升级执行目标的服务后再派发独立工作区任务。')
    if (git && !directory.git) throw new RouterError('not_git_repo', '派发工作目录不在 Git 仓库内。')
    return { path: actual, windows: directory.windows, project }
  }

  private workers(settings: DelegationSettings, targets: Target[], manual: boolean): DelegationWorker[] {
    if (!manual && !settings.useConnectedTargets) return settings.workers
    const configured = new Set(settings.workers.map((worker) => worker.targetId))
    return [...settings.workers, ...targets.filter((target) => target.kind !== 'direct' && !configured.has(target.id))
      .map(({ id }) => ({ targetId: id, agents: [...DISPATCH_AGENTS] }))]
  }

  private workerAllowed(settings: DelegationSettings, targetId: string, agent: AgentKind, manual = false): DelegationWorker {
    const worker = settings.workers.find((item) => item.targetId === targetId) ??
      (manual || settings.useConnectedTargets ? { targetId, agents: [...DISPATCH_AGENTS] } : undefined)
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
    return settings.enabled && (settings.coordinators.includes(id) ||
      (settings.useConnectedTargets === true && settings.coordinators.length === 0))
  }

  private authorize(origin: Origin, settings: DelegationSettings): void {
    if (!origin.active() || !this.allowed(settings, origin.target.id)) {
      throw new RouterError('forbidden', '电脑未授权该主控目标派发，或当前路由已失效。')
    }
  }

  // ---- T55 §12：用户在界面发起的派发、审阅和应用 ----

  /** 同一 (目标, 目录, 查询提交) 在 30 秒内复用，失败不缓存。fresh 用于必须看到最新状态的流程。 */
  private repoInfo(targetId: string, path: string, has: string[] = [], fresh = false): Promise<DelegationRepoInfo> {
    const key = [targetId, path, ...has].join('\0')
    const cached = this.repoCache.get(key)
    if (!fresh && cached && Date.now() - cached.at < REPO_CACHE_MS) return cached.info
    const info = this.worker.request(targetId, DELEGATION.repo, { path, ...(has.length ? { has } : {}) }, 15_000).then(parseRepoInfo)
    this.repoCache.set(key, { at: Date.now(), info })
    info.catch(() => { if (this.repoCache.get(key)?.info === info) this.repoCache.delete(key) })
    return info
  }

  private async candidates(params: { targetId: string; cwd: string } | undefined): Promise<DelegationCandidate[]> {
    if (!params || !isTargetId(params.targetId) || typeof params.cwd !== 'string' || !isAbsoluteTargetPath(params.cwd)) {
      throw new RouterError('invalid_params', '需要发起目标和项目目录。')
    }
    const { settings } = await this.load()
    const [targets, projects, prefs] = await Promise.all([readTargets(this.userData), readProjects(this.userData), readAppSettings(this.userData)])
    const origin = targets.find(({ id }) => id === params.targetId)
    if (!origin || origin.kind === 'direct') throw new RouterError('forbidden', '该目标不能发起派发。')
    const originDir = await this.projectDirectory(origin.id, params.cwd, false)
    // 源目录不在 Git 仓库里时不报错：这样仍能列出执行方，界面按 not_git 提示只能用镜像目录。
    const source = await this.repoInfo(origin.id, originDir.path).catch((error: unknown) => {
      if (error instanceof RouterError && error.code === 'not_repo') return undefined
      throw error
    })
    const context = { origin, originDir, source, targets, projects, prefs }
    const list = await Promise.all(this.workers(settings, targets, true).map((worker) => this.candidate(worker, context)))
    return list.filter((item) => item !== undefined)
  }

  private async candidate(worker: DelegationWorker, ctx: {
    origin: Target; originDir: Awaited<ReturnType<DesktopDelegation['projectDirectory']>>; source?: DelegationRepoInfo
    targets: Target[]; projects: Project[]; prefs: Awaited<ReturnType<typeof readAppSettings>>
  }): Promise<DelegationCandidate | undefined> {
    const target = ctx.targets.find(({ id }) => id === worker.targetId)
    if (!target || target.kind === 'direct') return
    const trusted = ctx.projects.filter((project) => project.targetId === target.id && project.trusted)
    if (!trusted.length) return
    const agents = worker.agents.filter((agent) => ctx.prefs.agents[target.id]?.[agent]?.enabled !== false)
      .map((agent) => ({ agent, access: worker.access?.[agent] ?? dispatchAccess(agent) }))
    const self = target.id === ctx.origin.id
    const ready = this.worker.ready(target.id) && !(target.kind === 'ssh' && target.enabled === false)
    const entry = { targetId: target.id, name: target.name, ready, self, agents }
    if (!ready) return { ...entry, problem: 'offline' }
    if (!agents.length) return { ...entry, problem: 'no_agents' }
    const projects = trusted.map(({ name, path }) => ({ name, path }))
    const { source, originDir } = ctx
    try {
      if (self && originDir.project.trusted) {
        return {
          ...entry,
          projects,
          mirror: { path: originDir.path, projectName: originDir.project.name, match: 'same', git: source !== undefined },
          ...(source?.head ? { base: { sha: source.head, branch: source.branch, present: true } } : { problem: 'not_git' as const }),
        }
      }
      const found = await Promise.all(trusted.map(async (project) => {
        try {
          const info = await this.repoInfo(target.id, project.path, source?.head ? [source.head] : [])
          return { info, project: { name: project.name, path: project.path, root: info.root, windows: windowsPath(project.path), remotes: info.remotes } }
        } catch {
          return // 单个项目不是仓库或查询失败，不影响其他项目。
        }
      }))
      const candidates = found.filter((item) => item !== undefined)
      const workerProjects = projects.map((item) => ({ ...item, git: candidates.some(({ project }) => project.path === item.path) }))
      if (self) return { ...entry, projects: workerProjects, problem: 'no_mirror' }
      if (!source) return { ...entry, projects: workerProjects, problem: 'not_git' }
      const mirror = pickMirror(source, candidates.map(({ project }) => project),
        (project, path) => pathWithin(project.path, path, project.windows ? win32 : posix))
      if (!mirror) return { ...entry, projects: workerProjects, problem: 'no_mirror' }
      const info = candidates.find(({ project }) => project === mirror.project)!.info
      return {
        ...entry,
        projects: workerProjects,
        mirror: { path: mirror.path, projectName: mirror.projectName, match: 'remote', git: true },
        ...(source.head ? { base: { sha: source.head, branch: source.branch, present: info.has.includes(source.head) } } : {}),
      }
    } catch {
      // 远端查询失败时只降级这个执行方，不让整个调用失败。
      return { ...entry, problem: 'offline' }
    }
  }

  /**
   * 用户在「交给当前对话安排」里为每个执行方选好并确认的档位。主控随后派到同一执行方时按次取用，
   * 主控自己仍不能指定或提升档位（R7、R8）；过期或用完后回到设置里的档位。
   */
  private grantAccess(params: unknown): void {
    const input = parseGrantParams(params)
    if (!input) throw new RouterError('invalid_params', '访问档位参数无效。')
    if (input.workers.some(({ access }) => access === 'fullAccess') && !input.fullAccessAcknowledged) {
      throw new RouterError('forbidden', '派发前请确认完全访问。')
    }
    const now = Date.now()
    for (const [key, grant] of this.grants) if (grant.expires <= now) this.grants.delete(key)
    const next = new Map<string, AccessGrant>()
    const scope = grantScope(input)!
    for (const { targetId, agent, access } of input.workers) {
      const key = grantKey(input.originTargetId, scope, targetId, agent)
      next.set(key, { access, expires: now + GRANT_MS, remaining: (next.get(key)?.remaining ?? 0) + 1 })
    }
    for (const [key, grant] of next) this.grants.set(key, grant)
  }

  /** 安排没有送达主控时撤回，避免这份确认在 30 分钟内被同一会话的其他派发取用。 */
  private revokeAccess(params: unknown): void {
    const input = parseGrantParams(params)
    if (!input) throw new RouterError('invalid_params', '访问档位参数无效。')
    const scope = grantScope(input)!
    for (const { targetId, agent } of input.workers) this.grants.delete(grantKey(input.originTargetId, scope, targetId, agent))
  }

  private takeGrant(origin: string, scope: string, target: string, agent: AgentKind): ScheduleAccessMode | undefined {
    const key = grantKey(origin, scope, target, agent)
    const grant = this.grants.get(key)
    if (!grant) return
    if (grant.expires <= Date.now() || --grant.remaining <= 0) this.grants.delete(key)
    return grant.expires <= Date.now() ? undefined : grant.access
  }

  private async startFromUser(params: unknown): Promise<DelegatedTask[]> {
    const input = parseStartParams(params)
    if (!input) throw new RouterError('invalid_params', '派发参数无效。')
    if (input.workers.some(({ access }) => access === 'fullAccess') && !input.fullAccessAcknowledged) {
      throw new RouterError('forbidden', '派发前请确认完全访问。')
    }
    const targets = await readTargets(this.userData)
    const origin = targets.find(({ id }) => id === input.originTargetId)
    if (!origin || origin.kind === 'direct') throw new RouterError('forbidden', '该目标不能发起派发。')
    const worktree = input.mode !== 'shared'
    const originDir = await this.projectDirectory(origin.id, input.originCwd, false, input.mode === 'worktree')
    let baseRef: string | undefined
    if (input.mode === 'worktree') {
      baseRef = input.base ?? (await this.repoInfo(origin.id, originDir.path, [], true)).head ?? undefined
      if (!baseRef) throw new RouterError('not_git_repo', '源仓库还没有提交，无法建立独立工作区。')
    }
    const mirrors = new Map<string, string>()
    if (input.workers.some(({ cwd }) => !cwd)) {
      for (const item of await this.candidates({ targetId: origin.id, cwd: originDir.path })) {
        if (item.mirror) mirrors.set(item.targetId, item.mirror.path)
      }
    }
    const groupId = input.workers.length > 1 ? randomUUID() : undefined
    // 校验和落记录沿用项目变更队列：多个执行方依次占用并发额度，失败的那个单独记 failed。
    const prepared = await withProjectMutation(async () => {
      const list: Awaited<ReturnType<DesktopDelegation['prepareUserTask']>>[] = []
      for (const item of input.workers) {
        const target = targets.find(({ id }) => id === item.targetId)
        list.push(await this.prepareUserTask(input, origin.id, originDir.path, item, target, mirrors.get(item.targetId), groupId, worktree))
      }
      return list
    })
    // 执行方按分工里的称呼认领自己的部分；缺省称呼为连接名。
    const labels = input.workers.map((item) => item.label ?? targets.find(({ id }) => id === item.targetId)?.name ?? item.targetId)
    for (const [index, entry] of prepared.entries()) {
      if (!entry.run) continue
      const prompt = workerBrief({ prompt: input.prompt, agent: entry.task.agent, worker: labels[index]!, peers: labels, worktree, images: input.workers[index]!.images })
      const job = this.runUserTask(entry.task, entry.run, prompt, originDir.path, baseRef, workerThreadTitle(input.prompt))
        .finally(() => this.jobs.delete(job))
      this.jobs.add(job)
    }
    return prepared.map(({ task }) => task)
  }

  private async prepareUserTask(
    input: DelegationStartParams, originTargetId: string, originCwd: string, item: DelegationStartParams['workers'][number],
    target: Target | undefined, mirror: string | undefined, groupId: string | undefined, worktree: boolean,
  ) {
    const id = randomUUID()
    const now = Date.now()
    const base: DelegatedTask = {
      id, agent: item.agent, cwd: item.cwd ?? mirror ?? originCwd, prompt: input.prompt, status: 'starting', turns: 0,
      originTargetId, workerTargetId: item.targetId, initiator: 'user', originCwd,
      ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
      ...(input.originTerminalId ? { originTerminalId: input.originTerminalId } : {}),
      ...(groupId ? { groupId } : {}), dispatchedAt: now, createdAt: now, updatedAt: now,
    }
    try {
      if (!target || target.kind === 'direct') throw new RouterError('forbidden', '派发执行需要本机或 SSH 的 IPC 通道。')
      if (target.kind === 'ssh' && target.enabled === false) throw new RouterError('not_connected', '执行目标未启用。')
      const worker = this.workerAllowed((await this.load()).settings, item.targetId, item.agent, true)
      const access = item.access ?? worker.access?.[item.agent]
      const wanted = item.cwd ?? mirror
      if (!wanted) throw new RouterError('no_mirror', '执行目标上没有与源项目对应的受信任镜像项目。')
      const cwd = await this.trustedDirectory(item.targetId, wanted, worktree)
      const workerBase = input.mode === 'worker' ? await this.workerBase(item.targetId, cwd) : undefined
      const runtime = await this.runtime(item.targetId, item.agent)
      return await this.mutate(async (state) => {
        this.checkCapacity(state, id)
        const task = { ...base, cwd, ...(workerBase ? { workerBranch: workerBase.branch } : {}) }
        state.tasks.unshift({ task, confirmed: false, access, ...(worktree ? { sourceCwd: cwd } : {}) })
        this.inFlight.add(id)
        await this.save(state)
        this.router.emit('delegation.changed', { task })
        return { task, run: { cwd, runtime, access, worktree, workerBase: workerBase?.head,
          model: item.model ?? null, effort: item.effort ?? null, serviceTier: item.serviceTier ?? null } }
      })
    } catch (error) {
      return this.mutate(async (state) => {
        const task: DelegatedTask = { ...base, status: 'failed', error: errorCode(error) }
        state.tasks.unshift({ task, confirmed: false })
        await this.writeThenEmit(state, [task])
        return { task, run: undefined }
      })
    }
  }

  private async runUserTask(
    task: DelegatedTask, run: {
      cwd: string; runtime: DelegationRunParams['runtime']; access: DelegationRunParams['access']; worktree: boolean
      workerBase?: string
      model: string | null; effort: string | null; serviceTier: string | null
    },
    prompt: string, originCwd: string, baseRef: string | undefined, title: string,
  ): Promise<void> {
    try {
      const base = run.workerBase ?? (run.worktree ? await this.ensureBase(task, run.cwd, originCwd, baseRef!) : undefined)
      const params: DelegationRunParams = {
        id: task.id, agent: task.agent, cwd: run.cwd, prompt, title, runtime: run.runtime, access: run.access, model: run.model, effort: run.effort, ...(run.serviceTier ? { serviceTier: run.serviceTier } : {}),
        ...(run.worktree ? { worktree: { base } } : {}),
      }
      const reply = await this.dispatch(task, DELEGATION.run, params, MAX_RPC_TIME, undefined, (await this.load()).settings)
      if ('error' in reply) {
        // 无法确认是否送达时保留记录，由重连后的同步收尾。
        if (!transportError(reply.error) || (reply.error instanceof RouterError && reply.error.code === 'not_connected')) {
          await this.failPending(task, errorCode(reply.error))
        }
        return
      }
      await this.accept(task, reply.value)
    } catch (error) {
      await this.failPending(task, errorCode(error)).catch(() => undefined)
    } finally {
      this.inFlight.delete(task.id)
      this.dispatching.delete(task.id)
    }
  }

  /**
   * 保证执行方仓库有基线提交。同一目标共用仓库；跨目标缺提交时由桌面中转 bundle：
   * 排除执行方已有的源方远端跟踪提交以缩小体积，前置提交缺失时退回完整 bundle 重试一次。
   */
  private async ensureBase(task: DelegatedTask, cwd: string, originCwd: string, ref: string): Promise<string> {
    if (task.workerTargetId === task.originTargetId) return ref
    await this.syncBase(task.originTargetId, originCwd, task.workerTargetId, cwd, ref, () => this.setStage(task, 'base'))
    return ref
  }

  private async workerBase(targetId: string, cwd: string): Promise<{ head: string; branch: string }> {
    const { head, branch } = await this.repoInfo(targetId, cwd, [], true)
    if (!head || !branch) throw new RouterError('worker_branch', '请在执行机项目中检出一个有提交的分支。')
    return { head, branch }
  }

  /**
   * 「交给当前对话安排」用独立工作区时，主控经 CLI 派发不会中转 bundle。由用户在对话框发送前先把基线传到各执行方，
   * 再把确定的提交号写进安排消息，主控按它建工作区。
   */
  private async prepareBase(params: unknown): Promise<{ base: string }> {
    const input = parseBaseParams(params)
    if (!input) throw new RouterError('invalid_params', '基线同步参数无效。')
    const targets = await readTargets(this.userData)
    const origin = targets.find(({ id }) => id === input.originTargetId)
    if (!origin || origin.kind === 'direct') throw new RouterError('forbidden', '该目标不能发起派发。')
    const originDir = await this.projectDirectory(origin.id, input.originCwd, false, true)
    const base = input.base ?? (await this.repoInfo(origin.id, originDir.path, [], true)).head ?? undefined
    if (!base) throw new RouterError('not_git_repo', '源仓库还没有提交，无法建立独立工作区。')
    const { settings } = await this.load()
    for (const item of input.workers) {
      if (item.targetId === origin.id) continue
      const target = targets.find(({ id }) => id === item.targetId)
      if (!target || target.kind === 'direct') throw new RouterError('forbidden', '派发执行需要本机或 SSH 的 IPC 通道。')
      if (target.kind === 'ssh' && target.enabled === false) throw new RouterError('not_connected', '执行目标未启用。')
      this.workerAllowed(settings, item.targetId, item.agent, true)
      const cwd = await this.trustedDirectory(item.targetId, item.cwd, true)
      await this.syncBase(origin.id, originDir.path, item.targetId, cwd, base)
    }
    return { base }
  }

  private async syncBase(origin: string, originCwd: string, worker: string, cwd: string, ref: string, onTransfer?: () => Promise<void>): Promise<void> {
    // 不是提交号时视为双方共有的远端引用，由执行方自行解析。
    if (!isGitObjectId(ref)) return
    if ((await this.repoInfo(worker, cwd, [ref], true)).has.includes(ref)) return
    await onTransfer?.()
    const source = await this.repoInfo(origin, originCwd, [], true)
    const known = source.remoteHeads.length ? (await this.repoInfo(worker, cwd, source.remoteHeads, true)).has : []
    const transfer = async (exclude: string[]) => {
      const bundle = await this.worker.request(origin, DELEGATION.bundle, { path: originCwd, sha: ref, exclude }, 120_000)
      if (!isRecord(bundle) || typeof bundle.data !== 'string') throw new RouterError('invalid_response', '发起方未返回有效的 bundle。')
      await this.worker.request(worker, DELEGATION.importBundle, { path: cwd, sha: ref, data: bundle.data }, 120_000)
    }
    try {
      await transfer(known)
    } catch (error) {
      if (!known.length || !(error instanceof RouterError) || error.code !== 'prereq_missing') throw error
      await transfer([])
    }
    this.repoCache.clear()
  }

  private setStage(task: DelegatedTask, stage: NonNullable<DelegatedTask['stage']>): Promise<void> {
    return this.mutate(async (state) => {
      const entry = state.tasks.find((item) => item.task.id === task.id)
      if (!entry || entry.confirmed) return
      entry.task = { ...entry.task, stage }
      await this.writeThenEmit(state, [entry.task])
    })
  }

  private async sendFromUser(params: { id: string; prompt: string } | undefined): Promise<DelegatedTask> {
    const prompt = params?.prompt
    if (typeof params?.id !== 'string' || typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_TASK_PROMPT || prompt.includes('\0')) {
      throw new RouterError('invalid_params', '追问需要任务 id 和 1 到 32000 字符的提示词。')
    }
    return this.send(undefined, await this.find(params.id), prompt)
  }

  /** 取执行方工作区相对基线的完整补丁；只用于已结束且还保留独立工作区的任务。 */
  private async patchOf(task: DelegatedTask) {
    if (!isTerminalDelegationStatus(task.status)) throw new RouterError('busy', '任务还在运行，结束后才能审阅。')
    if (!task.worktree?.path) throw new RouterError('no_worktree', '任务没有可审阅的独立工作区。')
    if (!this.worker.ready(task.workerTargetId)) throw new RouterError('not_connected', '执行目标未连接。')
    const diff = await this.worker.request(task.workerTargetId, DELEGATION.diff, { id: task.id }, 60_000)
    if (!isRecord(diff) || typeof diff.patch !== 'string' || typeof diff.base !== 'string' || typeof diff.head !== 'string') {
      throw new RouterError('invalid_response', '执行目标未返回有效的补丁。')
    }
    return {
      patch: diff.patch, base: diff.base, head: diff.head,
      ...(diff.encoding === 'base64' ? { encoding: 'base64' as const } : {}), truncated: diff.truncated === true,
    }
  }

  private async review(params: { id: string } | undefined): Promise<DelegationReview> {
    const task = await this.find(params?.id)
    const diff = await this.patchOf(task)
    if (diff.truncated) return { base: diff.base, head: diff.head, files: [], truncated: true }
    return { base: diff.base, head: diff.head, files: splitPatch(diff.patch, diff.encoding),
      ...(task.workerBranch ? { revision: createHash('sha256').update(diff.patch).digest('hex') } : {}) }
  }

  private async applyPatch(params: { id: string; mode: DelegationApplyMode; revision?: string } | undefined): Promise<DelegationApplyResult> {
    if (params?.mode === 'worker') return withProjectMutation(() => this.applyAtWorker(params.id, params.revision))
    if (!params || (params.mode !== 'branch' && params.mode !== 'current')) throw new RouterError('invalid_params', '应用方式必须是 branch 或 current。')
    const task = await this.find(params.id)
    if (task.workerBranch) throw new RouterError('forbidden', '请把改动应用到执行机项目。')
    if (!task.originCwd) throw new RouterError('forbidden', '该任务没有发起方项目目录，不能应用补丁。')
    const origin = task.originTargetId
    if (!this.worker.ready(origin)) throw new RouterError('not_connected', '发起目标未连接。')
    const diff = await this.patchOf(task)
    if (diff.truncated) throw new RouterError('too_large', '补丁超过传输上限，请在执行方仓库里处理。')
    if (!diff.patch) throw new RouterError('no_changes', '执行方没有相对基线的改动。')
    const originDir = await this.projectDirectory(origin, task.originCwd, false)
    let worktree: ManagedGitWorktree | undefined
    let path = originDir.path
    if (params.mode === 'branch') {
      const base = task.worktree!.base
      if (isGitObjectId(base) && !(await this.repoInfo(origin, originDir.path, [base], true)).has.includes(base)) {
        throw new RouterError('base_missing', '发起方仓库没有该任务的基线提交。')
      }
      worktree = parseManagedWorktree(await this.worker.request(origin, 'git.worktree.create',
        { cwd: originDir.path, id: applyWorktreeId(task, origin, task.workerTargetId), base }, 30_000))
      path = worktree.cwd
    }
    const result = await this.worker.request(origin, DELEGATION.applyPatch,
      { path, patch: diff.patch, ...(diff.encoding ? { encoding: diff.encoding } : {}) }, 60_000)
    if (!isRecord(result) || typeof result.files !== 'number' || !Array.isArray(result.conflicts) ||
        !result.conflicts.every((item) => typeof item === 'string')) {
      throw new RouterError('invalid_response', '发起目标未返回有效的应用结果。')
    }
    const conflicts = result.conflicts as string[]
    await this.mutate(async (state) => {
      const entry = state.tasks.find((item) => item.task.id === task.id)
      if (!entry) return
      entry.task = { ...entry.task, applied: {
        mode: params.mode, at: Date.now(), path, ...(worktree ? { branch: worktree.branch } : {}),
      } }
      await this.writeThenEmit(state, [entry.task])
    })
    return { mode: params.mode, files: result.files, conflicts, ...(worktree ? { worktree } : {}) }
  }

  private async applyAtWorker(id: string, revision?: string): Promise<DelegationApplyResult> {
    const { task, sourceCwd } = await this.findEntry(id)
    if (!task.workerBranch || !sourceCwd) throw new RouterError('forbidden', '该任务没有执行机目标分支。')
    if (task.applied) throw new RouterError('already_applied', '改动已经应用。')
    if (!isTerminalDelegationStatus(task.status) || !task.worktree?.path) throw new RouterError('busy', '任务还没有可应用的改动。')
    if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw new RouterError('review_changed', '请重新打开审阅后再应用。')
    const path = await this.trustedDirectory(task.workerTargetId, sourceCwd, true)
    const result = await this.worker.request(task.workerTargetId, DELEGATION.applyAtWorker,
      { id, path, branch: task.workerBranch, revision }, 60_000)
    if (!isRecord(result) || typeof result.files !== 'number' || !Array.isArray(result.conflicts) ||
        !result.conflicts.every((item) => typeof item === 'string')) {
      throw new RouterError('invalid_response', '执行目标未返回有效的应用结果。')
    }
    await this.mutate(async (state) => {
      const entry = state.tasks.find(({ task: item }) => item.id === id)
      if (!entry) return
      entry.task = { ...entry.task, applied: { mode: 'worker', at: Date.now(), branch: task.workerBranch, path } }
      await this.writeThenEmit(state, [entry.task])
    })
    return { mode: 'worker', files: result.files, conflicts: result.conflicts as string[] }
  }

  /** 看板「关闭」：只给已结束的任务打标记，执行方上的记录和工作区不变。 */
  private dismiss(params: unknown): Promise<DelegatedTask> {
    const { id, dismissed } = (params ?? {}) as { id?: unknown; dismissed?: unknown }
    if (typeof dismissed !== 'boolean') throw new RouterError('invalid_params', '需要任务 id 和 dismissed。')
    return this.mutate(async (state) => {
      const entry = state.tasks.find(({ task }) => task.id === id)
      if (!entry) throw new RouterError('not_found', '派发任务不存在。')
      if (dismissed && !isTerminalDelegationStatus(entry.task.status)) throw new RouterError('busy', '任务还在运行，结束后才能关闭。')
      const { dismissed: _previous, ...rest } = entry.task
      entry.task = dismissed ? { ...rest, dismissed: Date.now() } : rest
      await this.writeThenEmit(state, [entry.task])
      return entry.task
    })
  }

  private ignoreAttention(params: unknown): Promise<DelegatedTask> {
    if (!isRecord(params) || typeof params.id !== 'string' || typeof params.attention !== 'string' || typeof params.ignored !== 'boolean') {
      throw new RouterError('invalid_params', '派发参数无效。')
    }
    const { id, attention, ignored } = params
    return this.mutate(async (state) => {
      const entry = state.tasks.find(({ task }) => task.id === id)
      if (!entry) throw new RouterError('not_found', '派发任务不存在。')
      const { task } = entry
      // 界面仍显示上一条提醒时，保留刚到的提醒。
      if (task.dismissed || delegationAttentionKey(task) !== attention || !!task.attentionIgnored === ignored) return task
      const { attentionIgnored: _previous, ...rest } = task
      entry.task = ignored ? { ...rest, attentionIgnored: true } : rest
      await this.writeThenEmit(state, [entry.task])
      return entry.task
    })
  }

  private async find(id: unknown): Promise<DelegatedTask> {
    return (await this.findEntry(id)).task
  }

  private async findEntry(id: unknown): Promise<StoredTask> {
    const entry = (await this.load()).tasks.find(({ task }) => task.id === id)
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
          const application = next.workerApplication
          entry.task = {
            ...task, ...next, worktree: next.worktree, changes: next.changes, completion: next.completion,
            ...(application && application.branch === task.workerBranch && !task.applied ? { applied: {
              mode: 'worker', at: Date.now(), path: application.path, branch: application.branch,
            } } : {}),
            termId: next.termId,
            stage: next.stage, activity: next.activity, pendingApproval: next.pendingApproval,
          }
          if (task.attentionIgnored && delegationAttentionKey(task) !== delegationAttentionKey(entry.task)) {
            delete entry.task.attentionIgnored
          }
          entry.confirmed = true
          dirty = true
          if (!sameDelegationTaskState(task, next) || task.attentionIgnored !== entry.task.attentionIgnored) changed.push(entry.task)
        } else if (!next && prior?.some((before) => before.task.id === task.id && before.task.updatedAt === task.updatedAt) &&
            !isTerminalDelegationStatus(task.status) && !this.inFlight.has(task.id)) {
          entry.task = { ...task, status: 'failed', error: 'worker_task_missing', attentionIgnored: undefined }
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
      entry.task = { ...entry.task, status: 'failed', error, stage: undefined }
      await this.writeThenEmit(state, [entry.task])
    })
  }

  private async load(): Promise<State> {
    try {
      const value: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      if (isRecord(value)) return {
        settings: parseSettings(value.settings) ?? DEFAULT_SETTINGS,
        tasks: Array.isArray(value.tasks) ? value.tasks.map(parseEntry).filter((entry) => entry !== undefined).slice(0, TASK_LIMIT) : [],
        ...(isTargetId(value.terminalDesktopId) ? { terminalDesktopId: value.terminalDesktopId } : {}),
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

  private retiredOperationPath(key: string): string {
    return join(this.userData, 'delegation-receipts', key.slice(0, 2), key)
  }

  private async checkOperationRetired(key: string): Promise<void> {
    try {
      await access(this.retiredOperationPath(key))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    throw new RouterError('receipt_expired', '这次派发已移出任务历史，原操作 ID 不可再次派发。')
  }

  private async save(state: State): Promise<void> {
    state.tasks.sort((a, b) => b.task.createdAt - a.task.createdAt)
    while (state.tasks.length > TASK_LIMIT) {
      const index = state.tasks.findLastIndex(({ task }) => isTerminalDelegationStatus(task.status) && !this.inFlight.has(task.id))
      if (index < 0) break
      // 先保留去重标记，再删旧记录。即使写回中断、历史已淘汰，也不会把旧操作重派。
      const operation = state.tasks[index]?.operation
      if (operation) await writeFileAtomically(this.retiredOperationPath(operation.key), '')
      state.tasks.splice(index, 1)
    }
    return writeFileAtomically(this.file, JSON.stringify(state))
  }
}
