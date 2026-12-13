import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { AGENT_CAPABILITIES, isTerminalChatCommand, isTerminalChatSkill, isTerminalLiveText, isTerminalModelId } from '@qn/protocol'
import type { TermAgentStatus, TerminalChatInputParams, TerminalChatInputResult, TerminalChatReadParams, TerminalChatSkill } from '@qn/protocol'
import { isClaudeSessionId } from '../claude/transcriptPath'
import { promptDigest } from '../claude/terminalPromptDigest'
import type { ClaudeHookEvent } from './claudeHookStatus'
import { CommandPicker, isPickerAction } from './commandPicker'
import { parseTermId, termError, MAX_WRITE_BYTES } from './logic'

function invalid(): never {
  throw termError('params', '终端聊天请求无效，请切到终端检查')
}

const STEER_HOLD_MS = 30_000

export function parseChatRead(p: Record<string, unknown>): TerminalChatReadParams {
  const termId = parseTermId(p.termId, 'term.chatRead')
  const { sessionId, projectRoot, before, after, subagentCursor } = p
  if (typeof sessionId !== 'string' || sessionId.length !== 36 || !isClaudeSessionId(sessionId) ||
      (projectRoot !== undefined && (typeof projectRoot !== 'string' || !projectRoot)) ||
      (before !== undefined && (typeof before !== 'string' || before.length > 1024)) ||
      (after !== undefined && (typeof after !== 'string' || after.length > 1024)) ||
      (subagentCursor !== undefined && (typeof subagentCursor !== 'string' || !/^[\w-]{43}$/.test(subagentCursor))) ||
      (after !== undefined && before !== undefined)) invalid()
  const includeImages = AGENT_CAPABILITIES.claude.terminalChatImages && p.includeImages === true
  const includeSkills = AGENT_CAPABILITIES.claude.terminalChatSkills && p.includeSkills === true
  const queueVersion = p.queueVersion
  if (queueVersion !== undefined && (typeof queueVersion !== 'string' || queueVersion.length > 64)) invalid()
  return { termId, sessionId, projectRoot, before, after, subagentCursor,
    ...(queueVersion ? { queueVersion } : {}),
    ...(includeImages ? { includeImages: true } : {}), ...(includeSkills ? { includeSkills: true } : {}) }
}

export function parseChatInput(p: Record<string, unknown>): TerminalChatInputParams {
  const binding = parseChatRead(p)
  const { action, revision, sendId, text } = p
  if (typeof revision !== 'string' || typeof sendId !== 'string' || !sendId || sendId.length > 100 ||
      (action !== 'stop' && action !== 'steer' && action !== 'insert' && action !== 'command' && action !== 'skill' && action !== 'paste' && action !== 'submit' && action !== 'image' && action !== 'cyclePermission' && action !== 'choose' && !isPickerAction(action)) ||
      (text !== undefined && typeof text !== 'string')) invalid()
  return { ...binding, action, revision, sendId, text }
}

function inputBytes({ action, text }: TerminalChatInputParams, fastModeCommand: boolean): Buffer {
  if (action === 'cyclePermission') return Buffer.from('\x1b[Z')
  if (action === 'stop' || action === 'insert') return Buffer.from('\x1b')
  if (action === 'submit') return Buffer.from('\r')
  const body = text?.replace(/\r\n?/g, '\n')
  if (!body?.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(body)) invalid()
  if (action === 'command') {
    if (!isTerminalChatCommand(body, true, true, fastModeCommand, AGENT_CAPABILITIES.claude.terminalRewindPicker)) invalid()
  } else if (action === 'image') {
    if (!path.isAbsolute(body) || /[\t\n]/u.test(body) || !/\.(?:png|jpe?g|gif|webp|bmp|ico|svg|avif|heic)$/iu.test(body)) invalid()
  } else if (action !== 'skill' && /^[\s\p{Cf}]*[!/]/u.test(body)) invalid()
  const bytes = Buffer.from('\x1b[200~' + body + '\x1b[201~')
  if (bytes.length > MAX_WRITE_BYTES) invalid()
  return bytes
}

/** 每个 PTY 一份。保留未提交的输入归属，其他客户端只能在原终端中接管。 */
export class ClaudeTerminalChat {
  revision: string = randomUUID()
  submitted?: string
  steerId?: string
  insertId?: string
  private steering = false
  private steerExpires = 0
  private queueTurn?: string
  private queueFinished = false
  /** 本轮因审批或提问暂时收回的排队标识；处理完后同一轮继续时原样恢复，已排队的消息接着在本轮结束后发送。 */
  private reopenTurn?: string
  private pending?: string
  confirmed?: string
  private fastMode: { enabled?: boolean; at: number } = { at: Date.now() }
  private effort: { level?: string; at: number } = { at: Date.now() }
  private model?: { id: string; at: number }
  ended = false
  private tail = ''
  private readonly decoder = new StringDecoder('utf8')
  private owner?: string
  private command?: 'speed' | 'effort' | 'modelConfirm' | 'rewind' | 'skill' | 'other'
  private skills?: { revision: string; entries: TerminalChatSkill[]; expires: number }
  private picker?: CommandPicker

  /** 启动时经 `--effort` 传入的档位，只用于本次启动的首个会话。 */
  private launchEffort?: string

  constructor(readonly configDir?: string, readonly fastModeCommand = false, readonly liveInput = false, effort?: string) {
    this.launchEffort = effort
    if (effort) this.effort = { level: effort, at: Date.now() }
  }

  // 仅由管理器传入本次绑定目录扫描结果，不能信任客户端传入的技能名、路径或目录。
  bindSkills(entries: TerminalChatSkill[]): void {
    this.skills = { revision: this.revision, entries, expires: Date.now() + 15_000 }
  }

  // 读取方只能发起新操作。已开始的粘贴仍可用原 sendId 继续写入并提交。
  get acceptsNewInput(): boolean {
    return !this.owner && !this.pending
  }

  // 恢复旧会话时，历史回复不能盖过 SessionStart。翻页和另一端滞后的增量也不能回退模型。
  currentModel(reported?: { id: string; at: number }): string | undefined {
    if (reported && (!this.model || reported.at >= this.model.at)) this.model = reported
    return this.model?.id
  }

  // 会话级设置不能由历史页或上次启动的回执恢复。手动接管后等下一条明确回执。
  currentEffort(reported?: { level: string; at: number }): string | undefined {
    if (reported && reported.at >= this.effort.at) this.effort = reported
    return this.effort.level
  }

  currentFastMode(reported?: { enabled: boolean; at: number }): boolean | undefined {
    if (reported && reported.at >= this.fastMode.at) this.fastMode = reported
    return this.fastMode.enabled
  }

  takeOver(): void {
    this.fastMode = { at: Date.now() }
    this.effort = { at: Date.now() }
    this.invalidate()
  }

  // 不把推断出的空闲或暂时停止输出当成主会话正常结束。
  queueBinding(status: TermAgentStatus | undefined): string | undefined {
    if (status?.source !== 'hook' || status.state !== (this.queueFinished ? 'done' : 'working')) return
    return this.queueTurn
  }

  invalidate(): void {
    this.queueTurn = undefined
    this.steering = false
    this.steerId = this.insertId = undefined
    this.pending = undefined
    this.owner = undefined
    this.command = undefined
    this.picker = undefined
    this.revision = randomUUID()
  }

  /**
   * 引导粘贴后，客户端可能因看不到回显而放弃提交。归属不能一直保留到本轮结束，否则聊天里连停止都发不出。
   * 超时只释放归属并换版本，原客户端不能再提交，粘贴内容留在 CLI 输入框由用户处理。原轮和排队标识不受影响。
   */
  releaseStaleSteer(now = Date.now()): void {
    if (!this.steering || now < this.steerExpires) return
    this.steering = false
    this.owner = undefined
    this.revision = randomUUID()
  }

  blockPicker(): void {
    // CLI 自报等待审批或回答，与审批 Hook 相同：处理完后同一轮恢复原标识。
    if (this.queueTurn) this.reopenTurn = this.queueTurn
    if (this.picker || this.command || this.queueTurn || this.insertId || this.steerId) this.invalidate()
  }

  exit() {
    this.confirmed = undefined
    this.ended = true
    this.takeOver()
  }

  // CLI 异常退出可能没有 SessionEnd，启动脚本在返回 Shell 前再发一个标记。
  output(chunk: Buffer | string): string {
    // 分块可能落在滑块或选中标记的 UTF-8 编码中间。
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    if (this.ended) return text
    const marker = '\x1b]777;qn-claude-exit\x07'
    const combined = this.tail + text
    if (combined.includes(marker)) this.exit()
    this.tail = combined.slice(1 - marker.length)
    if (this.picker?.expired) this.picker = undefined
    this.picker?.observe(text)
    return text
  }

  hook(event: ClaudeHookEvent): void {
    this.releaseStaleSteer()
    // 子任务也可能向用户提问。即使两次客户端轮询之间已处理完，也不能接着代发。
    const decision = event.name === 'PermissionRequest' || event.name === 'Elicitation' ||
        event.toolName === 'AskUserQuestion' || event.notificationType === 'permission_prompt' ||
        event.notificationType === 'elicitation_dialog'
    if (decision) {
      if (this.queueTurn) this.reopenTurn = this.queueTurn
      this.invalidate()
    }
    if (this.ended || event.agentId) return
    const sameTurn = !this.queueFinished && event.sessionId === this.confirmed &&
      (event.name === 'PreToolUse' || event.name === 'PostToolUse' || event.name === 'PostToolUseFailure' ||
       event.name === 'Notification' || event.name === 'Stop')
    // 审批或回答后主会话继续调用工具或正常结束，说明仍是同一轮：恢复原标识，与主聊一样接着排队，不要求用户重新确认。
    const reopened = sameTurn && !decision && !this.queueTurn && !!this.reopenTurn &&
      (event.name === 'PreToolUse' || event.name === 'PostToolUse' || event.name === 'PostToolUseFailure' || event.name === 'Stop')
    // 运行中引导的正文被 CLI 收下时可能补发提交 Hook，这仍是原轮的延续，排队消息继续等本轮结束。
    const steered = event.name === 'UserPromptSubmit' && !this.pending && !!this.steerId && !!this.queueTurn &&
      !this.queueFinished && !!event.sessionId && event.sessionId === this.confirmed
    const turn = reopened ? this.reopenTurn : steered ? this.queueTurn : sameTurn ? this.queueTurn : undefined
    if (reopened || event.name === 'UserPromptSubmit' || event.name === 'Stop' ||
        event.name === 'SessionStart' || event.name === 'SessionEnd') this.reopenTurn = undefined
    // Esc 中断工具后会先收到工具结束事件，身份保留到确认空闲。引导只能在原轮继续。
    if (sameTurn && this.insertId && (event.name === 'PostToolUse' || event.name === 'PostToolUseFailure')) return
    if (turn && this.steering && event.name !== 'Stop') return
    const steerId = turn && !steered ? this.steerId : undefined
    if (event.name === 'SessionEnd' || (event.sessionId && event.sessionId !== this.confirmed)) this.model = undefined
    if (event.name === 'SessionStart' || event.name === 'SessionEnd' || (event.sessionId && event.sessionId !== this.confirmed)) {
      this.fastMode = { at: Date.now() }
      // 首次确认会话时沿用启动参数里的强度；之后的新会话（/clear、/resume）等下一条明确回执。
      const launched = this.launchEffort && !this.confirmed && event.name !== 'SessionEnd' ? this.launchEffort : undefined
      this.effort = launched ? { level: launched, at: Date.now() } : { at: Date.now() }
    }
    if (event.name === 'SessionStart' && event.model && isTerminalModelId(event.model)) {
      this.model = { id: event.model, at: Date.now() }
    }
    if (event.name === 'SessionEnd') {
      this.confirmed = undefined
      if (event.reason !== 'clear' && event.reason !== 'resume') this.ended = true
    }
    if (event.name === 'SessionStart' || event.name === 'UserPromptSubmit') {
      this.confirmed = event.sessionId
      if (event.sessionId) this.launchEffort = undefined
    }
    if (event.name === 'UserPromptSubmit') this.submitted = this.pending ?? this.steerId
    if (event.name === 'SessionStart' || event.name === 'SessionEnd') this.submitted = undefined
    this.invalidate()
    this.steerId = steerId
    this.queueFinished = event.name === 'Stop'
    this.queueTurn = steered ? turn : event.name === 'UserPromptSubmit' && event.sessionId ? randomUUID() : turn
  }

  input(p: TerminalChatInputParams, status: TermAgentStatus | undefined, write: (bytes: Buffer) => void): TerminalChatInputResult {
    this.releaseStaleSteer()
    if (p.action === 'choose') return this.choose(p, status, write)
    const insert = p.action === 'insert'
    const stop = p.action === 'stop' || insert
    const steer = p.action === 'steer' || (this.steering && p.action === 'submit')
    if (steer || insert) {
      if (!this.liveInput || !this.queueBinding(status) ||
        (insert ? !AGENT_CAPABILITIES.claude.terminalChatInsert : !AGENT_CAPABILITIES.claude.terminalChatSteer) ||
        (p.action === 'submit' ? p.text !== undefined : !!this.owner) ||
        (insert && p.text !== undefined) ||
        (p.action === 'steer' && !isTerminalLiveText(p.text ?? ''))) invalid()
    }
    const cycle = p.action === 'cyclePermission'
    if (this.pending || this.confirmed !== p.sessionId || this.revision !== p.revision || !status || status.state === 'blocked' ||
      (stop || steer) !== (status.state === 'working') || (this.owner && this.owner !== p.sendId) ||
      (this.steering && p.action !== 'submit') ||
      (this.owner && (p.action === 'command' || p.action === 'skill' || (this.command && p.action !== 'submit'))) ||
      (p.action === 'submit' && this.owner !== p.sendId)) invalid()
    // 选择器和 Shift+Tab 都只能在 Hook 确认空闲的主会话使用，禁止给审批框发按键。
    const action = p.action
    if (action === 'skill' || this.command === 'skill') {
      if (status.source !== 'hook' || (status.state !== 'idle' && status.state !== 'done')) invalid()
      if (action === 'skill' && (!AGENT_CAPABILITIES.claude.terminalChatSkills || this.skills?.revision !== p.revision ||
        this.skills.expires <= Date.now() || !p.text || p.text !== p.text.trim() || !isTerminalChatSkill(p.text, this.skills.entries))) invalid()
    }
    const picking = isPickerAction(action)
    if ((cycle || picking) && (p.text !== undefined || this.owner || status.source !== 'hook' ||
      (status.state !== 'idle' && status.state !== 'done'))) invalid()
    let bytes: Buffer
    if (picking) {
      const key = this.picker?.consume(action, p.sendId)
      if (!key) invalid()
      this.picker = key.next
      bytes = key.bytes
    } else {
      const speed = (p.action === 'command' && p.text?.startsWith('/fast ')) || this.command === 'speed'
      const rewind = (p.action === 'command' && p.text === '/rewind') || this.command === 'rewind'
      if ((speed || rewind) && (status.source !== 'hook' || (status.state !== 'idle' && status.state !== 'done'))) invalid()
      bytes = inputBytes(p, this.fastModeCommand)
      // 切模型也可能关闭或恢复快速模式，不能沿用上一次回执。
      if (p.action === 'submit' && (speed || this.command === 'modelConfirm')) this.fastMode = { at: Date.now() }
      this.picker = p.action === 'submit' && (this.command === 'modelConfirm' || this.command === 'effort')
        ? new CommandPicker(p.sendId, this.command) : undefined
    }
    if (!steer) this.queueTurn = undefined
    this.steering = p.action === 'steer'
    // 覆盖客户端最长的回显等待（5 秒加按正文长度最多 20 秒）。
    if (this.steering) this.steerExpires = Date.now() + STEER_HOLD_MS
    this.steerId = steer && p.action === 'submit' ? p.sendId : undefined
    this.insertId = insert ? p.sendId : undefined
    this.revision = randomUUID()
    this.owner = stop || cycle || picking || p.action === 'submit' ? undefined : p.sendId
    // CLI 本地命令不产生 UserPromptSubmit，后续输入由空提示符和最新版本共同约束。
    if (p.action === 'submit' && !this.command && !steer) this.pending = p.sendId
    this.command = p.action === 'skill' ? 'skill' : p.action !== 'command' ? undefined : p.text === '/effort' ? 'effort'
      : p.text === '/rewind' ? 'rewind' : p.text?.startsWith('/model ') ? 'modelConfirm' : p.text?.startsWith('/fast ') ? 'speed' : 'other'
    const revision = this.revision
    try {
      write(bytes)
    } catch (error) {
      this.invalidate()
      throw error
    }
    return (action === 'paste' || action === 'steer') && p.text ? { revision, bodyDigest: promptDigest(p.text) } : { revision }
  }

  /**
   * 用户在聊天里点选审批或提问面板的选项：只在 Hook 确认的阻塞状态、原会话和最新输入版本下写入一个编号键。
   * 每次点选只写一键，不自动选择、不连发；拒绝选项同样可点（R7 只禁止自动代答）。
   */
  private choose(p: TerminalChatInputParams, status: TermAgentStatus | undefined, write: (bytes: Buffer) => void): TerminalChatInputResult {
    if (!AGENT_CAPABILITIES.claude.terminalChatApprovals || this.ended || this.confirmed !== p.sessionId ||
      this.revision !== p.revision || this.owner || !status || status.source !== 'hook' || status.state !== 'blocked' ||
      (status.kind !== 'permission' && status.kind !== 'question') || !/^[1-9]$/u.test(p.text ?? '')) invalid()
    this.revision = randomUUID()
    const revision = this.revision
    write(Buffer.from(p.text!, 'utf8'))
    return { revision }
  }
}
