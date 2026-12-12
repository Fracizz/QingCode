import { isAgentKind, type AgentKind } from './messages'
import { isAbsoluteTargetPath } from './projectDirs'
import { scheduleAccessModes, type ScheduleAccessMode, type ScheduleRuntime } from './schedule'
import type { GitRemoteAddress } from './workspace'

/**
 * 派发可选的访问档位：执行方要自主做完任务，不提供只出计划的 plan 档。pi 按自身配置，没有档位。
 */
export function delegationAccessModes(agent: AgentKind): ScheduleAccessMode[] {
  return scheduleAccessModes(agent).filter((mode) => mode !== 'plan')
}

/**
 * 用户没有为执行方选过档位时的缺省：「替我批准」（Codex auto_review、Claude auto），
 * 执行方自主做完，只有官方审查判为需要确认的操作才停下来等你。完全访问仍须用户确认（R7、R8）。
 */
export function defaultDelegationAccess(agent: AgentKind): ScheduleAccessMode | undefined {
  const modes = delegationAccessModes(agent)
  return modes.includes('auto') ? 'auto' : modes[0]
}

export const DELEGATION = {
  run: 'delegation.run',
  send: 'delegation.send',
  stop: 'delegation.stop',
  read: 'delegation.read',
  list: 'delegation.list',
  diff: 'delegation.diff',
  cleanup: 'delegation.cleanup',
  repo: 'delegation.repo',
  bundle: 'delegation.bundle',
  importBundle: 'delegation.importBundle',
  applyPatch: 'delegation.applyPatch',
  applyAtWorker: 'delegation.applyAtWorker',
  approve: 'delegation.approve',
  terminalGuide: 'delegation.terminalGuide',
  update: 'delegation.update',
} as const

export function isDelegationTerminalId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value)
}

export type DelegationStatus = 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted'

export type DelegationVerification = 'passed' | 'failed' | 'not_run' | 'unreported'

export type DelegationCompletion = {
  /** 执行方在最终答复中声明的验证结果。 */
  verification: DelegationVerification
  /** 要求交付补丁时，由执行机检查实际 worktree。 */
  patch?: { status: 'ready'; files: number; revision: string } | { status: 'missing' | 'too_large' | 'unavailable' }
}

export const DELEGATION_VERIFICATION_INSTRUCTION = 'End your final reply with one standalone line: QingCode verification: passed, QingCode verification: failed, or QingCode verification: not_run. Choose passed only if you ran the required checks and all passed.'

export type DelegationTask = {
  id: string
  agent: AgentKind
  cwd: string
  threadId?: string
  /** Claude 执行方所在的终端 id（执行目标 daemon 上的终端），终端存活时有值。 */
  termId?: string
  status: DelegationStatus
  result?: string
  error?: string
  turns: number
  createdAt: number
  updatedAt: number
  worktree?: { path: string; branch: string; base: string }
  /** 执行机的应用回执，断线后仍可核对是否已完成。 */
  workerApplication?: { revision: string; branch: string; path: string; files: number; conflicts: string[] }
  changes?: number
  expectPatch?: true
  completion?: DelegationCompletion
  /** starting 期间的准备步骤：base 由桌面同步基线，worktree/agent 由执行方上报。 */
  stage?: DelegationStage
  /** 最近动态，≤200 字符；waiting 时为待审批内容摘要。只给界面，不写日志。 */
  activity?: string
  /** waiting 时最早一个待处理的工具审批（Agent 的提问不在此列）。只给界面和已获授权的主控。 */
  pendingApproval?: DelegationPendingApproval
}

export type DelegationApprovalKind = 'command' | 'patch' | 'permission'

export type DelegationPendingApproval = {
  /** Agent 发来的 JSON-RPC 请求 id，原样保留类型。 */
  requestId: string | number
  kind: DelegationApprovalKind
  /** ≤500 字符的待审批内容摘要，不写日志。 */
  summary: string
}

export type DelegationApproveDecision = 'accept' | 'decline'

export type DelegationStage = 'base' | 'worktree' | 'agent'

export const DELEGATION_ACTIVITY_MAX = 200
export const DELEGATION_APPROVAL_SUMMARY_MAX = 500

export type DelegationRunParams = {
  id: string
  agent: AgentKind
  cwd: string
  prompt: string
  /** 执行方会话名；缺省取提示词第一行。 */
  title?: string
  access?: ScheduleAccessMode
  model?: string | null
  effort?: string | null
  /** Codex 的服务档位（如快速模式），取模型列表里的 id；其他 Agent 忽略。 */
  serviceTier?: string | null
  runtime: ScheduleRuntime
  worktree?: { base?: string }
  expectPatch?: true
}

export type DelegationDiff = {
  /** encoding 为 base64 时是补丁原始字节的 base64（补丁含非 UTF-8 文本时）。 */
  patch: string
  /** 要求交付补丁时，供主控和结束时的交付回执比对。 */
  revision?: string
  base: string
  head: string
  files: number
  encoding?: 'base64'
  truncated?: true
}

export type DelegationSendParams = Pick<DelegationRunParams, 'id' | 'prompt'> &
  Partial<Pick<DelegationRunParams, 'runtime' | 'access' | 'model' | 'effort' | 'serviceTier'>>

/** 40 位（SHA-1）或 64 位（SHA-256）小写十六进制提交号。 */
export function isGitObjectId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
}

/** 一次 bundle 的原始字节上限：base64 后仍须装进 16 MiB 的一帧。 */
export const DELEGATION_BUNDLE_MAX_BYTES = 11 * 1024 * 1024
/** repo 的 has 与 remoteHeads 最多处理的提交数。 */
export const DELEGATION_REPO_MAX_SHAS = 32

export type DelegationRepoInfo = {
  /** 仓库根（绝对路径） */
  root: string
  /** 查询路径相对仓库根的子目录，用 / 分隔、无首尾斜杠；在根上为空串。 */
  prefix: string
  head: string | null
  branch: string | null
  remotes: GitRemoteAddress[]
  /** 远端跟踪分支指向的提交号，去重，最多 32 个。 */
  remoteHeads: string[]
  /** 传入的提交号中本仓库已有的那些。 */
  has: string[]
}

export interface DelegationMethods {
  'delegation.run': { params: DelegationRunParams; result: DelegationTask }
  'delegation.send': { params: DelegationSendParams; result: DelegationTask }
  'delegation.stop': { params: { id: string }; result: DelegationTask }
  'delegation.read': { params: { id: string }; result: DelegationTask }
  'delegation.list': { params: Record<string, never>; result: DelegationTask[] }
  'delegation.diff': { params: { id: string }; result: DelegationDiff }
  'delegation.cleanup': { params: { id: string }; result: DelegationTask }
  'delegation.approve': { params: { id: string; requestId: string | number; decision: DelegationApproveDecision }; result: DelegationTask }
  'delegation.repo': { params: { path: string; has?: string[] }; result: DelegationRepoInfo }
  'delegation.bundle': { params: { path: string; sha: string; exclude: string[] }; result: { data: string; bytes: number } }
  'delegation.importBundle': { params: { path: string; sha: string; data: string }; result: { ref: string } }
  'delegation.applyPatch': {
    params: { path: string; patch: string; encoding?: 'base64'; check?: boolean }
    result: { files: number; conflicts: string[] }
  }
  'delegation.applyAtWorker': {
    params: { id: string; path: string; branch: string; revision: string }
    result: { files: number; conflicts: string[] }
  }
}

type StartAction = { target: string; agent: AgentKind; cwd: string; prompt: string; title?: string; model?: string; effort?: string; serviceTier?: string;
  worktree?: { base?: string; delivery?: 'worker' }; operationId?: string; expectPatch?: true }

export type DelegationBridgeAction =
  | { operation: 'targets' }
  | ({ operation: 'start' } & StartAction)
  | ({ operation: 'startTracked' } & StartAction)
  | { operation: 'receipt'; operationId: string }
  | { operation: 'read'; id: string }
  | { operation: 'send'; id: string; prompt: string }
  | { operation: 'stop'; id: string }
  | { operation: 'diff'; id: string }
  | { operation: 'approve'; id: string; requestId: string; decision: DelegationApproveDecision }
  | { operation: 'list' }
  | { operation: 'exec'; target: string; cwd: string; command: string }
  | { operation: 'output'; id: string; since?: number }
  | { operation: 'kill'; id: string }

/** 主控远程命令行的长度上限（字符）；Windows 的 cmd 只接受单行。 */
export const DELEGATION_EXEC_COMMAND_MAX = 8000

/** 主控远程命令（T56）：执行机运行配置的一次运行，输出按序号增量读取。 */
export type DelegationExecOutput = {
  id: string
  target: string
  cwd: string
  command: string
  running: boolean
  /** 结束后才有；被信号结束时为 null。 */
  exitCode?: number | null
  signal?: string | null
  chunks: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }>
  lastSeq: number
  /** 请求的起点之前已有输出被缓冲区丢弃。 */
  truncated: boolean
}

/** 派发时可选的短任务名上限（字符）。 */
export const DELEGATION_TITLE_LIMIT = 80

/** 派发时指定的模型名与推理强度上限（字符）。 */
export const DELEGATION_MODEL_LIMIT = 200

const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && value.trim() !== '' && !value.includes('\0')

export function isDelegationOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
}

export function parseDelegationBridgeAction(value: unknown): DelegationBridgeAction | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { operation, target, agent, cwd, prompt, title, model, effort, serviceTier, id, worktree, requestId, decision, command, since,
    operationId, expectPatch } = value as Record<string, unknown>
  if (operation === 'targets' || operation === 'list') return { operation }
  if (operation === 'receipt' && isDelegationOperationId(operationId)) return { operation, operationId }
  if (operation === 'exec') {
    if (!bounded(target, 128) || !bounded(cwd, 4096) || cwd.trim() !== cwd || !isAbsoluteTargetPath(cwd) ||
        !bounded(command, DELEGATION_EXEC_COMMAND_MAX)) return
    return { operation, target, cwd, command }
  }
  if ((operation === 'start' || operation === 'startTracked') && bounded(target, 128) && isAgentKind(agent) &&
      bounded(cwd, 4096) && cwd.trim() === cwd && isAbsoluteTargetPath(cwd) && bounded(prompt, 32000)) {
    if (operationId !== undefined && !isDelegationOperationId(operationId)) return
    if (expectPatch !== undefined && typeof expectPatch !== 'boolean') return
    if (expectPatch === true && worktree === undefined) return
    if (operation === 'startTracked' && operationId === undefined && expectPatch !== true) return
    // 短任务名用于执行方会话名和界面卡片；控制字符会破坏单行显示，直接拒绝。
    if (title !== undefined && (!bounded(title, DELEGATION_TITLE_LIMIT) || /[\u0000-\u001f\u007f]/.test(title))) return
    // 模型与推理强度按执行方 Agent 的名称原样传递，由目标上的 Agent 校验；缺省跟随执行方配置。
    for (const option of [model, effort, serviceTier]) {
      if (option !== undefined && (!bounded(option, DELEGATION_MODEL_LIMIT) || /[\u0000-\u001f\u007f]/.test(option))) return
    }
    const named = {
      ...(typeof title === 'string' ? { title: title.trim() } : {}),
      ...(typeof model === 'string' ? { model: model.trim() } : {}),
      ...(typeof effort === 'string' ? { effort: effort.trim() } : {}),
      ...(typeof serviceTier === 'string' ? { serviceTier: serviceTier.trim() } : {}),
      ...(isDelegationOperationId(operationId) ? { operationId } : {}),
      ...(expectPatch === true ? { expectPatch: true as const } : {}),
    }
    if (worktree === undefined) return { operation, target, agent, cwd, prompt, ...named }
    if (!worktree || typeof worktree !== 'object' || Array.isArray(worktree)) return
    const { base, delivery } = worktree as Record<string, unknown>
    if (base !== undefined && (!bounded(base, 250) || base.startsWith('-'))) return
    if (delivery !== undefined && (delivery !== 'worker' || base !== undefined)) return
    return { operation, target, agent, cwd, prompt, ...named, worktree: {
      ...(base !== undefined ? { base } : {}), ...(delivery === 'worker' ? { delivery } : {}),
    } }
  }
  if (!bounded(id, 128)) return
  if (operation === 'read' || operation === 'stop' || operation === 'diff' || operation === 'kill') return { operation, id }
  if (operation === 'output') {
    if (since === undefined) return { operation, id }
    if (typeof since !== 'number' || !Number.isInteger(since) || since < 0) return
    return { operation, id, since }
  }
  if (operation === 'send' && bounded(prompt, 32000)) return { operation, id, prompt }
  if (operation === 'approve' && bounded(requestId, 256) && (decision === 'accept' || decision === 'decline')) {
    return { operation, id, requestId, decision }
  }
}

export function isTerminalDelegationStatus(status: DelegationStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'interrupted'
}

function parsePendingApproval(value: unknown): DelegationPendingApproval | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { requestId, kind, summary } = value as Record<string, unknown>
  if ((typeof requestId !== 'string' || !bounded(requestId, 256)) && (typeof requestId !== 'number' || !Number.isFinite(requestId))) return
  if (kind !== 'command' && kind !== 'patch' && kind !== 'permission') return
  if (typeof summary !== 'string' || summary.length > DELEGATION_APPROVAL_SUMMARY_MAX) return
  return { requestId, kind, summary }
}

function parseCompletion(value: unknown): DelegationCompletion | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { verification, patch } = value as Record<string, unknown>
  if (verification !== 'passed' && verification !== 'failed' && verification !== 'not_run' && verification !== 'unreported') return
  if (patch === undefined) return { verification }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return
  const { status, files, revision } = patch as Record<string, unknown>
  if (status === 'missing' || status === 'too_large' || status === 'unavailable') return { verification, patch: { status } }
  if (status === 'ready' && typeof files === 'number' && Number.isSafeInteger(files) && files > 0 &&
      typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)) return { verification, patch: { status, files, revision } }
}

export function parseDelegationTask(value: unknown): DelegationTask | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { id, agent, cwd, threadId, termId, status, result, error, turns, createdAt, updatedAt, worktree, changes, stage, activity, pendingApproval,
    workerApplication, expectPatch, completion } = value as Record<string, unknown>
  if (!bounded(id, 128) || !isAgentKind(agent) || !bounded(cwd, 4096) ||
      (status !== 'starting' && status !== 'running' && status !== 'waiting' && status !== 'completed' &&
       status !== 'failed' && status !== 'interrupted') ||
      (threadId !== undefined && !bounded(threadId, 4096)) ||
      (termId !== undefined && !isDelegationTerminalId(termId)) ||
      (result !== undefined && (typeof result !== 'string' || result.length > 8000)) ||
      (error !== undefined && !bounded(error, 4096)) ||
      typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 0 ||
      typeof createdAt !== 'number' || !Number.isFinite(createdAt) ||
      typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) ||
      (changes !== undefined && (typeof changes !== 'number' || !Number.isSafeInteger(changes) || changes < 0)) ||
      (stage !== undefined && stage !== 'base' && stage !== 'worktree' && stage !== 'agent') ||
      (activity !== undefined && (typeof activity !== 'string' || activity.length > DELEGATION_ACTIVITY_MAX))) return
  const task: DelegationTask = { id, agent, cwd, threadId, status, result, error, turns, createdAt, updatedAt }
  if (worktree !== undefined) {
    if (!worktree || typeof worktree !== 'object' || Array.isArray(worktree)) return
    const { path, branch, base } = worktree as Record<string, unknown>
    if ((path !== '' && (!bounded(path, 4096) || !isAbsoluteTargetPath(path))) ||
        !bounded(branch, 255) || !bounded(base, 250)) return
    task.worktree = { path, branch, base }
  }
  if (workerApplication && typeof workerApplication === 'object') {
    const { revision, branch, path, files, conflicts } = workerApplication as Record<string, unknown>
    if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) || !bounded(branch, 1024) ||
        !bounded(path, 4096) || !isAbsoluteTargetPath(path) || typeof files !== 'number' || !Number.isSafeInteger(files) || files < 1 ||
        !Array.isArray(conflicts) || conflicts.some((item) => !bounded(item, 4096))) return
    task.workerApplication = { revision, branch, path, files, conflicts }
  }
  if (termId !== undefined) task.termId = termId
  if (changes !== undefined) task.changes = changes
  if (expectPatch === true) task.expectPatch = true
  if (completion !== undefined) {
    const report = parseCompletion(completion)
    if (!report) return
    task.completion = report
  }
  if (stage !== undefined) task.stage = stage
  if (activity) task.activity = activity
  if (pendingApproval !== undefined) {
    const approval = parsePendingApproval(pendingApproval)
    if (!approval) return
    task.pendingApproval = approval
  }
  return task
}

/** 两端只在业务字段变化时推送，保留时间戳用于乱序保护。 */
export function sameDelegationTaskState(a: DelegationTask, b: DelegationTask): boolean {
  const aPatch = a.completion?.patch
  const bPatch = b.completion?.patch
  return a.status === b.status && a.result === b.result && a.error === b.error && a.turns === b.turns && a.changes === b.changes &&
    a.expectPatch === b.expectPatch && a.completion?.verification === b.completion?.verification && aPatch?.status === bPatch?.status &&
    (aPatch?.status !== 'ready' || (bPatch?.status === 'ready' && aPatch.revision === bPatch.revision && aPatch.files === bPatch.files)) &&
    a.workerApplication?.revision === b.workerApplication?.revision &&
    a.stage === b.stage && a.activity === b.activity && a.termId === b.termId &&
    a.pendingApproval?.requestId === b.pendingApproval?.requestId && a.pendingApproval?.kind === b.pendingApproval?.kind &&
    a.pendingApproval?.summary === b.pendingApproval?.summary &&
    a.worktree?.path === b.worktree?.path && a.worktree?.branch === b.worktree?.branch && a.worktree?.base === b.worktree?.base
}

export const AGENT_TOOL_GUIDE_START = '<qingcode-agent-tool>'
export const AGENT_TOOL_GUIDE_END = '</qingcode-agent-tool>'

export function withoutAgentToolGuide(text: string): string {
  return text.replace(/(?:^|\n)<qingcode-agent-tool>\n[\s\S]*?\n<\/qingcode-agent-tool>(?=\n|$)/g, '')
}
