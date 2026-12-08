// Claude 终端的 Hook 状态：经官方 `--settings` 只为本次启动的 CLI 登记 HTTP Hook，
// 由 Claude 在提交、调用工具、请求审批、提问与结束时主动上报，比标题与屏幕推断及时。
// 思路参考 Orca（MIT）：src/main/agent-hooks 的 Hook 优先、OSC 7501 与标题兜底，
// 以及 claude-terminal-interrupt 的「Esc 后转为空闲即中断」，按本项目需要大幅简化。
// 合规：Hook 只读取事件名与少量字段，响应永远为空，不做审批决定、不改输入（docs/agent-adapters.md §2.2 R7）。
// 日志约束：Hook 负载含提示词、工具参数与输出，本文件不输出任何日志。
import type { TermAgentBlockKind, TermAgentState } from './types'

/** 登记的 Hook 事件；工具相关事件用 `*` 匹配全部工具。Claude 不对 SessionStart 发 HTTP Hook，故不登记。 */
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
] as const
export type ClaudeHookEventName = (typeof CLAUDE_HOOK_EVENTS)[number]

const MATCHER_EVENTS = new Set<ClaudeHookEventName>(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Elicitation'])

/** 令牌放在 PTY 环境变量里，由 Claude 填进请求头；设置文件本身不含令牌。 */
export const CLAUDE_HOOK_TOKEN_ENV = 'QINGCODE_HOOK_TOKEN'
export const CLAUDE_HOOK_HEADER = 'x-qingcode-hook'
/** Claude 等待 Hook 响应的上限（秒）：daemon 卡住时也不拖慢 CLI。 */
const HOOK_TIMEOUT_S = 3

/** 生成传给 `claude --settings` 的设置：每个事件 POST 到本机 daemon 的 `/claude/<事件名>`。 */
export function claudeHookSettings(port: number): { hooks: Record<string, unknown[]> } {
  const hooks: Record<string, unknown[]> = {}
  for (const name of CLAUDE_HOOK_EVENTS) {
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
  return (CLAUDE_HOOK_EVENTS as readonly string[]).includes(name)
}

/** 状态判断需要的字段；其余负载（提示词、工具参数与输出）一律丢弃。 */
export type ClaudeHookEvent = {
  name: ClaudeHookEventName
  toolName?: string
  /** 子 Agent 的事件带 agent_id：它的工具调用不代表主会话的状态 */
  agentId?: string
  notificationType?: string
  /** SessionEnd 的原因：clear、logout、prompt_input_exit 等 */
  reason?: string
  /** 事件所属会话；CLI 里 /clear、/resume 后换成新会话，据此让终端跟随 */
  sessionId?: string
}

const FIELDS = { toolName: 'tool_name', agentId: 'agent_id', notificationType: 'notification_type', reason: 'reason', sessionId: 'session_id' } as const

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value && value.length <= 200 ? value : undefined
}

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
  return event
}

const ASK_USER_QUESTION = 'AskUserQuestion'

/** 终端标题或 OSC 7501 给出的另一路活动判断；null 表示无从判断。 */
export type SecondaryActivity = 'working' | 'idle' | null

// eslint-disable-next-line no-control-regex
const TERMINAL_REPLY_RE = /^(?:\x1b\[[\d;?>]*[A-Za-z~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+$/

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

  get active(): boolean {
    return this.state !== null
  }

  /** 读入一个 Hook 事件；状态可能变化时返回 true。 */
  event(event: ClaudeHookEvent): boolean {
    const before = this.key()
    const sub = Boolean(event.agentId)
    switch (event.name) {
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
   * - Hook 认为空闲或完成、另一路却在工作（如手动 /compact、后台任务唤醒），显示运行中。
   */
  resolve(secondary: SecondaryActivity): { state: TermAgentState; kind?: TermAgentBlockKind } | null {
    if (this.state === null) return null
    if (this.pending === 'interrupt' && (this.state === 'working' || this.state === 'blocked') && secondary === 'idle') {
      this.set('idle')
      this.pending = null
    } else if (this.pending === 'answer' && this.state === 'blocked' && secondary === 'working') {
      this.set('working')
      this.pending = null
    }
    if ((this.state === 'idle' || this.state === 'done') && secondary === 'working') return { state: 'working' }
    return this.state === 'blocked' && this.kind ? { state: 'blocked', kind: this.kind } : { state: this.state }
  }

  /** CLI 退出：清空，之后若用户在同一 Shell 里手动再开 Claude 则退回推断。 */
  reset(): void {
    this.state = null
    this.kind = undefined
    this.pending = null
  }

  private set(state: TermAgentState, kind?: TermAgentBlockKind): void {
    this.state = state
    this.kind = state === 'blocked' ? kind : undefined
  }

  private key(): string {
    return `${this.state ?? ''}:${this.kind ?? ''}`
  }
}
