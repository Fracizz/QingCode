// 终端托管：终端归 daemon 所有、与连接解耦；连接只是订阅者。
// 预热条目是隐藏终端：已 spawn 的 PTY 不进 terminals 表，只在领取时转成正常终端。
import { withoutTerminalImageMarkers } from '@qn/protocol/src/terminalTranscript'
import { promptDigest } from '../claude/terminalPromptDigest'
import type { PendingCheckpoint, WorktreeCheckpoints } from '../workspace/git/checkpoints'
import { randomBytes } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { AGENT_CAPABILITIES, TERM_HIBERNATE_DEFAULT_MS, TERM_HIBERNATE_MIN_MS, TERMINAL_EFFORT_LEVELS, isAgentSessionId, isTerminalPanelAction, type AgentKind } from '@qn/protocol'
import type { TermPrewarmParams, TermPrewarmResult } from '@qn/protocol/src/workspace'
import type {
  TermActivityEvt,
  TermAgentInfo,
  TermAgentStatus,
  TermAgentLaunch,
  TermAttachResult,
  TermDataEvt,
  TermErrorEvt,
  TermExitEvt,
  TermExitInfo,
  TermInfo,
  TermOpenResult,
  TermResizedEvt,
  TermSnapshot,
  TermUrlEvt,
} from './types'
import type { WorkspaceContext } from '../workspace/registry'
import type { PtyBackendResolver, PtyExit, PtyProcess } from './backend'
import { OutputCoalescer, TermOutputBuffer, planAttach } from './buffer'
import { TerminalActivity } from './activity'
import { HIBERNATE_TICK_MS, isHibernateState, isPassiveRepaint, isPassiveTerminalInput, shouldHibernate } from './hibernate'
import { AgentStatusInference } from './agentInference'
import { ClaudeHookTracker, claudeHookCwd, claudeVersionReaches, isTerminalReply, type ClaudeHookEvent, type SecondaryActivity } from './claudeHookStatus'
import { createTerminalVersionProbe } from './agentVersion'
import { ClaudeLiveReply } from './claudeLiveReply'
import type { ClaudeHookChannel, ClaudeHookLease } from './claudeHookServer'
import { TranscriptWatch } from './transcriptWatch'
import type { TerminalChatChangedEvt, TerminalChatReadParams, TerminalChatReadResult, TerminalChatInputParams, TerminalChatRestartParams } from '@qn/protocol'
import { isolatedClaudeSessionReader } from '../claude/sessionReader'
import { captureTerminalForkTranscript, readTerminalModel, readTerminalTaskEnds, readTerminalTranscript, type TerminalForkTranscript, type TerminalTaskEndCursor } from '../claude/terminalTranscript'
import { AUTO_COMPACT_DEFAULT_SINCE } from '../claude/contextWindows'
import { DEFAULT_MODEL as CLAUDE_DEFAULT_MODEL } from '../claude/models'
import type { StatusLineContext } from '../claude/statusLine'
import type { ClaudeAgentsSkills } from '../claude/agentsSkills'
import { terminalSkills, type SkillEntry } from '../claude/skills'
import type { TermChatQueueSummary, TerminalQueueParams } from '@qn/protocol'
import { TerminalChatQueue } from './chatQueue'
import { ClaudeTerminalChat } from './terminalChat'
import { isBulletBlink, isTaskClockRedraw } from './chatPanel'
import { PROGRAM_STATUS_QUERY_REPLY, ProgramStatusTracker } from './programStatus'
import { LocalUrlTracker, type LocalUrl } from './urlDetect'
import {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  MAX_WRITE_QUEUE_BYTES,
  buildEnv,
  defaultShell,
  generateTermId,
  termError,
  type OpenRequest,
} from './logic'
import {
  PREWARM_TTL_MS,
  ROAMING_BRANCH_COMMAND,
  ROAMING_BRANCH_FIRST_VERSION,
  ROAMING_BRANCH_QUIET_MS,
  ROAMING_BRANCH_QUIET_TIMEOUT_MS,
  ROAMING_BRANCH_TIMEOUT_MS,
  ROAMING_CD_TIMEOUT_MS,
  ROAMING_RESUME_TIMEOUT_MS,
  ROAMING_GRACE_MS,
  ROAMING_KEY,
  ROAMING_MIN_AGE_MS,
  ROAMING_PROMPT_QUIET_MS,
  ROAMING_QUIET_MS,
  ROAMING_SUBMIT_DELAY_MS,
  ROAMING_WAIT_MS,
  ROAMING_WAIT_POLL_MS,
  agentSpec,
  claimSpec,
  desiredSpecs,
  diffSpecs,
  hasRoamingInputPrompt,
  hasVisibleText,
  isExpired,
  isRoamingAgent,
  isMoveTrustPrompt,
  isTrustPrompt,
  needsUser,
  planDeclarations,
  prewarmPathKey,
  prewarmRetryDelay,
  roamingCdCommand,
  roamingMoveConfirmed,
  roamingResumeCommand,
  roamingResumeSpec,
  roamingTrustKey,
  ROAMING_TRUST_MAX_MOVES,
  WARMUP_READY_TIMEOUT_MS,
  WARMUP_SUBMIT_TIMEOUT_MS,
  WARMUP_TURN_TIMEOUT_MS,
  terminalPlainText,
  type ClaudeWarmupOptions,
  type ClaudeWarmupOutcome,
  type PrewarmDeclarationState,
} from './prewarm'
import { createDefaultResolver } from './posix'
import { defaultAgentLaunchDeps, planAccountTerminal, planAgentLaunch, type AgentLaunchDeps } from './agentLaunch'
import { wrapPiCommand } from '../pi/resolve'

const FLUSH_DELAY_MS = 8
/** 合并终端按键、分段粘贴等输入变化后通知聊天补读的间隔。 */
const CHAT_NOTIFY_MS = 100
const EXITED_RETENTION_MS = 10 * 60 * 1000
/** 有 Agent 终端运行中时，按此间隔检查是否转为空闲。 */
const ACTIVITY_TICK_MS = 1000
/** 只有后台任务在跑时，多久读一次会话记录里新增的结束通知 */
const TASK_TICK_MS = 5000

/** 声明里的一个规格：普通 Shell 或某 Agent 的常驻启动计划。 */
interface PrewarmTarget {
  spec: string
  agent?: TermAgentLaunch
}

interface PrewarmDeclaration {
  key: string
  cwd: string
  plans: PrewarmTarget[]
  declaredAt: number
  expireTimer: ReturnType<typeof setTimeout> | null
}

/** 续接原会话：切换目录后输入的命令与要等到的会话 id；分支再在其上提交 `/branch`。 */
interface RoamingResume {
  sessionId: string
  command: string
  branch?: true
}

interface RoamingCandidate {
  entries: Map<string, PrewarmEntry> | undefined
  entry: PrewarmEntry | undefined
  spec: string
  command: string
  resume?: RoamingResume
}

interface ReservedRoaming {
  term: Terminal
  command: string
  resume?: RoamingResume
}

/** 跨项目条目的声明：由哪些项目声明过，全部撤销后延迟关闭。 */
interface RoamingState {
  owners: Set<string>
  graceTimer: ReturnType<typeof setTimeout> | null
}

interface PrewarmEntry {
  key: string
  spec: string
  cwd: string
  agent?: TermAgentLaunch
  term: Terminal | null
  spawning: boolean
  failures: number
  retryTimer: ReturnType<typeof setTimeout> | null
  /** 跨项目条目：最近一次输出时刻、是否已确认专用目录的信任提示、是否卡在需要用户处理的提示 */
  lastOutputAt?: number
  promptAt?: number
  trustAnswered?: boolean
  /** 信任菜单的待按键计时与已下移次数 */
  trustTimer?: ReturnType<typeof setTimeout>
  trustMoves?: number
  blocked?: boolean
  /** 最近输出的纯文本尾部，用于识别提示 */
  tail?: string
  /** 仅定时额度预热：追加的官方 CLI 参数 */
  cliArgs?: string[]
}

export interface TerminalManagerOptions {
  resolveBackend?: PtyBackendResolver
  env?: NodeJS.ProcessEnv
  now?: () => number
  randomId?: () => string
  /** 输出节流：不足一块的数据最多攒这么久再发 */
  flushDelayMs?: number
  /** 退出后保留缓冲供接回的时长 */
  retentionMs?: number
  bufferBytes?: number
  /** cwd 不存在或不是目录时抛 WorkspaceError */
  checkCwd?: (cwd: string) => Promise<void>
  /** 终端对话模式的可执行文件解析与会话 id 生成（测试注入） */
  agentLaunch?: Partial<AgentLaunchDeps>
  /** 跨项目 CLI 预热的专用空目录；不设则所有 Agent 都按项目预热 */
  roamingDir?: string
  /** Agent 终端空闲休眠时长，0 关闭；缺省关闭，客户端可经 term.hibernate 修改 */
  hibernateMs?: number
  /** 确保专用目录存在（测试注入） */
  ensureRoamingDir?: (dir: string) => Promise<void>
  /** Claude 终端的状态 Hook 通道；不设则只靠 OSC 7501 与输出推断 */
  claudeHooks?: ClaudeHookChannel
  /** 把 .agents/skills 以本地插件交给 Claude CLI；不设则只有 CLI 自己读取的技能 */
  agentsSkills?: ClaudeAgentsSkills
  /** 读取 Claude CLI 版本，决定登记哪些 Hook（测试注入）；缺省按可执行文件探测并缓存 */
  claudeVersion?: (file: string | null) => Promise<string | undefined>
  /** 从指定回复分出 Claude 会话，返回新会话 id（测试注入）；缺省使用官方 SDK 的 forkSession */
  forkClaudeSession?: ForkClaudeSession
}

type ForkClaudeSession = (sessionId: string, options: { upToMessageId: string; title?: string }, configDir?: string) => Promise<string>

/** 只在本地复制会话记录，不启动 CLI，也不发送提示词。 */
const defaultForkClaudeSession: ForkClaudeSession = async (sessionId, options, configDir) => {
  const reader = isolatedClaudeSessionReader(configDir)
  try {
    return (await reader.forkSession!(sessionId, options)).sessionId
  } finally {
    reader.close()
  }
}

interface Terminal {
  liveMessage?: {
    sessionId: string; sendId: string; mode: 'insert' | 'steer'
    images: number; digest?: string; skill?: boolean; submittedAt?: number
  }
  checkpoint?: { sessionId: string; sendId: string; digest: string; at: number; snapshot: PendingCheckpoint }
  id: string
  cwd: string
  shell: string
  args: string[]
  backend: PtyProcess['backend']
  supportsResize: boolean
  pid: number | null
  startedAt: number
  cols: number
  rows: number
  proc: PtyProcess | null
  closing: boolean
  buffer: TermOutputBuffer
  coalescer: OutputCoalescer
  flushTimer: ReturnType<typeof setTimeout> | null
  retentionTimer: ReturnType<typeof setTimeout> | null
  accountTerminal?: boolean
  subscribers: Set<WorkspaceContext>
  exit: TermExitInfo | null
  exitedAt: number | null
  snapshot: TermSnapshot | null
  agent?: TermAgentInfo
  /** 隐藏的预热终端：不出现在 term.list，也不能按 id attach/write */
  hidden: boolean
  prewarmEntry: PrewarmEntry | null
  /** 由预热领取而来 */
  prewarmed?: true
  /** 跨项目领取切换目录期间观察输出 */
  watcher?: (text: string) => void
  /** 跨项目续接期间等待 CLI 换到原会话：会话跟随后调用 */
  sessionWatcher?: () => void
  /** 定时额度预热期间观察本轮的 Hook 事件 */
  hookWatcher?: (event: ClaudeHookEvent) => void
  /** Agent 终端的运行状态（按输出节奏推断） */
  activity: TerminalActivity
  /** 没有自报时的推断：标题标记、对话框文字与一轮完成 */
  inference: AgentStatusInference
  /** CLI 自报的 OSC 7501 根记录；有记录时以它为准 */
  program: ProgramStatusTracker
  /** Claude 经 HTTP Hook 上报的状态；收到过 Hook 时优先于其他来源 */
  hooks: ClaudeHookTracker
  /** 读会话记录里后台任务结束通知的位置 */
  taskEnds?: TerminalTaskEndCursor
  /** CLI 上报的正在生成的回复，写入会话文件前供聊天提前显示 */
  liveReply: ClaudeLiveReply
  /** 本终端登记的 Hook 令牌，CLI 退出或终端释放时注销 */
  hookLease: ClaudeHookLease | null
  /** 本次启动探测到的 Claude CLI 版本；跨项目领取按它判断可用的斜杠命令 */
  claudeVersion?: string
  /** 启动时经插件交给 CLI 的 .agents 技能；运行中不变，新增的技能要等下次启动 */
  agentsSkills?: readonly SkillEntry[]
  chat?: ClaudeTerminalChat
  forkTranscript?: TerminalForkTranscript
  queue?: TerminalChatQueue
  chatWatch?: TranscriptWatch
  /** 待发出的聊天补读通知。 */
  chatNotify?: ReturnType<typeof setTimeout>
  /** 上次发出的状态键，用来判断 state/kind/msg 是否变化 */
  statusKey: string
  /** 最近一次用户输入、CLI 工作时的输出、状态变化或对外可见启动的时刻：空闲休眠按它计时 */
  lastActiveAt: number
  /** 升级只依据明确的 Agent 状态与输入，状态栏重绘不能让已完成的 CLI 永久占用旧版。 */
  upgradeIdleSince?: number
  /** 原终端可能有未提交的输入，只有用户回车并确认开工才能解除保护。 */
  manualInput?: 'draft' | 'submitted'
  codexMenuTail?: string
  pausedGoalMenu?: 'open' | 'textRejected'
  /** 最近一次界面自动输入或改尺寸的时刻，紧随其后的输出只是重绘，不重新计时 */
  passiveAt?: number
  /** 因空闲休眠被结束：退出信息带 reason，客户端据此提示可接续 */
  hibernating?: true
  /** CLI 里 /clear、/resume 结束了 agent 记录的会话、新 id 还没到：期间不休眠，免得接回旧会话 */
  sessionStale?: true
  /** Claude 在 CLI 里 /cd 后的当前目录（由 Hook 上报），与 cwd 相同时不记录 */
  agentCwd?: string
  /** 启动参数，重启 CLI 时沿用路径与环境。 */
  launch: OpenRequest
  /** 本次 CLI 由用户确认重启并开放完全访问；不随会话保存，休眠后续接恢复默认。 */
  fullAccess?: true
  /** 重启过 CLI 时，当前进程的启动时刻 */
  processStartedAt?: number
  /** 正在重启 CLI：旧进程的输出与 Hook 作废，退出后由重启流程接手 */
  restarting?: (exit: PtyExit) => void
  /** 输出里发现的本地服务地址（非隐藏终端） */
  urls: LocalUrlTracker
}

async function defaultEnsureRoamingDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true })
  const stat = await fsp.lstat(dir)
  // 专用目录必须是真实目录：链接可能指向用户项目，CLI 会在那里启动。
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw termError('params', '预热目录不是普通目录')
}

async function defaultCheckCwd(cwd: string): Promise<void> {
  let stat
  try {
    stat = await fsp.stat(cwd)
  } catch {
    throw termError('not_found', 'cwd 不存在')
  }
  if (!stat.isDirectory()) throw termError('params', 'cwd 不是目录')
}

/** 状态的比较键；无状态为空串。 */
function statusKey(status: TermAgentStatus | undefined): string {
  return status ? JSON.stringify([status.state, status.kind ?? '', status.msg ?? '', status.source, status.backgroundTasks ?? 0, status.backgroundCommands ?? 0, !!status.repeat]) : ''
}

function confirmedIdle(status: TermAgentStatus | undefined): boolean {
  // 后台任务随 CLI 进程结束，还在运行时不能当成空闲。
  return !!status && status.source !== 'output' && !status.backgroundTasks && (status.state === 'done' || status.state === 'idle')
}

/** CLI 经 Hook 或自报确认已停下（含报错）；按输出节奏推断的空闲不算，输出本身就是它的依据。 */
function confirmedStopped(status: TermAgentStatus | undefined): boolean {
  return !!status && status.source !== 'output' && isHibernateState(status.state)
}

export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>()
  private readonly resuming = new Map<string, Promise<Terminal>>()
  private readonly opening = new Map<string, Promise<Terminal>>()
  private readonly prewarmDeclarations = new Map<string, PrewarmDeclaration>()
  private readonly prewarmEntries = new Map<string, Map<string, PrewarmEntry>>()
  private readonly roamingWaiters = new Set<string>()
  /** 定时额度预热正在使用的隐藏终端 */
  private readonly warmups = new Set<Terminal>()
  private readonly watchedContexts = new WeakSet<WorkspaceContext>()
  /** 关心终端列表的连接：运行状态变化要让侧栏等未接回终端的界面也能看到。 */
  private readonly listeners = new Set<WorkspaceContext>()
  private activityTimer: ReturnType<typeof setInterval> | null = null
  private taskTimer: ReturnType<typeof setInterval> | null = null
  private hibernateTimer: ReturnType<typeof setInterval> | null = null
  private hibernateMs: number
  private resolveBackend: PtyBackendResolver
  private readonly env: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly flushDelayMs: number
  private readonly retentionMs: number
  private readonly bufferBytes: number | undefined
  private readonly checkCwd: (cwd: string) => Promise<void>
  private readonly agentLaunch: Partial<AgentLaunchDeps>
  private readonly roamingDir: string | undefined
  private readonly ensureRoamingDir: (dir: string) => Promise<void>
  private readonly roaming: RoamingState = { owners: new Set(), graceTimer: null }
  private readonly claudeHooks: ClaudeHookChannel | null
  private readonly agentsSkills: ClaudeAgentsSkills | undefined
  private readonly claudeVersion: (file: string | null) => Promise<string | undefined>
  private readonly forkClaudeSession: ForkClaudeSession
  private readonly piVersion = createTerminalVersionProbe(undefined, wrapPiCommand)
  private stopped = false
  onThreadReturn?: (agent: AgentKind, threadId: string) => void
  private onWorkEnded?: () => void

  constructor(options: TerminalManagerOptions = {}) {
    this.resolveBackend = options.resolveBackend ?? createDefaultResolver()
    this.env = options.env ?? process.env
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? (() => randomBytes(6).toString('hex'))
    this.flushDelayMs = options.flushDelayMs ?? FLUSH_DELAY_MS
    this.retentionMs = options.retentionMs ?? EXITED_RETENTION_MS
    this.bufferBytes = options.bufferBytes
    this.checkCwd = options.checkCwd ?? defaultCheckCwd
    this.agentLaunch = options.agentLaunch ?? {}
    this.roamingDir = options.roamingDir
    this.ensureRoamingDir = options.ensureRoamingDir ?? defaultEnsureRoamingDir
    this.claudeHooks = options.claudeHooks ?? null
    this.agentsSkills = options.agentsSkills
    this.claudeVersion = options.claudeVersion ?? createTerminalVersionProbe()
    this.forkClaudeSession = options.forkClaudeSession ?? defaultForkClaudeSession
    this.hibernateMs = options.hibernateMs ?? TERM_HIBERNATE_DEFAULT_MS
  }

  /** 设置空闲休眠时长（毫秒，0 关闭），对已在运行的终端同样生效；返回生效值。 */
  setHibernate(idleMs: number): { idleMs: number } {
    this.hibernateMs = idleMs
    if (idleMs > 0) {
      for (const term of this.terminals.values()) if (term.agent && term.proc) this.ensureHibernateTimer()
    } else this.stopHibernateTimer()
    return { idleMs }
  }

  private agentLaunchDeps(): AgentLaunchDeps {
    return { ...defaultAgentLaunchDeps(this.env, defaultShell(this.env)), ...this.agentLaunch }
  }

  /** T31：Windows 上换成 ConPTY 解析器（可在内部回退到默认解析器）。 */
  setResolver(resolver: PtyBackendResolver): void {
    this.resolveBackend = resolver
  }

  sendModes?: import('../sendModeHistory').SendModeHistory
  checkpoints?: Pick<WorktreeCheckpoints, 'prepare'>

  busyInWorkspace(matches: (cwd?: string) => boolean) {
    for (const term of this.terminals.values()) {
      if (!term.agent || !term.proc || !matches(term.agentCwd ?? term.cwd)) continue
      if (term.hooks.hasWakeups || !confirmedIdle(this.status(term)) || term.program.root?.state === 'working' ||
          term.program.root?.state === 'blocked' || term.manualInput === 'submitted' || term.chat && !term.chat.canUpgrade) return true
    }
    return false
  }

  setWorkEndedListener(listener: (() => void) | undefined): void {
    this.onWorkEnded = listener
  }

  /** 仍在运行（含启动中）的终端数：daemon 空闲退出判定要计入。 */
  get activeCount(): number {
    let count = this.opening.size
    for (const term of this.terminals.values()) if (term.proc || term.restarting) count++
    return count
  }

  /** 关系图只关心工作中的 Agent，排除普通 Shell、预热、待审批和已退出的终端。 */
  get hasWorkingAgent(): boolean {
    for (const term of this.terminals.values()) {
      if (term.agent && term.proc && !term.closing && this.status(term)?.state === 'working') return true
    }
    return false
  }

  /** 仅用于升级。断线保活等仍按实际存活进程计算。 */
  get blocksUpgrade(): boolean {
    if (this.opening.size) return true
    const now = this.now()
    for (const term of this.terminals.values()) {
      if (term.restarting) return true
      if (!term.proc) continue
      const session = term.agent?.sessionId
      if (!this.hibernateMs || !session || term.agent?.newChat || term.sessionStale || term.closing) return true
      if (term.manualInput || term.proc.pendingWriteBytes() || term.queue?.summary(session, now)) return true
      if (term.chat && !term.chat.canUpgrade) return true
      if (term.upgradeIdleSince === undefined || now - term.upgradeIdleSince < TERM_HIBERNATE_MIN_MS) return true
      if (term.hooks.hasWakeups || term.activity.busy || !confirmedIdle(this.status(term))) return true
      // Hook 可能先于 CLI 的审批面板上报完成。
      if (term.program.root?.state === 'blocked' || term.program.root?.state === 'working') return true
    }
    return false
  }

  async open(req: OpenRequest, ctx: WorkspaceContext): Promise<TermOpenResult> {
    if (this.stopped) throw termError('term_spawn_failed', 'daemon 正在退出')
    if (req.termId) {
      // 同一 termId 视为接回（含已退出、仍在保留期的终端）；正在启动的等它启动完再接回。
      const pendingOpen = this.opening.get(req.termId)
      const existing = this.terminals.get(req.termId) ?? (pendingOpen ? await pendingOpen : undefined)
      if (existing) {
        if (this.terminals.get(existing.id) !== existing) throw termError('term_not_found', `终端已关闭: ${existing.id}`)
        this.subscribe(existing, ctx)
        return { ...this.info(existing), created: false }
      }
    }
    // 桌面与手机可能都刚查到空列表。按项目、配置目录和续接 id 合并并发请求。
    const configDir = req.agent?.runtime?.claudeConfigDir ?? req.env.CLAUDE_CONFIG_DIR ?? this.env.CLAUDE_CONFIG_DIR
    if (req.agent?.kind === 'claude' && req.agent.from && ctx.claudeSessionId) {
      req = { ...req, agent: { ...req.agent, from: ctx.claudeSessionId(req.agent.from, configDir) } }
    }
    const from = req.agent?.kind === 'claude' && !req.agent.fork ? req.agent.from : undefined
    const resumeKey = from && JSON.stringify([prewarmPathKey(req.cwd), configDir, from])
    if (resumeKey) {
      const inFlight = this.resuming.get(resumeKey)
      const existing = inFlight ? await inFlight : [...this.terminals.values()].find((term) =>
        term.chat && !term.chat.ended && term.chat.configDir === configDir && term.agent?.sessionId === from &&
        term.proc && !term.closing && !term.sessionStale && prewarmPathKey(term.cwd) === prewarmPathKey(req.cwd))
      if (existing) {
        if (!existing.proc || existing.closing || existing.agent?.sessionId !== from ||
          this.terminals.get(existing.id) !== existing) throw termError('term_not_found', '终端会话已变化，请重新连接')
        this.subscribe(existing, ctx)
        return { ...this.info(existing), created: false }
      }
    }
    const account = req.accountTerminal && planAccountTerminal(req.accountTerminal, this.agentLaunchDeps())
    if (account) req = { ...req, shell: account.shell, args: account.args, env: account.env, agent: undefined }
    req = this.inheritForkEffort(req)
    // 先领取同 cwd 同规格的隐藏终端；任何失败都回退为正常 spawn，不让打开终端因预热失败而失败。
    const claimed = !account && this.claimPrewarmed(req, ctx)
    if (claimed) return { ...claimed, created: true }
    // 从这里到 opening.set 之间不能有 await，否则同 termId 的并发 open 会各起一个终端。
    let id = req.termId ?? generateTermId(this.randomId)
    while (!req.termId && (this.terminals.has(id) || this.opening.has(id))) id = generateTermId(this.randomId)
    const pending = account ? this.spawn(id, req) : this.openRoamingOrSpawn(id, req)
    this.opening.set(id, pending)
    if (resumeKey) this.resuming.set(resumeKey, pending)
    let term: Terminal
    try {
      term = await pending
    } finally {
      this.opening.delete(id)
      if (resumeKey) this.resuming.delete(resumeKey)
      this.onWorkEnded?.()
    }
    this.subscribe(term, ctx)
    return { ...this.info(term), created: true, ...(account ? { accountCommand: account.accountCommand } : {}) }
  }

  /** CLI 的分支会沿用来源会话的模型，但思考强度回到默认值。来源仍在终端里运行时，把它当前的档位带给分支。 */
  private inheritForkEffort(req: OpenRequest): OpenRequest {
    const { agent } = req
    if (agent?.kind !== 'claude' || !agent.fork || !agent.from) return req
    const source = [...this.terminals.values()].find((term) =>
      term.proc && !term.closing && !term.sessionStale && term.agent?.kind === 'claude' && term.agent.sessionId === agent.from)
    const effort = source?.chat?.currentEffort()
    return effort && TERMINAL_EFFORT_LEVELS.includes(effort) ? { ...req, agent: { ...agent, effort } } : req
  }

  write(termId: string, data: Buffer, shortcut?: boolean): { acceptedBytes: number } {
    return this.writeInput(this.require(termId), data, true, shortcut)
  }

  private chatTarget(params: TerminalChatReadParams) {
    const term = this.require(params.termId)
    if (!term.chat || term.agent?.kind !== 'claude' || term.agent.sessionId !== params.sessionId ||
      (params.projectRoot !== undefined && prewarmPathKey(params.projectRoot) !== prewarmPathKey(term.cwd))) {
      throw termError('term_not_found', '终端会话已变化，请重新连接')
    }
    const live = !!term.proc && !term.closing && !term.restarting && !term.sessionStale
    const writable = live && term.chat.confirmed === params.sessionId
    // 恢复方式和信任菜单可能早于会话确认。除它们之外，确认前不接受任何聊天输入。
    const answerable = writable || (live && !term.chat.confirmed && !!term.chat.decision?.menuOpen)
    return { term, chat: term.chat, writable, answerable }
  }

  chatQueue(params: TerminalQueueParams) {
    const { term, chat, writable } = this.chatTarget(params)
    if (!AGENT_CAPABILITIES.claude.terminalSharedQueue || !term.queue) throw termError('params', '终端会话已变化，请重新连接')
    const turn = writable ? chat.pendingQueueTurn ?? chat.queueBinding(this.status(term)) : undefined
    const queue = term.queue.change(params, this.now(), turn)
    this.broadcast(term, 'term.chatChanged', { termId: term.id, sessionId: params.sessionId })
    // 未订阅该终端的客户端也要知道有消息待发，才能在聊天隐藏或卸载后接手代发。
    if (!term.hidden) this.emitActivity(term)
    return queue
  }

  async chatRead(params: TerminalChatReadParams): Promise<TerminalChatReadResult> {
    const { term, chat } = this.chatTarget(params)
    const cwd = term.agentCwd ?? term.cwd
    const skills = params.includeSkills && AGENT_CAPABILITIES.claude.terminalChatSkills
      ? await terminalSkills(cwd, chat.configDir, term.agentsSkills) : undefined
    let file: string | undefined
    let children: string | undefined
    const readOwnTranscript = () => {
      file = children = undefined
      return readTerminalTranscript(params.sessionId, chat.configDir, params, (main, dir) => { file = main; children = dir },
        undefined, chat.transcriptPath(params.sessionId))
    }
    let transcript = await readOwnTranscript()
    let inherited = false
    const fork = term.forkTranscript
    // 分支写出正文前，用来源的开分支时刻记录补齐聊天。CLI 启动期间也先显示这份只读历史，不必等它确认会话；输入仍须确认后开放。
    const ownsFork = () => !term.sessionStale && (chat.confirmed ? chat.confirmed === params.sessionId : !chat.ended)
    if (fork && !transcript.entries.length && ownsFork()) {
      const history = await readTerminalTranscript(params.sessionId, chat.configDir, params, undefined, fork)
      if (term.forkTranscript !== fork) transcript = await readOwnTranscript()
      else if (!history.unavailable && ownsFork()) {
        transcript = history
        inherited = true
      }
    }
    const { reportedModel: pageModel, reportedEffort, reportedFastMode, ...page } = transcript
    let reportedModel = pageModel
    // 续接历史会话时，首屏可能没有带模型的回复，SessionStart 也可能不带模型并作废先前的读数；增量不会再补。
    // 分支写出自己的记录前，CLI 沿用来源会话的模型，从来源记录读取。
    if (!reportedModel && !page.unavailable && chat.claimModelLookup()) {
      const found = inherited && fork ? await readTerminalModel(fork.sessionId, chat.configDir)
        : await readTerminalModel(params.sessionId, chat.configDir, chat.transcriptPath(params.sessionId))
      if (found) reportedModel = found
      else if (found === undefined) chat.retryModelLookup()
    }
    // 新建会话尚未写入第一条记录时也提供用量入口。增量缺省表示沿用上次读数。
    if (AGENT_CAPABILITIES.claude.terminalChatUsage && (page.reset || (!params.before && !params.after))) {
      page.tokenUsage ??= null
    }
    // 旧版 CLI 用满模型窗口才压缩，不套用默认的自动压缩窗口。
    if (page.tokenUsage && claudeVersionReaches(term.claudeVersion, AUTO_COMPACT_DEFAULT_SINCE) === false) {
      delete page.tokenUsage.autoCompactWindow
    }
    const contextLimits = AGENT_CAPABILITIES.claude.terminalChatUsage ? chat.contextLimits(params.sessionId) : undefined
    const current = this.chatTarget(params)
    if (term !== current.term) throw termError('term_not_found', '终端会话已变化，请重新连接')
    if (!inherited && page.entries.length) delete term.forkTranscript
    // In-turn steers carry their own marker. A steer that opens a new turn
    // and an insertion need a verified submit and a unique transcript entry.
    const live = term.liveMessage
    let confirmed: { id: string; mode: 'insert' | 'steer' } | undefined
    if (!inherited && live?.sessionId === params.sessionId && live.submittedAt !== undefined &&
        (live.skill || chat.submitted === live.sendId)) {
      const at = live.submittedAt
      const matches = page.entries.filter(entry => entry.kind === 'user' && !entry.steering && entry.sentAt &&
        entry.sentAt >= at && entry.sentAt <= at + 30_000 && (entry.imageCount ?? 0) === live.images &&
        (entry.bodyDigest ?? promptDigest(withoutTerminalImageMarkers(entry.text, live.images))) === live.digest)
      if (matches.length === 1) confirmed = { id: matches[0]!.id, mode: live.mode }
      if (matches.length || this.now() > at + 30_000) delete term.liveMessage
    }
    if (!inherited && page.entries.length) this.sendModes?.terminal(params.sessionId, page.entries, confirmed)
    // 回车写出不等于 CLI 已接受。仅用 Hook 确认的本次提交、同一会话、唯一匹配的新记录绑定快照。
    const pending = term.checkpoint
    if (pending && !inherited && pending.sessionId === params.sessionId && chat.submitted === pending.sendId) {
      const recent = page.entries.filter((entry) => entry.kind === 'user' && !entry.steering && entry.sentAt &&
        entry.sentAt >= pending.at && entry.sentAt <= pending.at + 30_000)
      const entry = recent[0]
      if (recent.length === 1 && entry?.kind === 'user' &&
          (entry.bodyDigest ?? promptDigest(withoutTerminalImageMarkers(entry.text, entry.imageCount ?? 0))) === pending.digest) {
        delete term.checkpoint
        await pending.snapshot.bind(entry.id).catch(() => {})
      }
    }
    // 旧版 CLI 或丢失提交事件时，用已确认属于当前会话的用户记录兜底。
    if (term.agent?.newChat && page.entries.some((entry) => entry.kind === 'user')) this.finishNewChat(term)
    if (skills && cwd !== (term.agentCwd ?? term.cwd)) skills.length = 0
    if (skills) chat.bindSkills(skills)
    let watching = false
    if (page.unavailable) term.chatWatch?.close()
    if (file && AGENT_CAPABILITIES.claude.terminalChatEvents && term.proc && term.subscribers.size && !term.closing && !term.sessionStale) {
      const sessionId = params.sessionId
      term.chatWatch ??= new TranscriptWatch(() => {
        if (term.agent?.sessionId === sessionId) this.broadcast(term, 'term.chatChanged', { termId: term.id, sessionId })
      })
      watching = term.chatWatch.follow(file, children)
    }
    const status = this.status(term)
    chat.releaseStale()
    const queueTurn = AGENT_CAPABILITIES.claude.terminalChatQueue ? chat.queueBinding(status) : undefined
    const queue = AGENT_CAPABILITIES.claude.terminalSharedQueue && params.queueVersion
      ? (term.queue ??= new TerminalChatQueue()).read(params.sessionId, this.now()) : undefined
    const model = chat.currentModel(reportedModel)
    const launchModel = chat.launchModelHint
    // 中断没有结束 Hook，不再运行时不返回残留的正文。
    const liveReply = status?.state === 'working' || status?.state === 'blocked' ? term.liveReply.current : undefined
    return { ...page, deliveryCheck: !inherited && AGENT_CAPABILITIES.claude.terminalDeliveryCheck,
      ...(inherited ? { inheritedHistory: true as const } : {}), ...(watching ? { chatEvents: true as const } : {}),
      ...(contextLimits ? { contextLimits } : {}),
      model, ...(launchModel ? { launchModel } : {}),
      effort: chat.currentEffort(reportedEffort), effortRevision: chat.effortRevision, modelIds: true, pathMessages: true,
      permissionCycle: AGENT_CAPABILITIES.claude.terminalPermissionCycle, skills,
      ...(term.fullAccess ? { fullAccess: 'granted' as const } : this.canGrantFullAccess() ? { fullAccess: 'restart' as const } : {}),
      ...(term.processStartedAt !== undefined ? { processStartedAt: term.processStartedAt } : {}),
      fastModeCommand: chat.fastModeCommand, fastMode: chat.currentFastMode(reportedFastMode),
      effortPicker: AGENT_CAPABILITIES.claude.terminalEffortPicker,
      effortCommand: AGENT_CAPABILITIES.claude.terminalEffortCommand,
      ...(chat.effortStatus ? { effortStatus: true as const } : {}),
      commandPicker: AGENT_CAPABILITIES.claude.terminalCommandPicker,
      // 分支写出自己的记录前，页面里是来源会话的消息，不能按它们再分支。
      ...(AGENT_CAPABILITIES.claude.terminalForkFromReply && !inherited ? { forkFromReply: true as const } : {}),
      rewindPicker: AGENT_CAPABILITIES.claude.terminalRewindPicker, sideQuestion: chat.sideQuestion,
      ...(chat.stopTask ? { stopTask: true as const } : {}),
      ...(chat.rewindTo ? { rewindTo: true as const } : {}),
      decision: current.answerable && chat.acceptsNewInput ? chat.decision?.current(status, term.buffer.lastSeq) : undefined,
      ...(term.agent?.newChat ? { newChat: true as const } : {}),
      ...(liveReply ? { liveReply } : {}),
      status, writable: current.writable && chat.acceptsNewInput,
      revision: chat.revision, submitted: chat.submitted,
      ...(chat.stashPrompt ? { stashPrompt: true as const } : {}),
      ...(chat.canClearSentPrompt ? { clearSentPrompt: true as const } : {}),
      ...(chat.liveInput && AGENT_CAPABILITIES.claude.terminalChatSteer ? { steer: true, steerImages: true, steerId: chat.steerId } : {}),
      ...(chat.liveInput && AGENT_CAPABILITIES.claude.terminalChatInsert ? { insert: true, insertId: chat.insertId, clearRestoredPrompt: true } : {}),
      queue: queue?.version === params.queueVersion ? undefined : queue,
      queuePendingTurn: !queueTurn && queue?.sharedTurn && current.writable ? chat.pendingQueueTurn : undefined,
      queueTurn }
  }

  /** 官方 CLI 拒绝以 root 使用放权参数（声明为沙箱的环境除外），不能先结束会话再失败。 */
  private canGrantFullAccess(): boolean {
    return !!AGENT_CAPABILITIES.claude.terminalFullAccessRestart && (this.env.IS_SANDBOX === '1' || process.getuid?.() !== 0)
  }

  /**
   * 用户在聊天里确认完全访问后，结束空闲的 CLI，再在原终端以 `--dangerously-skip-permissions` 续接同一会话
   * （docs/agent-adapters.md §2.2）。这是唯一附带放权参数的入口，CLI 自己的风险确认仍由用户在终端选择。
   */
  async restartFullAccess(params: TerminalChatRestartParams): Promise<Record<string, never>> {
    const idle = () => {
      const { term, chat, writable } = this.chatTarget(params)
      const status = this.status(term)
      if (!writable || !chat.acceptsNewInput || chat.revision !== params.revision || status?.source !== 'hook' ||
        (status.state !== 'idle' && status.state !== 'done') || term.program.root?.state === 'blocked' ||
        !this.canGrantFullAccess()) throw termError('params', '终端状态已变化，请重新选择完全访问')
      return { term, chat, status }
    }
    const { sessionId } = params
    const { chat } = idle()
    let recorded = false
    const page = await readTerminalTranscript(sessionId, chat.configDir, { quick: true }, () => { recorded = true },
      undefined, chat.transcriptPath(sessionId))
    const { term, status } = idle()
    const { agent: launched, env } = term.launch
    const info = term.agent
    const runtime = launched?.runtime ? { runtime: launched.runtime } : {}
    // 还没有消息的会话不能 --resume。沿用原会话 id 重新新建或分支；只写过本地命令的记录已占用该 id，换一个新的。
    // 已完成过回合却读不到记录时仍按续接处理，不能换成空会话。
    const started = recorded ? page.entries.length > 0 || !!page.before : status.state === 'done'
    const agent: TermAgentLaunch = started ? { kind: 'claude', ...runtime, from: sessionId }
      : info?.fork && info.from ? { kind: 'claude', ...runtime, from: info.from, fork: true, ...(info.forkName ? { forkName: info.forkName } : {}),
        ...(launched?.effort ? { effort: launched.effort } : {}) }
        : { kind: 'claude', ...runtime, ...(launched?.model ? { model: launched.model } : {}),
          ...(launched?.effort ? { effort: launched.effort } : {}), ...(info?.newChat ? { newChat: true as const } : {}) }
    // CLI 里 /cd 过的会话按记录所在的项目目录续接，否则 --resume 找不到它。
    const file = chat.transcriptPath(sessionId)
    const project = file && path.basename(path.dirname(file))
    const cwd = [term.cwd, term.agentCwd].find((dir) => dir && dir.replace(/[^a-zA-Z0-9]/g, '-') === project) ?? term.agentCwd ?? term.cwd
    const req: OpenRequest = { cwd, agent, args: [], cols: term.cols, rows: term.rows, env, backend: term.launch.backend }
    // 重启期间另一端续接同一会话时等待结果，不能再起一个 CLI 同时写入。
    const key = JSON.stringify([prewarmPathKey(term.cwd), chat.configDir, sessionId])
    const pending = this.respawnFullAccess(term, req, recorded || started ? undefined : sessionId)
    this.resuming.set(key, pending)
    try {
      await pending
    } finally {
      this.resuming.delete(key)
      this.onWorkEnded?.()
    }
    return {}
  }

  private async respawnFullAccess(term: Terminal, req: OpenRequest, sessionId?: string): Promise<Terminal> {
    const exited = new Promise<PtyExit>((resolve) => { term.restarting = resolve })
    term.proc?.kill()
    const exit = await exited
    try {
      if (term.closing || this.stopped) throw termError('term_exited', '终端已退出')
      return await this.spawn(term.id, req, null, { term, ...(sessionId ? { sessionId } : {}) })
    } catch (error) {
      // 会话记录仍在，按普通退出处理，用户可从列表续接。
      term.restarting = undefined
      this.finishExit(term, exit)
      throw error
    }
  }

  async submitChatInput(params: TerminalChatInputParams) {
    const term = this.terminals.get(params.termId)
    const digest = term?.chat?.checkpointDigest(params)
    if (!this.checkpoints || !digest || !term || term.agent?.sessionId !== params.sessionId) return this.chatInput(params)
    const cwd = term.agentCwd ?? term.cwd
    const snapshot = await this.checkpoints.prepare({ agent: 'claude', threadId: params.sessionId, cwd })
    // 快照读取期间终端可能被接管，仍走原输入版本和屏幕检查。
    const at = this.now()
    const result = this.chatInput(params)
    if (snapshot && cwd === (term.agentCwd ?? term.cwd)) {
      term.checkpoint = { snapshot, at, digest, sessionId: params.sessionId, sendId: params.sendId }
    }
    return result
  }

  chatInput(params: TerminalChatInputParams) {
    try {
      return this.writeChatInput(params)
    } catch (error) {
      // 回车在写入前被拒绝且同一发送 ID 从未写出过，内容一定没有提交，客户端可以放心重发。
      const chat = this.terminals.get(params.termId)?.chat
      if (params.action === 'submit' && chat && !chat.hasWritten(params.sendId) && (error as { code?: unknown }).code === 'params') {
        throw termError('term_input_rejected', (error as Error).message)
      }
      throw error
    }
  }

  /** 客户端核对过的那一帧之后，是否只有不改变面板内容的重绘：任务详情里的运行时长，或等待作答时闪烁的圆点。 */
  private onlyRedrawSince(term: Terminal, seq: number | undefined, harmless: (output: string) => boolean): seq is number {
    if (!seq || seq >= term.buffer.lastSeq) return false
    const { chunks, truncated } = term.buffer.since(seq)
    return !truncated && harmless(Buffer.concat(chunks.map(({ data }) => Buffer.from(data, 'base64'))).toString())
  }

  private writeChatInput(params: TerminalChatInputParams) {
    const { term, chat, writable, answerable } = this.chatTarget(params)
    if (!(params.action === 'respond' ? answerable : writable)) throw termError('params', '终端暂时无法输入，请切到终端检查')
    if (params.action === 'respond') {
      // 同步刷出未下发的输出。任一端已操作、菜单改画或 CLI 正在登录时都不能消费旧卡片。
      this.flush(term)
      const root = term.program.root
      const status = this.status(term)
      if (root?.state === 'blocked' && (root.kind === 'auth' || (root.kind && root.kind !== status?.kind && status?.state === 'blocked'))) {
        throw termError('params', '终端面板已变化，请重新查看')
      }
      // 圆点约每 0.6 秒闪一次，链路往返较慢时核对过的帧总会落后，按最新一帧处理。输入版本仍须一致。
      const lastSeq = term.buffer.lastSeq
      const answer = this.onlyRedrawSince(term, params.decisionSeq, isBulletBlink) ? { ...params, decisionSeq: lastSeq } : params
      const result = chat.input(answer, status, (data) => this.writeInput(term, data, false), lastSeq)
      this.broadcast(term, 'term.chatChanged', { termId: term.id, sessionId: params.sessionId })
      return result
    }
    if (term.program.root?.state === 'blocked') {
      throw termError('params', '终端暂时无法输入，请切到终端检查')
    }
    if (params.action === 'clearRestoredPrompt' || params.action === 'stashPrompt' || params.action === 'clearSentPrompt' ||
      isTerminalPanelAction(params.action)) this.flush(term)
    const seq = params.action === 'taskStop' && this.onlyRedrawSince(term, params.screenSeq, isTaskClockRedraw) ? params.screenSeq : term.buffer.lastSeq
    const at = this.now()
    const result = chat.input(params, this.status(term), (data) => this.writeInput(term, data, false), seq)
    const steer = params.action === 'steer' || params.action === 'steerImage'
    if (params.action === 'insert' || (steer && term.liveMessage?.sendId !== params.sendId)) {
      term.liveMessage = { sessionId: params.sessionId, sendId: params.sendId, mode: steer ? 'steer' : 'insert', images: 0 }
    }
    const live = term.liveMessage
    if (live && live.sendId === params.sendId && live.sessionId === params.sessionId) {
      if (params.action === 'image' || params.action === 'steerImage') live.images++
      if (params.action === 'paste' || params.action === 'skill' || params.action === 'steer') {
        live.digest = result.bodyDigest
        live.skill = params.action === 'skill'
      }
      if (params.action === 'submit') {
        live.digest ??= promptDigest('')
        live.submittedAt = at
      }
    }
    // 输入归属和版本变了，其他端不必等下一次轮询才知道暂时不可写或版本已换。
    this.notifyChat(term)
    return result
  }

  /** CLI 状态栏按会话报告的上下文读数，只更新已绑定该会话的终端。 */
  ingestStatusLine(context: StatusLineContext): void {
    for (const term of this.terminals.values()) {
      if (term.chat && term.agent?.sessionId === context.sessionId && term.chat.updateContextLimits(context)) this.notifyChat(term)
    }
  }

  /** 合并同一时刻的多次变化（连续按键、分段粘贴），只通知一次聊天补读。 */
  private notifyChat(term: Terminal): void {
    if (term.chatNotify) return
    term.chatNotify = setTimeout(() => {
      term.chatNotify = undefined
      const sessionId = term.agent?.sessionId
      if (sessionId && term.chat && !term.closing) this.broadcast(term, 'term.chatChanged', { termId: term.id, sessionId })
    }, CHAT_NOTIFY_MS)
    term.chatNotify.unref?.()
  }

  private writeInput(term: Terminal, data: Buffer, user: boolean, shortcut?: boolean): { acceptedBytes: number } {
    if (!term.proc || term.closing || term.restarting) throw termError('term_exited', '终端已退出')
    if (data.byteLength === 0) return { acceptedBytes: 0 }
    if (term.proc.pendingWriteBytes() + data.byteLength > MAX_WRITE_QUEUE_BYTES) {
      throw termError('term_backpressure', '终端写入积压，请稍后重试')
    }
    const text = data.toString('utf8')
    // 快捷键的正文和回车可能分两次到达，菜单也可能在两帧之间出现。两帧都不能替用户做选择。
    if (user && term.pausedGoalMenu) {
      const reject = () => termError('params', '请先在终端选择是否恢复已暂停的目标，再发送消息')
      if (shortcut) throw reject()
      const enter = text === '\r' || text === '\n'
      if (enter && term.pausedGoalMenu === 'textRejected') {
        term.pausedGoalMenu = 'open'
        throw reject()
      }
      // Codex 0.180.0 单按数字就会确认。旧客户端的数字可能来自快捷键，仍可用方向键和回车选择。
      if (enter || text === '\x1b' || (shortcut === false && (text === '1' || text === '2'))) {
        term.pausedGoalMenu = undefined
        term.codexMenuTail = ''
      } else if (/^\x1b(?:\[|O)[A-D]$/.test(text)) {
        term.pausedGoalMenu = 'open'
      } else if (!isTerminalReply(text) && !/^[\x00-\x1f\x7f]$/.test(text)) {
        // 旧客户端不标记快捷键，即使正文被拒也会继续补发回车。屏蔽下一次回车，方向键重新选择后放行。
        if (!/[\r\n]/.test(text)) term.pausedGoalMenu = 'textRejected'
        throw reject()
      }
    }
    term.activity.input(this.now())
    if (user && isPassiveTerminalInput(text)) term.passiveAt = this.now()
    else {
      term.lastActiveAt = this.now()
      term.passiveAt = undefined
      term.upgradeIdleSince = undefined
      if (user && !isTerminalReply(text)) term.manualInput = text.endsWith('\r') ? 'submitted' : 'draft'
    }
    if (user && term.chat && (!isTerminalReply(text) || /\x1b\[[\d;]*[A-HZ~]/u.test(text))) {
      term.chat.takeOver(text)
      // 在终端里输入后聊天要尽快看到输入归属已换、排队已暂停。
      this.notifyChat(term)
    }
    term.inference.input(text)
    term.hooks.input(text)
    term.proc.write(data)
    if (term.agent) this.refreshStatus(term)
    return { acceptedBytes: data.byteLength }
  }

  resize(termId: string, cols: number, rows: number, ctx: WorkspaceContext): { applied: boolean; cols: number; rows: number } {
    const term = this.require(termId)
    if (!term.proc || term.closing || !term.supportsResize || !term.proc.resize(cols, rows)) {
      return { applied: false, cols: term.cols, rows: term.rows }
    }
    term.cols = cols
    term.rows = rows
    term.passiveAt = this.now()
    // 连续拖动面板会让 CLI 不停重绘，不能当成在工作，否则停手后会误报完成。
    term.activity.input(this.now())
    const evt: TermResizedEvt = { termId, cols, rows, by: ctx.clientId }
    this.broadcast(term, 'term.resized', evt)
    return { applied: true, cols, rows }
  }

  close(termId: string): Record<string, never> {
    const term = this.terminals.get(termId)
    if (!term) return {}
    if (term.proc) {
      // 等退出事件到达后再移除：订阅者还要收到 term.exit。
      term.closing = true
      term.proc.kill()
    } else {
      this.remove(term)
    }
    return {}
  }

  attach(termId: string, sinceSeq: number, ctx: WorkspaceContext): TermAttachResult {
    const term = this.require(termId)
    // 先订阅再取回放：合并器里尚未入缓冲的数据随后以 term.data 下发，seq 不重不漏。
    this.subscribe(term, ctx)
    const plan = planAttach(term.buffer, sinceSeq, term.snapshot)
    return {
      ...this.info(term),
      lastSeq: plan.lastSeq,
      mode: plan.mode,
      truncated: plan.truncated,
      chunks: plan.chunks,
      ...(plan.snapshot ? { snapshot: plan.snapshot } : {}),
    }
  }

  detach(termId: string, ctx: WorkspaceContext): Record<string, never> {
    const term = this.terminals.get(termId)
    if (term?.subscribers.delete(ctx) && !term.subscribers.size) term.chatWatch?.close()
    return {}
  }

  snapshot(termId: string, snapshot: TermSnapshot): { stored: boolean } {
    const term = this.require(termId)
    if (snapshot.seq > term.buffer.lastSeq) throw termError('params', 'snapshot.seq 超过终端当前输出进度')
    if (term.snapshot && term.snapshot.seq > snapshot.seq) return { stored: false }
    term.snapshot = snapshot
    return { stored: true }
  }

  list(ctx?: WorkspaceContext): { terminals: TermInfo[] } {
    if (ctx) this.listen(ctx)
    // 主动关闭后仍等进程退出以发送 term.exit，但终端列表已无需恢复它。
    return { terminals: [...this.terminals.values()].filter((term) => !term.closing && !term.accountTerminal).map((term) => this.info(term)) }
  }

  /** 只读：system.processes 用。terminals 为存活终端，spare 为预热中的隐藏终端 pid。 */
  processRoots(): { terminals: Array<{ termId: string; pid: number | null; cwd: string; agent?: AgentKind }>; spare: number[] } {
    const terminals = [...this.terminals.values()]
      .filter((term) => !term.closing && term.proc !== null)
      .map((term) => ({ termId: term.id, pid: term.pid, cwd: term.cwd, ...(term.agent ? { agent: term.agent.kind } : {}) }))
    const spare: number[] = []
    for (const entries of this.prewarmEntries.values()) {
      for (const entry of entries.values()) if (typeof entry.term?.pid === 'number') spare.push(entry.term.pid)
    }
    for (const term of this.warmups) if (term.proc && term.pid !== null) spare.push(term.pid)
    return { terminals, spare }
  }

  /** daemon 退出时调用：结束全部终端与全部预热条目（PTY 宿主在控制通道断开时也会自行收尾）。 */
  shutdown(): void {
    this.stopped = true
    if (this.activityTimer) clearInterval(this.activityTimer)
    this.activityTimer = null
    this.stopTaskTimer()
    this.stopHibernateTimer()
    for (const term of this.terminals.values()) {
      if (term.flushTimer) clearTimeout(term.flushTimer)
      if (term.retentionTimer) clearTimeout(term.retentionTimer)
      term.chatWatch?.close()
      term.subscribers.clear()
      term.proc?.kill()
    }
    this.terminals.clear()
    for (const term of this.warmups) this.endHidden(term)
    this.clearPrewarm()
    this.claudeHooks?.close()
  }

  /** restart：接着用原终端的 id、输出序号、订阅和排队重新启动 CLI，并开放完全访问。 */
  private async spawn(id: string, req: OpenRequest, prewarmEntry: PrewarmEntry | null = null,
    restart?: { term: Terminal; sessionId?: string }): Promise<Terminal> {
    await this.checkCwd(req.cwd)
    const backend = await this.resolveBackend(req.backend)
    const agent = req.agent
    const launchDeps = this.agentLaunchDeps()
    const executable = agent ? launchDeps.resolveExecutable(agent.kind, agent.runtime ?? {}) : null
    const namedFork = agent?.forkName && AGENT_CAPABILITIES[agent.kind].terminalForkNameSince
    const versionProbe = agent?.kind === 'claude' ? this.claudeVersion : this.piVersion
    const version = namedFork || (agent?.kind === 'claude' && this.claudeHooks)
      ? await versionProbe(executable).catch(() => undefined) : undefined
    const effortStatusSince = AGENT_CAPABILITIES.claude.terminalEffortStatusSince
    const stopTaskSince = AGENT_CAPABILITIES.claude.terminalStopTaskSince
    const rewindToSince = AGENT_CAPABILITIES.claude.terminalRewindToSince
    const agentsPlugin = agent?.kind === 'claude'
      ? await this.agentsSkills?.plugin(version, req.cwd, [], agent.runtime?.claudeConfigDir ?? req.env.CLAUDE_CONFIG_DIR ?? this.env.CLAUDE_CONFIG_DIR) : undefined
    // 启动快时 SessionStart 可能先于 spawn 返回，聊天输入仍需这次会话确认。
    let startup: ClaudeHookEvent | undefined
    let hookTarget: Terminal | null = null
    const hookLease = req.agent?.kind === 'claude' && this.claudeHooks
      ? await this.leaseClaudeHooks(version, (event) => {
        if (hookTarget?.proc) this.onClaudeHook(hookTarget, event)
        else if (!hookTarget && event.name === 'SessionStart') startup = event
      })
      : req.agent?.kind === 'pi' && this.claudeHooks?.leasePi
        ? await this.claudeHooks.leasePi((event) => {
          if (hookTarget?.proc) this.followAgentSession(hookTarget, 'pi', event.sessionId, event.reason === 'startup')
        }).catch(() => null)
        : null
    let plan
    let branchId: string | undefined
    try {
      // CLI 的 --fork-session 和 /branch 只能复制整个会话。从较早的回复分支时先分出会话，再由 CLI 续接；失败时不改为完整分支。
      if (agent?.fork && agent.from && agent.forkAt) {
        branchId = await this.forkClaudeSession(agent.from, { upToMessageId: agent.forkAt, ...(agent.forkName ? { title: agent.forkName } : {}) },
          agent.runtime?.claudeConfigDir ?? req.env.CLAUDE_CONFIG_DIR ?? this.env.CLAUDE_CONFIG_DIR).catch(() => {
          throw termError('term_spawn_failed', '无法从这条回复创建分支，请重新打开对话后重试')
        })
      }
      const cliArgs = prewarmEntry?.cliArgs ?? []
      const extras = hookLease || agentsPlugin || restart || cliArgs.length ? {
        args: [...(hookLease?.args ?? []), ...(agentsPlugin ? ['--plugin-dir', agentsPlugin.dir] : []), ...cliArgs, ...(restart ? ['--dangerously-skip-permissions'] : [])],
        env: hookLease?.env ?? {}, markClaudeExit: agent?.kind === 'claude',
      } : undefined
      const presetId = restart?.sessionId
      plan = agent ? planAgentLaunch(agent, { ...launchDeps, resolveExecutable: () => executable,
        ...(presetId ? { newSessionId: () => presetId } : {}) }, extras, version, branchId) : null
    } catch (error) {
      hookLease?.release()
      throw error
    }
    const shell = plan?.shell ?? req.shell ?? defaultShell(this.env)
    const args = plan?.args ?? req.args
    const claudeConfigDir = plan?.env.CLAUDE_CONFIG_DIR ?? req.env.CLAUDE_CONFIG_DIR ?? this.env.CLAUDE_CONFIG_DIR
    const forkTranscript = agent?.kind === 'claude' && agent.fork && agent.from && !branchId
      ? await captureTerminalForkTranscript(agent.from, claudeConfigDir) : undefined
    let proc: PtyProcess
    try {
      proc = await backend.spawn({
        shell,
        args,
        cwd: req.cwd,
        cols: req.cols,
        rows: req.rows,
        env: buildEnv(this.env, { ...req.env, ...plan?.env }, req.cols, req.rows),
      })
    } catch (error) {
      hookLease?.release()
      throw error
    }
    if (this.stopped) {
      hookLease?.release()
      proc.kill()
      throw termError('term_spawn_failed', 'daemon 正在退出')
    }
    const previous = restart?.term
    if (previous && this.terminals.get(id) !== previous) {
      // 重启期间用户关闭了终端。
      hookLease?.release()
      proc.kill()
      throw termError('term_not_found', `终端已关闭: ${id}`)
    }
    const term: Terminal = {
      id,
      cwd: previous?.cwd ?? req.cwd,
      shell,
      args,
      ...(plan ? { agent: plan.info } : {}),
      backend: proc.backend,
      supportsResize: proc.supportsResize,
      pid: proc.pid,
      // 客户端以启动时刻识别终端，草稿与视图随之保留。
      startedAt: previous?.startedAt ?? this.now(),
      cols: req.cols,
      rows: req.rows,
      proc,
      closing: false,
      buffer: previous?.buffer ?? new TermOutputBuffer(this.bufferBytes !== undefined ? { maxRawBytes: this.bufferBytes } : {}),
      coalescer: new OutputCoalescer(),
      flushTimer: null,
      retentionTimer: null,
      accountTerminal: !!req.accountTerminal,
      subscribers: previous?.subscribers ?? new Set(),
      exit: null,
      exitedAt: null,
      snapshot: previous?.snapshot ?? null,
      launch: req,
      ...(previous ? {
        fullAccess: true as const, processStartedAt: this.now(), agentCwd: previous.agentCwd, queue: previous.queue,
        ...(previous.prewarmed ? { prewarmed: true as const } : {}),
      } : {}),
      hidden: prewarmEntry !== null,
      prewarmEntry,
      activity: new TerminalActivity(),
      inference: new AgentStatusInference(),
      program: new ProgramStatusTracker(),
      hooks: new ClaudeHookTracker(),
      liveReply: new ClaudeLiveReply(),
      ...(agent?.kind === 'claude' ? { chat: new ClaudeTerminalChat(
        claudeConfigDir,
        AGENT_CAPABILITIES.claude.terminalFastMode && claudeVersionReaches(version, '2.1.280') === true,
        // 运行中发送采用具备原生队列操作的 CLI 版本，版本未知只提供本地排队。
        claudeVersionReaches(version, '2.1.275') === true,
        AGENT_CAPABILITIES.claude.terminalSideQuestion && claudeVersionReaches(version, '2.1.331') === true,
        AGENT_CAPABILITIES.claude.terminalChatDecisions && claudeVersionReaches(version, '2.1.331') === true,
        !!effortStatusSince && claudeVersionReaches(version, effortStatusSince) === true,
        AGENT_CAPABILITIES.claude.terminalPromptStash && claudeVersionReaches(version, '2.1.331') === true,
        // 续接或分支沿用原会话配置，只有新建会话才知道本次启动用的模型。
        agent.from ? undefined : agent.model ?? CLAUDE_DEFAULT_MODEL,
        !!stopTaskSince && claudeVersionReaches(version, stopTaskSince) === true,
        !!rewindToSince && claudeVersionReaches(version, rewindToSince) === true,
      ) } : {}),
      forkTranscript,
      hookLease,
      ...(version ? { claudeVersion: version } : {}),
      ...(agentsPlugin ? { agentsSkills: agentsPlugin.skills } : {}),
      statusKey: '',
      lastActiveAt: this.now(),
      urls: new LocalUrlTracker(),
    }
    // 清掉上一个 CLI 的画面和终端模式，新画面从头绘制。
    if (previous) this.emitChunk(term, Buffer.from('\x1bc'))
    hookTarget = term
    if (startup) this.onClaudeHook(term, startup)
    term.statusKey = statusKey(this.status(term))
    // 隐藏终端不进 terminals 表：term.list 看不到，也不能按 id attach/write。
    if (!term.hidden) this.register(term, req.agent)
    proc.onData((chunk) => this.onData(term, chunk))
    proc.onExit((exit) => this.onExit(term, exit))
    if (previous) {
      this.refreshStatus(term, true)
      this.notifyChat(term)
    }
    return term
  }

  private onData(term: Terminal, chunk: Buffer): void {
    if (term.restarting) return
    if (term.watcher) term.watcher(chunk.toString('utf8'))
    const entry = term.prewarmEntry
    if (term.hidden && entry?.key === ROAMING_KEY) this.observeRoaming(entry, term, chunk)
    this.observeOutput(term, chunk)
    for (const ready of term.coalescer.push(chunk)) this.emitChunk(term, ready)
    if (term.coalescer.pendingBytes > 0 && !term.flushTimer) {
      term.flushTimer = setTimeout(() => {
        term.flushTimer = null
        this.flush(term)
      }, this.flushDelayMs)
      term.flushTimer.unref?.()
    }
  }

  /** 读取输出：应答 OSC 7501 查询、更新状态、发现本地地址。隐藏的预热终端也要应答并记录，否则领取后 CLI 不再自报。 */
  private observeOutput(term: Terminal, chunk: Buffer): void {
    if (term.accountTerminal) return
    const menuOpen = term.chat?.decision?.menuOpen
    const text = term.chat?.output(chunk) ?? chunk.toString('utf8')
    // 菜单没有 Hook，也不写会话文件，出现时主动通知聊天补读。
    if (term.chat?.decision?.menuOpen !== menuOpen) this.notifyChat(term)
    if (term.agent?.kind === 'codex' && term.agent.from) {
      // ConPTY 可能在提示词或控制序列中间分帧，保留有限的尾部再去除控制序列。
      term.codexMenuTail = ((term.codexMenuTail ?? '') + text).slice(-4096)
      if (!term.pausedGoalMenu && /Resumepausedgoal\?.*Resumegoal.*Leavepaused/i.test(
        terminalPlainText(term.codexMenuTail).replace(/\s+/g, ''))) term.pausedGoalMenu = 'open'
    }
    const seen = term.program.feed(text)
    if (seen.blocked) term.chat?.blockPicker()
    if (seen.query) this.answerProgramQuery(term)
    let changed = seen.changed
    if (!term.hidden) {
      if (term.agent) {
        if (term.activity.output(this.now()) !== null) changed = true
        if (term.activity.busy) this.ensureActivityTimer()
        if (term.inference.output(term.agent.kind, text, term.activity.busy)) changed = true
      }
      for (const found of term.urls.feed(text)) this.emitUrl(term, found)
    }
    if (changed) this.refreshStatus(term)
    // 状态更新后再判断：CLI 明确停下后自己刷新界面（状态栏、更新提示等）不算有人在用，否则永远等不到休眠。
    if (!term.hidden && !isPassiveRepaint(term.passiveAt, this.now()) && !confirmedStopped(this.status(term))) term.lastActiveAt = this.now()
  }

  /** 应答终端能力查询。直接写 PTY，不经 write()：应答不是用户输入，不能计入 activity.input。 */
  private answerProgramQuery(term: Terminal): void {
    const proc = term.proc
    const reply = Buffer.from(PROGRAM_STATUS_QUERY_REPLY)
    if (!proc || term.closing || proc.pendingWriteBytes() + reply.byteLength > MAX_WRITE_QUEUE_BYTES) return
    try {
      proc.write(reply)
    } catch {
      // PTY 刚好退出：onExit 会收尾，应答丢失无碍
    }
  }

  /**
   * 状态合并：Claude 的 Hook 最及时，收到过就以它为准（OSC 7501 或标题只用来识别中断与 Hook 不覆盖的工作）；
   * 其次是 CLI 自报的记录；否则 Agent 终端退回输出节奏推断，普通终端无状态。
   */
  private status(term: Terminal): TermAgentStatus | undefined {
    const root = term.program.root
    if (term.hooks.active) {
      const secondary: SecondaryActivity = root ? (root.state === 'working' ? 'working' : 'idle')
        : term.inference.title
      const hooked = term.hooks.resolve(secondary)
      if (hooked) {
        // 状态一致时带上 CLI 自报的一行说明
        const msg = root && root.state === hooked.state ? root.msg : undefined
        return { ...hooked, ...(msg ? { msg } : {}), source: 'hook' }
      }
    }
    if (root) return { state: root.state, ...(root.kind ? { kind: root.kind } : {}), ...(root.msg ? { msg: root.msg } : {}), source: 'program' }
    if (term.agent) return { ...term.inference.resolve(term.agent.kind, term.activity.busy), source: 'output' }
    return undefined
  }

  /** 按本次启动的 CLI 版本领取 Hook 登记；版本探测或登记失败都不影响启动。 */
  private async leaseClaudeHooks(version: string | undefined, onEvent: (event: ClaudeHookEvent) => void): Promise<ClaudeHookLease | null> {
    if (!this.claudeHooks) return null
    try {
      return await this.claudeHooks.lease(onEvent, version ? { version } : {})
    } catch {
      return null
    }
  }

  /**
   * Claude Hook 事件：先跟随会话切换，再更新状态。
   * CLI 里 /clear、/resume 会换成另一个会话 id，新 id 由 command 形式的 SessionStart 立即带来（旧版 CLI 随下一次提交等事件到达）；
   * 不跟随的话侧栏仍把终端关联在旧会话上，休眠后也会续接旧会话。SessionEnd 属于被结束的旧会话，不据此切换。
   */
  private onClaudeHook(term: Terminal, event: ClaudeHookEvent): void {
    if (term.restarting) return
    term.hookWatcher?.(event)
    if (event.sessionId && !event.agentId && event.name === 'UserPromptSubmit') this.onThreadReturn?.('claude', event.sessionId)
    if (event.name === 'MessageDisplay') {
      // 只更新聊天里的临时正文，不参与状态、输入归属和会话跟随判断。
      if (event.sessionId === term.agent?.sessionId && term.liveReply.hook(event)) this.notifyChat(term)
      return
    }
    term.liveReply.hook(event)
    const revision = term.chat?.revision
    term.chat?.hook(event)
    // 提交、结束和审批都会换输入版本。会话文件尚未出现或监听未建立时，聊天也据此立即补读。
    if (revision !== term.chat?.revision) this.notifyChat(term)
    this.followAgentCwd(term, event)
    const changed = term.hooks.event(event)
    const id = event.sessionId
    // /clear、/resume 结束了当前会话：新 id 由随后的 SessionStart（或旧版 CLI 的下一次提交）带来。
    if (event.name === 'SessionEnd' && (event.reason === 'clear' || event.reason === 'resume') && id === term.agent?.sessionId) term.sessionStale = true
    if (!event.agentId && event.name !== 'SessionEnd' && this.followAgentSession(term, 'claude', id)) return
    if (term.agent?.newChat && !event.agentId && id === term.agent.sessionId &&
      (event.name === 'UserPromptSubmit' || event.name === 'SessionEnd' ||
        (event.name === 'SessionStart' && event.source === 'resume'))) {
      this.finishNewChat(term)
    } else if (changed) this.refreshStatus(term)
  }

  /** 首发后终端只提供状态和接回入口。即使状态没变，也要通知已连接的客户端移除占位。 */
  private finishNewChat(term: Terminal): void {
    delete term.agent?.newChat
    this.refreshStatus(term, true)
  }

  /**
   * Codex 终端的当前会话由客户端按对话列表推断后告知（Codex 交互式 CLI 不能预先指定会话 id，也没有不改用户配置的 Hook）。
   * 只改仍在运行的 Codex 终端。
   */
  setCodexSession(termId: string, sessionId: string): { applied: boolean } {
    const term = this.terminals.get(termId)
    if (!term?.proc || term.hidden) return { applied: false }
    return { applied: this.followAgentSession(term, 'codex', sessionId) }
  }

  /**
   * 终端里的 CLI 换到另一个会话（Claude 的 /clear、/resume，pi 的 /new、/resume、/fork）：改关联到新会话并随状态下发，
   * 客户端据此移动侧栏标记，空闲休眠后也接续新会话。换绑后不再沿用启动时的 from 与 fork。返回是否换绑。
   */
  private followAgentSession(term: Terminal, kind: AgentKind, id: string | undefined, startup = false): boolean {
    if (term.agent?.kind !== kind || !isAgentSessionId(id) || id === term.agent.sessionId) return false
    const forkName = startup && !term.agent.sessionId ? term.agent.forkName : undefined
    term.chatWatch?.close()
    term.chatWatch = undefined
    delete term.forkTranscript
    term.liveReply.clear()
    term.agent = { kind, sessionId: id, ...(forkName ? { forkName } : {}) }
    delete term.sessionStale
    term.sessionWatcher?.()
    this.refreshStatus(term, true)
    return true
  }

  /**
   * 跟随 CLI 里的 /cd：记下 Claude 上报的当前目录，供客户端解析输出里的相对路径。
   * 只改 agentCwd，不改 cwd：终端仍归属启动它的项目，休眠接续也仍在启动目录。
   */
  private followAgentCwd(term: Terminal, event: ClaudeHookEvent): void {
    const cwd = claudeHookCwd(event)
    if (!cwd) return
    const next = prewarmPathKey(cwd) === prewarmPathKey(term.cwd) ? undefined : cwd
    if (next === term.agentCwd) return
    if (next === undefined) delete term.agentCwd
    else term.agentCwd = next
    if (term.hidden) return
    const status = this.status(term)
    this.emitToListeners('term.activity', {
      termId: term.id,
      busy: status?.state === 'working',
      ...(status ? { status } : {}),
      agentCwd: next ?? term.cwd,
    })
  }

  /** 状态或会话信息变化时才发 term.activity，隐藏终端只同步键。 */
  private refreshStatus(term: Terminal, withAgent = false): void {
    const status = this.status(term)
    if (term.agent?.sessionId && (status?.state === 'blocked' || status?.state === 'error' ||
      (status?.state === 'working' && term.manualInput === 'submitted'))) {
      this.onThreadReturn?.(term.agent.kind, term.agent.sessionId)
    }
    if (status?.backgroundTasks) this.ensureTaskTimer()
    if (confirmedIdle(status)) {
      term.upgradeIdleSince ??= this.now()
    } else {
      term.upgradeIdleSince = undefined
      if (status?.state === 'working' && status.source !== 'output' && term.manualInput === 'submitted') {
        term.manualInput = undefined
      }
    }
    const key = statusKey(status)
    if (!withAgent && key === term.statusKey) return
    // 一轮开始或结束时重新计时，期间的输出可能被当成界面重绘。
    if (key !== term.statusKey) term.lastActiveAt = this.now()
    term.statusKey = key
    if (!term.hidden) this.emitActivity(term, status, withAgent)
  }

  private flush(term: Terminal): void {
    if (term.flushTimer) {
      clearTimeout(term.flushTimer)
      term.flushTimer = null
    }
    const rest = term.coalescer.drain()
    if (rest) this.emitChunk(term, rest)
  }

  private emitChunk(term: Terminal, raw: Buffer): void {
    const chunk = term.buffer.append(raw)
    if (term.subscribers.size === 0) return
    const evt: TermDataEvt = { termId: term.id, seq: chunk.seq, data: chunk.data }
    this.broadcast(term, 'term.data', evt)
  }

  private onExit(term: Terminal, exit: PtyExit): void {
    this.flush(term)
    term.chatWatch?.close()
    term.proc = null
    // 进程已退出：自报状态与忙闲都作废
    term.program.reset()
    term.inference.reset()
    term.hooks.reset()
    term.liveReply.clear()
    term.hookLease?.release()
    term.hookLease = null
    term.activity.busy = false
    if (term.restarting) {
      clearTimeout(term.chatNotify)
      term.chatNotify = undefined
      term.restarting(exit)
      return
    }
    this.finishExit(term, exit)
  }

  private finishExit(term: Terminal, exit: PtyExit): void {
    this.refreshStatus(term)
    term.watcher?.('')
    term.exit = { code: exit.code, signal: exit.signal, ...(term.hibernating ? { reason: 'hibernated' as const } : {}) }
    term.exitedAt = this.now()
    if (term.hidden) {
      // 隐藏终端无人订阅，异常退出只触发退避重试；启动输出随丢弃的条目一起释放。
      const entry = term.prewarmEntry
      term.prewarmEntry = null
      this.dispose(term)
      if (entry && this.prewarmEntries.get(entry.key)?.get(entry.spec) === entry) {
        entry.term = null
        entry.spawning = false
        this.schedulePrewarmRetry(entry)
      }
      return
    }
    const evt: TermExitEvt = { termId: term.id, ...term.exit }
    this.broadcast(term, 'term.exit', evt)
    this.onWorkEnded?.()
    if (this.terminals.get(term.id) !== term) return
    if (term.closing || term.accountTerminal) {
      this.remove(term)
      return
    }
    term.retentionTimer = setTimeout(() => this.remove(term), this.retentionMs)
    term.retentionTimer.unref?.()
  }

  private dispose(term: Terminal): void {
    term.chatWatch?.close()
    term.hookLease?.release()
    term.hookLease = null
    if (term.flushTimer) clearTimeout(term.flushTimer)
    if (term.retentionTimer) clearTimeout(term.retentionTimer)
    clearTimeout(term.chatNotify)
    term.chatNotify = undefined
    term.flushTimer = null
    term.retentionTimer = null
    term.subscribers.clear()
    term.buffer.clear()
    term.snapshot = null
  }

  private remove(term: Terminal): void {
    this.dispose(term)
    if (this.terminals.get(term.id) === term) this.terminals.delete(term.id)
  }

  private listen(ctx: WorkspaceContext): void {
    if (this.listeners.has(ctx)) return
    this.listeners.add(ctx)
    ctx.onClose(() => this.listeners.delete(ctx))
  }

  /** 发给调用过 term.list/open/attach 的全部连接，连接已断开时静默跳过。 */
  private emitToListeners(name: string, payload: TermActivityEvt | TermUrlEvt): void {
    for (const ctx of this.listeners) {
      try {
        ctx.emit(name, payload)
      } catch {
        // 连接已断开：onClose 会把它移出集合。
      }
    }
  }

  private emitUrl(term: Terminal, found: LocalUrl): void {
    this.emitToListeners('term.url', { termId: term.id, url: found.url, host: found.host, port: found.port })
  }

  private emitActivity(term: Terminal, status: TermAgentStatus | undefined = this.status(term), withAgent = false): void {
    const evt: TermActivityEvt = {
      termId: term.id,
      busy: status?.state === 'working',
      ...(status ? { status } : {}),
      ...(withAgent && term.agent ? { agent: { ...term.agent } } : {}),
      ...this.chatQueueInfo(term),
    }
    this.emitToListeners('term.activity', evt)
  }

  /** 输出节奏判定为忙时才需要定时检查静默；与是否发事件无关（有自报状态时事件不变，但推断状态仍要收尾）。 */
  private ensureActivityTimer(): void {
    if (this.activityTimer) return
    this.activityTimer = setInterval(() => this.tickActivity(), ACTIVITY_TICK_MS)
    this.activityTimer.unref?.()
  }

  private tickActivity(): void {
    const now = this.now()
    let busy = false
    for (const term of this.terminals.values()) {
      if (term.activity.tick(now) !== null) this.refreshStatus(term)
      busy ||= term.activity.busy
    }
    if (!busy && this.activityTimer) {
      clearInterval(this.activityTimer)
      this.activityTimer = null
    }
  }

  /** 本轮结束后没有 Hook 上报后台任务结束（如在 /tasks 里停止，或用户中断了被唤醒的一轮），按会话记录补齐。 */
  private ensureTaskTimer(): void {
    if (this.taskTimer || this.stopped) return
    let reading = false
    this.taskTimer = setInterval(() => {
      if (reading) return
      reading = true
      void this.tickTasks().finally(() => { reading = false })
    }, TASK_TICK_MS)
    this.taskTimer.unref?.()
  }

  private stopTaskTimer(): void {
    if (this.taskTimer) clearInterval(this.taskTimer)
    this.taskTimer = null
  }

  private async tickTasks(): Promise<void> {
    const waiting = [...this.terminals.values()].filter((term) => term.proc && term.hooks.awaitingTasks)
    if (!waiting.length) this.stopTaskTimer()
    await Promise.all(waiting.map(async (term) => {
      const sessionId = term.agent?.sessionId
      if (!term.chat || !sessionId) return
      const found = await readTerminalTaskEnds(sessionId, term.chat.configDir, term.chat.transcriptPath(sessionId), term.taskEnds)
      if (!found || !term.proc || term.agent?.sessionId !== sessionId) return
      term.taskEnds = found.cursor
      if (term.hooks.endTasks(found.ended)) this.refreshStatus(term)
    }))
  }

  /** 终端对外可见：进入列表，空闲计时从此刻开始。 */
  private register(term: Terminal, launch: OpenRequest['agent']): void {
    // 预热时还不知道用户从哪里打开，领取后与冷启动统一标记。切换会话时随 agent 一起清掉。
    if (launch?.newChat && !launch.from && term.agent) term.agent.newChat = true
    term.lastActiveAt = this.now()
    // 预热进程在领取前可能已经空闲了很久。
    term.upgradeIdleSince = confirmedIdle(this.status(term)) ? term.lastActiveAt : undefined
    this.terminals.set(term.id, term)
    if (term.agent) this.ensureHibernateTimer()
  }

  private ensureHibernateTimer(): void {
    if (this.hibernateTimer || this.hibernateMs <= 0 || this.stopped) return
    this.hibernateTimer = setInterval(() => this.tickHibernate(), HIBERNATE_TICK_MS)
    this.hibernateTimer.unref?.()
  }

  private stopHibernateTimer(): void {
    if (this.hibernateTimer) clearInterval(this.hibernateTimer)
    this.hibernateTimer = null
  }

  /** 结束空闲过久的 Agent 终端；终端保留在列表里直到保留期结束，客户端看到退出原因。 */
  private tickHibernate(): void {
    const now = this.now()
    let live = false
    for (const term of this.terminals.values()) {
      if (!term.agent || !term.proc) continue
      const status = this.status(term)
      // 结束 CLI 会连同后台任务一起终止。
      if (term.sessionStale || term.hooks.hasWakeups || status?.backgroundTasks) {
        live = true
        continue
      }
      const candidate = {
        agent: true,
        hidden: term.hidden,
        alive: true,
        closing: term.closing,
        state: status?.state,
        lastActiveAt: term.lastActiveAt,
      }
      if (shouldHibernate(candidate, now, this.hibernateMs)) {
        term.hibernating = true
        term.proc.kill()
      } else live = true
    }
    if (!live) this.stopHibernateTimer()
  }

  private subscribe(term: Terminal, ctx: WorkspaceContext): void {
    this.listen(ctx)
    term.subscribers.add(ctx)
    if (this.watchedContexts.has(ctx)) return
    this.watchedContexts.add(ctx)
    // 连接断开只取消订阅，终端继续运行等待接回。
    ctx.onClose(() => {
      for (const t of this.terminals.values()) {
        if (t.subscribers.delete(ctx) && !t.subscribers.size) {
          t.chatWatch?.close()
          if (t.accountTerminal) this.close(t.id)
        }
      }
    })
  }

  private broadcast(term: Terminal, name: string, payload: TermDataEvt | TermExitEvt | TermResizedEvt | TermErrorEvt | TerminalChatChangedEvt): void {
    for (const ctx of term.subscribers) {
      try {
        ctx.emit(name, payload)
      } catch {
        // 单个连接写失败不影响其他订阅者；连接关闭时会自行清理订阅。
      }
    }
  }

  private require(termId: string): Terminal {
    const term = this.terminals.get(termId)
    if (!term) throw termError('term_not_found', `终端不存在: ${termId}`)
    return term
  }

  private info(term: Terminal): TermInfo {
    const status = this.status(term)
    const urls = term.urls.recent()
    return {
      termId: term.id,
      cwd: term.cwd,
      shell: term.shell,
      args: [...term.args],
      pid: term.pid,
      backend: term.backend,
      supportsResize: term.supportsResize,
      alive: term.proc !== null || !!term.restarting,
      ...(term.chat ? { terminalChat: true } : {}),
      ...(term.exit ? { exit: { ...term.exit } } : {}),
      lastSeq: term.buffer.lastSeq,
      cols: term.cols,
      rows: term.rows,
      startedAt: term.startedAt,
      ...(term.exitedAt !== null ? { exitedAt: term.exitedAt } : {}),
      ...(term.agent ? { agent: { ...term.agent } } : {}),
      ...(status ? { status, busy: status.state === 'working' } : {}),
      ...(urls.length > 0 ? { urls } : {}),
      ...(term.prewarmed ? { prewarmed: true as const } : {}),
      ...(term.agentCwd ? { agentCwd: term.agentCwd } : {}),
      ...this.chatQueueInfo(term),
    }
  }

  private chatQueueInfo(term: Terminal): { chatQueue?: TermChatQueueSummary } {
    const chatQueue = term.chat && term.agent?.kind === 'claude' ? term.queue?.summary(term.agent.sessionId, this.now()) : undefined
    return chatQueue ? { chatQueue } : {}
  }

  /** 声明式预热：对该 cwd 算差集，立即结束不再需要的条目，异步补齐缺少的条目。 */
  prewarm(req: TermPrewarmParams): TermPrewarmResult {
    if (this.stopped) return { ready: 0, preparing: 0 }
    const at = this.now()
    const all = this.prewarmTargets(req)
    if (req.cwd === undefined) {
      // 连接预热不占项目名额，也不能撤掉手机或桌面已声明的项目终端。
      if ((this.agentLaunch.platform ?? process.platform) !== 'win32' || !this.roamingDir) return { ready: 0, preparing: 0 }
      this.declareRoaming(ROAMING_KEY, all, at)
      return all.length ? this.prewarmCounts(ROAMING_KEY) : { ready: 0, preparing: 0 }
    }
    const key = prewarmPathKey(req.cwd)
    // 可切换目录的 CLI 交给跨项目条目，其余仍按项目预热。
    const roamingTargets = this.roamingDir ? all.filter((target) => isRoamingAgent(target.agent)) : []
    const targets = this.roamingDir ? all.filter((target) => !isRoamingAgent(target.agent)) : all
    const plan = planDeclarations(this.declarationStates(), {
      key,
      cwd: req.cwd,
      specs: targets.map((target) => target.spec),
      at,
    })
    for (const closed of new Set(plan.closedKeys)) this.closePrewarmCwd(closed)
    // 其他 cwd 的启动计划对象留在原声明里，纯逻辑只负责规格与声明时刻。
    const plansByKey = new Map<string, PrewarmTarget[]>()
    for (const decl of this.prewarmDeclarations.values()) plansByKey.set(decl.key, decl.plans)
    const nextKeys = new Set(plan.declarations.map((decl) => decl.key))
    for (const stored of [...this.prewarmDeclarations.keys()]) {
      if (stored !== ROAMING_KEY && !nextKeys.has(stored)) this.closePrewarmCwd(stored)
    }
    for (const state of plan.declarations) {
      const previous = this.prewarmDeclarations.get(state.key)
      if (previous?.expireTimer) clearTimeout(previous.expireTimer)
      // 未重新声明的 cwd 只续上剩余寿命，避免计时器与 isExpired 判定不一致。
      const remaining = Math.min(PREWARM_TTL_MS, Math.max(0, PREWARM_TTL_MS - (at - state.declaredAt)))
      const expireTimer = setTimeout(() => this.expirePrewarm(state.key, state.declaredAt), remaining)
      expireTimer.unref?.()
      this.prewarmDeclarations.set(state.key, {
        key: state.key,
        cwd: state.cwd,
        plans: state.key === key ? targets : plansByKey.get(state.key) ?? [],
        declaredAt: state.declaredAt,
        expireTimer,
      })
    }
    this.declareRoaming(key, roamingTargets, at)
    // 空集合已清除该 cwd 的声明与全部条目。
    if (nextKeys.has(key)) this.syncPrewarmEntries(key, req.cwd, targets)
    const local = nextKeys.has(key) ? this.prewarmCounts(key) : { ready: 0, preparing: 0 }
    const roaming = roamingTargets.length ? this.prewarmCounts(ROAMING_KEY) : { ready: 0, preparing: 0 }
    return { ready: local.ready + roaming.ready, preparing: local.preparing + roaming.preparing }
  }

  /** 按声明对某个键的条目算差集：结束多余的，重试失败的，补齐缺少的。 */
  private syncPrewarmEntries(key: string, cwd: string, targets: PrewarmTarget[]): void {
    const wanted = targets.map((target) => target.spec)
    const existing = [...(this.prewarmEntries.get(key)?.keys() ?? [])]
    const diff = diffSpecs(wanted, existing)
    for (const spec of diff.remove) {
      const entry = this.prewarmEntries.get(key)?.get(spec)
      if (entry) this.dropPrewarmEntry(entry)
    }
    for (const spec of diff.keep) {
      const entry = this.prewarmEntries.get(key)?.get(spec)
      if (!entry) continue
      // 下次声明给失败或在途的条目一次全新机会：退避计数归零并立即重试。
      entry.failures = 0
      if (!entry.term?.proc && !entry.spawning) {
        if (entry.retryTimer) clearTimeout(entry.retryTimer)
        entry.retryTimer = null
        this.startPrewarm(entry)
      }
    }
    for (const target of targets) {
      if (!diff.add.includes(target.spec)) continue
      this.startPrewarm(this.createPrewarmEntry(key, target, cwd))
    }
  }

  private roamingDirReady: Promise<boolean> | null = null
  private initializingRoaming: PrewarmDeclaration | undefined

  /** 跨项目条目随任一项目的声明续期；全部项目撤销后宽限一段时间再结束。 */
  private declareRoaming(ownerKey: string, targets: PrewarmTarget[], at: number): void {
    const dir = this.roamingDir
    if (!dir) return
    if (targets.length === 0) {
      this.releaseRoaming(ownerKey)
      return
    }
    this.roaming.owners.add(ownerKey)
    if (this.roaming.graceTimer) clearTimeout(this.roaming.graceTimer)
    this.roaming.graceTimer = null
    const previous = this.prewarmDeclarations.get(ROAMING_KEY)
    if (previous?.expireTimer) clearTimeout(previous.expireTimer)
    const expireTimer = setTimeout(() => this.expirePrewarm(ROAMING_KEY, at), PREWARM_TTL_MS)
    expireTimer.unref?.()
    const declaration = { key: ROAMING_KEY, cwd: dir, plans: targets, declaredAt: at, expireTimer }
    this.prewarmDeclarations.set(ROAMING_KEY, declaration)
    this.initializingRoaming = declaration
    const directoryReady = this.roamingDirReady ??= this.ensureRoamingDir(dir).then(() => true, () => false)
    void directoryReady.then((ok) => {
      if (!ok && this.roamingDirReady === directoryReady) {
        // 目录不可用时下次声明再试。
        this.roamingDirReady = null
      }
      if (this.initializingRoaming === declaration) this.initializingRoaming = undefined
      if (!ok || this.stopped || this.prewarmDeclarations.get(ROAMING_KEY) !== declaration) return
      this.syncPrewarmEntries(ROAMING_KEY, dir, targets)
    })
  }

  private releaseRoaming(ownerKey: string): void {
    this.roaming.owners.delete(ownerKey)
    if (this.roaming.owners.size > 0 || this.roaming.graceTimer || !this.prewarmDeclarations.has(ROAMING_KEY)) return
    this.roaming.graceTimer = setTimeout(() => {
      this.roaming.graceTimer = null
      if (this.roaming.owners.size === 0) this.closePrewarmCwd(ROAMING_KEY)
    }, ROAMING_GRACE_MS)
    this.roaming.graceTimer.unref?.()
  }

  private prewarmTargets(req: TermPrewarmParams): PrewarmTarget[] {
    const launches = new Map(req.agents.map((agent) => [agentSpec(agent), agent]))
    return desiredSpecs(req.shell, req.agents).map((spec) => {
      const agent = launches.get(spec)
      return agent ? { spec, agent } : { spec }
    })
  }

  private declarationStates(): PrewarmDeclarationState[] {
    // 跨项目条目不占项目数量上限，单独续期。
    return [...this.prewarmDeclarations.values()].filter((decl) => decl.key !== ROAMING_KEY).map((decl) => ({
      key: decl.key,
      cwd: decl.cwd,
      specs: decl.plans.map((plan) => plan.spec),
      declaredAt: decl.declaredAt,
    }))
  }

  private prewarmCounts(key: string): TermPrewarmResult {
    const entries = [...(this.prewarmEntries.get(key)?.values() ?? [])]
    const ready = entries.filter((entry) => !!entry.term?.proc && !entry.spawning).length
    return { ready, preparing: entries.length - ready }
  }

  private createPrewarmEntry(key: string, target: PrewarmTarget, cwd: string): PrewarmEntry {
    let entries = this.prewarmEntries.get(key)
    if (!entries) {
      entries = new Map()
      this.prewarmEntries.set(key, entries)
    }
    const entry: PrewarmEntry = {
      key,
      spec: target.spec,
      cwd: this.prewarmDeclarations.get(key)?.cwd ?? cwd,
      ...(target.agent ? { agent: target.agent } : {}),
      term: null,
      spawning: false,
      failures: 0,
      retryTimer: null,
    }
    entries.set(target.spec, entry)
    return entry
  }

  private startPrewarm(entry: PrewarmEntry): void {
    if (this.stopped || !this.isPrewarmEntryCurrent(entry) || entry.spawning || entry.term?.proc) return
    entry.spawning = true
    // 重试时不能沿用上一进程的输入提示符。
    entry.tail = ''
    entry.promptAt = undefined
    entry.lastOutputAt = undefined
    // 只用官方公开参数启动 CLI；预热全程不向 PTY 写入任何输入。
    const req: OpenRequest = {
      cwd: this.prewarmDeclarations.get(entry.key)?.cwd ?? entry.cwd,
      args: [],
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      env: {},
      backend: 'auto',
      ...(entry.agent ? { agent: entry.agent } : {}),
    }
    void this.spawn(`pw-${this.randomId()}`, req, entry).then(
      (term) => {
        entry.spawning = false
        if (!this.isPrewarmEntryCurrent(entry)) {
          term.proc?.kill()
          this.dispose(term)
          return
        }
        // spawn 与回调之间若已退出，onExit 已安排退避重试。
        if (term.proc) entry.term = term
      },
      () => {
        entry.spawning = false
        if (this.isPrewarmEntryCurrent(entry)) this.schedulePrewarmRetry(entry)
      },
    )
  }

  private schedulePrewarmRetry(entry: PrewarmEntry): void {
    if (!this.isPrewarmEntryCurrent(entry)) return
    entry.term = null
    entry.failures += 1
    const delay = prewarmRetryDelay(entry.failures)
    if (delay === null) {
      // 退避用尽：移除条目，等下次声明再补齐。
      this.dropPrewarmEntry(entry)
      return
    }
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null
      if (this.isPrewarmEntryCurrent(entry)) this.startPrewarm(entry)
    }, delay)
    entry.retryTimer.unref?.()
  }

  private hasValidDeclaration(key: string): boolean {
    const decl = this.prewarmDeclarations.get(key)
    return !!decl && !isExpired(decl.declaredAt, this.now())
  }

  private isPrewarmEntryCurrent(entry: PrewarmEntry): boolean {
    return !this.stopped &&
      this.prewarmEntries.get(entry.key)?.get(entry.spec) === entry &&
      this.hasValidDeclaration(entry.key)
  }

  private dropPrewarmEntry(entry: PrewarmEntry): void {
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    entry.retryTimer = null
    const entries = this.prewarmEntries.get(entry.key)
    if (entries?.get(entry.spec) === entry) {
      entries.delete(entry.spec)
      if (entries.size === 0) this.prewarmEntries.delete(entry.key)
    }
    const term = entry.term
    entry.term = null
    if (!term) return
    // 断开关联后退出回调不会再安排重试。
    term.prewarmEntry = null
    if (term.proc) {
      term.closing = true
      term.proc.kill()
    }
    this.dispose(term)
  }

  private closePrewarmCwd(key: string): void {
    if (key === ROAMING_KEY) {
      this.initializingRoaming = undefined
      this.roaming.owners.clear()
      if (this.roaming.graceTimer) clearTimeout(this.roaming.graceTimer)
      this.roaming.graceTimer = null
    } else {
      this.releaseRoaming(key)
    }
    const decl = this.prewarmDeclarations.get(key)
    if (decl?.expireTimer) clearTimeout(decl.expireTimer)
    this.prewarmDeclarations.delete(key)
    const entries = this.prewarmEntries.get(key)
    if (!entries) return
    this.prewarmEntries.delete(key)
    for (const entry of entries.values()) this.dropPrewarmEntry(entry)
  }

  private expirePrewarm(key: string, declaredAt: number): void {
    if (this.prewarmDeclarations.get(key)?.declaredAt !== declaredAt) return
    this.closePrewarmCwd(key)
  }

  private clearPrewarm(): void {
    this.initializingRoaming = undefined
    this.roaming.owners.clear()
    if (this.roaming.graceTimer) clearTimeout(this.roaming.graceTimer)
    this.roaming.graceTimer = null
    for (const decl of this.prewarmDeclarations.values()) {
      if (decl.expireTimer) clearTimeout(decl.expireTimer)
    }
    this.prewarmDeclarations.clear()
    for (const [key, entries] of this.prewarmEntries) {
      for (const entry of entries.values()) {
        if (entry.retryTimer) clearTimeout(entry.retryTimer)
        entry.retryTimer = null
        const term = entry.term
        entry.term = null
        if (!term) continue
        term.prewarmEntry = null
        if (term.proc) {
          term.closing = true
          term.proc.kill()
        }
        this.dispose(term)
      }
      this.prewarmEntries.delete(key)
    }
  }

  /** 领取同 cwd 同规格的存活隐藏终端；任何失败都返回 null，由 open 走正常 spawn。 */
  private claimPrewarmed(req: OpenRequest, ctx: WorkspaceContext): TermInfo | null {
    // 自定义 shell/args/env/backend 改变启动计划；from/fork 是一次性会话，都不领取。
    if (this.stopped) return null
    if (req.shell !== undefined || req.args.length > 0 || Object.keys(req.env).length > 0 || req.backend !== 'auto') return null
    const spec = claimSpec(req.agent)
    if (!spec) return null
    try {
      const key = prewarmPathKey(req.cwd)
      const entries = this.prewarmEntries.get(key)
      const entry = entries?.get(spec)
      if (!entries || !entry) return null
      if (entry.spawning) return null
      const term = entry.term
      if (!term?.proc || term.closing) {
        // 条目进程已退出：丢弃失效条目、补位，term.open 回退为正常 spawn。
        this.dropPrewarmEntry(entry)
        if (this.hasValidDeclaration(key)) {
          this.startPrewarm(this.createPrewarmEntry(key, { spec, ...(entry.agent ? { agent: entry.agent } : {}) }, entry.cwd))
        }
        return null
      }
      const resized = term.supportsResize
        ? term.proc.resize(req.cols, req.rows)
        : term.cols === req.cols && term.rows === req.rows
      if (!resized && (req.cols !== term.cols || req.rows !== term.rows)) return null
      const id = req.termId ?? generateTermId(this.randomId)
      if (!req.termId && (this.terminals.has(id) || this.opening.has(id))) return null
      // 原子领取：先移出预热集合，再转成正常终端。
      entries.delete(spec)
      if (entries.size === 0) this.prewarmEntries.delete(key)
      if (entry.retryTimer) {
        clearTimeout(entry.retryTimer)
        entry.retryTimer = null
      }
      term.prewarmEntry = null
      term.hidden = false
      term.id = id
      term.cols = req.cols
      term.rows = req.rows
      // Codex 终端转对话按启动时间匹配会话；领取时刻才是用户可见的启动时间。
      term.startedAt = this.now()
      term.prewarmed = true
      this.register(term, req.agent)
      // 声明仍有效时立即异步补一个同规格条目。
      if (this.hasValidDeclaration(key)) {
        this.startPrewarm(this.createPrewarmEntry(key, { spec, ...(entry.agent ? { agent: entry.agent } : {}) }, entry.cwd))
      }
      this.subscribe(term, ctx)
      return this.info(term)
    } catch {
      return null
    }
  }

  /** 跨项目条目的启动输出：记录静止时刻；专用目录的信任提示自动确认一次，登录类提示标记为需用户处理。 */
  private observeRoaming(entry: PrewarmEntry, term: Terminal, chunk: Buffer): void {
    entry.lastOutputAt = this.now()
    entry.tail = `${entry.tail ?? ''}${terminalPlainText(chunk.toString('utf8'))}`.slice(-4000)
    if (!entry.trustAnswered && isTrustPrompt(entry.tail)) {
      // 等菜单渲染完成再按键，确认的是 QingCode 专用空目录，不是用户项目。
      // 新版默认选中「否」，回车会退出 CLI，只剩外层 Shell；先把光标移到「是」再回车。
      if (!entry.trustTimer) {
        entry.trustTimer = setTimeout(() => {
          entry.trustTimer = undefined
          if (!term.proc || term.closing || term.prewarmEntry !== entry || entry.trustAnswered) return
          const key = roamingTrustKey(entry.tail ?? '')
          if (key === '\r') {
            entry.trustAnswered = true
            entry.tail = ''
          } else if (!key || (entry.trustMoves = (entry.trustMoves ?? 0) + 1) > ROAMING_TRUST_MAX_MOVES) {
            entry.trustAnswered = true
            entry.blocked = true
            return
          }
          term.proc.write(Buffer.from(key))
        }, ROAMING_SUBMIT_DELAY_MS)
        entry.trustTimer.unref?.()
      }
      return
    }
    if (needsUser(entry.tail)) entry.blocked = true
    if (entry.promptAt === undefined && hasRoamingInputPrompt(entry.tail)) entry.promptAt = entry.lastOutputAt
  }

  /** 可用于本次打开的跨项目条目；条件与同目录领取一致，再加上目录能安全写进切换命令。 */
  private roamingCandidate(req: OpenRequest): RoamingCandidate | null {
    // 预热的 CLI 只能用 /branch 复制整个会话，从较早的回复分支时不领取。
    if (this.stopped || !this.roamingDir || !isRoamingAgent(req.agent) || req.agent?.forkAt) return null
    if (req.shell !== undefined || req.args.length > 0 || Object.keys(req.env).length > 0 || req.backend !== 'auto') return null
    const resumeSpec = roamingResumeSpec(req.agent)
    const spec = claimSpec(req.agent) ?? resumeSpec
    const command = roamingCdCommand(req.cwd)
    if (!spec || !command) return null
    const entries = this.prewarmEntries.get(ROAMING_KEY)
    const entry = entries?.get(spec)
    if (entry?.blocked) return null
    // 首次声明先准备专用目录，再创建条目。这段时间打开终端也应等待对应的预热进程。
    const initializing = this.initializingRoaming
    if (!entry && (this.prewarmDeclarations.get(ROAMING_KEY) !== initializing ||
      !initializing?.plans.some((plan) => plan.spec === spec))) return null
    if (!resumeSpec || !req.agent?.from) return { entries, entry, spec, command }
    // 续接与分支都要靠 SessionStart 确认换了会话；没登记它（旧版 CLI、Hook 不可用）就不领取，直接冷启动。
    if (entry?.term && !entry.term.hookLease?.sessionStart) return null
    // 分支还要在原会话里提交 `/branch`；版本过低或未知的 CLI 没有该命令，仍按 --fork-session 冷启动。
    if (req.agent.fork && entry?.term &&
      claudeVersionReaches(entry.term.claudeVersion, ROAMING_BRANCH_FIRST_VERSION) !== true) return null
    return {
      entries, entry, spec, command,
      resume: {
        sessionId: req.agent.from,
        command: roamingResumeCommand(req.agent.from),
        ...(req.agent.fork ? { branch: true as const } : {}),
      },
    }
  }

  /** 跨项目条目仍在准备专用目录、启动或输出尚未静止。 */
  private roamingPending({ entry }: RoamingCandidate): boolean {
    return !entry || entry.spawning || (!!entry.term?.proc && !entry.term.closing)
  }

  /** 每个跨项目规格只允许一个请求等待预热，其他并发请求直接启动，避免逐个等待补位。 */
  private async openRoamingOrSpawn(id: string, req: OpenRequest): Promise<Terminal> {
    let candidate = this.roamingCandidate(req)
    if (!candidate || this.roamingWaiters.has(candidate.spec)) return this.spawn(id, req)
    // 插件只在启动时加载，跨项目预热的 CLI 没有目标项目的 .agents 技能，改为在项目里直接启动。
    if (this.agentsSkills && req.agent?.kind === 'claude') {
      if (await this.agentsSkills.hasProjectSkills(req.cwd)) return this.spawn(id, req)
      candidate = this.roamingCandidate(req)
      if (!candidate || this.roamingWaiters.has(candidate.spec)) return this.spawn(id, req)
    }
    const reserved = this.reserveRoaming(candidate)
    if (reserved) return this.relocateOrSpawn(id, req, reserved)
    // 新终端聊天直接启动项目里的 CLI，避免等跨项目预热超时后才启动。
    // 分支领取后还要依次切目录、续接、分支，再等预热只会更慢；直接启动可先显示来源历史。
    if (req.agent?.fork || (req.agent?.newChat && !req.agent.from)) return this.spawn(id, req)

    const { spec } = candidate
    this.roamingWaiters.add(spec)
    try {
      for (let waited = 0; waited < ROAMING_WAIT_MS && candidate && this.roamingPending(candidate); waited += ROAMING_WAIT_POLL_MS) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, ROAMING_WAIT_POLL_MS)
          timer.unref?.()
        })
        candidate = this.roamingCandidate(req)
        const ready = candidate && this.reserveRoaming(candidate)
        if (ready) return this.relocateOrSpawn(id, req, ready)
      }
    } finally {
      this.roamingWaiters.delete(spec)
    }
    return this.spawn(id, req)
  }

  /** 专用目录里的 CLI 已画出界面且输出静止，可以输入。 */
  private roamingReady(entry: PrewarmEntry, term: Terminal): boolean {
    const now = this.now()
    // 启动初期只有控制序列、界面未渲染时也会短暂静止，此时输入的 /cd 会丢失，必须等到有可见文字。
    const tail = entry.tail ?? ''
    const prompt = hasRoamingInputPrompt(tail)
    // ConPTY 的状态栏重绘会打断静止计时。会话和输入框都确认后，从首个提示符算起。
    const confirmed = term.backend === 'conpty' && term.chat?.confirmed && term.chat.confirmed === term.agent?.sessionId
    const since = prompt && confirmed ? entry.promptAt : entry.lastOutputAt
    const quietMs = prompt ? ROAMING_PROMPT_QUIET_MS : ROAMING_QUIET_MS
    if (since === undefined || now - since < quietMs || now - term.startedAt < ROAMING_MIN_AGE_MS) return false
    return hasVisibleText(tail)
  }

  /**
   * 定时额度预热：在专用空目录启动一个隐藏的官方交互式 CLI，提交一句固定提示词，等这一轮结束后退出。
   * Claude 默认不启用 SDK，定时任务也不得自动启用（docs/agent-adapters.md §2.1），因此走终端。
   * 不领取也不影响终端预热的条目；登录、审批等提示都不代答。
   */
  async warmupClaude({ runtime, prompt, signal, onCompleted }: ClaudeWarmupOptions): Promise<ClaudeWarmupOutcome> {
    const dir = this.roamingDir
    if (!dir || this.stopped) return 'unavailable'
    const entry: PrewarmEntry = {
      key: ROAMING_KEY, spec: 'warmup', cwd: dir, term: null, spawning: false, failures: 0, retryTimer: null,
      cliArgs: ['--permission-mode', 'plan'],
    }
    let term: Terminal
    try {
      await this.ensureRoamingDir(dir)
      term = await this.spawn(`wu-${this.randomId()}`, {
        cwd: dir, args: [], cols: DEFAULT_COLS, rows: DEFAULT_ROWS, env: {}, backend: 'auto', agent: { kind: 'claude', runtime },
      }, entry)
    } catch {
      return 'unavailable'
    }
    this.warmups.add(term)
    let submitted = false
    let result: ClaudeWarmupOutcome | undefined
    term.hookWatcher = (event) => {
      if (event.agentId) return
      if (event.name === 'UserPromptSubmit') submitted = true
      else if (!submitted) return
      else if (event.name === 'StopFailure') result ??= event.error === 'rate_limit' ? 'rateLimited' : 'turnFailed'
      // 弹出审批说明模型已经回应，额度窗口已开始计时；不代答，直接结束。
      else if (event.name === 'Stop' || event.name === 'PermissionRequest') result ??= 'completed'
    }
    const alive = () => !!term.proc && !term.closing && !term.chat?.ended && !signal.aborted && !this.stopped
    const until = async (done: () => boolean, timeoutMs: number): Promise<boolean> => {
      for (let waited = 0; waited < timeoutMs; waited += ROAMING_WAIT_POLL_MS) {
        if (done() || !alive()) break
        await this.delay(ROAMING_WAIT_POLL_MS)
      }
      return done()
    }
    try {
      // 没有 Hook 就无法确认提交和结束，不发送会消耗额度的提示词。
      if (!term.hookLease) return 'unavailable'
      // 必须看到输入框：升级提示等其他界面静止时不能按回车。
      const ready = await until(() => !!entry.blocked ||
        (hasRoamingInputPrompt(entry.tail ?? '') && this.roamingReady(entry, term)), WARMUP_READY_TIMEOUT_MS)
      if (!alive()) return 'exited'
      if (entry.blocked) return 'needsUser'
      if (!ready) return 'unavailable'
      // 提示词与回车分两次写：同一块写入会被当成粘贴，回车只换行不提交。
      term.proc!.write(Buffer.from(prompt))
      await this.delay(ROAMING_SUBMIT_DELAY_MS)
      if (!alive()) return 'exited'
      term.proc!.write(Buffer.from('\r'))
      if (!await until(() => submitted, WARMUP_SUBMIT_TIMEOUT_MS)) return alive() ? 'unconfirmed' : 'exited'
      if (!await until(() => result !== undefined, WARMUP_TURN_TIMEOUT_MS)) return alive() ? 'timeout' : 'exited'
      if (result === 'completed') await onCompleted?.()
      return result!
    } finally {
      this.warmups.delete(term)
      this.endHidden(term)
    }
  }

  /** 结束隐藏终端，不再触发预热重试。 */
  private endHidden(term: Terminal): void {
    term.prewarmEntry = null
    term.hookWatcher = undefined
    if (term.proc) {
      term.closing = true
      term.proc.kill()
    }
    this.dispose(term)
  }

  /** 取出一个已就绪的跨项目条目。 */
  private reserveRoaming({ entries, entry, spec, command, resume }: RoamingCandidate): ReservedRoaming | null {
    if (!entries || !entry) return null
    const term = entry.term
    if (entry.spawning || !term?.proc || term.closing || !this.roamingReady(entry, term)) return null
    entries.delete(spec)
    if (entries.size === 0) this.prewarmEntries.delete(ROAMING_KEY)
    if (entry.retryTimer) clearTimeout(entry.retryTimer)
    entry.retryTimer = null
    // 断开关联：之后的退出不再触发预热重试。
    term.prewarmEntry = null
    if (this.hasValidDeclaration(ROAMING_KEY)) {
      this.startPrewarm(this.createPrewarmEntry(ROAMING_KEY, { spec, ...(entry.agent ? { agent: entry.agent } : {}) }, entry.cwd))
    }
    return { term, command, ...(resume ? { resume } : {}) }
  }

  /** 切到目标目录并确认；失败则结束该进程，在目标目录正常启动。 */
  private async relocateOrSpawn(id: string, req: OpenRequest, reserved: ReservedRoaming): Promise<Terminal> {
    const { term, resume } = reserved
    let moved = false
    let branched: string | null = null
    let forkTranscript: TerminalForkTranscript | undefined
    try {
      moved = await this.relocate(term, reserved.command, req)
      // 续接：目录切换成功后再换到原会话；失败同样结束该进程、冷启动续接。
      if (moved && resume) moved = await this.resumeIn(term, resume)
      if (moved && resume?.branch) {
        // 与冷启动一致：分支前记下来源记录的末尾，首条新消息写出前用它补齐聊天历史。
        forkTranscript = await captureTerminalForkTranscript(resume.sessionId, term.chat?.configDir).catch(() => undefined)
        branched = await this.branchIn(term, resume.sessionId)
        moved = branched !== null
      }
    } catch {
      moved = false
    }
    term.watcher = undefined
    term.sessionWatcher = undefined
    if (moved && term.proc && !term.closing && !this.stopped) {
      term.hidden = false
      term.id = id
      term.cwd = req.cwd
      // 预热目录里上报的目录不属于目标项目；之后的 Hook 会带来切换后的目录。
      delete term.agentCwd
      // 与冷启动 --resume / --fork-session 的元数据一致，客户端据 from 与 fork 识别续接还是分支。
      if (resume && req.agent) {
        term.agent = {
          kind: req.agent.kind,
          sessionId: branched ?? resume.sessionId,
          from: resume.sessionId,
          ...(branched ? { fork: true as const } : {}),
          ...(branched && req.agent.forkName ? { forkName: req.agent.forkName } : {}),
        }
        // 会话跟随时会清掉它，等分支确认后再记上。
        if (branched && forkTranscript) term.forkTranscript = forkTranscript
      }
      term.cols = req.cols
      term.rows = req.rows
      term.startedAt = this.now()
      term.prewarmed = true
      this.register(term, req.agent)
      return term
    }
    if (term.proc) {
      term.closing = true
      term.proc.kill()
    }
    this.dispose(term)
    return this.spawn(id, req)
  }

  /** 在已切到目标目录的 CLI 里输入 `/resume <id>`，等 SessionStart 带回该会话 id。 */
  private async resumeIn(term: Terminal, resume: { sessionId: string; command: string }): Promise<boolean> {
    const proc = term.proc
    if (!proc || term.closing) return false
    const confirmed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), ROAMING_RESUME_TIMEOUT_MS)
      timer.unref?.()
      const done = (ok: boolean) => {
        clearTimeout(timer)
        resolve(ok)
      }
      term.sessionWatcher = () => {
        if (term.agent?.sessionId === resume.sessionId) done(true)
      }
      // 进程退出时 onExit 以空串调用 watcher。
      term.watcher = () => {
        if (!term.proc) done(false)
      }
    })
    proc.write(Buffer.from(resume.command))
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, ROAMING_SUBMIT_DELAY_MS)
      timer.unref?.()
    })
    if (!term.proc || term.closing) return false
    term.proc.write(Buffer.from('\r'))
    return confirmed
  }

  /**
   * 在已续接原会话的 CLI 里输入 `/branch`，等 SessionStart 带回另一个会话 id；返回新会话 id，失败返回 null。
   * `/branch` 不接受参数，新会话名由 CLI 自行按原标题加「(Branch)」生成。
   */
  private async branchIn(term: Terminal, from: string): Promise<string | null> {
    if (!term.proc || term.closing) return null
    // 刚换完会话，界面还在重绘；等输出静止再提交，免得命令落在重绘之间。
    await this.waitQuiet(term, ROAMING_BRANCH_QUIET_MS, ROAMING_BRANCH_QUIET_TIMEOUT_MS)
    if (!term.proc || term.closing) return null
    const branched = new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), ROAMING_BRANCH_TIMEOUT_MS)
      timer.unref?.()
      const done = (id: string | null) => {
        clearTimeout(timer)
        resolve(id)
      }
      term.sessionWatcher = () => {
        const id = term.agent?.sessionId
        if (id && id !== from) done(id)
      }
      // 进程退出时 onExit 以空串调用 watcher。
      term.watcher = () => {
        if (!term.proc) done(null)
      }
    })
    term.proc.write(Buffer.from(ROAMING_BRANCH_COMMAND))
    await this.delay(ROAMING_SUBMIT_DELAY_MS)
    if (!term.proc || term.closing) return null
    term.proc.write(Buffer.from('\r'))
    return branched
  }

  /** 等输出静止 quietMs（或到 timeoutMs 上限）；期间占用 watcher，进程退出立即返回。 */
  private waitQuiet(term: Terminal, quietMs: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let quiet: ReturnType<typeof setTimeout>
      const deadline = setTimeout(() => done(), timeoutMs)
      deadline.unref?.()
      const done = () => {
        clearTimeout(deadline)
        clearTimeout(quiet)
        term.watcher = undefined
        resolve()
      }
      const rearm = () => {
        quiet = setTimeout(done, quietMs)
        quiet.unref?.()
      }
      rearm()
      term.watcher = () => {
        if (!term.proc) return done()
        clearTimeout(quiet)
        rearm()
      }
    })
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
    })
  }

  private async relocate(term: Terminal, command: string, req: OpenRequest): Promise<boolean> {
    const proc = term.proc
    if (!proc) return false
    if (term.supportsResize ? proc.resize(req.cols, req.rows) : term.cols === req.cols && term.rows === req.rows) {
      term.cols = req.cols
      term.rows = req.rows
    }
    let text = ''
    const confirmed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), ROAMING_CD_TIMEOUT_MS)
      timer.unref?.()
      term.watcher = (chunk) => {
        if (!term.proc) {
          clearTimeout(timer)
          resolve(false)
          return
        }
        text = `${text}${terminalPlainText(chunk)}`.slice(-20000)
        if (roamingMoveConfirmed(text, req.cwd)) {
          clearTimeout(timer)
          resolve(true)
        } else if (isMoveTrustPrompt(text)) {
          // 目标项目未信任：CLI 停在信任菜单，等满超时只会白白拖慢新建。立即放弃，在项目里冷启动，由用户在启动菜单里选择。
          clearTimeout(timer)
          resolve(false)
        }
      }
    })
    // 命令与回车分两次写：同一块写入会被当成粘贴，回车只换行不提交。
    proc.write(Buffer.from(command))
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, ROAMING_SUBMIT_DELAY_MS)
      timer.unref?.()
    })
    if (!term.proc || term.closing) return false
    term.proc.write(Buffer.from('\r'))
    return confirmed
  }
}
