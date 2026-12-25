import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { AGENT_CAPABILITIES, isTerminalChatCommand, terminalEffortCommandLevel, isTerminalSideQuestion, isTerminalCompactCommand, isTerminalChatSkill, isTerminalDirective, isTerminalLiveText, isTerminalModelId, isTerminalPanelAction } from '@qn/protocol'
import type { TermAgentStatus, TerminalChatInputParams, TerminalChatInputResult, TerminalChatReadParams, TerminalChatReadResult, TerminalChatRestartParams, TerminalChatSkill } from '@qn/protocol'
import { inferAutoCompactWindow } from '../claude/contextWindows'
import type { StatusLineContext } from '../claude/statusLine'
import { isClaudeSessionId } from '../claude/transcriptPath'
import { promptDigest } from '../claude/terminalPromptDigest'
import type { ClaudeHookEvent } from './claudeHookStatus'
import { ClaudeDecision } from './claudeDecision'
import { CommandPicker, isPickerAction } from './commandPicker'
import { ChatPanel } from './chatPanel'
import { parseTermId, termError, MAX_WRITE_BYTES } from './logic'

function invalid(): never {
  throw termError('params', '终端聊天请求无效，请切到终端检查')
}

const STEER_HOLD_MS = 30_000
/** 粘贴后到写回车的最长间隔：覆盖客户端逐张核对图片和长正文回显。期间断线时到期释放归属，不让其他端一直不可写。 */
const OWNER_HOLD_MS = 30_000
/**
 * 写回车后等 UserPromptSubmit 的上限。CLI 没收下（正文以 `\` 结尾变成换行、回车被补全菜单吃掉、Hook 丢失）时
 * 到期解锁，客户端照常按转录核对；不能让所有端一直不可写。
 */
const PENDING_HOLD_MS = 20_000
/** 写出 /compact 后，既没有运行状态也没有压缩完成事件的最长等待。超过即视为未压缩或失败，后面的排队消息转为暂停。 */
const COMPACT_HOLD_MS = 10_000
/** 可能改变模型、强度或速度的按键：斜杠命令、转义与组合键、控制键。普通文字、回车、退格和 Tab 不会。 */
const SETTING_KEYS = /[\/\x1b]|[\x00-\x07\x0b\x0c\x0e-\x1f]/u
/** 启动画面输入框旁的档位标记，如「● high · /effort」，与客户端读屏的格式一致。 */
const STARTUP_EFFORT = /^[○◐●◉◈]\s+(low|medium|high|xhigh|max)\s+·\s+\/effort$/u
/** 标记前后是光标移动、颜色或换行，按这些切段后整段比对，不在正文中间截取。 */
const OUTPUT_BREAK = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b[@-_]|[\r\n]+/u
const STARTUP_SCAN_TAIL = 128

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
    ...(queueVersion ? { queueVersion } : {}), ...(p.quick === true && before === undefined ? { quick: true } : {}),
    ...(includeImages ? { includeImages: true } : {}), ...(includeSkills ? { includeSkills: true } : {}) }
}

export function parseChatInput(p: Record<string, unknown>): TerminalChatInputParams {
  const binding = parseChatRead(p)
  const { action, revision, sendId, text, decisionSeq, screenSeq } = p
  if (typeof revision !== 'string' || typeof sendId !== 'string' || !sendId || sendId.length > 100 ||
      (action !== 'respond' && action !== 'stop' && action !== 'steer' && action !== 'steerImage' && action !== 'insert' && action !== 'clearRestoredPrompt' && action !== 'stashPrompt' && action !== 'clearSentPrompt' &&
        action !== 'command' && action !== 'skill' && action !== 'paste' && action !== 'submit' && action !== 'image' &&
        action !== 'cyclePermission' && !isPickerAction(action) && !isTerminalPanelAction(action)) ||
      (text !== undefined && typeof text !== 'string')) invalid()
  if (action === 'respond') {
    if (typeof decisionSeq !== 'number' || !Number.isSafeInteger(decisionSeq) || decisionSeq <= 0) invalid()
    return { ...binding, action, revision, sendId, text, decisionSeq }
  }
  if (action === 'clearRestoredPrompt' || action === 'stashPrompt' || action === 'clearSentPrompt') {
    if (typeof screenSeq !== 'number' || !Number.isSafeInteger(screenSeq) || screenSeq <= 0 || text !== undefined) invalid()
    return { ...binding, action, revision, sendId, screenSeq }
  }
  if (isTerminalPanelAction(action)) {
    // 关闭面板不依赖画面序号：旧手机网关不转发它，操作不了时至少能收起面板。
    if (text !== undefined || (action !== 'taskClose' && action !== 'rewindClose' &&
      (typeof screenSeq !== 'number' || !Number.isSafeInteger(screenSeq) || screenSeq <= 0))) invalid()
    return { ...binding, action, revision, sendId, ...(typeof screenSeq === 'number' ? { screenSeq } : {}) }
  }
  return { ...binding, action, revision, sendId, text }
}

export function parseChatRestart(p: Record<string, unknown>): TerminalChatRestartParams {
  const { termId, sessionId, projectRoot } = parseChatRead({ termId: p.termId, sessionId: p.sessionId, projectRoot: p.projectRoot })
  if (typeof p.revision !== 'string' || !p.revision || p.access !== 'fullAccess') invalid()
  return { termId, sessionId, projectRoot, revision: p.revision, access: 'fullAccess' }
}

/** 方向键、粘贴标记等控制序列，不算打字。 */
const KEY_SEQUENCES = /\x1b(?:\[[\d;?<>=]*[ -/]*[@-~]|O.)/gu
const TYPED_TEXT = /[^\x00-\x1f\x7f]/u
/** 只有文字和退格。没有回车、Esc 或控制键，不会提交、中断或改动已写出的回车。 */
const PLAIN_TYPING = /^[^\x00-\x1f]+$/u

function inputBytes({ action, text }: TerminalChatInputParams, fastModeCommand: boolean, sideQuestion: boolean, effortStatus: boolean, stopTask: boolean): Buffer {
  if (action === 'cyclePermission') return Buffer.from('\x1b[Z')
  if (action === 'stop' || action === 'insert') return Buffer.from('\x1b')
  if (action === 'stashPrompt') return Buffer.from('\x13')
  if (action === 'clearRestoredPrompt' || action === 'clearSentPrompt') return Buffer.from('\x03')
  if (action === 'submit') return Buffer.from('\r')
  const body = text?.replace(/\r\n?/g, '\n')
  if (!body?.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(body)) invalid()
  if (action === 'command') {
    if (!(sideQuestion && isTerminalSideQuestion(body)) && !(stopTask && body === '/tasks') &&
        !isTerminalChatCommand(body, true, true, fastModeCommand, AGENT_CAPABILITIES.claude.terminalRewindPicker, effortStatus,
          AGENT_CAPABILITIES.claude.terminalEffortCommand)) invalid()
  } else if (action === 'image' || action === 'steerImage') {
    if (!path.isAbsolute(body) || /[\t\n]/u.test(body) || !/\.(?:png|jpe?g|gif|webp|bmp|ico|svg|avif|heic)$/iu.test(body)) invalid()
  } else if (action !== 'skill' && isTerminalDirective(body, true)) invalid()
  // CLI 会把多行或较长的粘贴折叠成占位符，整条折叠后不再识别开头的技能。技能名单独粘贴，只让参数折叠。
  const name = action === 'skill' ? /^\S+\s+/u.exec(body)?.[0] ?? '' : ''
  const bytes = Buffer.from((name && '\x1b[200~' + name + '\x1b[201~') + '\x1b[200~' + body.slice(name.length) + '\x1b[201~')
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
  private ownerExpires = 0
  private queueTurn?: string
  /** 本轮因审批或提问暂时收回的排队标识；处理完后同一轮继续时原样恢复，已排队的消息接着在本轮结束后发送。 */
  private reopenTurn?: string
  private queueFinished = false
  /** 手动压缩期间的等待期限。压缩不产生提交和结束 Hook，期间保留排队标识但不允许发送。 */
  private compactExpires?: number
  /** 技能写出回车后等它开始运行的期限。技能没有提交 Hook，一直没有运行时收回排队标识，不让排队消息无限等待。 */
  private skillExpires?: number
  private pending?: string
  private pendingExpires = 0
  private unconfirmedInput = false
  confirmed?: string
  private fastMode: { enabled?: boolean; at: number } = { at: Date.now() }
  private effort: { level?: string; at: number } = { at: Date.now() }
  effortRevision = 0
  private model?: { id: string; at: number }
  /** 模型未知时是否已查过整份会话记录，避免每次轮询都重读。 */
  private modelLookedUp = false
  ended = false
  /** 会话结束事件之后 CLI 可能仍在运行（未知原因）；退出标记或 PTY 退出则不会再恢复。 */
  private exited = false
  /** 最近一次真正写出回车的发送 ID。 */
  private written?: string
  /** 最近一次粘贴及其结果。响应在弱网中丢失后，客户端用同一版本和发送 ID 重发时返回原结果，不再写入。回车仍拒绝重复请求，由客户端按回执核对。 */
  private last?: { request: TerminalChatInputParams; result: TerminalChatInputResult }
  private transcript?: { sessionId: string; path: string }
  private limits?: { sessionId: string; modelContextWindow: number; autoCompactWindow: number }
  private tail = ''
  /**
   * 启动阶段识别到的档位。CLI 只在启动时于输入框旁短暂画出档位，随后可能被额度等提示占位，客户端晚到、
   * 重新打开或预热后领取时都读不到。还没有任何输入时由 daemon 从输出里记下；有输入、接管或会话切换后停止识别。
   */
  private startup?: { tail: string; level?: string } = { tail: '' }
  private sessionStarted = false
  private readonly decoder = new StringDecoder('utf8')
  private owner?: string
  private lastStashSeq?: number
  /** 上次提交后用户在终端里打过字，输入框内容按手写草稿保留，不能清除。 */
  private typed = false
  /** 回车写出后、提交 Hook 到达前打的字，属于下一条草稿。 */
  private typedAhead = false
  private command?: 'speed' | 'effort' | 'effortConfirm' | 'effortStatus' | 'modelConfirm' | 'rewind' | 'sideQuestion' | 'tasks' | 'skill' | 'compact' | 'other'
  private skills?: { revision: string; entries: TerminalChatSkill[]; expires: number }
  private picker?: CommandPicker
  private panel?: ChatPanel

  readonly decision?: ClaudeDecision
  /** 本次 CLI 的启动模型参数：显式传了 `--model` 就是它，没传则为 default（由账号默认解析）。
   * 只在 CLI 还没上报过模型时作为显示值；一旦收到真实上报就丢弃，避免 /clear、/resume 后沿用旧参数。 */
  private launchModel?: string
  constructor(readonly configDir?: string, readonly fastModeCommand = false, readonly liveInput = false,
    readonly sideQuestion = false, decisions = false, readonly effortStatus = false, readonly stashPrompt = false,
    launchModel?: string, readonly stopTask = false, readonly rewindTo = false) {
    if (decisions) this.decision = new ClaudeDecision()
    this.launchModel = launchModel
  }

  /** 只给本次已确认的普通粘贴做快照。 */
  checkpointDigest(p: TerminalChatInputParams) {
    if (p.action !== 'submit' || p.revision !== this.revision || this.owner !== p.sendId || this.command || this.steering ||
        this.last?.request.sendId !== p.sendId || this.last.request.action !== 'paste') return
    return this.last.result.bodyDigest
  }

  /** 与暂存用同一 CLI 版本门槛：清除后的画面核对方式相同。 */
  get canClearSentPrompt(): boolean {
    return this.stashPrompt && !this.typed
  }

  /** 尚无上报模型时给客户端的启动参数占位。 */
  get launchModelHint(): string | undefined {
    return this.model ? undefined : this.launchModel
  }

  /** 模型未知且没有启动参数可显示时，领取一次会话记录查找。模型作废后可再查。 */
  claimModelLookup(): boolean {
    if (this.model || this.launchModel || this.modelLookedUp) return false
    return this.modelLookedUp = true
  }

  /** 记录暂时读不到，下次读取再查。 */
  retryModelLookup(): void {
    this.modelLookedUp = false
  }

  /** 记下状态栏报告的窗口，返回是否有变化。读数不足以反推时保留上次结果。 */
  updateContextLimits({ sessionId, inputTokens, usedPercent, contextWindowSize }: StatusLineContext): boolean {
    const current = this.limits?.sessionId === sessionId && this.limits.modelContextWindow === contextWindowSize ? this.limits : undefined
    const autoCompactWindow = inferAutoCompactWindow(inputTokens, usedPercent, contextWindowSize, current?.autoCompactWindow)
    if (autoCompactWindow === null || autoCompactWindow === current?.autoCompactWindow) return false
    this.limits = { sessionId, modelContextWindow: contextWindowSize, autoCompactWindow }
    return true
  }

  contextLimits(sessionId: string): TerminalChatReadResult['contextLimits'] {
    if (this.limits?.sessionId !== sessionId) return
    const { modelContextWindow, autoCompactWindow } = this.limits
    return { modelContextWindow, autoCompactWindow }
  }

  /** 主会话 Hook 上报的会话文件，只对同一会话有效。 */
  transcriptPath(sessionId: string): string | undefined {
    return this.transcript?.sessionId === sessionId ? this.transcript.path : undefined
  }

  /** 该发送 ID 的回车是否已写入终端。重复请求被拒绝时，不能说明内容没有提交。 */
  hasWritten(sendId: string): boolean {
    return this.written === sendId
  }

  // 仅由管理器传入本次绑定目录扫描结果，不能信任客户端传入的技能名、路径或目录。
  bindSkills(entries: TerminalChatSkill[]): void {
    this.skills = { revision: this.revision, entries, expires: Date.now() + 15_000 }
  }

  // 读取方只能发起新操作。已开始的粘贴仍可用原 sendId 继续写入并提交。
  get acceptsNewInput(): boolean {
    return !this.owner && !this.pending
  }

  /** 终端的临时交互和暂存草稿无法通过续接会话恢复。 */
  get canUpgrade(): boolean {
    return this.acceptsNewInput && !this.unconfirmedInput && !this.ended && !this.picker && !this.panel && !this.command &&
      !this.steering && !this.steerId && !this.insertId && this.lastStashSeq === undefined
  }

  // 恢复旧会话时，历史回复不能盖过 SessionStart。翻页和另一端滞后的增量也不能回退模型。
  currentModel(reported?: { id: string; at: number }): string | undefined {
    if (reported && (!this.model || reported.at >= this.model.at)) {
      if (this.model && reported.id !== this.model.id && reported.at > this.effort.at) this.setEffort(undefined, reported.at)
      this.model = reported
      this.launchModel = undefined
    }
    return this.model?.id
  }

  private setEffort(level?: string, at = Date.now()): void {
    // 同一条命令回执可能被多个客户端重复读到。接管则始终要让旧屏幕读数失效。
    if (level && level === this.effort.level && at === this.effort.at) return
    this.effort = { level, at }
    this.effortRevision++
  }

  // 会话级设置不能由历史页或上次启动的回执恢复。手动接管后等下一条明确回执。
  currentEffort(reported?: { level: string; at: number }): string | undefined {
    if (reported && reported.at >= this.effort.at) this.setEffort(reported.level, reported.at)
    return this.effort.level
  }

  currentFastMode(reported?: { enabled: boolean; at: number }): boolean | undefined {
    if (reported && reported.at >= this.fastMode.at) this.fastMode = reported
    return this.fastMode.enabled
  }

  /**
   * 用户直接在终端输入。输入归属、审批卡片和排队标识一律作废；只有可能改设置的按键（斜杠命令、转义或组合键）
   * 才让模型强度和速度读数失效，在终端里打一段普通文字不清空已知的档位。不传按键时按最保守处理。
   */
  takeOver(data?: string): void {
    // Ctrl+V 会贴入剪贴板图片，同样属于用户自己的草稿。
    if (data && (data.includes('\x16') || TYPED_TEXT.test(data.replace(KEY_SEQUENCES, '')))) this.typed = true
    this.startup = undefined
    this.decision?.takeOver(data)
    this.reopenTurn = undefined
    if (data === undefined || SETTING_KEYS.test(data)) {
      this.fastMode = { at: Date.now() }
      this.setEffort()
    }
    // 回车已先写进同一 PTY，用户紧接着打下一句时 CLI 仍会先收下它。保留待确认的提交，否则聊天会误报未确认送达。
    // 回车、Esc 和控制键可能改变提交结果，照旧作废。
    const pending = data && PLAIN_TYPING.test(data) ? this.pending : undefined
    this.invalidate()
    this.pending = pending
    if (pending) this.typedAhead = true
  }

  // 不把推断出的空闲或暂时停止输出当成主会话正常结束。
  queueBinding(status: TermAgentStatus | undefined): string | undefined {
    if (this.compactExpires !== undefined) {
      if (status?.state === 'working') this.compactExpires = Date.now() + COMPACT_HOLD_MS
      else if (Date.now() >= this.compactExpires) this.compactExpires = this.queueTurn = undefined
      return
    }
    if (this.skillExpires !== undefined) {
      if (status?.state === 'working' || status?.state === 'blocked') this.skillExpires = undefined
      else if (Date.now() >= this.skillExpires) this.skillExpires = this.queueTurn = undefined
    }
    if (status?.source !== 'hook') return
    // 恢复会话或中断后手动压缩，结束时 Hook 状态仍是空闲而非完成。标识仍在说明没有新的输入，同样可以发送。
    const matches = this.queueFinished ? status.state === 'done' || status.state === 'idle' : status.state === 'working'
    return matches ? this.queueTurn : undefined
  }

  // 原轮结束后 CLI 仍可能显示运行中（压缩收尾、后台任务唤醒），此时新排队的消息也要绑定原轮，不能直接暂停。
  get pendingQueueTurn() {
    return this.queueTurn ?? (this.queueFinished ? undefined : this.reopenTurn)
  }

  invalidate(): void {
    this.queueTurn = this.compactExpires = this.skillExpires = undefined
    this.steering = false
    this.steerId = this.insertId = undefined
    this.pending = undefined
    this.owner = undefined
    this.command = undefined
    this.picker = undefined
    this.panel = undefined
    this.revision = randomUUID()
  }

  /**
   * 粘贴后客户端可能因看不到回显或断线而放弃提交，写回车后 CLI 也可能没有收下。归属和待确认的提交都不能一直保留，
   * 否则聊天里连停止都发不出、其他端也不可写。超时只释放并换版本，原客户端不能再提交，粘贴内容留在 CLI 输入框
   * 由用户处理（其他端发送前会核对输入框为空）。原轮和排队标识不受影响。
   */
  releaseStale(now = Date.now()): void {
    let changed = false
    if (this.owner && now >= this.ownerExpires) {
      this.steering = false
      this.owner = undefined
      changed = true
    }
    if (this.pending && now >= this.pendingExpires) {
      this.pending = undefined
      changed = true
    }
    if (changed) {
      // 超时只释放输入权，CLI 里仍可能留有未提交的正文。
      this.unconfirmedInput = true
      this.revision = randomUUID()
    }
  }

  blockPicker(): void {
    // CLI 自报等待审批或回答，与审批 Hook 相同：处理完后同一轮恢复原标识。
    if (this.queueTurn) this.reopenTurn = this.queueTurn
    if (this.picker || this.panel || this.command || this.queueTurn || this.insertId || this.steerId) this.invalidate()
  }

  exit() {
    this.confirmed = undefined
    this.ended = this.exited = true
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
    this.panel?.observe(text)
    this.decision?.observe(text)
    if (this.startup) this.scanStartup(this.startup, text)
    return text
  }

  private scanStartup(startup: { tail: string; level?: string }, text: string): void {
    // 分块可能落在标记中间，带上上一块的末尾一起切段。
    const combined = startup.tail + text
    startup.tail = combined.slice(-STARTUP_SCAN_TAIL)
    let level: string | undefined
    for (const segment of combined.split(OUTPUT_BREAK)) level = STARTUP_EFFORT.exec(segment.trim())?.[1] ?? level
    if (!level || level === startup.level) return
    startup.level = level
    this.setEffort(level)
  }

  hook(event: ClaudeHookEvent): void {
    this.releaseStale()
    // 回车写出到 UserPromptSubmit 之间，子任务审批、空闲通知等无关事件不能吞掉这次提交，否则回执永远对不上。
    // 只有提交本身、会话切换或结束才结算或作废它。
    const pending = event.agentId || (event.name !== 'UserPromptSubmit' && event.name !== 'SessionStart' &&
      event.name !== 'SessionEnd' && (!event.sessionId || event.sessionId === this.confirmed)) ? this.pending : undefined
    if ((event.sessionId && event.sessionId !== this.confirmed) ||
        (event.agentId && (event.name === 'PermissionRequest' || event.toolName === 'AskUserQuestion'))) this.decision?.reset()
    else this.decision?.hook(event)
    // 恢复方式菜单可能与 SessionStart 同时出现，其他主会话事件说明 CLI 已继续。
    if (!event.agentId && event.name !== 'SessionStart' && event.name !== 'Notification') this.decision?.closeMenu()
    // 子任务也可能向用户提问。即使两次客户端轮询之间已处理完，也不能接着代发。
    const decision = event.name === 'PermissionRequest' || event.name === 'Elicitation' ||
        event.toolName === 'AskUserQuestion' || event.notificationType === 'permission_prompt' ||
        event.notificationType === 'elicitation_dialog'
    if (decision) {
      if (this.queueTurn) this.reopenTurn = this.queueTurn
      this.invalidate()
      this.pending = pending
    }
    if (!event.agentId && event.sessionId && event.transcriptPath) {
      this.transcript = { sessionId: event.sessionId, path: event.transcriptPath }
    }
    // 结束事件之后又收到会话开始或提交，说明 CLI 仍在运行（结束原因不明或只是换了会话），恢复聊天。
    if (this.ended && !this.exited && !event.agentId && (event.name === 'SessionStart' || event.name === 'UserPromptSubmit')) this.ended = false
    if (this.ended || event.agentId) return
    // 引导和插入时也会收到当前轮实际使用的档位，先于输入状态的提前返回处理。
    if (event.effort && event.sessionId && event.sessionId === this.confirmed &&
        event.name !== 'SessionStart' && event.name !== 'SessionEnd') this.setEffort(event.effort)
    // 空闲提醒、登录成功等通知不改变输入归属和本轮，不换版本，免得正在进行的粘贴或停止因版本过期被拒。
    if (event.sessionId === this.confirmed && event.name === 'Notification' && !decision) return
    // 压缩（含长对话中途的自动压缩）后 CLI 以 compact 来源再发 SessionStart，仍是同一会话、同一轮。
    // 不能作废排队标识和待确认的提交：否则本轮结束时排队消息只能暂停，压缩后才收下的提交也无法确认。
    if (event.name === 'SessionStart' && event.source === 'compact' && !!event.sessionId && event.sessionId === this.confirmed) {
      this.compactExpires = undefined
      return
    }
    const answering = event.name === 'ElicitationResult'
    const sameTurn = !this.queueFinished && event.sessionId === this.confirmed &&
      (event.name === 'PreToolUse' || event.name === 'PostToolUse' || event.name === 'PostToolUseFailure' ||
       event.name === 'Notification' || event.name === 'Stop' || answering)
    // 审批或回答后主会话继续调用工具或正常结束，说明仍是同一轮：恢复原标识，与主聊一样接着排队，不要求用户重新确认。
    const reopened = sameTurn && !decision && !this.queueTurn && !!this.reopenTurn &&
      (event.name === 'PreToolUse' || event.name === 'PostToolUse' || event.name === 'PostToolUseFailure' || event.name === 'Stop' || answering)
    // 子任务交回结果、后台任务或其他会话的通知由 CLI 自行注入，也会触发提交 Hook；运行中引导被收下时同样可能补发。
    // 用户在终端或聊天里的任何输入都会先作废标识，标识仍在就说明没有人开始新的一轮，排队消息继续等它结束。
    const openTurn = this.queueTurn ?? this.reopenTurn
    const injected = event.name === 'UserPromptSubmit' && !this.pending && !!openTurn &&
      !!event.sessionId && event.sessionId === this.confirmed
    // 后台任务完成后 CLI 可不经提交直接接着工作，也可能只回复文字就再次结束。原轮已结束、排队标识也未被任何输入作废时视为原轮延续：
    // 已排队和此间新排队的消息等它结束后发送，与主聊在 Agent 空闲时发出一致，不转为暂停。
    const resumed = this.queueFinished && !!this.queueTurn && !decision && !!event.sessionId && event.sessionId === this.confirmed &&
      (event.name === 'PreToolUse' || event.name === 'PostToolUse' || event.name === 'PostToolUseFailure' || event.name === 'Stop')
    const turn = injected ? openTurn : reopened ? this.reopenTurn : sameTurn || resumed ? this.queueTurn : undefined
    if (reopened || event.name === 'UserPromptSubmit' || event.name === 'Stop' ||
        event.name === 'SessionStart' || event.name === 'SessionEnd') this.reopenTurn = undefined
    // Esc 中断工具后会先收到工具结束事件，身份保留到确认空闲。引导只能在原轮继续。
    if (sameTurn && this.insertId && (event.name === 'PostToolUse' || event.name === 'PostToolUseFailure')) return
    if (turn && this.steering && !injected && event.name !== 'Stop') return
    // 同一轮里的工具调用没有需要作废的输入时不换版本：Agent 连续调工具时，停止和引导才不会因版本刚过期被拒。
    if (sameTurn && !decision && turn === this.queueTurn && event.name !== 'Stop' && !answering &&
      !this.owner && !this.pending && !this.picker && !this.panel && !this.command && !this.steering && !this.insertId) return
    const steerId = turn && !injected ? this.steerId : undefined
    if (event.name === 'SessionEnd' || (event.sessionId && event.sessionId !== this.confirmed)) {
      this.model = undefined
      this.modelLookedUp = false
    }
    const firstStart = event.name === 'SessionStart' && !this.sessionStarted
    if (event.name === 'SessionStart') this.sessionStarted = true
    if (event.name === 'SessionStart' || event.name === 'SessionEnd' || (event.sessionId && event.sessionId !== this.confirmed)) {
      this.fastMode = { at: Date.now() }
      // 启动时的档位标记可能先于首个 SessionStart 画出，同一次启动仍以它为准。
      this.setEffort(firstStart ? this.startup?.level : undefined)
    }
    if (!firstStart && (event.name === 'SessionStart' || event.name === 'SessionEnd' || event.name === 'UserPromptSubmit')) {
      this.startup = undefined
    }
    // 预热的 CLI 换到历史会话后沿用那条会话的模型，空白会话的启动参数不再适用。
    if (event.name === 'SessionStart' && event.source === 'resume') this.launchModel = undefined
    if (event.name === 'SessionStart' && event.model && isTerminalModelId(event.model)) {
      this.model = { id: event.model, at: Date.now() }
      this.launchModel = undefined
    }
    if (event.name === 'SessionEnd') {
      this.confirmed = undefined
      if (event.reason !== 'clear' && event.reason !== 'resume') this.ended = true
    }
    if (event.name === 'SessionStart' || event.name === 'UserPromptSubmit') this.confirmed = event.sessionId
    if (event.name === 'UserPromptSubmit') {
      this.submitted = this.pending ?? this.steerId
      if (!injected) this.typed = !!this.pending && this.typedAhead
      if (!event.agentId && !injected) this.unconfirmedInput = false
    }
    if (event.name === 'SessionStart' || event.name === 'SessionEnd') this.submitted = undefined
    this.invalidate()
    this.pending = pending
    this.steerId = steerId
    this.queueFinished = event.name === 'Stop'
    this.queueTurn = !injected && event.name === 'UserPromptSubmit' && event.sessionId ? randomUUID() : turn
  }

  input(p: TerminalChatInputParams, status: TermAgentStatus | undefined, write: (bytes: Buffer) => void, seq?: number) {
    if (p.action === 'respond') {
      const gate = seq && this.decision?.current(status, seq)
      if (!gate || this.ended || (this.confirmed !== p.sessionId && !((gate.kind === 'menu' || gate.kind === 'trust') && !this.confirmed)) || !this.acceptsNewInput || p.revision !== this.revision) invalid()
      const bytes = this.decision?.consume(p, gate)
      if (!bytes) invalid()
      this.invalidate()
      const revision = this.revision
      write(bytes)
      return { revision }
    }
    this.releaseStale()
    const last = this.last
    // 版本仍是那次写入的结果，说明之后没有任何输入或 Hook。
    if (last && last.result.revision === this.revision && p.sessionId === this.confirmed && p.revision === last.request.revision &&
      p.sendId === last.request.sendId && p.action === last.request.action && p.text === last.request.text) {
      this.ownerExpires = Date.now() + OWNER_HOLD_MS
      return last.result
    }
    // 聊天开始输入后画面不再是启动画面。
    this.startup = undefined
    const insert = p.action === 'insert'
    const clearRestored = p.action === 'clearRestoredPrompt'
    const clearSent = p.action === 'clearSentPrompt'
    const stash = p.action === 'stashPrompt'
    // Ctrl+S 在空输入框中会恢复上一份草稿。同一帧只能用一次，不能碰其他客户端的粘贴。
    if ((stash || clearSent) && (!(stash ? this.stashPrompt : this.canClearSentPrompt) || !this.acceptsNewInput || p.text !== undefined || !seq ||
      p.screenSeq !== seq || (stash && this.lastStashSeq === seq) || status?.source !== 'hook' ||
      (status.state !== 'idle' && status.state !== 'done'))) invalid()
    const stop = p.action === 'stop' || insert
    // 带图引导由同一发送 ID 依次写入图片和正文，最后回车；中途不接受其他输入。
    const steerPart = p.action === 'steer' || p.action === 'steerImage'
    const continuing = steerPart && this.steering && this.owner === p.sendId
    const steer = steerPart || (this.steering && p.action === 'submit')
    if (steer || insert) {
      if (!this.liveInput || !this.queueBinding(status) ||
        (insert ? !AGENT_CAPABILITIES.claude.terminalChatInsert : !AGENT_CAPABILITIES.claude.terminalChatSteer) ||
        (p.action === 'submit' ? p.text !== undefined : !!this.owner && !continuing) ||
        (insert && p.text !== undefined) ||
        (p.action === 'steer' && !isTerminalLiveText(p.text ?? '', true))) invalid()
    }
    const cycle = p.action === 'cyclePermission'
    // Ctrl+C 只消费本次插入的一次空闲画面。终端接管、输出更新或重复清除都不能再发此键。
    if (clearRestored && (!this.liveInput || !AGENT_CAPABILITIES.claude.terminalChatInsert || p.text !== undefined ||
      this.insertId !== p.sendId || !seq || p.screenSeq !== seq || status?.source !== 'hook' || status.state !== 'idle')) invalid()
    // 停止只是 Esc，同一轮内不必核对输入版本：Agent 连续工作时版本可能刚换过，停止仍须可靠。
    if (this.pending || this.confirmed !== p.sessionId || (p.action !== 'stop' && this.revision !== p.revision) ||
      !status || status.state === 'blocked' ||
      (stop || steer) !== (status.state === 'working') || (this.owner && this.owner !== p.sendId) ||
      (this.steering && p.action !== 'submit' && !continuing) ||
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
    const paneling = isTerminalPanelAction(action)
    // 面板只认用户点选时核对过的那一帧，画面一变（任务结束、列表重排）就不能再发键。
    if (paneling && action !== 'taskClose' && action !== 'rewindClose' && (!seq || p.screenSeq !== seq)) invalid()
    if ((cycle || picking || paneling) && (p.text !== undefined || this.owner || status.source !== 'hook' ||
      (status.state !== 'idle' && status.state !== 'done'))) invalid()
    let bytes: Buffer
    if (picking) {
      const key = this.picker?.consume(action, p.sendId)
      if (!key) invalid()
      this.picker = key.next
      bytes = key.bytes
    } else if (paneling) {
      const key = this.panel?.consume(action, p.sendId)
      if (!key) invalid()
      bytes = key
    } else {
      const speed = (p.action === 'command' && p.text?.startsWith('/fast ')) || this.command === 'speed'
      const rewind = (p.action === 'command' && p.text === '/rewind') || this.command === 'rewind'
      const side = (p.action === 'command' && p.text?.startsWith('/btw ')) || this.command === 'sideQuestion'
      const effortStatus = (p.action === 'command' && p.text === '/effort status') || this.command === 'effortStatus'
      const effortLevel = (p.action === 'command' && terminalEffortCommandLevel(p.text ?? '')) || this.command === 'effortConfirm'
      const tasks = (p.action === 'command' && p.text === '/tasks') || this.command === 'tasks'
      if ((speed || rewind || side || effortStatus || effortLevel || tasks) && (status.source !== 'hook' || (status.state !== 'idle' && status.state !== 'done'))) invalid()
      bytes = inputBytes(p, this.fastModeCommand, this.sideQuestion, this.effortStatus, this.stopTask)
      // 切模型也可能关闭或恢复快速模式，不能沿用上一次回执。
      if (p.action === 'submit' && (speed || this.command === 'modelConfirm')) this.fastMode = { at: Date.now() }
      this.picker = p.action === 'submit' && (this.command === 'modelConfirm' || this.command === 'effort' ||
        this.command === 'effortConfirm' || this.command === 'sideQuestion')
        ? new CommandPicker(p.sendId, this.command) : undefined
      this.panel = p.action === 'submit' && (this.command === 'tasks' || (this.command === 'rewind' && this.rewindTo))
        ? new ChatPanel(p.sendId, this.command) : undefined
    }
    // 压缩不开始新的一轮，后面的排队消息沿用已结束的原轮，等压缩完成后继续发送。
    // 刚恢复的会话或中断后没有可沿用的原轮，写出压缩时新建标识，否则压缩期间排队的消息只能暂停。
    const compact = p.action === 'command' ? isTerminalCompactCommand(p.text ?? '') : p.action === 'submit' && this.command === 'compact'
    const compacting = compact && p.action === 'submit'
    // 技能会开始新的一轮却没有提交 Hook，写出回车时就新建标识，否则技能运行期间及之后排队的消息只能暂停。
    const startingSkill = p.action === 'submit' && this.command === 'skill'
    const keepTurn = (compact && this.queueFinished ? this.queueTurn : undefined) ??
      (compacting || startingSkill ? randomUUID() : undefined)
    if (!steer) {
      if (compacting) this.queueFinished = true
      if (startingSkill) this.queueFinished = false
      this.skillExpires = startingSkill ? Date.now() + PENDING_HOLD_MS : undefined
      this.queueTurn = keepTurn
      this.reopenTurn = undefined
      this.compactExpires = compacting ? Date.now() + COMPACT_HOLD_MS : undefined
    }
    this.steering = steerPart
    // 覆盖客户端最长的回显等待（5 秒加按正文长度最多 20 秒）。每段写入都顺延。
    this.ownerExpires = Date.now() + (this.steering ? STEER_HOLD_MS : OWNER_HOLD_MS)
    this.steerId = steer && p.action === 'submit' ? p.sendId : undefined
    this.insertId = insert ? p.sendId : undefined
    this.revision = randomUUID()
    if (stash) this.lastStashSeq = seq
    this.owner = stop || clearRestored || clearSent || stash || cycle || picking || paneling || p.action === 'submit' ? undefined : p.sendId
    // CLI 本地命令不产生 UserPromptSubmit，后续输入由空提示符和最新版本共同约束。
    if (p.action === 'submit' && !this.command && !steer) {
      this.pending = p.sendId
      this.typedAhead = false
      this.pendingExpires = Date.now() + PENDING_HOLD_MS
    }
    this.command = p.action === 'skill' ? 'skill' : p.action !== 'command' ? undefined : p.text === '/effort' ? 'effort'
      : p.text === '/effort status' ? 'effortStatus'
      // 档位由 CLI 直接应用，只可能再弹出重读历史确认。
      : terminalEffortCommandLevel(p.text ?? '') ? 'effortConfirm'
      : p.text?.startsWith('/btw ') ? 'sideQuestion'
      : p.text === '/tasks' ? 'tasks'
      : p.text === '/rewind' ? 'rewind' : p.text?.startsWith('/model ') ? 'modelConfirm' : p.text?.startsWith('/fast ') ? 'speed' : compact ? 'compact' : 'other'
    const revision = this.revision
    try {
      write(bytes)
    } catch (error) {
      this.invalidate()
      throw error
    }
    // 写出的按键可能已回应 CLI 的菜单，旧菜单不能再从聊天卡片作答一次。
    this.decision?.closeMenu()
    if (action === 'submit') this.written = p.sendId
    const result = (action === 'paste' || action === 'steer' || action === 'skill') && p.text ? { revision, bodyDigest: promptDigest(p.text) } : { revision }
    this.last = action === 'paste' || action === 'image' || action === 'skill' ? { request: p, result } : undefined
    return result
  }
}
