// Claude 终端的 Hook 状态：经官方 `--settings` 只为本次启动的 CLI 登记 HTTP Hook，
// 由 Claude 在提交、调用工具、请求审批、提问与结束时主动上报，比标题与屏幕推断及时。
// 思路参考 Orca（MIT）：src/main/agent-hooks 的 Hook 优先、OSC 7501 与标题兜底，
// 以及 claude-terminal-interrupt 的「Esc 后转为空闲即中断」，按本项目需要大幅简化。
// 合规：Hook 只读取事件名与少量字段，响应永远为空，不做审批决定、不改输入（docs/agent-adapters.md §2.2 R7）。
// 日志约束：Hook 负载含提示词、工具参数与输出，本文件不输出任何日志。
import path from 'node:path'
import { isBackgroundCommand } from '@qn/protocol'
import type { ClaudeMessageDelta } from './claudeLiveReply'
import type { TermAgentBlockKind, TermAgentState } from './types'

/** 以 HTTP Hook 登记的事件；工具相关事件用 `*` 匹配全部工具。Claude 不对 SessionStart 发 HTTP Hook，它另走 command Hook（见 claudeSessionStartHook.ts）。 */
export const CLAUDE_HOOK_EVENTS = [
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Elicitation',
  'ElicitationResult',
  'Stop',
  'StopFailure',
  'MessageDisplay',
] as const
type ClaudeHttpHookEventName = (typeof CLAUDE_HOOK_EVENTS)[number]
export type ClaudeHookEventName = ClaudeHttpHookEventName | 'SessionStart'

/**
 * 各事件最早出现的 CLI 版本（取自 Orca 记录的 CLI 枚举，MIT）。
 * 旧版 CLI 遇到不认识的事件会作废整份设置，连用户自己的 Hook 一起失效，因此知道版本时按此过滤。
 */
const CLAUDE_HOOK_EVENT_FIRST_VERSIONS: Record<ClaudeHookEventName, string> = {
  PreToolUse: '1.0.23',
  PostToolUse: '1.0.23',
  Notification: '1.0.23',
  Stop: '1.0.31',
  UserPromptSubmit: '1.0.53',
  SessionStart: '1.0.62',
  SessionEnd: '1.0.85',
  PermissionRequest: '2.0.45',
  PostToolUseFailure: '2.0.56',
  Elicitation: '2.1.63',
  ElicitationResult: '2.1.63',
  StopFailure: '2.1.78',
  MessageDisplay: '2.1.152',
}

/** command Hook 的 exec 形式（command + args，不经 Shell）自此版本起可用；SessionStart 依赖它，避免各平台 Shell 引号差异。 */
export const CLAUDE_HOOK_EXEC_FORM_FIRST_VERSION = '2.1.139'

/** 解析 x.y.z；不是版本号时返回 null。 */
function versionParts(version: string | undefined): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

/** version ≥ floor；版本未知时返回 null。 */
export function claudeVersionReaches(version: string | undefined, floor: string): boolean | null {
  const have = versionParts(version)
  const need = versionParts(floor)
  if (!have || !need) return null
  for (let i = 0; i < 3; i++) if (have[i] !== need[i]) return have[i]! > need[i]!
  return true
}

const MATCHER_EVENTS = new Set<ClaudeHookEventName>(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Elicitation'])

/** 令牌放在 PTY 环境变量里，由 Claude 填进请求头；设置文件本身不含令牌。 */
export const CLAUDE_HOOK_TOKEN_ENV = 'QINGCODE_HOOK_TOKEN'
export const CLAUDE_HOOK_HEADER = 'x-qingcode-hook'
/** Claude 等待 Hook 响应的上限（秒）：daemon 卡住时也不拖慢 CLI。 */
const HOOK_TIMEOUT_S = 3

/** SessionStart 的 command Hook（exec 形式）。 */
export type ClaudeCommandHook = { type: 'command'; command: string; args: string[]; timeout: number }

/**
 * 本次启动的 CLI 登记哪些 Hook：
 * - 版本未知（找不到可执行文件或探测失败）：维持原有 HTTP 事件，不登记 SessionStart；
 * - 版本已知：只登记该版本认得的事件，达到 exec 形式版本且有可用命令时再登记 SessionStart。
 */
export function claudeHookPlan(version: string | undefined, sessionStartAvailable: boolean): { events: ClaudeHttpHookEventName[]; sessionStart: boolean } {
  const known = versionParts(version) !== null
  const events = known
    ? CLAUDE_HOOK_EVENTS.filter((name) => claudeVersionReaches(version, CLAUDE_HOOK_EVENT_FIRST_VERSIONS[name]))
    // 版本未知时不登记较新的 MessageDisplay，避免旧版 CLI 作废整份设置。
    : CLAUDE_HOOK_EVENTS.filter((name) => name !== 'MessageDisplay')
  const sessionStart = sessionStartAvailable && claudeVersionReaches(version, CLAUDE_HOOK_EXEC_FORM_FIRST_VERSION) === true
  return { events, sessionStart }
}

/** 生成传给 `claude --settings` 的设置：每个事件 POST 到本机 daemon 的 `/claude/<事件名>`；SessionStart 另用 command Hook。 */
export function claudeHookSettings(
  port: number,
  options: { events?: readonly ClaudeHttpHookEventName[]; sessionStart?: ClaudeCommandHook } = {},
): { hooks: Record<string, unknown[]> } {
  const hooks: Record<string, unknown[]> = {}
  if (options.sessionStart) hooks.SessionStart = [{ hooks: [options.sessionStart] }]
  for (const name of options.events ?? CLAUDE_HOOK_EVENTS) {
    const hook = {
      type: 'http',
      url: `http://127.0.0.1:${port}/claude/${name}`,
      timeout: HOOK_TIMEOUT_S,
      headers: { 'X-QingCode-Hook': `$${CLAUDE_HOOK_TOKEN_ENV}` },
      allowedEnvVars: [CLAUDE_HOOK_TOKEN_ENV],
    }
    hooks[name] = [MATCHER_EVENTS.has(name) ? { matcher: '*', hooks: [hook] } : { hooks: [hook] }]
  }
  return { hooks }
}

export function isClaudeHookEvent(name: string): name is ClaudeHookEventName {
  return name === 'SessionStart' || (CLAUDE_HOOK_EVENTS as readonly string[]).includes(name)
}

/** 状态判断需要的字段；其余负载（提示词、工具参数与输出）一律丢弃。 */
export type ClaudeHookEvent = {
  name: ClaudeHookEventName
  toolName?: string
  /** 子 Agent 的事件带 agent_id：它的工具调用不代表主会话的状态 */
  agentId?: string
  notificationType?: string
  /** SessionEnd 的原因：clear、resume、logout、prompt_input_exit 等 */
  reason?: string
  /** SessionStart 的来源：startup、resume、clear、compact */
  source?: string
  model?: string
  effort?: string
  /** 事件所属会话；CLI 里 /clear、/resume 后换成新会话，据此让终端跟随 */
  sessionId?: string
  /** CLI 当前工作目录；CLI 里 /cd 后随之变化，客户端据此解析输出里的相对路径 */
  cwd?: string
  /** 主会话当前的会话文件。只用来定位要读取的文件，读取前仍按官方目录布局核对。 */
  transcriptPath?: string
  /** StopFailure 的官方错误类型，如 rate_limit、authentication_failed */
  error?: string
  /** Stop 时仍在后台运行的任务 id，不含 Artifact 监听；旧版 CLI 不带此字段，空数组表示确实没有 */
  backgroundTasks?: string[]
  /** backgroundTasks 中的命令和监视 */
  backgroundCommands?: string[]
  /** 只有会话内的定时器会随 PTY 退出而丢失。丢弃 Hook 里的计划正文。 */
  sessionCrons?: number
  /** PostToolUse 刚转入后台的命令 id */
  backgroundTask?: string
  /** MessageDisplay 的一批回复正文，只在内存中用于聊天提前显示 */
  delta?: ClaudeMessageDelta
}

const ARTIFACT_WATCH_PREFIX = 'live updates for artifact '

/**
 * Claude 发布 Artifact 后会自动监听它的更新，监听随会话常驻，不代表还有工作在进行。
 * SDK 用 ambient 标记这类任务，Stop Hook 没有该字段，只能按 CLI 的固定说明识别（2.1.351 实测）。
 * 用户发起的监视任务（带命令、MCP 服务器或其他说明）照常计入。
 */
function isArtifactWatch(task: Record<string, unknown>): boolean {
  return task.type === 'monitor' && task.command === undefined && task.server === undefined &&
    typeof task.description === 'string' && task.description.startsWith(ARTIFACT_WATCH_PREFIX)
}

/** 任务 id 只用来计数，并与会话记录里的结束通知对应。类型只用来区分命令，说明只用于排除 Artifact 监听，都不保留。 */
function backgroundTaskIds(value: unknown): Pick<ClaudeHookEvent, 'backgroundTasks' | 'backgroundCommands'> | undefined {
  if (!Array.isArray(value)) return undefined
  const backgroundTasks: string[] = []
  const backgroundCommands: string[] = []
  for (const task of value as unknown[]) {
    if (typeof task !== 'object' || task === null) continue
    const record = task as Record<string, unknown>
    const id = stringField(record.id)
    if (!id || isArtifactWatch(record)) continue
    backgroundTasks.push(id)
    if (typeof record.type === 'string' && isBackgroundCommand(record.type)) backgroundCommands.push(id)
  }
  return { backgroundTasks, ...(backgroundCommands.length ? { backgroundCommands } : {}) }
}

const FIELDS = { toolName: 'tool_name', agentId: 'agent_id', notificationType: 'notification_type', reason: 'reason', source: 'source', sessionId: 'session_id' } as const

function stringField(value: unknown, max = 200): string | undefined {
  return typeof value === 'string' && value && value.length <= max ? value : undefined
}

/** 目录比其他字段长，单独放宽上限。 */
const MAX_CWD_LENGTH = 4096
// 截断时按 JSON 字符串字面量取 cwd：Windows 路径里的反斜杠是转义形式。
const CWD_LITERAL_RE = /"cwd"\s*:\s*("(?:[^"\\\x00-\x1f]|\\.){1,4096}")/

/**
 * 从 Hook 请求体取出需要的字段。完整收到的 JSON 直接解析；过大被截断时（如读取大文件后的 PostToolUse），
 * 只在 tool_input 之前的公共字段里按字面查找，避免把工具参数里的同名文字当成字段。
 */
export function parseClaudeHookBody(name: ClaudeHookEventName, body: string, complete: boolean): ClaudeHookEvent {
  const event: ClaudeHookEvent = { name }
  if (complete) {
    try {
      const parsed: unknown = JSON.parse(body)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>
        for (const [key, field] of Object.entries(FIELDS)) {
          const value = stringField(record[field])
          if (value) event[key as keyof typeof FIELDS] = value
        }
        const model = name === 'SessionStart' && stringField(record.model, 256)
        if (model) event.model = model
        // 只取完整 Hook 的顶层实际档位。工具输入、输出也可能包含同名字段。
        const effort = record.effort
        if (record.agent_id == null && effort && typeof effort === 'object' && 'level' in effort) {
          const level = stringField(effort.level)
          if (level && /^(?:low|medium|high|xhigh|max)$/u.test(level)) event.effort = level
        }
        const cwd = stringField(record.cwd, MAX_CWD_LENGTH)
        if (cwd) event.cwd = cwd
        const transcript = record.agent_id == null ? stringField(record.transcript_path, MAX_CWD_LENGTH) : undefined
        if (transcript) event.transcriptPath = transcript
        // 只取错误类型。工具失败事件的同名字段是工具输出，不读取。
        const error = name === 'StopFailure' ? stringField(record.error, 64) : undefined
        if (error && /^[a-z_]+$/.test(error)) event.error = error
        const tasks = name === 'Stop' ? backgroundTaskIds(record.background_tasks) : undefined
        if (tasks) Object.assign(event, tasks)
        if (name === 'Stop' && Array.isArray(record.session_crons)) event.sessionCrons = record.session_crons.length
        const response = name === 'PostToolUse' ? record.tool_response : undefined
        if (response && typeof response === 'object' && 'backgroundTaskId' in response) {
          const task = stringField(response.backgroundTaskId)
          if (task) event.backgroundTask = task
        }
        if (name === 'MessageDisplay') {
          const messageId = stringField(record.message_id)
          const { index, delta } = record
          if (messageId && typeof delta === 'string' && typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < 100_000) {
            event.delta = { messageId, index, text: delta }
          }
        }
      }
      return event
    } catch {
      // 不是合法 JSON：按截断处理
    }
  }
  const cut = body.indexOf('"tool_input"')
  const head = cut === -1 ? body : body.slice(0, cut)
  for (const [key, field] of Object.entries(FIELDS)) {
    const match = new RegExp(`"${field}"\\s*:\\s*"([^"\\\\]{1,200})"`).exec(head)
    if (match?.[1]) event[key as keyof typeof FIELDS] = match[1]
  }
  const literal = CWD_LITERAL_RE.exec(head)?.[1]
  if (literal) {
    try {
      const cwd = stringField(JSON.parse(literal), MAX_CWD_LENGTH)
      if (cwd) event.cwd = cwd
    } catch {
      // 转义不完整：忽略
    }
  }
  return event
}

/** 会话层面的事件才反映 /cd 后的目录；工具事件可能带着 Bash 里临时 cd 的目录，子 Agent 也有自己的目录。 */
const CWD_EVENTS = new Set<ClaudeHookEventName>(['SessionStart', 'UserPromptSubmit', 'Stop'])

/** 从 Hook 事件取 CLI 当前目录；不是会话层面事件、来自子 Agent 或不是目标机绝对路径时返回 undefined。 */
export function claudeHookCwd(event: ClaudeHookEvent, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!event.cwd || event.agentId || !CWD_EVENTS.has(event.name)) return undefined
  if (/[\x00-\x1f]/.test(event.cwd)) return undefined
  const p = platform === 'win32' ? path.win32 : path.posix
  return p.isAbsolute(event.cwd) ? event.cwd : undefined
}

const ASK_USER_QUESTION = 'AskUserQuestion'

/** 终端标题或 OSC 7501 给出的另一路活动判断；null 表示无从判断。 */
export type SecondaryActivity = 'working' | 'idle' | null

// eslint-disable-next-line no-control-regex
// 含 DECRPM（`\x1b[?2026;2$y`）、SGR 鼠标（`\x1b[<0;10;5M`）和 DCS 应答（XTVERSION、DECRQSS）。
const TERMINAL_REPLY_RE = /^(?:\x1b\[[\d;?<>=$]*[A-Za-z~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/

/**
 * xterm 自动回给程序的查询应答（光标位置、设备属性、颜色）、焦点进出与方向键都是转义序列，
 * 不代表用户回到终端处理了结果。
 */
export function isTerminalReply(data: string): boolean {
  return TERMINAL_REPLY_RE.test(data)
}

/** 一个 Claude 终端的 Hook 状态。没有收到过 Hook（旧版 CLI、被策略禁用）时 resolve 返回 null，退回其他来源。 */
export class ClaudeHookTracker {
  private state: TermAgentState | null = null
  private kind: TermAgentBlockKind | undefined
  /** 用户在运行或等待途中按了键：Esc/Ctrl+C 可能中断这一轮，回车或数字键可能回答了对话框 */
  private pending: 'answer' | 'interrupt' | null = null
  /** 仍在后台运行的任务。Stop 带来完整列表；中断没有 Stop，靠 PostToolUse 补记；结束由会话记录告知（见 endTasks）。 */
  private tasks: ReadonlySet<string> = new Set()
  /** 其中的命令和监视，可能含已结束的，计数时以 tasks 为准。 */
  private commands: ReadonlySet<string> = new Set()
  private crons = 0

  get hasWakeups(): boolean { return this.crons > 0 }
  /** 完成后另一路也已停下：此后再显示运行中就不是这一轮的收尾 */
  private settled = false
  /** 完成并停下后 CLI 又忙过一阵，但没有新的 Hook 事件，回到完成时不算新结果 */
  private repeat = false

  get active(): boolean {
    return this.state !== null
  }

  /** 本轮已停下，但还有后台任务没结束：此时没有 Hook，需要读会话记录得知结束。 */
  get awaitingTasks(): boolean {
    return this.tasks.size > 0 && this.state !== 'working' && this.state !== 'blocked'
  }

  /** 会话记录里已结束的任务；有变化时返回 true。 */
  endTasks(ended: ReadonlySet<string>): boolean {
    const left = [...this.tasks].filter((id) => !ended.has(id))
    if (left.length === this.tasks.size) return false
    this.tasks = new Set(left)
    return true
  }

  /** 读入一个 Hook 事件；状态可能变化时返回 true。 */
  event(event: ClaudeHookEvent): boolean {
    const before = this.key()
    const sub = Boolean(event.agentId)
    if (event.name === 'SessionEnd') this.crons = 0
    else if (!sub && event.sessionCrons !== undefined) this.crons = event.sessionCrons
    if (event.name === 'SessionEnd') this.tasks = new Set()
    else if (event.backgroundTasks && !sub) {
      this.tasks = new Set(event.backgroundTasks)
      this.commands = new Set(event.backgroundCommands)
    } else if (event.backgroundTask) {
      this.tasks = new Set([...this.tasks, event.backgroundTask])
      this.commands = new Set([...this.commands, event.backgroundTask])
    }
    switch (event.name) {
      case 'SessionStart':
        // 压缩在同一会话里继续，状态由后续事件决定；启动、/clear、/resume 后都在等输入。
        if (event.source !== 'compact') this.set('idle')
        break
      case 'SessionEnd':
        // /clear 结束旧会话后立即开始新会话，回到空闲。
        this.set('idle')
        break
      case 'UserPromptSubmit':
        this.set('working')
        break
      case 'PreToolUse':
        // 后台子 Agent 在主会话结束后仍会调用工具，不能把已完成改回运行中。
        if (sub) break
        if (event.toolName === ASK_USER_QUESTION) this.set('blocked', 'question')
        else this.set('working')
        break
      case 'PostToolUse':
      case 'PostToolUseFailure':
        if (!sub) this.set('working')
        break
      case 'PermissionRequest':
        // 子 Agent 请求审批同样要等用户处理。
        this.set('blocked', event.toolName === ASK_USER_QUESTION ? 'question' : 'permission')
        break
      case 'Notification':
        if (this.state !== 'working' && this.state !== 'blocked') break
        if (event.notificationType === 'permission_prompt' && this.state !== 'blocked') this.set('blocked', 'permission')
        else if (event.notificationType === 'elicitation_dialog') this.set('blocked', 'question')
        break
      case 'Elicitation':
        this.set('blocked', 'question')
        break
      case 'ElicitationResult':
        this.set('working')
        break
      case 'Stop':
        this.set('done')
        break
      case 'StopFailure':
        if (!sub) this.set('error')
        break
    }
    // 中断正在运行的工具会先补发 PostToolUseFailure，此时仍要等另一路证实中断。
    const toolEnded = event.name === 'PostToolUse' || event.name === 'PostToolUseFailure'
    if (!(toolEnded && this.pending === 'interrupt')) this.pending = null
    return this.key() !== before
  }

  /** 记录用户输入，等标题或 OSC 7501 证实后再改状态（见 resolve）。 */
  input(data: string): void {
    if (this.state !== 'working' && this.state !== 'blocked') return
    if (data === '\x1b' || data === '\x03') this.pending = 'interrupt'
    else if (this.state === 'blocked' && /[\r\d]/.test(data) && !isTerminalReply(data)) this.pending = 'answer'
  }

  /**
   * 合并另一路活动判断：
   * - 按 Esc/Ctrl+C 中断时 Claude 不发 Stop，另一路转为空闲即视为中断，回到空闲；
   * - 审批通过后工具运行期间没有 Hook，另一路转为工作即视为已回答；
   * - Hook 认为空闲或完成、另一路却在工作（如手动 /compact、切换思考强度、后台任务唤醒），显示运行中。
   *   真正的一轮会以 Stop 收尾；没有 Stop 就回到完成时带 repeat，避免客户端把旧结果再提醒一次。
   */
  resolve(secondary: SecondaryActivity): { state: TermAgentState; kind?: TermAgentBlockKind; backgroundTasks?: number; backgroundCommands?: number; repeat?: true } | null {
    if (this.state === null) return null
    if (this.pending === 'interrupt' && (this.state === 'working' || this.state === 'blocked') && secondary === 'idle') {
      this.set('idle')
      this.pending = null
    } else if (this.pending === 'answer' && this.state === 'blocked' && secondary === 'working') {
      this.set('working')
      this.pending = null
    }
    if ((this.state === 'idle' || this.state === 'done') && secondary === 'working') {
      // Stop 常早于标题转为空闲，停下之前的运行中仍属于刚结束的这一轮。
      if (this.settled) this.repeat = true
      return { state: 'working' }
    }
    if (this.state === 'done') this.settled = true
    const repeat = this.repeat ? { repeat: true as const } : {}
    if (this.awaitingTasks) {
      const commands = this.commandCount
      return { state: this.state, backgroundTasks: this.tasks.size, ...(commands ? { backgroundCommands: commands } : {}), ...repeat }
    }
    return this.state === 'blocked' && this.kind ? { state: 'blocked', kind: this.kind } : { state: this.state, ...repeat }
  }

  /** CLI 退出：清空，之后若用户在同一 Shell 里手动再开 Claude 则退回推断。 */
  reset(): void {
    this.state = null
    this.kind = undefined
    this.pending = null
    this.tasks = new Set()
    this.commands = new Set()
    this.crons = 0
    this.settled = this.repeat = false
  }

  private set(state: TermAgentState, kind?: TermAgentBlockKind): void {
    this.state = state
    this.kind = state === 'blocked' ? kind : undefined
    this.settled = this.repeat = false
  }

  private get commandCount(): number {
    return [...this.tasks].filter((id) => this.commands.has(id)).length
  }

  private key(): string {
    return `${this.state ?? ''}:${this.kind ?? ''}:${this.tasks.size}:${this.commandCount}:${this.crons}:${this.repeat}`
  }
}
