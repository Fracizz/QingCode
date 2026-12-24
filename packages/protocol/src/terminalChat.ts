import { TERMINAL_EFFORT_LEVELS } from './agentTerminal'
import type { TerminalTranscriptPage } from './terminalTranscript'
import type { TermAgentStatus } from './workspace'

type Binding = { termId: string; sessionId: string; projectRoot?: string }

export type TerminalQueueItem = { text: string; images: string[] }
export type TerminalQueueSnapshot = {
  version: string
  items: TerminalQueueItem[]
  /** 支持单独领取和完成一条排队消息。 */
  itemDelivery?: true
  /** 支持将单行技能调用作为独立的排队条目。 */
  skillDelivery?: true
  /** 支持将 `/compact` 作为独立的排队条目，压缩结束后继续发送后面的消息。 */
  compactDelivery?: true
  /** 已安排在这个主轮正常结束后发送，可由另一端接回。 */
  turn?: string
  /** 目标能保存排队轮次，旧目标由当前客户端维持。 */
  sharedTurn?: true
  busy?: boolean
  /** 单条领取中的序号。投递期间各端先不在队列里显示这条，释放或待核对时恢复。 */
  claimed?: number
  /** 领取方超时未报告结果，内容可能已送达。改动正文前不能再次领取。 */
  unverified?: true
}
export type TerminalQueueParams = Binding & { version: string } & (
  | { action: 'replace'; items: TerminalQueueItem[]; turn?: string }
  | { action: 'claimItem'; index: number }
  | { action: 'claim' }
  | { action: 'release' | 'complete'; turn?: string }
)

export type TerminalChatReadParams = Binding & {
  before?: string
  after?: string
  subagentCursor?: string
  /** 支持共享队列的客户端首次传 0，随后只在版本变化时读取正文。 */
  queueVersion?: string
  /** 仅聊天视图请求主会话用户消息的内嵌图片，未请求时只返回数量。 */
  includeImages?: true
  /** 仅打开斜杠菜单或即将提交技能时读取，不随历史轮询反复扫描。 */
  includeSkills?: true
  /** 首次打开或游标失效时只返回最近的一小页，客户端随后在后台翻页补齐；带有效游标的读取不受影响，旧服务忽略。 */
  quick?: true
}
export type TerminalChatSkill = {
  name: string
  description: string
  scope: 'user' | 'repo'
  /** 目标机上的技能文件，供输入框里的技能标签点击打开。旧服务不提供此项。 */
  path?: string
  argumentHint?: string
  /** 目标会把技能名与参数分开粘贴，参数可以换行。旧服务只接受单行参数。 */
  multilineArgs?: true
  /** Claude 能否自行调用，决定技能可否改写成普通正文引导。旧服务不提供此项。 */
  modelInvocable?: boolean
}
/** term.chatChanged 只唤醒绑定的终端视图，正文仍走已授权的 chatRead。 */
export type TerminalChatChangedEvt = { termId: string; sessionId: string }

export type TerminalChatReadResult = TerminalTranscriptPage & {
  /** 由「新对话」启动且尚未提交首条消息，此时 CLI 可能还没有创建会话文件。 */
  newChat?: true
  skills?: TerminalChatSkill[]
  /** 支持在提交后比对主转录的新增用户消息和粘贴正文摘要。 */
  deliveryCheck?: boolean
  /** 分支自己的记录写出前，临时返回创建分支时继承的历史。 */
  inheritedHistory?: true
  chatEvents?: true
  /** 正在生成、尚未写入会话文件的回复（Markdown 原文）。CLI 支持 MessageDisplay Hook 时提供。 */
  liveReply?: { id: string; text: string }
  /** CLI 状态栏报告的本会话窗口，优先于 tokenUsage 里按模型估算的值。未转发状态栏时缺省。 */
  contextLimits?: { modelContextWindow: number; autoCompactWindow: number }
  status?: TermAgentStatus
  /** 主会话最近上报的模型。未返回时不能据默认项推断。 */
  model?: string
  /** 会话尚未上报模型时，本次新会话实际的启动参数：传了 `--model` 就是它，`default` 表示没传、由账号默认解析。 */
  launchModel?: string
  /** 本次 CLI 主会话通过 Hook 或命令回执报告的思考强度。 */
  effort?: string
  /** 主会话回报或重置档位时更新。普通输入不会使已识别的档位失效。 */
  effortRevision?: number
  /** 旧服务仅接受四个固定别名。 */
  modelIds?: boolean
  /** 目标支持在空闲的 Claude 输入框中逐次切换权限模式。 */
  permissionCycle?: boolean
  /**
   * CLI 只有启动时带放权参数才能进入完全访问。restart：经用户确认后可用 term.chatRestart 重启本会话开放；
   * granted：本次 CLI 已由用户确认重启并开放。缺省表示目标不支持重启。
   */
  fullAccess?: 'restart' | 'granted'
  /** 在原终端里重启过 CLI 时，当前 CLI 的启动时刻。终端的 startedAt 不变。 */
  processStartedAt?: number
  /** 只打开交互式选择器，带档位参数会修改用户默认值。 */
  effortPicker?: boolean
  /** 目标服务接受 `/effort <档位>`，由 CLI 直接切换，不再逐格操作面板。 */
  effortCommand?: boolean
  /** 当前 CLI 与目标服务支持只读的 /effort status。 */
  effortStatus?: true
  fastModeCommand?: boolean
  /** 未收到本次会话的明确回执时留空。 */
  fastMode?: boolean
  /** 目标允许在原命令的输入版本和发送 ID 下继续选择或确认。 */
  commandPicker?: boolean
  rewindPicker?: boolean
  /** 目标允许在回退菜单里选中用户编辑的那条消息，只恢复对话，不恢复代码。 */
  rewindTo?: true
  /** `term.open` 接受 `agent.forkAt`，可从较早的回复创建分支。旧服务会忽略该字段并继承全部历史，因此须先核对。 */
  forkFromReply?: true
  sideQuestion?: boolean
  /** 目标允许在空闲时打开 CLI 的 /tasks 面板，停止用户点选的一项后台命令。 */
  stopTask?: true
  /** 只允许操作已经由本端 xterm 绘制完成的同一帧。 */
  decision?: { kind: 'question' | 'permission' | 'mode' | 'binary' | 'menu' | 'trust'; seq: number }
  writable: boolean
  revision: string
  /** 已由 UserPromptSubmit 确认的最近一次聊天发送。 */
  submitted?: string
  /** 仅关联当前已确认的提问与正常结束事件。接管、审批、中断和切会话时失效。 */
  queueTurn?: string
  /** 审批或重绘暂时收回输入资格时，仍可识别同一主轮用于保存队列。 */
  queuePendingTurn?: string
  /** 仅在支持运行中输入的终端会话中提供。 */
  steer?: true
  /** 引导可带图片：目标接受 steerImage，并按开头图片占位核对入队正文。 */
  steerImages?: true
  insert?: true
  /** 目标接受以 `/目录/文件` 这类路径开头的普通正文。旧服务会按命令拒绝。 */
  pathMessages?: true
  /** 支持在插入中断后清除 CLI 回填的原题。 */
  clearRestoredPrompt?: true
  /** 允许在空闲时使用 CLI 原生暂存保留未提交的终端草稿。 */
  stashPrompt?: true
  /** 输入框里的文字不是用户刚在终端输入的。客户端核对它与已发送的消息一致后，可用 Ctrl+C 清除一次。 */
  clearSentPrompt?: true
  /** 刚在原终端提交的引导，仍需按增量转录确认是否被 CLI 收到。 */
  steerId?: string
  /** 插入所发的中断请求，接管、审批或换轮即失效。 */
  insertId?: string
  queue?: TerminalQueueSnapshot
}

/** 仅操作本次聊天打开的 /tasks 面板：下移、查看详情、停止详情里的任务和关闭面板。 */
export const TERMINAL_TASK_ACTIONS = ['taskDown', 'taskOpen', 'taskStop', 'taskClose'] as const
export type TerminalTaskAction = typeof TERMINAL_TASK_ACTIONS[number]

/** 仅操作本次聊天打开的回退菜单：上移到目标消息、打开恢复范围、下移选项、确认只恢复对话、清除 CLI 退回的原文和关闭菜单。 */
export const TERMINAL_REWIND_ACTIONS = ['rewindUp', 'rewindOpen', 'rewindDown', 'rewindRestore', 'rewindClear', 'rewindClose'] as const
export type TerminalRewindAction = typeof TERMINAL_REWIND_ACTIONS[number]

/** 聊天自己打开的 /tasks 面板或回退菜单里的按键，都须附带核对过的画面序号。 */
export function isTerminalPanelAction(action: unknown): action is TerminalTaskAction | TerminalRewindAction {
  return ([...TERMINAL_TASK_ACTIONS, ...TERMINAL_REWIND_ACTIONS] as readonly unknown[]).includes(action)
}

export type TerminalCommandPickerAction = 'effortLeft' | 'effortRight' | 'effortSession' | 'confirmSwitch' | 'cancelPicker'

/** 两端独立核对同一个 Claude CLI 重读历史确认框，不识别其他同意或取消提示。 */
export function claudeSwitchPrompt(setting: 'effort' | 'model', target: string): string {
  const title = setting === 'effort' ? 'Change effort level?' : 'Switch model?'
  const subject = setting === 'effort' ? 'effort level' : 'model'
  return `${title} Your next response will be slower and use more tokens ` +
    `This conversation is cached for the current ${subject}. Switching to ${target} means the full history gets re-read. ` +
    `❯ 1. Yes, switch to ${target} 2. No, go back enter to confirm · esc to cancel`
}

/** 整张重读历史确认框完整时返回要切换的设置和目标。空白按 CLI 的折行忽略，光标可在任一选项上。 */
export function claudeSwitchMenu(text: string): { setting: 'effort' | 'model'; target: string } | undefined {
  const line = text.trim().replace(/\s+/gu, ' ')
  const target = /1\. Yes, switch to ([^❯]{1,256}?) (?:❯ )?2\. No, go back/u.exec(line)?.[1]
  if (!target) return
  const setting = line.startsWith('Switch') ? 'model' : 'effort'
  if (setting === 'effort' && !TERMINAL_EFFORT_LEVELS.includes(target)) return
  const normalize = (value: string) => value.replace(/[\s❯]/gu, '').toLowerCase()
  if (line.split('❯').length === 2 && normalize(line) === normalize(claudeSwitchPrompt(setting, target))) return { setting, target }
}

const resumeOptions = String.raw`❯?1\.Resumefromsummary(?:\([^()]{1,40}\))?❯?2\.Resumefullsessionas-is❯?3\.Don['’]taskagainentertoconfirm·esctocancel$`
const resumeOptionsPattern = new RegExp(resumeOptions, 'iu')
const resumeMenuPattern = new RegExp(String.raw`^Thissessionis([\da-z]{1,16})oldand([\d.,]+[km]?)tokens\.[^❯]{1,300}` + resumeOptions, 'iu')

/**
 * 续接较久、较长的会话时，CLI 自行弹出的恢复方式菜单（https://code.claude.com/docs/en/sessions），没有对应的 Hook。
 * 目标只核对输出末尾的三个选项和底栏，局部重绘可能跳过说明文字。完整面板由客户端的 claudeResumeMenu 核对。
 */
export function endsWithClaudeResumeOptions(text: string): boolean {
  return resumeOptionsPattern.test(text.replace(/\s+/gu, ''))
}

/** 整张恢复方式菜单完整时返回距上次活动的时长和会话长度，空白按 CLI 的折行忽略。 */
export function claudeResumeMenu(text: string): { age: string; tokens: string } | undefined {
  const match = resumeMenuPattern.exec(text.replace(/\s+/gu, ''))
  if (match) return { age: match[1]!.replace(/(?<=[a-z])(?=\d)/giu, ' '), tokens: match[2]! }
}

const trustMenuPattern = /Trustthis(folder|repository)\?[^❯]{1,4096}(?:(?<no>❯)No,exitYes,|No,exit(?<yes>❯)Yes,)Itrustthis\1entertoconfirm·esctocancel$/u
const trustMovedPattern = /(?:(?<no>❯)No,exitYes,|No,exit(?<yes>❯)Yes,)Itrustthis(?:folder|repository)$/u

/**
 * CLI 启动时询问是否信任目录或仓库的菜单（2.1.354 实测），返回光标所在选项。菜单没有编号，也没有对应的 Hook。
 * 同时要求信任用户主目录、信任全部工作树等其他询问不在此列，仍到终端处理。
 * moved 只核对移动光标后重绘的两行选项，仅供已经见过整张菜单的 daemon 使用。
 */
export function claudeTrustCursor(text: string, moved = false): 'no' | 'yes' | undefined {
  const groups = (moved ? trustMovedPattern : trustMenuPattern).exec(text.replace(/\s+/gu, ''))?.groups
  return groups && (groups.yes ? 'yes' : 'no')
}

/** 每一步都消费上一步返回的版本。切会话、终端插入输入或重复提交时失效。 */
export type TerminalChatInputParams = Binding & {
  revision: string
  decisionSeq?: number
  /** 清除回填、暂存草稿、操作 /tasks 面板或回退菜单前客户端已解析的终端输出序号。 */
  screenSeq?: number
  /** steerImage：引导时先逐张粘贴的图片路径，同一发送 ID 再接 steer 正文或直接回车。 */
  action: 'respond' | 'command' | 'skill' | 'paste' | 'image' | 'submit' | 'stop' | 'steer' | 'steerImage' | 'insert' | 'clearRestoredPrompt' | 'stashPrompt' | 'clearSentPrompt' | 'cyclePermission' | TerminalCommandPickerAction | TerminalTaskAction | TerminalRewindAction
  text?: string
  sendId: string
}
/** 用户在聊天里确认启用完全访问后，结束空闲的 CLI 并在原终端带放权参数续接同一会话。其他启动入口不接受放权。 */
export type TerminalChatRestartParams = Binding & { revision: string; access: 'fullAccess' }
export type TerminalChatInputResult = { revision: string; bodyDigest?: string }

/**
 * 正文是否会被 CLI 当成斜杠命令或 Shell。命令名不含 `/`，CLI 把 `/目录/文件 …` 当普通消息，不能按命令拦下。
 * 目录级技能形如 `/apps/web:deploy`，仍按命令处理；`/src/a.ts:12` 这类行号不算。
 */
export function isTerminalDirective(text: string, pathMessages = false): boolean {
  const first = text.replace(/^[\s\p{Cf}]+/u, '')
  if (!/^[!/]/u.test(first)) return false
  return !pathMessages || !/^\/[^\s/]*\//u.test(first) || /^\/\S*:[a-zA-Z_][\w-]*(?:\s|$)/u.test(first)
}

/** 运行中只交付正文。CLI 会先清理格式字符再识别命令、Shell、记忆或后台任务前缀。 */
export function isTerminalLiveText(text: string, pathMessages = false): boolean {
  // 插入会先中断。提前预留 PTY 括号粘贴的 12 字节，避免中断后才发现超限。
  const limit = 1024 * 1024 - 12
  if (text.length > limit || (text.length * 3 > limit && new TextEncoder().encode(text).length > limit)) return false
  const first = text.replace(/^[\s\p{Cf}]+/u, '')
  return !!first && !/^[&#]/u.test(first) && !isTerminalDirective(first, pathMessages) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)
}

/** 只允许用户显式发起的单行 CLI 命令。认证、Shell 和任意按键不能走这个入口。 */
export const CLAUDE_TERMINAL_COMMANDS = ['model', 'permissions', 'effort', 'compact', 'context', 'cost', 'usage', 'status', 'plan', 'help'] as const

// 项目可自行创建同名文件。保留 CLI 内置入口的原始限制，尤其不能靠技能名打开认证或管理面板。
const reservedCommands = new Set([
  ...CLAUDE_TERMINAL_COMMANDS, 'account', 'auth', 'login', 'logout', 'signin', 'signout', 'setup-token',
  'btw', 'cd', 'branch', 'clear', 'config', 'exit', 'fast', 'fork', 'init', 'keybindings', 'mcp', 'memory',
  'plugin', 'plugins', 'privacy-settings', 'quit', 'remote-control', 'reset', 'resume', 'rewind', 'sandbox',
  'settings', 'skills', 'terminal-setup', 'trust', 'upgrade',
])

export function isTerminalSkillName(name: string): boolean {
  return name.length <= 128 && /^[a-zA-Z0-9_][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_][a-zA-Z0-9_-]*)*$/u.test(name) &&
    !reservedCommands.has(name.toLowerCase())
}

/**
 * 形如 `/技能名 参数` 的正文，返回技能名；参数可以换行，保留名和嵌套指令一律不算。
 * 只判断正文形状，是否真有这个技能、目标是否接受多行参数，由发送时按当前 PTY 的技能列表核对。
 */
export function terminalSkillInvocation(text: string): string | undefined {
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)) return undefined
  const match = /^\/(\S+)(?:\s+(\S[\s\S]*))?$/u.exec(text.trim())
  if (!match || /^[!/]/u.test(match[2] ?? '')) return undefined
  const name = match[1]!
  return isTerminalSkillName(name) ? name : undefined
}

/** 单次只提交当前 PTY 已发现的一个技能及其参数，不能将任意 /命令包装成技能。 */
export function isTerminalChatSkill(text: string, skills: readonly TerminalChatSkill[] | undefined): boolean {
  if (!skills?.length) return false
  const name = terminalSkillInvocation(text)
  const multiline = /[\t\n\u2028\u2029]/u.test(text.trim())
  return !!name && skills.some((skill) => skill.name === name && (!multiline || skill.multilineArgs))
}

/**
 * 中文输入常在技能名后直接写参数，如 `/sshctl关闭服务`，CLI 会把整段当成未知命令。
 * 开头恰好是已知技能名且紧跟非 ASCII 字符时补一个空格，其余正文原样返回。
 */
export function separateTerminalSkillArgs(text: string, skills: readonly TerminalChatSkill[] | undefined): string {
  const match = /^\s*\/([a-zA-Z0-9_:-]+)(?=[^\x00-\x7f\s])/u.exec(text)
  if (!match || !isTerminalSkillName(match[1]!) || !skills?.some(({ name }) => name === match[1])) return text
  return match[0] + ' ' + text.slice(match[0].length)
}

/**
 * 草稿里的 `/` 片段能否补全技能名。正文中段的 `/技能名` 随普通消息发送，由 Claude 自行识别；
 * 以命令开头的草稿只在写命令名，或给技能写参数时补全，避免补出无法提交的嵌套指令。
 */
export function canCompleteTerminalSkill(text: string, pathMessages = false): boolean {
  if (!isTerminalDirective(text, pathMessages)) return /(?:^|\s)\//u.test(text)
  const draft = text.trimStart()
  return draft.startsWith('/') && (!/\s/u.test(draft) || !!terminalSkillInvocation(draft))
}

/** 手动压缩命令，可附带单行的保留重点。是唯一可排队的内置命令。 */
export function isTerminalCompactCommand(text: string): boolean {
  return /^\/compact(?: [^\x00-\x1f\x7f-\x9f\u2028\u2029]+)?$/u.test(text.trim())
}

/**
 * 校验队列存储格式。技能仍须在提交前按当前 PTY 的技能列表核对。
 * pathMessages：目标接受以路径开头的正文。界面按目标能力传入，已入队的内容由目标自行核对。
 */
export function isQueueMessage(text: string, images: readonly string[] = [],
  { allowSkill = false, allowCompact = false, pathMessages = true }: { allowSkill?: boolean; allowCompact?: boolean; pathMessages?: boolean } = {}): boolean {
  if (allowCompact && !images.length && isTerminalCompactCommand(text)) return true
  if (allowSkill && !images.length && terminalSkillInvocation(text)) return true
  return (!!text.trim() || !!images.length) && !isTerminalDirective(text, pathMessages) &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)
}

/** 临时提问只允许单行正文，禁止控制字符和嵌套指令。 */
export function isTerminalSideQuestion(text: string): boolean {
  return text.startsWith('/btw ') && text.length <= 2053 && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(text) &&
    isTerminalLiveText(text.slice(5))
}

/** 只允许单个模型标识符，包括提供方前缀、版本和长上下文后缀。 */
export function isTerminalModelId(value: string): boolean {
  return value.length <= 256 && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*(?:\[1[mM]\])?$/u.test(value)
}

/** CLI 回执也可能返回展示名称。它只能用于显示，不能作为带空格的命令参数。 */
export function isTerminalModelLabel(value: string): boolean {
  return isTerminalModelId(value) || /^(?:Claude )?(?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)?$/u.test(value)
}

/** `/effort <档位>` 中的档位。查询、自动档和其他参数不在此列。 */
export function terminalEffortCommandLevel(text: string): string | undefined {
  const level = text.startsWith('/effort ') ? text.slice('/effort '.length) : ''
  return TERMINAL_EFFORT_LEVELS.includes(level) ? level : undefined
}

export function isTerminalChatCommand(text: string, modelIds = true, effortPicker = true, fastModeCommand = false, rewindPicker = false, effortStatus = false,
  effortCommand = false): boolean {
  if (text === '/rewind') return rewindPicker
  if (text === '/fast on' || text === '/fast off') return fastModeCommand
  if (text === '/effort') return effortPicker
  if (text === '/effort status') return effortStatus
  if (terminalEffortCommandLevel(text)) return effortCommand
  if (text.startsWith('/model ')) {
    const id = text.slice('/model '.length)
    return modelIds ? isTerminalModelId(id) : /^(?:sonnet|opus|haiku|default)$/u.test(id)
  }
  return CLAUDE_TERMINAL_COMMANDS.some((name) => text === '/' + name) ||
    /^\/compact [^\x00-\x1f\x7f-\x9f]+$/u.test(text)
}
