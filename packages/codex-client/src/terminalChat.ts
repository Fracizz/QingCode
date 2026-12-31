import { customAnswerEcho, decisionHasResidue, decisionValueAllowed, terminalDecision, terminalDecisionId, type TerminalDecisionView } from './terminalDecision'
import { ChatQueue, terminalSkillSteerBlock, terminalSkillSteerText } from './terminalQueue'
import { claudeSwitchMenu, CLAUDE_TERMINAL_COMMANDS, isQueueMessage, isTerminalChatCommand, terminalEffortCommandLevel, isTerminalSideQuestion, isTerminalCompactCommand, isTerminalChatSkill,
  isTerminalDirective, isTerminalLiveText, terminalSkillInvocation, type TerminalChatSkill } from '../../protocol/src/terminalChat'
import { isTerminalForkPoint } from '../../protocol/src/agentTerminal'
import { t, translateMessage } from '../../protocol/src/i18n'
import { basename } from './fileLocations'
import { claudeModelName } from './modelText'
import type { ModelOption } from './modelSelection'
import type {
  TerminalChatInputParams, TerminalChatInputResult, TerminalChatReadParams, TerminalChatReadResult, TerminalChatRestartParams, TerminalCommandPickerAction,
  TerminalQueueItem, TerminalQueueParams, TerminalQueueSnapshot, TerminalRewindAction, TerminalTaskAction,
} from '../../protocol/src/terminalChat'
import { withoutInvisibleCharacters, type TerminalSubagent, type TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import type { TermChatQueueSummary } from '../../protocol/src/workspace'
import type { ItemView } from './conversationState'
import { matchesPromptBody, matchesSentPrompt, panelIdentity, readTerminalPanel, replyFrame, stablePreview, type TerminalPanel } from './terminalLive'
import { groupTurns } from './turnGroups'
import { terminalHistory, type TerminalHistory } from './terminalHistory'
import {
  rememberTerminalChatHistory, terminalChatHistorySnapshot, type TerminalChatHistoryPage, type TerminalChatHistorySnapshot,
} from './terminalChatHistoryCache'
import { terminalTranscriptItems } from './terminalTranscript'
import { terminalPromptTop } from './terminalChatScreen'
import { mergeTaskEnds, terminalBackgroundTasks, type TerminalBackgroundTask } from './terminalBackgroundTasks'
import { TerminalDeliveryCheck, type TerminalDelivery } from './terminalDelivery'
import { isEffortRedrawing, terminalCommandPicker, terminalEffortLevels, terminalEffortResult, terminalEffortStatus, terminalModelResult, terminalScreenEffort, type TerminalCommandPicker } from './terminalCommandPicker'
import { bareCommand, isTaskPanelOpen, matchesTaskCommand, terminalTaskPanel } from './terminalTaskPanel'
import { terminalPermissionFooter, terminalPermissionLabel, terminalPermissionMode, terminalPermissionModes, type TerminalPermissionMode } from './terminalPermissions'
import { claudeBypassPrompt, claudeTrustDeclined, claudeTrustMenu, claudeTrustMoved, claudeTrustPrompt } from './terminalTrust'
import { matchesRewindMessage, RESTORE_CONVERSATION, rewindBody, rewindListPosition, terminalRewindMenu, terminalRewindStep, terminalRewindWalk } from './terminalRewind'

export type { TerminalCommandPicker } from './terminalCommandPicker'

export type TerminalChatRpc = {
  screenSeq?(): number
  subscribeScreen?(listener: () => void): () => void
  queue?(params: TerminalQueueParams): Promise<TerminalQueueSnapshot>
  queueDelivered?(images: string[]): void
  subscribe?(listener: (name: string, payload: unknown) => void): () => void
  read(params: TerminalChatReadParams): Promise<TerminalChatReadResult>
  input(params: TerminalChatInputParams): Promise<TerminalChatInputResult>
  /** 重启 CLI 以开放完全访问。仅在用户确认后调用，未提供时只能切换 CLI 已开放的档位。 */
  restart?(params: TerminalChatRestartParams): Promise<unknown>
  /** 让 CLI 按当前窗口大小整屏重绘。终端过矮或画面残缺读不到输入框时用来自动恢复，不写入任何按键。 */
  repaintScreen?(): void
}
type TerminalSubmission = {
  item: Extract<ItemView, { kind: 'user' }>
  echoedId?: string
  /** 未送达的气泡之后，用户已在终端另起提问：气泡留在原位置，不跟着排到最新消息后面。 */
  afterId?: string
}
type TerminalSteerPreview = { item: TerminalSubmission['item']; afterId?: string }
export type ConfirmedTerminalSteer = TerminalSteerPreview & { check: TerminalDeliveryCheck }

export type TerminalChatState = {
  tokenUsage?: TerminalChatReadResult['tokenUsage']
  skills?: readonly TerminalChatSkill[]
  skillsLoading?: boolean
  subagents?: TerminalSubagent[]
  /** 已转入后台且未收到结束通知的命令。 */
  backgroundTasks?: TerminalBackgroundTask[]
  /** CLI 空闲且输入框为空，可经 /tasks 面板停止后台命令。 */
  canStopTask?: boolean
  preview?: string
  /** 正在生成、尚未写入会话文件的回复。只用于显示，不进入历史、投递核对和搜索定位。 */
  liveReply?: { id: string; text: string }
  panel?: TerminalPanel
  decision?: TerminalDecisionView
  delivery?: TerminalDelivery
  submission?: TerminalSubmission
  /** CLI 已确认入队、尚未写成正式用户消息的引导。 */
  confirmedSteers?: readonly TerminalSteerPreview[]
  /** 发送失败的气泡可原样重发：终端输入框为空，或本次粘贴仍原样留在输入框、只差回车；正在回答别的提问时改为排队。 */
  canRetry?: boolean
  /** 只有正文和图片（resumeImages）都原样的草稿可由发送按钮补按回车。其他操作仍受 writable 限制。 */
  resumeText?: string
  resumeImages?: readonly string[]
  /** 普通消息、技能和压缩可在发送前暂存 CLI 草稿，自动排队在草稿稳定后同样使用。不开放其他命令和切档。 */
  canStashPrompt?: boolean
  /**
   * CLI 没有在运行，但暂时确认不了输入框可写。仍允许用户点发送：先自动恢复并重新核对，仍不可写才说明原因，
   * 期间不写入终端。只用于用户主动发送，自动发送和其他操作仍看 writable。
   */
  canAttempt?: boolean
  model?: string
  /** 会话还没上报模型时，本次新会话的启动参数；只用于显示，不参与档位与速度判断。 */
  launchModel?: string
  /** 当前模型来自本会话最近一次 `/model` 回执，之后还没有新回复。 */
  modelSwitched?: boolean
  /** CLI 画在输入框下方的原生提示，原文照搬。 */
  inputHints?: readonly string[]
  modelIds?: boolean
  effortPicker?: boolean
  effortCommand?: boolean
  fastModeCommand?: boolean
  fastMode?: boolean
  commandPicker?: boolean
  rewindPicker?: boolean
  /** 可先把对话退回到被编辑的消息之前再重发，不恢复代码。 */
  canRewindTo?: boolean
  /** CLI 已撤回且原文仍在输入框中的消息，可直接替换。 */
  returnedPromptId?: string
  forkFromReply?: boolean
  sideQuestion?: boolean
  history?: TerminalHistory
  picker?: TerminalCommandPicker
  effort?: string
  permissionMode?: TerminalPermissionMode
  permissionTarget?: TerminalPermissionMode
  canCyclePermission?: boolean
  fullAccessAvailable?: boolean
  /** 启用完全访问需要重启本会话的 CLI，界面须在确认时说明。 */
  fullAccessRestart?: boolean
  /** CLI 重启过时，当前进程的启动时刻。 */
  processStartedAt?: number
  canQueue?: boolean
  canAutoQueue?: boolean
  canSteer?: boolean
  /** 目标服务支持带图引导（逐张粘贴图片后再写正文）。 */
  steerImages?: boolean
  /** 目标接受以路径开头的普通正文，未声明时仍按命令拦下。 */
  pathMessages?: boolean
  canInsert?: boolean
  queued?: readonly string[]
  queueItems?: TerminalQueueItem[]
  queueVersion?: string
  queueItemDelivery?: boolean
  queueSkills?: boolean
  /** 目标支持排队 `/compact`。 */
  queueCompact?: boolean
  queueBusy?: boolean
  queueError?: string
  queuePaused?: boolean
  /** 上次排队发送已写回车但未确认，内容可能已送达，改动前不能再发。 */
  queueUnverified?: boolean
  items: ItemView[]
  loading: boolean
  hasEarlier: boolean
  historyBefore?: string
  sending: boolean
  /** 本次消息已等了几秒仍无结果。界面说明仍在等待，并允许 stopWaiting。 */
  slowSend?: boolean
  working: boolean
  blocked: boolean
  writable: boolean
  error: string | null
  notice: string | null
  /** CLI 刚启动、尚未报告会话：还没有输入框属正常，界面显示启动中，不提示到终端检查。 */
  starting?: boolean
}

type CommandCapabilities = Pick<TerminalChatState, 'modelIds' | 'effortPicker' | 'effortCommand' | 'commandPicker' | 'sideQuestion'>

export function isTerminalComposerCommand(text: string, state: CommandCapabilities | null) {
  return isTerminalChatCommand(text, !!state?.modelIds, !!state?.effortPicker, false, false, false, !!state?.effortCommand && !!state.commandPicker) ||
    (!!state?.sideQuestion && isTerminalSideQuestion(text))
}

/**
 * 用量面板的压缩操作，两端共用。运行中排到队尾，空闲时直接执行。
 * 终端留有草稿时由 CLI 先暂存、执行后恢复；未发出的粘贴仍占着输入框时须先处理。
 * ready：本端连着可写终端，且没有正在进行的上传或其他操作。
 */
export function terminalCompactAction(state: TerminalChatState | null, ready: boolean): { willQueue: boolean; blocked: string | null } {
  if (state?.working && state.panel?.kind === 'compact') return { willQueue: false, blocked: t('正在压缩对话…') }
  if (state?.queueItems?.some(({ text }) => isTerminalCompactCommand(text))) return { willQueue: false, blocked: t('压缩已在排队') }
  const willQueue = !!(ready && state?.working && state.canQueue && state.queueCompact &&
    !state.sending && !state.queueBusy && !state.queueUnverified)
  if (willQueue) return { willQueue, blocked: null }
  return { willQueue, blocked: state?.working || state?.sending || state?.queueBusy || state?.queueItems?.length || state?.queued?.length
    ? t('请先等待当前操作结束')
    : !ready || !state || state.blocked || !(state.writable || ((state.canStashPrompt || state.canAttempt) && state.resumeText === undefined))
      ? t('请到终端检查提示或未发送的输入。') : null }
}

export function terminalCommandOptions(state: CommandCapabilities | null) {
  const descriptions = {
    model: t('切换模型'), permissions: t('管理权限规则'), effort: state?.commandPicker ? t('调整思考强度') : t('在终端中调整思考强度'), compact: t('压缩对话'), context: t('上下文'),
    cost: t('费用'), usage: t('用量'), status: t('状态'), plan: t('计划模式'), help: t('帮助'),
  }
  const options: { name: string; description: string }[] = CLAUDE_TERMINAL_COMMANDS
    .filter((name) => isTerminalChatCommand('/' + name, !!state?.modelIds, !!state?.effortPicker))
    .map((name) => ({ name, description: descriptions[name] }))
  if (state?.sideQuestion) options.push({ name: 'btw', description: t('临时提问，不加入主对话。请在命令后输入单行问题。') })
  return options
}

/** 终端只标记当前会话上报过的模型，或本次会话确实的启动参数，不能拿结构化对话的偏好补选。 */
export function terminalModelChoices(models: ModelOption[], model: string | undefined,
  modelIds: boolean,
  capabilities?: Pick<TerminalChatState, 'effortPicker' | 'commandPicker' | 'fastModeCommand' | 'fastMode' | 'launchModel'>) {
  // CLI 还没上报模型时按本次启动参数显示：传了 --model 就是它，default 表示没传、等同列表里的默认模型。
  // 档位与速度仍要等 CLI 自己回报，切换也以上报的模型为准，这里只补上名称。
  const launched = model ? undefined : capabilities?.launchModel
  const current = launched === 'default'
    ? (models.find((item) => item.model === 'default') ?? models.find((item) => item.isDefault))?.model
    : model ?? launched
  // /model 成功时可能只回报 “Opus 5.5”。仅接受唯一的完整名称，不按系列、前缀或列表顺序猜测。
  const name = current?.replace(/^Claude /u, '')
  const named = models.filter((item) => item.model !== 'default' && (item.displayName.replace(/^Claude /u, '') === name ||
    (!!item.resolvedModel && claudeModelName(item.resolvedModel) === name)))
  const selected = models.find((item) => item.model === current) ??
    models.find((item) => item.model !== 'default' && current && item.resolvedModel === current) ??
    (named.length === 1 ? named[0] : undefined)
  // 隐藏名单由调用方过滤候选列表，会话正在使用的模型照常显示。
  const show = !!current
  const effortPicker = !!(show && !launched && capabilities?.commandPicker && capabilities.effortPicker)
  // 整份目录都没有快速模式字段（旧缓存、别名表）时无从判断，照常提供，由 CLI 在 /fast 时决定。
  const fastMode = selected && (selected.supportsFastMode ?? !models.some((item) => item.supportsFastMode !== undefined))
  const efforts = effortPicker ? selected?.efforts.filter(({ value }) => terminalEffortLevels.includes(value)) ?? [] : []
  return {
    options: models.filter((item) => !item.hidden && isTerminalChatCommand('/model ' + item.model, modelIds)),
    selected: show ? selected?.model : undefined,
    canReadEffort: effortPicker && (!selected || efforts.length > 0),
    efforts,
    // 快速模式默认关闭，没有回执时按标准显示。
    speedId: capabilities?.fastMode ? 'fast' : null,
    speeds: show && !launched && capabilities?.fastModeCommand && fastMode ? [
      { id: null, label: t('标准'), description: terminalSpeedConfirmation(false), boltCount: 0 },
      { id: 'fast', label: t('快速'), description: terminalSpeedConfirmation(true), boltCount: 1 },
    ] : [],
    label: show ? selected ? translateMessage(selected.displayName) : claudeModelName(current) : t('模型'),
    tooltip: show ? current : undefined,
  }
}

export type TerminalModelSetting = { effort: string } | { fastMode: boolean }

/** 已被新操作接替、仍在后台对账的发送最多保留几条。 */
const LATE_CHECK_LIMIT = 4
/** 切走对话后继续核对已写出回车的发送：其他 UserPromptSubmit Hook 可能让转录晚十几秒写入。 */
const SETTLE_MS = 30_000
const SETTLE_INTERVAL_MS = 500

/** 回车请求仍在路上时也可从同一会话只读核对，避免已送达的消息一直等写入响应。 */
const SUBMIT_ACK_MS = 1500

/** 输入框短暂读不出时沿用上次读数、暂不提示到终端检查的时长。 */
const LIVE_PROMPT_GRACE_MS = 1500

/** 会话记录持续读不到多久才提示。 */
const UNAVAILABLE_GRACE_MS = 5000
/** 连续读取失败几次才提示，此前静默重试。 */
const READ_FAILURE_LIMIT = 3
/**
 * 手动发送遇到断线、读取失败或终端正在接回时的最长等待，期间气泡保持发送中。
 * 须短于目标端 30 秒的输入归属期限，超过后目标会拒绝补写的回车。
 */
const CONNECTION_WAIT_MS = 15_000
const CONNECTION_RETRY_MS = 500
/** 已连上且能读屏时，等输入框画完整的时长。 */
const PROMPT_SETTLE_MS = 1500
/** 重绘途中读不出面板时，继续显示原卡片的时长。 */
const DECISION_HOLD_MS = 1500
/** 面板持续认不出多久才请求重绘，避开画到一半的帧。 */
const DECISION_REPAINT_DELAY_MS = 300
/** 等待重绘结果的时长，期间不显示夹着残留内容的终端原文。 */
const DECISION_REPAINT_WAIT_MS = 2500
/** 点选遇到旧帧时最多核对的次数。等待回答时 CLI 仍会闪烁圆点、逐秒倒数，帧号约每 0.6 秒变一次。 */
const DECISION_ATTEMPTS = 5
/** 请求 CLI 整屏重绘后，等输入框重新画出的时长。重绘要往返数次。 */
const REPAINT_SETTLE_MS = 5000
/**
 * 按键写出后等终端画面反应的上限。目标繁忙或链路延迟大时，CLI 可能数秒后才画出回显，画面未变只说明还没轮到处理。
 * 加上回显开始后的核对时间，仍须短于目标端 30 秒的输入归属期限。
 */
const SLOW_SCREEN_MS = 15_000
/** 单次等待画面反应的总上限。 */
const ECHO_LIMIT_MS = 25_000
/** 回车写出后等 CLI 收下的上限，略长于目标端 20 秒的待确认期限，由目标先给出结论。 */
const RECEIPT_WAIT_MS = 25_000

/** 发送多久仍无结果才提示响应较慢并允许停止等待。 */
const SLOW_NOTICE_MS = 4000

export function terminalSpeedConfirmation(fast: boolean) {
  return fast
    ? t('开启快速模式可能额外计费，Claude 可能切换模型并记住此设置。')
    : t('切换到标准速度后，Claude 可能记住此设置。')
}

type PickerSession = {
  command: string
  revision: string
  sendId: string
  expires: number
  effortTarget?: string
  resultUntil?: number
}

function samePicker(a: TerminalCommandPicker, b?: TerminalCommandPicker): boolean {
  return a.kind === 'effort' ? b?.kind === 'effort' && a.selected === b.selected
    : b?.kind === 'confirm' && a.setting === b.setting && a.target === b.target
}

/**
 * echoOnly：技能没有提交 Hook，回车写出即算发出，只用转录回显替换本地气泡。
 * seen：写回车前已在聊天里的用户记录。核对失效后，据此认出之后新出现的同文记录就是本次发送的回显。
 */
type PendingSubmission = {
  check: TerminalDeliveryCheck; revision?: string; confirm?: () => void; echoOnly?: boolean; seen?: ReadonlySet<string>
  /** 写回车前核对过的输入框内容。仍原样留着说明 CLI 还没处理到回车。 */
  prompt?: string
  /** 控制器销毁后才核对到送达时，只通知界面清除原稿。排队消息由队列的持有端对账，不设此项。 */
  settle?: () => void
}

/** 目标确认回车在写入终端之前就被拒绝，内容一定没有提交。断线、超时和旧服务的错误不算。 */
function inputRejected(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'term_input_rejected'
}

/** 请求没有得到目标的答复，可能未送达，也可能只丢了响应。目标明确拒绝的错误不在此列。 */
function connectionLost(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error &&
    ['network', 'timeout', 'closed', 'disconnected', 'not_connected'].includes(String(error.code))
}

type UserTranscriptEntry = Extract<TerminalTranscriptEntry, { kind: 'user' }>

/** 没有在回退菜单里找到或核对上目标消息，菜单已收起，对话未改动。 */
class RewindUnavailable extends Error {}

function userIds(entries: readonly TerminalTranscriptEntry[]): ReadonlySet<string> {
  return new Set(entries.filter((entry) => entry.kind === 'user').map(({ id }) => id))
}

/** 会话里最近确认的思考强度。重新挂载聊天时，目标的档位版本和模型都没变才沿用，否则以新读数为准。 */
type KnownEffort = { effort: string; revision: number; model?: string }
const knownEfforts = new Map<string, KnownEffort>()
const KNOWN_EFFORT_LIMIT = 32

function rememberEffort(key: string, value: KnownEffort | undefined) {
  knownEfforts.delete(key)
  if (!value) return
  knownEfforts.set(key, value)
  // 只保留最近打开的会话，Map 按插入顺序淘汰最旧的一条。
  if (knownEfforts.size > KNOWN_EFFORT_LIMIT) knownEfforts.delete(knownEfforts.keys().next().value!)
}

/** 未写回车就放弃的普通消息。只有最后一段已写入且完整回显可核对时，才能沿用原发送 ID。 */
type FailedSend = {
  item: Extract<ItemView, { kind: 'user' }>
  text: string
  images: string[]
  imagePreviews?: string[]
  confirm?: () => void
  sendId: string
  /** 用户在终端里自行按回车发出同一内容时，据此认出转录里的新记录。 */
  echo?: { check: TerminalDeliveryCheck; seen: ReadonlySet<string> }
  /** 失败后已有别的提问开始新一轮，当前运行的不是这条消息，可以改为排队。 */
  otherTurn?: boolean
  /** command：技能原文。读输入框时按本次命令放行唯一匹配的补全项。before：最后一段之前已核对的输入框内容。 */
  resume?: { revision: string; start: TerminalChatReadResult; bodyDigest?: string; before: string; matches: (prompt: string | null) => boolean; command?: string }
}

/** 技能回车写出后只等转录回显替换气泡。CLI 不发提交 Hook，按降级提交处理。 */
function skillEcho(sendId: string, start: TerminalChatReadResult, text: string, seen: ReadonlySet<string>, digest?: string): PendingSubmission {
  return { check: new TerminalDeliveryCheck(sendId, { ...start, deliveryCheck: false }, text, 0, digest), echoOnly: true, seen }
}

/** 用户主动停止等待：说明回车是否写出，避免在可能已送达时重复发送。 */
function stoppedWaitError(entered: boolean, wrote: boolean, result: TerminalDelivery) {
  if (entered && result !== 'sending') return deliveryError(result)
  return entered ? t('已停止等待，尚未确认是否送达，后台会继续核对。草稿已保留，请避免重复发送。')
    : wrote ? t('已停止等待，消息没有提交，草稿已保留。终端输入框里可能留有正文。')
    : t('已停止等待，消息尚未发出，草稿已保留。')
}

function deliveryError(result: TerminalDelivery) {
  if (result === 'mismatch') return t('对话记录中的正文或图片数量与发送内容不符，已保留草稿。请检查终端，避免重复发送。')
  if (result === 'unknown' || result === 'submitted') return t('已提交，暂未核对到完整内容。草稿已保留，请检查终端，避免重复发送。')
  return t('未确认发送，草稿已保留。请先检查终端，避免重复发送。')
}

// 终端没有结构化 turn 元数据，中断已映射为消息。等待审批时仍要展示当前步骤。
export function terminalChatTimeline(items: readonly ItemView[], active: boolean) {
  return groupTurns(items, undefined, active, { includeSubagents: true, estimateDurationFromMessages: true })
    .filter((entry) => entry.kind === 'item' || entry.kind === 'tools' || entry.kind === 'work')
}

/** 终端没有轮次 ID，以最近一次提问作为本轮起点。引导和回答不开始新一轮，提问不在已加载记录里时没有开始时间。 */
export function terminalActiveTurn(items: readonly ItemView[]): { startMs?: number; itemIds: string[] } {
  const start = items.findLastIndex((item) => startsTurn(item) || (item.kind === 'notice' && item.recap))
  const prompt = items[start]
  return {
    ...(prompt?.kind === 'user' && prompt.sentAt !== undefined ? { startMs: prompt.sentAt } : {}),
    itemIds: items.slice(start + 1).map(({ id }) => id),
  }
}

/** 一条可创建分支的回复。at 是分支位置，缺省时由 CLI 继承全部已保存的历史。 */
export type TerminalForkPoint = { replyId: string; at?: string }

/** 新一轮从用户消息开始，引导和回答属于当前轮。 */
const startsTurn = (item: ItemView) => item.kind === 'user' && item.steering !== 'currentTurn' && !item.answeredQuestions?.length

/** 每轮最后一条完成的回复都可创建分支。目标不支持指定位置时只保留最近一条，避免从旧回复分支却带上之后的内容。 */
export function terminalForkPoints(state: TerminalChatState | null): TerminalForkPoint[] {
  if (!state?.history?.hasUser || state.loading || state.error) return []
  const { items } = state
  // 运行中的正文可能只是工具执行前的说明，跳过当前用户消息及其后续条目。
  const end = state.working || state.blocked ? items.findLastIndex(startsTurn) : items.length
  const points: TerminalForkPoint[] = []
  let covered = false
  for (let index = end - 1; index >= 0; index--) {
    const item = items[index]!
    if (startsTurn(item)) covered = false
    if (covered || item.kind !== 'agent' || item.streaming || !item.text.trim()) continue
    covered = true
    // 正文条目的 id 由消息 UUID 和内容块序号组成。
    const at = item.id.split(':block:')[0]
    const exact = state.forkFromReply && isTerminalForkPoint(at) ? at : undefined
    // 后面没有新提问时与完整会话一致，仍由 CLI 直接分支，可使用预热的终端。
    const complete = !points.length && !items.slice(index + 1).some(startsTurn)
    if (points.length && !exact) continue
    points.push({ replyId: item.id, ...(exact && !complete ? { at: exact } : {}) })
    if (!state.forkFromReply) break
  }
  return points.reverse()
}

/** 从所选内容提问时的分支位置：取所在轮次的回复，该轮没有回复时取前一轮。正在运行的一轮沿用完整会话。 */
export function terminalForkPointAt(state: TerminalChatState | null, itemId: string | undefined): string | undefined {
  if (!state || itemId === undefined) return undefined
  const { items } = state
  const selected = items.findIndex(({ id }) => id === itemId)
  if (selected < 0) return undefined
  const next = items.findIndex((item, index) => index > selected && startsTurn(item))
  if (next < 0) return undefined
  const position = new Map(items.map(({ id }, index) => [id, index]))
  return terminalForkPoints(state).findLast(({ replyId }) => position.get(replyId)! < next)?.at
}

/** 发送中的气泡是本地预览。收到主转录后直接使用真实消息，历史和投递核对仍只消费转录。 */
export function terminalChatItems(items: ItemView[], submission?: TerminalSubmission, steers?: readonly TerminalSteerPreview[],
  liveReply?: TerminalChatState['liveReply']): ItemView[] {
  let shown = items
  if (steers?.length) {
    const after = new Map<string | undefined, TerminalSteerPreview[]>()
    for (const steer of steers) {
      const group = after.get(steer.afterId)
      if (group) group.push(steer)
      else after.set(steer.afterId, [steer])
    }
    // 固定在入队时的消息位置，之后到达的工具和回复继续排在气泡后面。
    shown = [...(after.get(undefined) ?? []).map(({ item }) => item)]
    after.delete(undefined)
    for (const item of items) {
      shown.push(item)
      for (const steer of after.get(item.id) ?? []) shown.push(steer.item)
      after.delete(item.id)
    }
    for (const group of after.values()) for (const steer of group) shown.push(steer.item)
  }
  if (submission && !submission.echoedId) {
    const at = submission.afterId === undefined ? -1 : shown.findIndex(({ id }) => id === submission.afterId)
    shown = at < 0 ? [...shown, submission.item] : [...shown.slice(0, at + 1), submission.item, ...shown.slice(at + 1)]
  }
  return liveReply ? [...shown, { kind: 'agent', id: 'live-' + liveReply.id, text: liveReply.text, streaming: true }] : shown
}

/** 会话文件已收到同一段正文后撤下临时回复。文件可能先于最后一批上报更新，因此按开头匹配。 */
function pendingReply(reply: TerminalChatReadResult['liveReply'], items: readonly ItemView[]) {
  const text = reply?.text.trim()
  if (!text) return
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!
    if (item.kind === 'user' && item.steering !== 'currentTurn' && !item.answeredQuestions?.length) break
    if (item.kind === 'agent' && item.text.trim().startsWith(text)) return
  }
  return reply
}

export function terminalSendWaitMessage(state: TerminalChatState) {
  return state.delivery === 'submitted'
    ? t('消息已提交，正在等待会话记录。请勿重复发送。')
    : t('终端响应较慢，仍在等待…')
}

export function terminalSubmittingId(state: TerminalChatState | null): string | undefined {
  if (state?.submission && !state.submission.item.sendError &&
      (state.delivery === 'sending' || state.delivery === 'submitted')) {
    return state.submission.echoedId ?? state.submission.item.id
  }
}

/** 正文交给待发气泡，只恢复到本次腾空的输入框，只清除本次恢复的草稿。 */
export function takeTerminalDraft<D>(draft: D, empty: D, update: (change: (current: D) => D) => void) {
  let confirmed = false
  update((current) => current === draft ? empty : current)
  return {
    confirm() {
      confirmed = true
      update((current) => current === draft ? empty : current)
    },
    restore() {
      if (!confirmed) update((current) => current === empty ? draft : current)
    },
  }
}

export type TerminalChatController = {
  start(): void
  /**
   * visible：聊天正在显示。background：隐藏时仍连着可写的 PTY 且能读屏，
   * 此时只代发已绑定原轮的排队消息，不做实时预览、选择器等界面工作。
   */
  setVisible?(visible: boolean, background?: boolean): void
  /**
   * 区分断线与用户离开聊天，须在 setVisible 之前调用。viewing：用户仍停留在聊天。connected：连着可写的 PTY 且能读屏。
   * 手动发送遇到短暂断线时等连接恢复后继续，用户离开才放弃。未调用时，不可见一律按离开处理。
   */
  setConnection?(viewing: boolean, connected: boolean): void
  dispose(): void
  /** 返回 false 后仍可能收到同一提交的回执，包括销毁控制器之后。调用方仅可清除未再编辑的原草稿。 */
  send(text: string, images?: string[], onLateConfirmation?: () => void, imagePreviews?: string[]): Promise<boolean>
  /** 编辑历史消息后重发：先经 CLI 的回退菜单把对话恢复到该消息之前，再发送新正文。回退不成功时不发送。 */
  resend?(id: string, text: string, images?: string[], onLateConfirmation?: () => void, imagePreviews?: string[]): Promise<boolean>
  /** 重发失败气泡。成功后按原发送的迟到回执清除同一份草稿。 */
  retry?(id: string): Promise<boolean>
  steer?(text: string, onLateConfirmation?: () => void): Promise<boolean>
  insert?(text: string, onLateConfirmation?: () => void): Promise<boolean>
  setModelOption(model: string, setting: TerminalModelSetting): Promise<boolean>
  pickCommand(choice: string): Promise<boolean>
  setPermissionMode(mode: TerminalPermissionMode): Promise<boolean>
  closeSideQuestion?(): Promise<void>
  /** 用户确认后停止一项后台命令。收到 CLI 的结束通知才返回 true。 */
  stopTask?(id: string): Promise<boolean>
  respond?(decision: TerminalDecisionView, value: string): Promise<void>
  stop(): Promise<void>
  /** 不再等待正在发送的消息。回车未写出时放弃发送；已写出时按未确认处理，后台继续对账。不向终端发任何按键。 */
  stopWaiting?(): void
  earlier(): Promise<void>
  /** 重新读取当前终端的技能并返回最新列表，读取失败时为空。 */
  loadSkills?(): Promise<readonly TerminalChatSkill[] | undefined>
  enqueue?(text: string, images?: string[]): boolean | Promise<boolean>
  replaceQueue?(items: TerminalQueueItem[], version: string): boolean | Promise<boolean>
  finishQueueEdit?(items: TerminalQueueItem[] | undefined, version: string): boolean | Promise<boolean>
  beginQueueEdit?(version: string): Promise<string | undefined>
  sendQueue?(): Promise<boolean>
  sendQueuedItem?(index: number, version: string, mode: 'steer' | 'insert'): boolean | Promise<boolean>
  removeQueued?(index: number): void
}

// 只查最后两条分隔线之间的输入区。上方的历史消息可能包含提示符和审批文案。
function readClaudePrompt(lines: string[] | null, command?: string): string | null | undefined {
  if (!lines) return undefined
  const bottom = lines.findLastIndex((line) => /^\s*─{8}/u.test(line))
  const top = terminalPromptTop(lines, bottom)
  if (top < 0) return undefined
  // Windows ConPTY 重绘折行时常用空格填满上一行而不换行，读屏会带上这些行尾空格。
  // 输入框按屏幕行展示，行尾空格不属于正文，统一去掉后各处比较才能对上同一份回显。
  const input = lines.slice(top + 1, bottom).join('\n').replace(/ +$/gmu, '').trim()
  if (!/^❯(?:\s|$)/u.test(input)) return undefined
  // 只移除提示符和它自带的一格，保留首行缩进。
  const value = input.slice(2)
  const footer = lines.slice(bottom + 1)
  if (footer.some((line) => /enter to (?:select|confirm)|esc to cancel/iu.test(line))) return null
  // Claude 也会把命令补全画在输入框下方。只放行本次命令、回显和唯一选中项三者完全相同的情况。
  const selected = footer.filter((line) => line.includes('❯'))
  if (selected.length && (selected.length !== 1 || value !== command ||
    /^\s*❯\s+(\/\S+)(?:\s+[^❯]*)?$/u.exec(selected[0]!)?.[1] !== command)) return null
  return value
}

export function claudePrompt(lines: string[] | null, command?: string): string | null {
  return readClaudePrompt(lines, command) ?? null
}

// 暂存只有一个位置。只看输入框上方的 CLI 状态行，历史消息不能充当暂存成功的回显。
function promptStashed(lines: string[] | null): boolean | undefined {
  if (!lines) return
  const bottom = lines.findLastIndex(line => /^\s*─{8}/u.test(line))
  const top = terminalPromptTop(lines, bottom)
  if (top < 1) return
  return /\bdraft stashed\b/iu.test(lines[top - 1]!)
}

/** 单条提示的长度上限与条数上限：画面残留或异常重绘不能把底栏撑开。 */
const HINT_LENGTH_LIMIT = 200
const HINT_LIMIT = 3
const NO_HINTS: readonly string[] = []

/** 单个按键或组合键：`?`、`↑`、`esc`、`tab`、`shift+tab`、`ctrl+g` 等。
 * 不收 up、down 这类普通英文词，避免把「Up to 5 …」当成按键；它们由 press 前缀的写法覆盖。 */
const KEY = String.raw`(?:[?↑↓←→⇧⇥]|(?:shift|ctrl|control|alt|option|cmd|command|meta|fn)\s*\+\s*[\w?↑↓←→]+|esc(?:ape)?|tab|enter|return|space|backspace|delete)`
/** 按键提示：`<按键>[/<按键>…] to|for …`，如 `? for shortcuts`、`↑/↓ to navigate`、`← for agents`、`Press up to …`。 */
const KEY_HINT = new RegExp(String.raw`^(?:press\s+\S+|${KEY}(?:\s*[/+]\s*${KEY})*)\s+(?:to|for)\s+\S`, 'iu')

/** 有后台 Agent 时，`← for agents` 变成带数量的 `← 3 agents`，同样只能在终端里按。 */
const AGENTS_HINT = /^←/u

/** 后台任务计数，如 `1 shell`、`2 shells, 1 monitor`：只是终端里打开任务列表的入口。按整段匹配，不误伤 `5 files changed` 这类提示。 */
const TASK_COUNT = String.raw`\d+\s+(?:(?:artifact\s+comment|background|cloud|local|dynamic|mcp)\s+)*(?:shell|monitor|agent|task|workflow|session|team|teammate)s?`
const TASKS_HINT = new RegExp(String.raw`^${TASK_COUNT}(?:,\s*${TASK_COUNT})*\s*…?$`, 'iu')

/** 已发布页面或 IDE 选区的链接，如 `⧉ index`（取自 index.html）：只是终端里的点击入口，聊天里看只剩一个孤立的文件名。 */
const LINK_HINT = /^⧉/u

// 窄屏重排或 PTY 分批重绘时，分隔线下方可能还留有命令、代码或自定义状态栏的片段。
// 每段都要能独立识别为 CLI 提示，不能因为同一行有真实提示就照搬整行。
const INPUT_HINTS = [
  /^※\s*Tip:\s*\S/iu,
  /^Context left until auto-compact:\s*\d{1,3}(?:\.\d+)?%$/iu,
  /^\d+\s+(?:messages? queued|queued messages?)$/iu,
  /^(?:Up to )?\d+ files? changed$/iu,
  /^\d+ tasks? needs? your input$/iu,
]

/** 权限档位、按键提示、后台任务计数或页面链接开头的一行，是 CLI 底栏的固定行，statusLine 在它上方。 */
const isModeRow = (line: string) => {
  const first = line.split('·')[0]!.trim()
  return /^(?:⏸|⏵⏵)️?\s/u.test(first) || KEY_HINT.test(first) || AGENTS_HINT.test(first) || TASKS_HINT.test(first) ||
    LINK_HINT.test(first)
}
/** 读不到固定行时，带 5h / 7d 额度百分比的行按 statusLine 处理（与 terminalClaudeQuota 识别的格式一致）。 */
const STATUS_LINE_QUOTA = /(?:^|[\s|·])(?:5h|7d):\s*\d{1,3}(?:\.\d+)?\s*%/u

/**
 * 输入框下方 CLI 自己画的提示，如 `※ Tip:`、剩余上下文和排队消息提示。
 * 只在能读到输入框时提供：命令补全和选择面板占用同一区域，那时不算提示。
 * 原文照搬，不翻译也不改写，CLI 用 `·` 分段的提示按段拆开。
 */
export function terminalInputHints(lines: string[] | null): string[] {
  if (!lines) return []
  const bottom = lines.findLastIndex((line) => /^\s*─{8}/u.test(line))
  const top = terminalPromptTop(lines, bottom)
  if (top < 0 || !/^❯(?:\s|$)/u.test(lines.slice(top + 1, bottom).join('\n').trim())) return []
  const footer = lines.slice(bottom + 1)
  if (footer.some((line) => line.includes('❯') || /enter to (?:select|confirm)|esc to cancel/iu.test(line))) return []
  // 用户配置的 statusLine 画在权限档位与按键提示那一行之上，内容由脚本决定，不属于 CLI 提示。
  const modeRow = footer.findIndex(isModeRow)
  const rows = (modeRow > 0 ? footer.slice(modeRow) : footer).filter((line) => !STATUS_LINE_QUOTA.test(line))
  const hints: string[] = []
  for (const line of rows) {
    for (const part of line.split('·')) {
      const text = part.trim()
      if (!text || text.length > HINT_LENGTH_LIMIT || hints.includes(text)) continue
      if (!INPUT_HINTS.some((pattern) => pattern.test(text))) continue
      hints.push(text)
      if (hints.length === HINT_LIMIT) return hints
    }
  }
  return hints
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

class SendTimeout extends Error {}

/** 只结束前台等待。请求可能已经到达目标，超时不能触发重新写入，迟到的回执仍可对账。 */
async function byDeadline<T>(request: Promise<T>, deadline: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SendTimeout()), Math.max(0, deadline - Date.now()))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 按键写出后的等待时限。画面仍是按键前的样子（unchanged）说明反应还在路上，最长顺延到 SLOW_SCREEN_MS；
 * 开始变化后只再等 budget，不符合预期的结果照常及时报出。返回是否继续等。
 */
function screenPatience(budget: number) {
  const start = Date.now()
  let deadline = start + budget
  return {
    waiting(unchanged: boolean) {
      const now = Date.now()
      if (unchanged && now < start + SLOW_SCREEN_MS) this.extend(Math.min(now + budget, start + ECHO_LIMIT_MS))
      return now < deadline
    },
    extend(until: number) { deadline = Math.max(deadline, until) },
  }
}

/** 用户可随时停止等待的一次发送。进行中的请求不撤回，只是不再等它的结果。 */
function createSendWait() {
  let halt!: (reason: unknown) => void
  const halted = new Promise<never>((_, reject) => { halt = reject })
  halted.catch(() => {})
  const wait = {
    stopped: false,
    stop() {
      wait.stopped = true
      halt(new Error())
    },
    reject: halt,
    race: <T,>(request: Promise<T>) => Promise.race([request, halted]),
  }
  return wait
}
type SendWait = ReturnType<typeof createSendWait>

async function waitForSignal(ms: number, subscribe: (wake: () => void) => () => void) {
  let timeout: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
  try {
    await new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, ms)
      unsubscribe = subscribe(resolve)
    })
  } finally {
    clearTimeout(timeout)
    unsubscribe?.()
  }
}

/** 快速打开后补读更早记录前的等待，先让首屏完成绘制。 */
const PREFETCH_DELAY_MS = 300
/** CLI 冷启动（含 SSH 目标）到首个 Hook 的常见上限。 */
const STARTUP_GRACE_MS = 8_000
function matchesTextEcho(before: string, next: string, text: string) {
  const added = echoAfter(before, next)
  if (!added) return false
  // Claude 绘制从网页复制的引文时可能跳过零宽空格等不可见字符。按实际回显核对，写入终端的正文保持原样。
  const visible = withoutInvisibleCharacters(text)
  const matches = (body: string) => matchesPromptBody(body, text) ||
    (visible !== text && matchesPromptBody(withoutInvisibleCharacters(body), visible))
  return matches(added) || (!!before && added.startsWith(' ') && matches(added.slice(1)))
}

/** 技能名须原样回显，参数可以被 CLI 折叠成粘贴占位符。整条都被折叠时 CLI 不会执行技能，不算匹配。 */
function matchesSkillEcho(prompt: string, text: string) {
  if (matchesPromptBody(prompt, text)) return true
  const name = text.split(' ', 1)[0]!
  const rest = prompt.slice(name.length)
  return prompt.startsWith(name) && /^\s/u.test(rest) && PASTED_PLACEHOLDER.test(rest.trim())
}

// 窄屏会在占位符内部的空格处折行，如 `[Pasted text #3` 换行后接 `+4 lines]`。
const PASTED_PLACEHOLDER = /^\[Pasted\s+text\s+#\d+(?:\s+\+\d+\s+lines?)?\]$/iu
const IMAGE_PLACEHOLDER = /^\[Image\s+#\d+\]$/u

/** 输入框里接在 before 之后的部分。后面接上内容时，末尾的占位符可能整体折到下一行，空白处不要求逐字一致。 */
function echoAfter(before: string, next: string): string | undefined {
  if (next.startsWith(before)) return next.slice(before.length)
  let at = 0
  for (const char of before.replace(/\s+/gu, '')) {
    while (/\s/u.test(next[at] ?? '')) at++
    if (!next.startsWith(char, at)) return
    at += char.length
  }
  return next.slice(at)
}

function echoed(before: string, next: string, text: string, image: boolean) {
  const added = echoAfter(before, next)
  if (!added) return false
  if (image) return IMAGE_PLACEHOLDER.test(added.trim())
  if (PASTED_PLACEHOLDER.test(added.trim())) return true
  return matchesTextEcho(before, next, text)
}

/** 草稿与终端输入框里未发出的粘贴完全一致，发送时只需补按回车。 */
export function canResumeTerminalDraft(state: TerminalChatState | null, text: string, images: readonly string[]): boolean {
  const pasted = state?.resumeImages ?? []
  return state?.resumeText !== undefined && state.resumeText === text &&
    pasted.length === images.length && pasted.every((path, index) => path === images[index])
}

// 切换聊天会销毁控制器。仅在本客户端短期保留已粘贴、未发回车的正文和图片路径，不缓存画面或历史页。
// confirm 只用于重发成功后清除放回输入框的同一份草稿。
type InterruptedPaste = {
  revision: string; sendId: string; text: string; images: string[]; before: string; bodyDigest?: string; confirm?: () => void
}
const interruptedPastes = new Map<string, InterruptedPaste>()

function pasteMatches({ before, text }: InterruptedPaste, prompt: string | null) {
  return !!prompt && echoed(before, prompt, text, !text.trim())
}

function rememberPaste(key: string, paste: InterruptedPaste) {
  interruptedPastes.delete(key)
  interruptedPastes.set(key, paste)
  if (interruptedPastes.size > 12) interruptedPastes.delete(interruptedPastes.keys().next().value!)
}

let historyReadVersion = 0

function initialState(cached: TerminalChatHistorySnapshot | undefined): TerminalChatState {
  return {
    items: [], loading: !cached?.view.items.length, hasEarlier: !!cached?.before, historyBefore: cached?.before, sending: false,
    working: false, blocked: false, writable: false, error: null, notice: null, confirmedSteers: cached?.confirmedSteers ?? [],
    ...cached?.view,
  }
}

/** 返回最近查看过的会话时，界面首帧就用缓存的只读记录，不先闪一下空白或加载提示。 */
export function cachedTerminalChatState(historyKey: string): TerminalChatState | null {
  const cached = terminalChatHistorySnapshot(historyKey)
  return cached ? initialState(cached) : null
}

/** 原轮已结束、可以代发。恢复会话或中断后手动压缩，结束时状态仍为空闲，以目标给出的排队标识为准。 */
function queueTurnEnded({ status, queueTurn }: TerminalChatReadResult) {
  return status?.source === 'hook' && (status.state === 'done' || (status.state === 'idle' && !!queueTurn))
}

export function createTerminalChat(
  rpc: TerminalChatRpc, screen: () => string[] | null, onState: (state: TerminalChatState) => void,
  binding: { termId: string; sessionId: string }, historyKey?: string,
): TerminalChatController {
  // 返回最近查看的会话时先恢复只读记录。终端权限、审批、队列等仍等当前 PTY 的回包。
  const cached = historyKey ? terminalChatHistorySnapshot(historyKey) : undefined
  let historyVersion = cached?.version
  let disposed = false
  let started = false
  let visible = true
  let background = false
  let generation = 0
  // 只在失去写入能力（既不可见也不能后台代发）时递增，后台代发中的排队提交据此取消。
  let writeGeneration = 0
  // 用户是否停留在聊天，与连接状态无关。未区分的客户端保持 undefined，沿用 visible。
  let viewing: boolean | undefined
  let viewGeneration = 0
  let connected = true
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
  let unsubscribeScreen: (() => void) | undefined
  let screenWake: (() => void) | undefined
  let deliveryWake: (() => void) | undefined
  let deliveryDirty = false
  let subagentCursor = cached?.subagentCursor
  let liveCommand: { name: string; expires: number; revision: string; sendId: string; prior?: string } | undefined
  let priorReply: string | undefined
  let stoppedAt: string | undefined
  let restoredPromptUntil = 0
  // 启动宽限：CLI 还可能在绘制第一帧。超时仍未就绪（如信任目录确认）再提示到终端处理。
  let startedAt = 0
  let hookSeen = false
  let inputReadyOnce = false
  let startupPromptRead = false
  let sampleTimer: ReturnType<typeof setTimeout> | undefined
  let previousFrame: string | undefined
  let previewUser: string | undefined
  // 底栏每帧都会重绘。内容没变时沿用同一个数组，避免无谓的界面刷新。
  let inputHints: readonly string[] = NO_HINTS
  let pollGeneration: number | undefined
  let dirty = false
  let before = cached?.before
  // 最近一页之前的游标和之后补读的各页，缓存超限时据此从最旧一侧整页舍去。
  let baseBefore = cached ? cached.earlierPages ? cached.baseBefore : cached.before : undefined
  let earlierPages: TerminalChatHistoryPage[] = cached?.earlierPages ?? []
  // 回退点早于能在本地截断的范围，空闲后整页重读一次。
  let reloadHistory = false
  // 快速打开只读最近一小页，随后在后台补读一页常规历史；每次整页替换只补一次。
  let prefetchFrom: string | undefined
  let prefetchTimer: ReturnType<typeof setTimeout> | undefined
  let after = cached?.after
  let entries: TerminalTranscriptEntry[] = cached?.entries ?? []
  let history = cached?.view.history
  let taskEnds = cached?.taskEnds ?? []
  // Hook 已确认 CLI 停下，没有回执的工具按中断显示。
  let stopped = false
  let latest: TerminalChatReadResult | undefined
  let actionError: string | null = null
  // 错误出现时已有的提问。之后用户在终端另起提问，说明他已看过终端，旧提示随之撤下。
  let errorUsers: ReadonlySet<string> | undefined
  // 提示所指的问题（停止、审批、输入框残留）已在终端处理完时返回 true。
  let errorResolved: ((page: TerminalChatReadResult, prompt: string | null) => boolean) | undefined
  let unconfirmed: PendingSubmission | undefined
  // 之后又发起了别的操作时，之前回车已写出、仍无结论的发送移到这里继续对账，迟到确认照样清除原稿或通知队列。
  let lateChecks: PendingSubmission[] = []
  // waitForDelivery 正在等的那次发送：由发送流程自己处理成功，读取时不重复确认。
  let awaitingDelivery: PendingSubmission | undefined
  let submissionCheck: PendingSubmission | undefined
  let confirmedSteers = cached?.confirmedSteers ?? []
  let failedSend: FailedSend | undefined
  let deliveryTimer: ReturnType<typeof setTimeout> | undefined
  function delivered(result: 'accepted' | 'verified' | 'queued') {
    unconfirmed = undefined
    actionError = null
    update({ delivery: result, error: null })
    clearTimeout(deliveryTimer)
    if (!disposed) deliveryTimer = setTimeout(() => update({ delivery: undefined }), 4000)
  }
  let activeWait: SendWait | undefined
  let slowTimer: ReturnType<typeof setTimeout> | undefined
  function beginWait() {
    clearTimeout(slowTimer)
    slowTimer = setTimeout(() => update({ slowSend: true }), SLOW_NOTICE_MS)
    return (activeWait = createSendWait())
  }
  function endWait() {
    clearTimeout(slowTimer)
    activeWait = undefined
  }
  let pickerSession: PickerSession | undefined
  /** 已回退到这条消息之前、但新消息还没有发出。会话记录里没有标记，重试时不再回退。 */
  let rewoundTo: string | undefined
  let effortQueryRevision: string | undefined
  let effortRecovery: { initialRevision: number; expiresAt?: number; inputRevision?: string } | undefined
  let lastEffortStatus: { level: string; revision: string } | undefined
  /** 输入框开始读不到的时间。CLI 重绘会短暂读不到，持续一段时间才提示到终端检查。 */
  let notReadySince: number | undefined
  /** 本次读不到输入框已请求过整屏重绘。每次只自动请求一次，避免与其他端反复调整窗口。 */
  let repainted = false
  /** 回合结束后输入框开始留有文字的时间。灰显建议画到一半时会短暂读成正文，持续一段时间才算草稿。 */
  let draftSince: number | undefined
  /** 会话记录开始读不到的时间，短暂读不到会自行恢复。 */
  let unavailableSince: number | undefined
  /** 连续读取失败次数。偶发失败自动重试即可，不打扰用户。 */
  let readFailures = 0
  let allowEffortBanner = true
  const queue = new ChatQueue(rpc, binding, update, () => !disposed && (visible || background))
  // 隐藏后仍有排队消息等待原轮结束时继续回读；通知到达时补读一次，看是否有其他端新排的消息。
  // 首次回读前不知道队列状态，后台创建的控制器也先读一次。
  const polling = () => !disposed && (visible || (background && (queue.waiting || state.sending || dirty || !readOnce)))
  let readOnce = false
  function pauseQueue() { queue.pause() }
  // 审批、提问面板或回合收尾不代表原轮已变，只挂起；目标恢复原排队标识后自动继续。
  function suspendQueue() { queue.suspend() }

  function waitForScreen() {
    return rpc.subscribeScreen ? waitForSignal(80, (wake) => {
      screenWake = wake
      return () => { screenWake = undefined }
    }) : delay(80)
  }

  // xterm 正在写入或回放时读屏为空。回合收尾的重绘很密集，短暂等待新画面，不把它当成输入异常。
  async function settledScreen(cancelled: () => boolean, ms = 1500) {
    const deadline = Date.now() + ms
    let frame = screen()
    while (!frame && !cancelled() && !state.blocked && Date.now() < deadline) {
      await waitForScreen()
      frame = screen()
    }
    return frame
  }

  /** 手动发送只在用户离开聊天时放弃，短暂断线不算。写回车前目标仍会核对输入版本和归属。 */
  function leftChat() {
    const view = viewGeneration
    const current = generation
    return () => disposed || (viewing === undefined ? !visible || generation !== current : !viewing || viewGeneration !== view)
  }

  /** 等到能读屏并识别出输入框。断线或接回期间继续等，画面可读但一直没有输入框（如菜单）时返回 null。 */
  async function settledPrompt(cancelled: () => boolean) {
    const limit = Date.now() + CONNECTION_WAIT_MS
    let deadline = Date.now() + PROMPT_SETTLE_MS
    for (;;) {
      const prompt = claudePrompt(screen())
      if (prompt !== null || cancelled() || state.blocked) return prompt
      if (!connected) deadline = Math.min(limit, Date.now() + PROMPT_SETTLE_MS)
      if (Date.now() >= deadline) return null
      await waitForScreen()
    }
  }

  /**
   * 手动发送写入前的补读。弱网下一次读取失败、终端正在接回或 CLI 正在重绘都会让输入框暂时不可写，
   * 此时还没有写入任何内容，等恢复后再继续，不立即报失败。输入框有内容、审批或另一端占用时直接返回。
   * attempting：用户在不可写时主动点了发送。目标暂不接受输入时等它释放，读不到输入框时让 CLI 重绘一次。
   */
  async function refreshForSend(canWrite: () => boolean | undefined, cancelled: () => boolean, deadline: number, includeSkills: boolean, attempting = false) {
    let settleBy = Date.now() + PROMPT_SETTLE_MS
    let repaint = attempting
    for (;;) {
      const readAt = Date.now()
      if (readAt >= deadline) throw new SendTimeout()
      await byDeadline(refresh(false, includeSkills), deadline)
      // 往返不占用等待画面的时间，但不能逐轮推迟本次发送的总时限。
      settleBy = Math.min(deadline, settleBy + Date.now() - readAt)
      const held = attempting && !!latest && !latest.writable
      if (cancelled() || (latest && (canWrite() || state.blocked || state.working ||
        (!held && (!latest.writable || claudePrompt(screen()) || (attempting && menuOpen())))))) return
      const offline = !latest || !connected || held
      const now = Date.now()
      if (offline) settleBy = Math.min(deadline, now + PROMPT_SETTLE_MS)
      else if (repaint && claudePrompt(screen()) === null) {
        repaint = false
        rpc.repaintScreen?.()
        settleBy = Math.min(deadline, now + REPAINT_SETTLE_MS)
      }
      if (now >= (offline ? deadline : settleBy)) return
      if (offline) await delay(CONNECTION_RETRY_MS)
      else await waitForScreen()
      // 只差画面时在本地等，不为每一帧重读目标。
      while (!cancelled() && latest && claudePrompt(screen()) === null && Date.now() < (connected ? settleBy : deadline)) await waitForScreen()
    }
  }

  /**
   * 没有得到答复时原样重发同一请求。目标按输入版本和发送 ID 核对：未收到的照常写入，已写入的返回原结果或拒绝，
   * 不会重复写入终端。
   */
  async function sendInput(params: TerminalChatInputParams, cancelled: () => boolean) {
    const deadline = Date.now() + CONNECTION_WAIT_MS
    for (;;) {
      if (Date.now() >= deadline) throw new SendTimeout()
      try {
        return await byDeadline(rpc.input(params), deadline)
      } catch (error) {
        if (!connectionLost(error) || Date.now() >= deadline) throw error
        do await delay(CONNECTION_RETRY_MS)
        while (!connected && !cancelled() && Date.now() < deadline)
        if (cancelled()) throw error
      }
    }
  }
  let reading: Promise<void> | undefined
  let state = initialState(cached)
  let livePrompt: { value: string; at: number } | undefined
  /** 最近一次读到当前卡片的时间，以及当时的终端状态。 */
  let decisionSeen: { at: number; status: string } | undefined
  /** 当前面板认不出或夹着上一屏残留的起始时间。同一输入版本只请求一次整屏重绘，仍认不出就显示终端原文。 */
  let unreadable: { revision: string; at: number; requested?: boolean } | undefined
  /** 已写出回答的卡片。之后即使出现内容相同的面板也是新卡片。 */
  let answered: TerminalDecisionView | undefined
  function update(patch: Partial<TerminalChatState>) {
    if (disposed) return
    if (patch.error === null) errorUsers = errorResolved = undefined
    else if (patch.error && patch.error !== state.error) errorUsers = userIds(entries)
    if ((Object.keys(patch) as (keyof TerminalChatState)[]).every((key) => state[key] === patch[key])) return
    state = { ...state, ...patch }
    onState(state)
  }

  /** 输入框里的残留或菜单已由用户在终端处理：CLI 空闲、输入框为空，且本端之后又有其他输入。 */
  function inputCleared(revision: string | undefined) {
    // 出错时已读到的新版本（如正是接管导致失败）不算之后的处理。
    const seen = latest?.revision
    return (page: TerminalChatReadResult, prompt: string | null) => prompt === '' && page.writable &&
      page.status?.source === 'hook' && (page.status.state === 'idle' || page.status.state === 'done') &&
      page.revision !== revision && page.revision !== seen
  }

  /** 命令未确认时，输入框清空，或 CLI 的重读历史确认框仍完整可答，都说明结果已清楚。后者改由聊天卡片继续选择。 */
  function commandSettled(revision: string | undefined) {
    const cleared = inputCleared(revision)
    return (page: TerminalChatReadResult, prompt: string | null) => {
      if (cleared(page, prompt)) return true
      if (page.decision?.kind !== 'menu' || rpc.screenSeq?.() !== page.decision.seq) return false
      const panel = readTerminalPanel(screen() ?? [], page.status)
      return panel?.kind === 'menu' && !!claudeSwitchMenu(panel.text)
    }
  }

  /** 输入框里是本会话已发出的消息。正文已在会话记录里，可以直接清除，不必当成草稿保留。 */
  function isSentPrompt(prompt: string | null | undefined): boolean {
    return !!prompt && !!latest?.clearSentPrompt && entries.some((entry) => matchesSentPrompt(prompt, entry))
  }

  /** 刚发出就被停止、CLI 已退回输入框的最后一条提问。CLI 不写中断记录，模型上下文里也不再有它。 */
  function returnedPrompt(prompt: string | null | undefined): string | undefined {
    const last = entries.findLast((entry) => entry.kind !== 'thinking' && entry.kind !== 'recap')
    return prompt && last?.kind === 'user' && !last.steering && latest?.clearSentPrompt && matchesSentPrompt(prompt, last) ? last.id : undefined
  }

  function decisionFailed() {
    actionError = t('未确认本次操作，请核对最新面板。')
    errorResolved = (page) => page.status?.state !== 'blocked' && !state.panel
  }

  function liveInput(page: TerminalChatReadResult, prompt: string | null) {
    // 工作中 CLI 每帧重绘，残帧或下方的临时提示会让输入框短暂读不出，引导和插入随之闪成不可用，点击就落空。
    // 短时间内沿用上次读到的输入框；真正写入前 paste 仍会在稳定画面上核对输入框为空。
    const now = Date.now()
    if (prompt !== null) livePrompt = { value: prompt, at: now }
    const current = prompt ?? (livePrompt && now - livePrompt.at < LIVE_PROMPT_GRACE_MS ? livePrompt.value : null)
    const available = page.writable && page.status?.source === 'hook' && page.status.state === 'working' &&
      !!page.queueTurn && current === '' && !!page.deliveryCheck && !!after && !page.incompleteTail &&
      !page.unavailable && !page.reset && !unconfirmed
    return { canSteer: available && !!page.steer, steerImages: !!page.steerImages, canInsert: available && !!page.insert }
  }

  /** 底栏内容不变时返回同一个数组，让 update 的浅比较跳过这次刷新。 */
  function readInputHints(lines: string[] | null): readonly string[] {
    const next = terminalInputHints(lines)
    if (!next.length) return (inputHints = NO_HINTS)
    if (inputHints.length === next.length && inputHints.every((item, index) => item === next[index])) return inputHints
    return (inputHints = next)
  }

  /** 聊天自己打开的选择器、回退菜单，以及有专门提示的信任和风险确认，不当成 CLI 自行弹出的菜单。 */
  function currentPanel(lines: string[], status: TerminalChatReadResult['status'], command?: string): TerminalPanel | undefined {
    const panel = readTerminalPanel(lines, status, command)
    if (panel?.kind !== 'menu') return panel
    // 目标支持在聊天里选择信任时显示卡片，旧目标和认不出的信任询问仍提示到终端。
    if (claudeTrustPrompt(lines) && !(latest?.decision?.kind === 'trust' && claudeTrustMenu(panel.text))) return
    // 命令面板认不出的目标名称（如带说明的模型名）不能一直藏着确认框，仍由聊天卡片选择。
    const picking = pickerSession && !(claudeSwitchMenu(panel.text) &&
      !terminalCommandPicker(lines, pickerSession.command, pickerSession.effortTarget))
    return picking || state.picker || state.sending || terminalRewindStep(lines) || claudeBypassPrompt(lines)
      ? undefined : panel
  }

  /** CLI 正停在菜单里，按键会被菜单吃掉，只能由用户先选择。 */
  function menuOpen() {
    const lines = screen()
    // 发送途中 currentPanel 不报告菜单，这里直接读屏。
    return !!lines && readTerminalPanel(lines, latest?.status)?.kind === 'menu'
  }

  /** 正在等待批准的计划全文。 */
  function pendingPlan(): string | undefined {
    const [previous, tool] = entries.filter((entry) => entry.kind === 'tool').slice(-2)
    const exit = tool ?? previous
    if (exit?.name !== 'ExitPlanMode') return
    // 参数为空时只采用紧邻的计划文件写入，中间有其他工具就可能已改过计划。
    return exit.plan ?? (tool && previous?.name === 'Write' ? previous.plan : undefined)
  }

  // 终端重绘只在本地采样，不能为每一帧向 SSH 目标发 RPC。
  function sample(lines: string[] | null) {
    if (disposed || !visible) return
    // 回读偶尔失败时保留卡片，连续失败才撤下。没有状态佐证，不能据屏幕另作判断。
    if (!latest && state.decision && readFailures < READ_FAILURE_LIMIT) return
    const status = latest?.status
    if (liveCommand && (liveCommand.expires < Date.now() || status?.state === 'blocked')) liveCommand = undefined
    const last = entries.findLast((entry) => entry.kind !== 'thinking' && entry.kind !== 'recap')
    if (last?.id !== stoppedAt) stoppedAt = undefined
    const candidate = lines && status?.state === 'working' && status.source === 'hook' && !latest?.unavailable &&
      !stoppedAt && !state.sending ? replyFrame(lines, last) : undefined
    // 连续发送相同提问时，旧的完整回复可能仍在屏幕上。
    const frame = candidate !== priorReply ? candidate : undefined
    const preview = last?.id === previewUser ? stablePreview(previousFrame, frame) : undefined
    previewUser = last?.id
    previousFrame = frame
    // SSH 上屏幕可比提交后的首次回读先到。仅等新版本确认，不能按上一版取消命令。
    const command = liveCommand?.revision === latest?.revision ? liveCommand?.name : undefined
    const current = lines ? currentPanel(lines, status, command) : undefined
    let panel = current?.text !== liveCommand?.prior ? current : undefined
    // CLI 的模式选择早于 PermissionRequest。看到完整面板就暂停排队，下一次回读再恢复可写性。
    let deciding = panel?.kind === 'mode' || panel?.kind === 'permission' || panel?.kind === 'question' || panel?.kind === 'menu'
    const samePanel = panel && panel.kind === state.panel?.kind && panelIdentity(panel.text) === panelIdentity(state.panel.text)
    // 等待回答时 CLI 仍会闪烁圆点，帧号随时可能超过回读时的凭据。屏幕不旧于凭据即可显示卡片，写入前由 respond 核对到同一帧。
    let decision = deciding && panel && latest?.decision && (rpc.screenSeq?.() ?? 0) >= latest.decision.seq
      ? terminalDecision(panel, latest, pendingPlan(), entries) : undefined
    // 同一张面板只显示同一张卡片：CLI 重绘（含逐秒倒计时）会推高帧号，残帧也可能一时解析不出选项，
    // 不能因此在结构化卡片和原始面板之间来回切换。点选时由 respond 另行核对最新帧。
    // 计划全文和被裁掉的命令随会话记录到达，可能晚于面板，到达后换成带全文的卡片。
    const keepDecision = !!samePanel && !!state.decision && state.decision.revision === latest?.revision &&
      !(decision?.kind === 'plan' && decision.detail !== state.decision.detail) &&
      !(state.decision.partial && decision && !decision.partial)
    if (keepDecision) decision = state.decision
    // 空闲通知等事件只换输入版本，面板没变就仍是同一张卡片。
    else if (decision && samePanel && state.decision && state.decision !== answered) {
      decision = { ...decision, id: terminalDecisionId(state.decision) }
    }
    const asking = [status?.source, status?.state, status?.kind].join()
    if (decision) decisionSeen = { at: Date.now(), status: asking }
    else if (state.decision && state.panel && decisionSeen?.status === asking &&
      (!lines || (status?.source === 'hook' && status.state === 'blocked' && Date.now() - decisionSeen.at < DECISION_HOLD_MS))) {
      // xterm 还在解析时读不到屏幕，残帧和作答后的重绘也会短暂认不出面板。终端状态没变就保留原卡片，
      // 不退回终端原文。读得到屏幕却一直认不出时，超时后照常显示原文。
      decision = state.decision
      panel = state.panel
      deciding = true
    }
    if (deciding) suspendQueue()
    const asked = lines && latest?.decision && rpc.repaintScreen && status?.source === 'hook' && status.state === 'blocked' &&
      (panel?.kind === 'question' || panel?.kind === 'permission') && (rpc.screenSeq?.() ?? 0) >= latest.decision.seq
    if (asked && (!decision || decisionHasResidue(decision))) {
      const now = Date.now()
      if (unreadable?.revision !== latest!.revision) unreadable = { revision: latest!.revision, at: now }
      if (!unreadable.requested) {
        if (now - unreadable.at >= DECISION_REPAINT_DELAY_MS) {
          unreadable.requested = true
          rpc.repaintScreen!()
        } else scheduleSample(DECISION_REPAINT_DELAY_MS)
      }
      if (!decision && now - unreadable.at < DECISION_REPAINT_WAIT_MS) panel = undefined
    } else if (asked && !unreadable?.requested) unreadable = undefined
    // CLI 已上报原文时不再用屏幕上的排版文字。
    update({ preview: deciding || state.liveReply ? undefined : preview, inputHints: deciding ? NO_HINTS : readInputHints(lines),
      decision,
      panel: samePanel && panel?.text === state.panel?.text ? state.panel : panel,
      ...(deciding ? { working: false, blocked: true, writable: false, canStashPrompt: false, canAttempt: false,
        canQueue: false, canAutoQueue: false, canSteer: false, canInsert: false }
        : latest && lines && state.working && !state.blocked && !state.sending ? liveInput(latest, claudePrompt(lines)) : {}) })
    if (frame && frame !== preview) scheduleSample()
  }

  function scheduleSample(ms = state.working ? 50 : 100) {
    if (sampleTimer || disposed || !visible) return
    sampleTimer = setTimeout(() => {
      sampleTimer = undefined
      // xterm 可能仍在写入当前帧，空读数不能当成 CLI 已撤下正文。下一次重绘或回读再核对。
      const lines = screen()
      if (lines) sample(lines)
    }, ms)
  }

  async function respond(view: TerminalDecisionView, value: string) {
    if (disposed || !visible || state.sending || !state.blocked || state.decision !== view ||
        !decisionValueAllowed(view, value)) return
    const current = generation
    const valid = () => !disposed && visible && generation === current
    // 卡片在 CLI 重绘期间保持显示，这时上次回读拿到的帧号可能已经过期：先补读一次取本帧的新凭据，
    // 面板内容没变就继续这次点选，真的变了再提示核对。圆点闪烁和倒计时会不断重绘，补读往返期间帧号可能又变，须多取几次。
    const onFrame = () => !!latest?.decision && latest.revision === view.revision && rpc.screenSeq?.() === latest.decision.seq
    for (let i = 0; i < DECISION_ATTEMPTS && !onFrame(); i++) {
      await refresh()
      if (!valid() || state.sending || !state.blocked || state.decision !== view) return
    }
    const original = state.panel
    const status = latest?.status
    let gate = latest?.decision
    if (!gate || latest?.revision !== view.revision) {
      decisionFailed()
      await refresh()
      return
    }
    const sendId = crypto.getRandomValues(new Uint32Array(4)).join('-')
    const write = (text: string, revision: string, decisionSeq: number) =>
      rpc.input({ ...binding, action: 'respond', sendId, revision, decisionSeq, text })
    // 同一张卡片是一次操作。终端回放未完成、另一端已选或页面切走时不补发。
    const samePanel = () => {
      const panel = readTerminalPanel(screen() ?? [], status)
      return !!original && !!panel && panelIdentity(panel.text) === panelIdentity(original.text)
    }
    if (!original || !samePanel() || rpc.screenSeq?.() !== gate.seq) {
      decisionFailed()
      await refresh()
      return
    }
    if (gate.kind === 'binary' && (value === 'yes' || value === 'no')) {
      if (view.options.find((item) => item.selected)?.value === value) return
      value = value === 'yes' ? 'down' : 'up'
    }
    if (gate.kind === 'trust') value = value === 'no' ? 'cancel' : claudeTrustMenu(original.text)?.cursor === 'yes' ? 'confirm' : 'down'
    if (view.review && value === 'confirm') value = 'next'
    if (view.multi && view.customText && value === 'confirm') value = 'up'
    suspendQueue()
    actionError = null
    update({ sending: true, error: null })
    try {
      let result: TerminalChatInputResult | undefined
      for (let i = 1; !result; i++) {
        try {
          result = await write(value, view.revision, gate.seq)
        } catch (error) {
          // 恰好在请求途中重绘时目标会拒绝旧帧。输入版本未变说明没有写入按键，同一面板才可用新帧重试。
          if (i >= DECISION_ATTEMPTS) throw error
          await refresh()
          if (!valid() || !onFrame() || !latest?.decision || !samePanel()) throw error
          gate = latest.decision
        }
      }
      answered = view
      // 先核对回显，再写出同一次操作的确认键。
      const confirmKey = value.startsWith('text:')
        ? (panel: TerminalPanel) => panel.kind === 'question' && customAnswerEcho(original.text, panel.text, value.slice(5)) && (view.multi ? 'up' : 'submitText')
        : gate.kind === 'trust' && value === 'down'
          ? (panel: TerminalPanel) => claudeTrustMoved(original.text, panel.text) && 'confirm' : undefined
      if (confirmKey) {
        const patience = screenPatience(3500)
        while (valid()) {
          await delay(60)
          if (!valid()) return
          const panel = readTerminalPanel(screen() ?? [], status)
          const seq = rpc.screenSeq?.()
          const key = !!seq && seq > gate.seq && !!panel && confirmKey(panel)
          if (key) {
            await write(key, result.revision, seq)
            break
          }
          if (!patience.waiting(samePanel())) throw new Error()
        }
      }
      // 信任后 CLI 才开始启动，用户考虑多久都不该占用启动宽限。
      if (gate.kind === 'trust' && value !== 'cancel') {
        startedAt = Date.now()
        notReadySince = undefined
      }
      // 等待 CLI 重绘，防止双击落在同一位置的下一项上。
      await delay(200)
    } catch {
      if (valid()) decisionFailed()
    } finally {
      update({ sending: false, error: actionError })
      if (valid()) await refresh()
    }
  }

  async function closeSideQuestion() {
    const active = liveCommand
    const panel = state.panel
    if (disposed || !visible || state.sending || !latest?.writable || panel?.kind !== 'sideQuestion' || !active || active.expires <= Date.now() ||
        active.revision !== latest?.revision || !latest.sideQuestion ||
        readTerminalPanel(screen() ?? [], latest.status, active.name)?.text !== panel.text) return
    update({ sending: true })
    try {
      await rpc.input({ ...binding, action: 'cancelPicker', revision: active.revision, sendId: active.sendId })
      actionError = null
      clearLive()
    } catch {
      // 用户可以直接回原终端处理，不重复发送 Esc。
      actionError = t('请在终端中关闭临时提问。')
      errorResolved = (_, prompt) => prompt === '' && !state.panel
    } finally {
      update({ sending: false, error: actionError })
      if (!disposed && visible) void refresh()
    }
  }

  function clearLive(keepDecision = false) {
    clearTimeout(sampleTimer)
    sampleTimer = previousFrame = previewUser = liveCommand = priorReply = undefined
    inputHints = NO_HINTS
    update({ preview: undefined, inputHints, ...(keepDecision ? {} : { panel: undefined, decision: undefined }) })
  }

  function onEvent(name: string, payload: unknown) {
    if (disposed || !(visible || background) || !payload || typeof payload !== 'object') return
    const event = payload as { termId?: string; sessionId?: string; chatQueue?: TermChatQueueSummary }
    if (event.termId !== binding.termId) return
    // 后台只跟进排队：代发途中照常补读，否则只在有可代发的消息时补读，不为隐藏的聊天回读每次输出。
    if (!visible && !queue.waiting && !state.sending && !(name === 'term.activity' &&
      event.chatQueue?.scheduled && event.chatQueue.sessionId === binding.sessionId)) return
    if (name === 'term.data') {
      if (visible && !unsubscribeScreen && (state.working || state.blocked || liveCommand)) scheduleSample()
      return
    }
    if (name === 'term.chatChanged') {
      if (event.sessionId !== binding.sessionId) return
    } else if (name !== 'term.activity' && name !== 'term.exit') return
    if (name === 'term.exit') clearLive()
    if (state.sending && unconfirmed) {
      deliveryDirty = true
      deliveryWake?.()
      return
    }
    scheduleRead(50)
  }

  function scheduleRead(delayMs: number) {
    // 合并通知。读取过程中到来的变化保留一次补读。
    if (dirty) return
    dirty = true
    if (pollGeneration === generation) return
    clearTimeout(timer)
    timer = setTimeout(poll, delayMs)
  }

  function readSidePanel(lines: string[] | null, page: TerminalChatReadResult) {
    if (lines && liveCommand?.name.startsWith('/btw ') && liveCommand.expires > Date.now()) {
      return readTerminalPanel(lines, page.status, liveCommand.name)
    }
  }

  /** 界面需要技能但还没读到。 */
  let skillsWanted = false
  let skillsLoad: Promise<void> | undefined

  async function read(earlier = false, includeSkills = false) {
    if (disposed) return
    const readGeneration = generation
    const readVersion = historyKey ? ++historyReadVersion : undefined
    readOnce = true
    // 投递核对依赖连续的增量游标，等当前发送有结论后再重读。
    if (reloadHistory && !earlier && !state.sending && !unconfirmed) after = undefined
    const priorSteers = confirmedSteers
    const full = !after
    try {
      const queueVersion = queue.version
      const page = await rpc.read({ ...binding, includeImages: true, ...(rpc.queue ? { queueVersion } : {}),
        ...(includeSkills ? { includeSkills: true } : {}), ...(earlier ? { before } : { after, subagentCursor, quick: true }) })
      if (disposed) return
      queue.observe(page.queue, queueVersion)
      const revisionChanged = latest?.revision !== page.revision
      // 会话文件可能晚于本次 CLI 回显。旧回执不能盖掉刚确认的档位，后续以新回执为准。
      const samePickerInput = pickerSession?.command === '/effort' && pickerSession.revision === page.revision
      // 普通提交、工具调用都会改变输入版本。新版服务单独标记档位变化和手动接管。
      const effortChanged = page.effortRevision === undefined
        ? revisionChanged && !samePickerInput : page.effortRevision !== latest?.effortRevision
      const modelChanged = page.model !== state.model
      const switchedModel = !earlier && page.entries.some((entry) => entry.kind === 'modelSwitch')
      const recovery = !earlier && visible && readGeneration === generation ? effortRecovery : undefined
      if (recovery?.expiresAt !== undefined && (Date.now() >= recovery.expiresAt || !page.effortStatus ||
        page.reset || page.effort || (recovery.inputRevision !== undefined && recovery.inputRevision !== page.revision))) {
        effortRecovery = undefined
      }
      const restoringEffort = recovery && effortRecovery === recovery && page.effortRevision !== undefined &&
        page.effortRevision !== recovery.initialRevision
      if (restoringEffort) {
        recovery.inputRevision = page.revision
        allowEffortBanner = false
      }
      if ((modelChanged && state.model) || switchedModel) {
        allowEffortBanner = false
      }
      let effort = effortChanged || modelChanged || page.effort !== latest?.effort
        ? page.effort : state.effort ?? page.effort
      // 重新挂载时沿用本会话最近确认的档位：CLI 只在启动或切换时短暂画出档位，之后屏幕上可能已读不到。
      // 目标的档位版本或模型变了（接管、切换会话、换模型）就不再沿用。
      const known = !latest && !earlier && historyKey ? knownEfforts.get(historyKey) : undefined
      if (!effort && known && page.effortRevision === known.revision && page.model === known.model) effort = known.effort
      latest = page
      if (includeSkills) skillsWanted = false
      if (liveCommand && liveCommand.revision !== page.revision) liveCommand = undefined
      let submission = state.submission
      const observed = unconfirmed
      let mismatched = false
      if (submissionCheck && submissionCheck !== observed && !lateChecks.includes(submissionCheck)) {
        submissionCheck.check.observe(page, after, entries, earlier, submissionCheck.revision)
      }
      // 超时后继续用原发送 ID 对账。接管或切换版本本身不能算作发送成功。
      if (observed) {
        const { check, confirm } = observed
        check.observe(page, after, entries, earlier, observed.revision)
        const result = check.result(page.submitted, !!observed.revision)
        if (result === 'accepted' || result === 'verified' || result === 'queued') {
          if (result === 'queued' && submission && observed === submissionCheck) {
            confirmedSteers = [...confirmedSteers, { check, afterId: state.items.at(-1)?.id,
              item: { ...submission.item, pending: false, pendingSteer: true, sendError: undefined } }]
            submission = submissionCheck = undefined
          } else if (submission && observed === submissionCheck && (submission.item.sendError || submission.item.pending)) {
            // 已确认提交：气泡不再显示发送中或未确认，等转录回显换成真实记录。
            submission = { ...submission, item: { ...submission.item, pending: false, sendError: undefined } }
          }
          delivered(result)
          if (observed !== awaitingDelivery) confirm?.()
        } else if (result === 'submitted' && state.sending) {
          update({ delivery: result })
        } else if (result === 'mismatch' || result === 'unknown') {
          // 边界失效或正文不符后，即使下一条正文完全相同也不能再补认本次发送。
          unconfirmed = undefined
          if (submission && observed === submissionCheck) {
            submission = { ...submission, item: { ...submission.item, sendError: 'unconfirmed' } }
          }
          actionError = deliveryError(result)
          errorResolved = undefined
          mismatched = result === 'mismatch'
          update({ delivery: result })
        }
      }
      if (lateChecks.length && !earlier) {
        lateChecks = lateChecks.filter((late) => {
          late.check.observe(page, after, entries, earlier, late.revision)
          const result = late.check.result(page.submitted, !!late.revision)
          if (result !== 'accepted' && result !== 'verified' && result !== 'queued') return result === 'sending' || result === 'submitted'
          late.confirm?.()
          if (late === submissionCheck && submission?.item.sendError) {
            submission = { ...submission, item: { ...submission.item, sendError: undefined } }
          }
          return false
        })
      }
      let tokenUsage = state.tokenUsage
      if (page.reset || (!earlier && (!after || page.tokenUsage !== undefined))) tokenUsage = page.tokenUsage
      const limits = page.contextLimits
      if (limits && tokenUsage && (tokenUsage.autoCompactWindow !== limits.autoCompactWindow ||
        tokenUsage.modelContextWindow !== limits.modelContextWindow)) tokenUsage = { ...tokenUsage, ...limits }
      let items = state.items
      let subagents = state.subagents
      let backgroundTasks = state.backgroundTasks
      if (!page.unavailable) {
        if (page.reset) confirmedSteers = []
        else if (!earlier && confirmedSteers.length && page.entries.length && page.after && page.after !== after) {
          const seen = new Set(entries.filter((entry) => entry.kind === 'user').map(({ id }) => id))
          const remaining = [...confirmedSteers]
          for (const entry of page.entries) {
            if (entry.kind !== 'user' || entry.promptSource === 'typed' || seen.has(entry.id)) continue
            seen.add(entry.id)
            // 同文的多条引导按先后核对，每条真实用户记录只替换一个气泡。
            const index = remaining.findIndex(({ check }) => check.matchesUser(entry))
            if (index < 0) continue
            remaining.splice(index, 1)
            // 前一条引导换成正式记录后，后发的引导仍排在它后面。
            for (let next = index; next < remaining.length; next++) {
              remaining[next] = { ...remaining[next]!, afterId: entry.id }
            }
          }
          if (remaining.length !== confirmedSteers.length) confirmedSteers = remaining
        }
        // 停止或在终端取回后，排队的引导已退回 CLI 输入框，不会再有对应记录。退回之后新入队的保留。
        if (!earlier && page.after !== after && confirmedSteers.length && (page.queuePopped || page.rewindFrom)) {
          confirmedSteers = page.queuePopped === 'all' ? [] : confirmedSteers.filter((steer) => !priorSteers.includes(steer))
        }
        historyVersion = readVersion
        if (!earlier || page.reset) {
          if (page.reset || page.subagents || page.subagentCursor !== subagentCursor) subagents = page.subagents
          subagentCursor = page.subagentCursor
        }
        const replace = page.reset || (!earlier && !after)
        if (replace) reloadHistory = false
        else if (page.rewindFrom && !earlier && page.after !== after) {
          // CLI 已回退：撤下旧分支，本页从回退点接着显示，与终端和模型上下文一致。
          const from = entries.findIndex(({ id }) => id === page.rewindFrom)
          if (from >= earlierPages.reduce((sum, { count }) => sum + count, 0)) entries = entries.slice(0, from)
          else {
            entries = []
            earlierPages = []
            before = baseBefore = prefetchFrom = undefined
            reloadHistory = true
          }
        }
        if (replace || (!earlier && page.entries.some((entry) => entry.kind === 'user' && !entry.steering))) rewoundTo = undefined
        if (replace || page.entries.length) {
          entries = replace ? page.entries : earlier ? [...page.entries, ...entries] : [...entries, ...page.entries]
          history = terminalHistory(entries)
        }
        const ends = mergeTaskEnds(replace ? [] : taskEnds, page.taskEnds)
        const entriesChanged = replace || !!page.entries.length || ends !== taskEnds
        taskEnds = ends
        const wasStopped = stopped
        stopped = page.status?.source === 'hook' && (page.status.state === 'idle' || page.status.state === 'done')
        if (entriesChanged || subagents !== state.subagents || stopped !== wasStopped) {
          items = terminalTranscriptItems(entries, subagents, taskEnds, stopped)
        }
        if (entriesChanged) backgroundTasks = terminalBackgroundTasks(entries, taskEnds)
        if (replace) {
          baseBefore = page.before
          earlierPages = []
          prefetchFrom = page.before
        } else if (earlier) earlierPages = [{ count: page.entries.length, before: page.before }, ...earlierPages]
        if (replace || earlier) before = page.before
        if (replace || !earlier) after = page.after
      }
      const echoedId = submissionCheck?.check.echoedId
      if (submission && echoedId && items.some((item) => item.id === echoedId)) {
        if (state.delivery === 'sending' || state.delivery === 'submitted') {
          if (submission.echoedId !== echoedId) submission = { ...submission, echoedId }
        } else {
          submission = submissionCheck = undefined
        }
      } else if (page.reset && submission && state.delivery === 'accepted') {
        submission = submissionCheck = undefined
      } else if (submission && submissionCheck?.echoOnly && !submission.item.pending && !earlier && !page.unavailable &&
        (page.reset || page.entries.some((entry) => entry.kind === 'user' && !entry.steering))) {
        // 技能回显没对上（如 CLI 改写了参数）时，以转录中的真实记录为准，避免同一条显示两次。
        submission = submissionCheck = undefined
      } else if (submission && !submission.item.pending && submission.item.sendError !== 'failed' && submissionCheck?.seen &&
        !earlier && !page.unavailable) {
        // 回车已写出但核对失效（如终端刚续接、回执被其他事件冲掉）、仅凭 Hook 确认或技能发送没对上回显时，
        // 转录里仍会出现本次正文。写回车后新出现、且唯一与本次正文和图片数一致的用户记录就是它：
        // 撤下本地气泡，同一条消息不显示两次。
        // 投递结果和错误提示仍按核对规则保留，不据此确认发送或清除草稿。
        const { check, seen } = submissionCheck
        const echoes = entries.filter((entry): entry is UserTranscriptEntry =>
          entry.kind === 'user' && !entry.steering && !seen.has(entry.id) && check.matchesUser(entry))
        if (echoes.length === 1) submission = submissionCheck = undefined
      }
      if (failedSend?.echo && submission?.item.id === failedSend.item.id && !earlier && !page.reset && !page.unavailable) {
        // 用户可能直接在终端里按回车发出了残留内容。转录里新出现的同文记录就是它，撤下失败气泡并清除原稿，不再提示重发。
        const { check, seen } = failedSend.echo
        const fresh = page.entries.filter((entry): entry is UserTranscriptEntry =>
          entry.kind === 'user' && !entry.steering && !seen.has(entry.id))
        if (fresh.some((entry) => check.matchesUser(entry))) {
          const { confirm, sendId } = failedSend
          if (historyKey && interruptedPastes.get(historyKey)?.sendId === sendId) interruptedPastes.delete(historyKey)
          submission = failedSend = undefined
          actionError = null
          confirm?.()
        } else if (fresh.length) failedSend.otherTurn = true
      }
      readFailures = 0
      const lines = screen()
      const prompt = claudePrompt(lines)
      if (actionError && !state.sending && !earlier && !page.unavailable) {
        if (page.reset || full) errorUsers = userIds(entries)
        // 与本次发送同文的是它自己的回显，正文不符的是它被改动后的记录，都不算另起提问。
        const own = [submissionCheck?.check, unconfirmed?.check, failedSend?.echo?.check]
        const next = mismatched ? undefined : page.entries.find((entry) => entry.kind === 'user' && !entry.steering &&
          !errorUsers?.has(entry.id) && !own.some((check) => check?.matchesUser(entry)))
        if (next && submission?.item.sendError && submission.afterId === undefined) {
          const at = items.findIndex(({ id }) => id === next.id)
          if (at > 0) submission = { ...submission, afterId: items[at - 1]!.id }
        }
        if (next || errorResolved?.(page, prompt)) actionError = null
      }
      if (page.processStartedAt !== state.processStartedAt) {
        // 任一端重启了 CLI：重新给启动宽限，上一个进程的档位与面板读数作废。
        if (hookSeen) {
          startedAt = Date.now()
          hookSeen = inputReadyOnce = startupPromptRead = false
          pickerSession = effortRecovery = lastEffortStatus = undefined
          notReadySince = undefined
          effort = page.effort
        }
        update({ processStartedAt: page.processStartedAt, fullAccessAvailable: undefined })
      }
      if (page.status?.source === 'hook') hookSeen = true
      // SessionStart 可能先到，原 PTY 的第一帧还在传输或解析。
      const booting = (!hookSeen || (page.newChat === true && !inputReadyOnce && prompt === null)) && Date.now() - startedAt < STARTUP_GRACE_MS
      // 启动画面的大段输出会被按输出推断成“运行中”。输入框出现前不据此显示运行状态，避免打开时闪一下停止键。
      const working = page.status?.state === 'working' && !(booting && page.status.source === 'output' && prompt === null)
      const blocked = page.status?.state === 'blocked'
      let picker: TerminalCommandPicker | undefined
      const idle = page.status?.source === 'hook' && (page.status.state === 'idle' || page.status.state === 'done')
      const commandPicker = !!page.commandPicker && idle
      // 两端可读取同一 PTY 的查询结果。接管后留在屏幕上的同一条结果不能恢复档位。
      const statusEffort = lines && idle && prompt === '' ? terminalEffortStatus(lines) : undefined
      const ownEffortQuery = pickerSession?.command === '/effort status' && pickerSession.revision === page.revision &&
        Date.now() < pickerSession.expires
      if (statusEffort && (ownEffortQuery || statusEffort !== lastEffortStatus?.level || page.revision === lastEffortStatus.revision)) {
        lastEffortStatus = { level: statusEffort, revision: page.revision }
        if (!page.effort || ownEffortQuery) effort = statusEffort
      } else if (!statusEffort && idle && prompt === '') lastEffortStatus = undefined
      if (pickerSession) {
        const active = pickerSession
        if (!commandPicker || !page.writable || active.revision !== page.revision || Date.now() >= active.expires) {
          pickerSession = undefined
        } else if (lines) {
          picker = terminalCommandPicker(lines, active.command, active.effortTarget)
          // 用户主动打开 /effort 时，初次绘制的光标就是当前档位。导航中的光标要等保存回执。
          if (!effort && picker?.kind === 'effort' && !state.sending && !state.picker && !active.effortTarget) {
            effort = picker.selected
          }
          if (picker && state.picker && samePicker(state.picker, picker)) picker = state.picker
          if (!picker && prompt === '') {
            let waitingForResult = false
            if (active.command === '/effort' || terminalEffortCommandLevel(active.command)) {
              const confirmed = terminalEffortResult(lines, active.command) ?? terminalScreenEffort(lines, 'confirmation')
              // 档位直接显示在模型按钮上，成功时不另弹提示。
              if (active.effortTarget && confirmed === active.effortTarget) effort = confirmed
              // 直接切档时 CLI 先清空输入框，再画出回执。
              else if (active.command !== '/effort') waitingForResult = Date.now() < (active.resultUntil ?? 0)
            } else if (active.command === '/effort status') {
              waitingForResult = !statusEffort
            } else {
              const result = terminalModelResult(lines, active.command)
              const changed = result?.changed ?? (modelChanged && switchedModel)
              // 有些 CLI 先恢复空提示符，再绘制回执。只在本次切换成功后查询一次。
              waitingForResult = !!page.effortStatus && !result && !changed && Date.now() < (active.resultUntil ?? 0)
              if (changed) {
                allowEffortBanner = false
                if (page.effortStatus) {
                  effortQueryRevision = page.revision
                  effort = modelChanged || effortChanged ? page.effort : undefined
                }
              }
            }
            if (!waitingForResult) pickerSession = undefined
          }
        }
      }
      // 旧 daemon 的 writable 不含待确认状态。版本未改变时禁止重复提交或切权限。
      if (lines && prompt !== null && !effort && (idle || working)) {
        // 换过模型后，启动横幅只代表旧设置。新模型可从输入框旁的实时标记补读。
        effort = terminalScreenEffort(lines, idle && allowEffortBanner ? 'display' : 'confirmation')
      }
      // 引导不一定触发提交 Hook。等待入队记录期间不能再次引导，但仍允许用户主动停止。
      const awaitingHook = unconfirmed?.revision === page.revision && unconfirmed.check.sendId !== page.submitted &&
        !(working && unconfirmed.check.sendId === page.steerId)
      const inputReady = page.writable && !awaitingHook
      const canStashPrompt = !!(inputReady && idle && page.stashPrompt && prompt && !unconfirmed &&
        rpc.screenSeq?.() && promptStashed(lines) === false)
      // 退回输入框的已发消息会在下一次操作写入前清除，模型、权限等操作不必等用户到终端处理。
      const canClearPrompt = canStashPrompt && isSentPrompt(prompt)
      const returnedPromptId = canClearPrompt && idle ? returnedPrompt(prompt) : undefined
      const ready = inputReady && (working || prompt === '' || canClearPrompt)
      if (ready) {
        inputReadyOnce = true
        repainted = false
      }
      // CLI 通常在首发后才创建会话文件。不能据空列表推断是新对话，续接失败时仍需提示。
      const waitingForFirstMessage = page.newChat && ready && idle && !entries.length && !after
      // 快速中断可能只回填原问题，不写中断记录。Hook 和画面到达顺序不定，两端短暂提示，不替用户清空或重发。
      if (!idle) restoredPromptUntil = 0
      else if (state.working) restoredPromptUntil = Date.now() + 6000
      const last = entries.findLast((entry) => entry.kind !== 'recap' && (entry.kind !== 'user' || !entry.steering))
      const restored = prompt && Date.now() < restoredPromptUntil && last?.kind === 'user' &&
        !state.sending && !actionError && matchesSentPrompt(prompt, last)
      // 未信任的项目先停在信任菜单，会话不会确认。立即结束启动等待并提示到终端选择，不等满启动宽限。
      const trustPrompt = !ready && !inputReadyOnce && claudeTrustPrompt(lines)
      const bypassPrompt = !ready && !trustPrompt && claudeBypassPrompt(lines)
      const trustDeclined = !ready && !inputReadyOnce && claudeTrustDeclined(lines)
      // 菜单本身会显示在聊天里，不再提示到终端检查，也不等满启动宽限。
      const menuPrompt = !ready && !!lines && currentPanel(lines, page.status)?.kind === 'menu'
      const starting = booting && !ready && !blocked && !trustPrompt && !trustDeclined && !bypassPrompt && !menuPrompt && page.status?.state !== 'error' && !actionError
      notReadySince = !ready && !blocked && !state.sending ? notReadySince ?? Date.now() : undefined
      // 刚写出的回车还没有结论时不开放，避免重复发送，目标约 20 秒后会释放。
      // 信任与风险确认有专门的提示，启动中很快会有结果，其余情况都不锁住发送按钮。
      const canAttempt = !ready && !awaitingHook && !canStashPrompt && !working && !blocked && !starting && !trustPrompt && !trustDeclined && !bypassPrompt
      const missing = page.unavailable && !waitingForFirstMessage
      unavailableSince = missing ? unavailableSince ?? Date.now() : undefined
      let notice: string | null = null
      if (trustPrompt && !menuPrompt && !state.sending && !actionError) notice = t('Claude 正在询问是否信任此目录，请到终端选择。')
      else if (trustDeclined && !actionError) notice = t('未信任此目录，Claude 已退出。需要时请新建对话。')
      else if (bypassPrompt && !actionError) notice = t('Claude 正在确认是否接受完全访问的风险，请到终端选择。')
      // 终端草稿会由 CLI 自动暂存和恢复，聊天可照常发送，不必提示。
      else if (restored && !canStashPrompt) notice = t('终端输入框里保留了上一条消息，请先在终端处理。')
      // 气泡看起来已正常发出，但 CLI 已把它退回，需要说明为什么没有回复。
      else if (returnedPromptId && !state.sending && !actionError) {
        notice = t('上一条消息刚发出就已停止，Claude 不会回复。需要时可编辑后重新发送。')
      }
      else if (!prompt && !picker && !readSidePanel(lines, page)) {
        if (!blocked && !state.sending && !ready && !actionError) {
          if (!starting && !menuPrompt && notReadySince !== undefined && Date.now() - notReadySince >= LIVE_PROMPT_GRACE_MS) {
            notice = hookSeen ? t('暂时无法确认终端输入框的状态，仍可直接发送。') : t('请到终端检查提示或未发送的输入。')
            // 终端被缩得太矮或画面残缺时，CLI 画不出完整的输入框。重绘一次通常即可恢复，不必用户切到终端。
            if (visible && inputReady && lines && prompt === null && !repainted) {
              repainted = true
              rpc.repaintScreen?.()
            }
          }
        }
        else if (unavailableSince !== undefined && Date.now() - unavailableSince >= UNAVAILABLE_GRACE_MS) notice = t('尚未读到对话记录，可在终端查看实时输出。')
      }
      const { mode: permissionMode, busy: permissionBusy } = terminalPermissionFooter(lines)
      const canCyclePermission = !!permissionMode && !permissionBusy && !!page.permissionCycle && ready && idle
      // 排队只保存待发消息。自动发送仍须由 Hook 确认原轮，并在结束时核对空提示符，或先暂存留下的草稿。
      const hooked = page.status?.source === 'hook'
      const hookTurn = hooked ? page.queueTurn : undefined
      const ended = queueTurnEnded(page)
      // 换轮、中断、推断状态、重置或终端里留有无法暂存的草稿都需要用户核对。审批与提问期间目标暂时收回排队标识，
      // 处理完同一轮继续时原样恢复；回合收尾时标识也可能短暂缺席，这些情况只挂起，之后自动恢复，与主聊一致不显示暂停。
      // 重绘途中读不出输入框（null）同样只挂起：终端里的按键会让目标换掉标识，标识未变且输入框重新为空，或留下的草稿可以暂存时才会发送。
      const pendingTurn = !!page.queuePendingTurn && page.queuePendingTurn === queue.scheduledTurn
      // 刚写出 /compact 时原轮仍为已结束，命令可能还没从输入框重绘掉，不能当成用户留下的草稿。
      const compacting = pendingTurn && idle
      draftSince = !working && !blocked && !compacting && prompt ? draftSince ?? Date.now() : undefined
      const draftSettled = draftSince !== undefined && Date.now() - draftSince >= LIVE_PROMPT_GRACE_MS
      // 停止后退回或暂存后恢复的旧消息会一直留在输入框。标识未变说明没有人正在终端里输入，清除旧消息或由 CLI 暂存草稿后照常代发。
      const keepQueue = inputReady && !blocked && !page.reset &&
        (working || (ended && (!lines || prompt === '' || (draftSettled && canStashPrompt))))
      // 会话文件换位置或重写只让历史游标失效，是否仍是原轮由排队标识判断。本次先挂起，下次回读再继续。
      const broken = (!pendingTurn && (!hooked || (!working && !blocked && !ended))) ||
        (draftSettled && !canStashPrompt)
      const waiting = !hookTurn && (page.reset || pendingTurn || hooked && (working || blocked))
      if (queue.turn && (broken || (!!hookTurn && queue.turn !== hookTurn))) pauseQueue()
      else if (queue.turn && (!keepQueue || waiting)) suspendQueue()
      else queue.reconcile(hookTurn, keepQueue, broken, waiting)
      const canQueue = working && !blocked
      // 重新打开后先等同一终端的最新输入版本和完整回显。另一端的同文草稿没有本次发送 ID。
      const paste = historyKey ? interruptedPastes.get(historyKey) : undefined
      if (paste && historyKey && (paste.revision !== page.revision || page.submitted === paste.sendId)) {
        interruptedPastes.delete(historyKey)
      } else if (paste && idle && !page.writable && !submission && !state.sending && !earlier &&
        !page.incompleteTail && prompt && pasteMatches(paste, prompt)) {
        const item = { kind: 'user' as const, id: 'terminal-send-' + paste.sendId, text: paste.text.trim(),
          images: paste.images.length ? paste.images : undefined, sendError: 'failed' as const }
        submission = { item }
        failedSend = { item, sendId: paste.sendId, text: paste.text, images: paste.images, confirm: paste.confirm,
          echo: { check: new TerminalDeliveryCheck(paste.sendId, page, paste.text, paste.images.length, paste.bodyDigest), seen: userIds(entries) },
          resume: { revision: paste.revision, bodyDigest: paste.bodyDigest, start: page, before: paste.before,
            matches: value => pasteMatches(paste, value) } }
      }
      const failed = failedSend && submission?.item.id === failedSend.item.id && submission.item.sendError === 'failed'
        ? failedSend : undefined
      if (!failed) failedSend = undefined
      const resume = failed?.resume
      const resumable = resume && page.revision === resume.revision
      const canRetry = !!failed && page.submitted !== failed.sendId && !blocked && !state.sending &&
        // 正在回答别的提问时改为排队。还分不清运行的是不是这条消息时不开放，避免重复发送。
        (working ? !!failed.otherTurn && !failed.resume?.command && canQueue && !!page.queueTurn
          : resumable ? idle && resume.matches(resume.command ? claudePrompt(lines, resume.command) : prompt)
          // 粘贴的响应丢失或归属到期后，正文可能仍留在终端输入框。与发送按钮一样先由 CLI 暂存，不让重新发送一直不可用。
          : (ready && prompt === '') || canStashPrompt)
      // canRetry 已按同一输入版本核对过完整回显。
      const resumeText = canRetry && !working && resumable && !resume.command ? failed.text : undefined
      const resumeImages = resumeText === undefined || !failed?.images.length ? undefined : failed.images
      const canAutoQueue = canQueue && !!hookTurn && keepQueue
      if (historyKey && !earlier && page.effortRevision !== undefined) {
        rememberEffort(historyKey, effort ? { effort, revision: page.effortRevision, model: page.model } : undefined)
      }
      // 按文件替换临时回复须在同一次更新里完成，避免正文重复或闪掉。
      const pending = working || blocked ? pendingReply(page.liveReply, items) : undefined
      const liveReply = pending && pending.id === state.liveReply?.id && pending.text === state.liveReply.text ? state.liveReply : pending
      update({ liveReply, picker: state.sending && picker?.kind === 'effort' ? undefined : picker, commandPicker,
        history: page.unavailable || page.incompleteTail ? undefined : history, rewindPicker: !!page.rewindPicker && idle,
        returnedPromptId, canRewindTo: !!page.rewindPicker && !!page.rewindTo && !!rpc.screenSeq && idle && ready && !blocked, forkFromReply: !!page.forkFromReply,
        sideQuestion: !!page.sideQuestion && idle, canStopTask: !!page.stopTask && !!rpc.screenSeq && idle && ready && !blocked, pathMessages: !!page.pathMessages,
        effort, canQueue, canAutoQueue, canRetry, resumeText, resumeImages, canStashPrompt, canAttempt, items, submission, confirmedSteers, tokenUsage, subagents, backgroundTasks, model: page.model,
        launchModel: page.launchModel,
        modelSwitched: entries.findLast((entry) => entry.kind === 'modelSwitch' || (entry.kind === 'assistant' && !!entry.model))?.kind === 'modelSwitch',
        ...liveInput(page, prompt),
        fastModeCommand: !!page.fastModeCommand && idle, fastMode: page.fastMode,
        ...(includeSkills ? { skills: page.skills } : {}),
        ...(permissionMode === 'fullAccess' ? { fullAccessAvailable: true } : {}),
        fullAccessRestart: !!rpc.restart && page.fullAccess === 'restart' && permissionMode !== 'fullAccess' && !state.fullAccessAvailable,
        modelIds: page.modelIds, effortPicker: page.effortPicker, effortCommand: page.effortCommand, permissionMode, canCyclePermission,
        loading: false, hasEarlier: !!before, historyBefore: before, working, blocked, writable: ready && !blocked, error: actionError, notice, starting })
      if (page.reset) clearLive()
      else sample(lines)
      if (prefetchFrom && prefetchFrom === before) schedulePrefetch()
      if (restoringEffort) {
        // 短暂等待已绑定终端画面复原。已有用户操作或接管后输入版本变化时放弃补查。
        const canRecover = commandPicker && inputReady && !effort && !state.sending && !unconfirmed && !submission &&
          !actionError && !pickerSession && !state.blocked && !state.panel && !liveCommand && !queue.busy && !state.queueItems?.length
        if (!canRecover || prompt !== null) effortRecovery = undefined
        if (canRecover && prompt === '') effortQueryRevision = page.revision
      }
    } catch {
      const failed = ++readFailures >= READ_FAILURE_LIMIT
      // 弱网下一次回读失败不撤下卡片，恢复后按最新状态核对。
      clearLive(!failed && !!state.decision)
      subagentCursor = undefined
      latest = undefined
      update({ canSteer: false, canInsert: false })
      if (includeSkills) {
        // 界面只在开始输入命令时请求一次技能。读取失败后由下一次轮询补上，不必清空重输。
        skillsWanted = true
        update({ skills: undefined })
      }
      pickerSession = effortQueryRevision = undefined
      if (readGeneration === generation) effortRecovery = undefined
      // 断线期间无法核对，只挂起。重连后排队标识未变（无人接管或换轮）即自动继续，与主聊一致不显示暂停。
      suspendQueue()
      update({ picker: undefined, effort: undefined, fastMode: undefined, canStopTask: false, canQueue: false, canAutoQueue: false, canRetry: false, resumeText: undefined, resumeImages: undefined, canStashPrompt: false,
        writable: false, canCyclePermission: false, permissionMode: undefined, starting: false,
        ...(failed ? { loading: false, error: actionError ?? t('读取终端聊天失败，正在重试。') } : {}) })
    }
  }

  // 首屏先显示，空闲后再补读一页更早的记录，向上滚动时不必等待。发送、隐藏或已翻页时跳过。
  function schedulePrefetch() {
    clearTimeout(prefetchTimer)
    prefetchTimer = setTimeout(() => {
      const from = prefetchFrom
      if (disposed || !visible || !from || from !== before || state.sending || unconfirmed) return
      prefetchFrom = undefined
      void refresh(true).catch(() => {})
    }, PREFETCH_DELAY_MS)
  }

  // 向前翻页与增量读取串行，防止后到的快照覆盖已接收的消息。
  async function refresh(earlier = false, includeSkills = false) {
    while (reading) await reading
    if (disposed || (earlier && !before)) return
    reading = read(earlier, includeSkills || (skillsWanted && !earlier)).finally(() => { reading = undefined })
    await reading
    if (!effortQueryRevision || state.sending) return
    const revision = effortQueryRevision
    effortQueryRevision = undefined
    // 自动查询只用空输入框，不为它清除退回的消息。
    if (visible && latest?.revision === revision && state.writable && !state.canStashPrompt && state.commandPicker) {
      void submit('/effort status', { effortStatus: true })
    }
  }

  // 提交 Hook 与转录通知都只触发补读。合并同一批事件，旧服务和漏通知仍按原间隔回读。
  async function waitForDelivery(pending: PendingSubmission, wait?: SendWait,
    submit?: { revision: string; cancelled: () => boolean }) {
    awaitingDelivery = pending
    try {
      // 手动发送和补按回车都只发起一次提交。写响应与提交 Hook 可能乱序，只凭原发送 ID 的确定回执结束核对。
      if (submit && wait) {
        const { sendId } = pending.check
        const cancelled = () => submit.cancelled() || awaitingDelivery !== pending || unconfirmed !== pending || latest?.submitted === sendId
        const ack = sendInput({ ...binding, revision: submit.revision, sendId, action: 'submit' }, cancelled).then(
          result => { pending.revision = result.revision },
          error => {
            // 明确拒绝可能迟于并行补读开始，立即打断补读等待，按未写出处理。
            if (inputRejected(error)) wait.reject(error)
            // 断线后仍无法确定回车是否到达，正文残留不能证明 CLI 正在处理。
            pending.prompt = undefined
          })
        try {
          await byDeadline(wait.race(ack), Date.now() + SUBMIT_ACK_MS)
        } catch (error) {
          if (!(error instanceof SendTimeout)) throw error
        }
      }
      return await pollDelivery(pending, wait)
    } finally {
      if (awaitingDelivery === pending) awaitingDelivery = undefined
    }
  }

  /** 目标仍在等 CLI 收下这次回车：输入版本没变，且正文还原样留在输入框，或已清空但提交 Hook 未到。 */
  function awaitingReceipt({ check, revision, prompt }: PendingSubmission) {
    if (!latest || state.blocked) return false
    if (!revision) return prompt !== undefined
    if (latest.revision !== revision) return false
    const current = claudePrompt(screen())
    if (current && current === prompt) return true
    // 引导不占用目标的待确认状态，输入框清空后按原次数核对。读不出输入框时以目标状态为准。
    return !current && !latest.writable && latest.steerId !== check.sendId
  }

  async function pollDelivery(pending: PendingSubmission, wait?: SendWait) {
    let nextFallback = Date.now() + 250
    let fallbacks = 0
    const offlineDeadline = Date.now() + CONNECTION_WAIT_MS
    const receiptDeadline = Date.now() + RECEIPT_WAIT_MS
    let transcriptDeadline: number | undefined
    while (!disposed) {
      const deadline = transcriptDeadline ?? receiptDeadline
      if (Date.now() >= deadline) return false
      if (!deliveryDirty) {
        await waitForSignal(Math.max(0, Math.min(nextFallback, deadline) - Date.now()), (wake) => {
          deliveryWake = wake
          return () => { deliveryWake = undefined }
        })
      }
      const timeToFallback = nextFallback - Date.now()
      if (deliveryDirty && timeToFallback > 0) await delay(Math.min(50, timeToFallback))
      if (disposed) return false
      // Hook 可能先于转录写入。提前补读不能推迟原有的轮询时间。
      const fallback = Date.now() >= nextFallback
      deliveryDirty = false
      if (Date.now() >= deadline) return false
      const read = refresh()
      await byDeadline(wait ? wait.race(read) : read, deadline)
      // 一次读取失败（如 SSH 抖动）只算一次轮询，不立即判为未确认。
      const result = latest ? pending.check.result(latest.submitted, !!pending.revision) : 'sending'
      if (result === 'accepted' || result === 'verified' || result === 'queued') return true
      if (result === 'unknown' || result === 'mismatch' || wait?.stopped) return false
      // 按首次收到提交 Hook 后的实际耗时计时。慢 RPC、事件补读和暂时断线都不能重置时限。
      if (result === 'submitted') transcriptDeadline ??= Date.now() + SETTLE_MS
      if (fallback && transcriptDeadline) {
        nextFallback = Date.now() + 250
      } else if (fallback && !latest && Date.now() < offlineDeadline) {
        // 断线期间读不到回执，不计入核对次数。
        nextFallback = Date.now() + CONNECTION_RETRY_MS
      } else if (fallback && result === 'sending' && Date.now() < receiptDeadline && awaitingReceipt(pending)) {
        // CLI 反应慢不等于没送达，不计入核对次数。
        nextFallback = Date.now() + 250
      } else if (fallback) {
        if (++fallbacks >= 12) return false
        nextFallback = Date.now() + 250
      }
    }
    return false
  }

  // 切换对话会销毁控制器，但回车已写出的消息仍可能送达。沿用销毁时的游标短暂对账，不再更新界面状态。
  async function settleAfterDispose(pending: PendingSubmission[]) {
    let cursor = after
    let known = entries
    const deadline = Date.now() + SETTLE_MS
    while (pending.length && Date.now() < deadline) {
      await delay(SETTLE_INTERVAL_MS)
      const page = await rpc.read({ ...binding, after: cursor, quick: true }).catch(() => null)
      if (!page) continue
      pending = pending.filter(({ check, revision, settle }) => {
        check.observe(page, cursor, known, false, revision)
        const result = check.result(page.submitted, !!revision)
        if (result === 'accepted' || result === 'verified' || result === 'queued') settle?.()
        return result === 'sending' || result === 'submitted'
      })
      if (page.unavailable) continue
      known = [...known, ...page.entries]
      cursor = page.after
    }
  }

  async function poll() {
    const current = generation
    if (!polling() || pollGeneration === current) return
    pollGeneration = current
    dirty = false
    if (!state.sending) await refresh()
    // 原轮正常结束且提示符为空（或草稿已稳定、可暂存）时领取发送，聊天隐藏但仍连着终端时同样代发，与主聊一致。写入前遇到重绘可再次核对原轮。
    if ((visible || background) && !disposed && generation === current && queue.turn && (state.writable || state.canStashPrompt) && !state.sending &&
        latest?.queueTurn === queue.turn && queueTurnEnded(latest)) {
      // 读取时输入框还为空的，不暂存随后才出现的文字，留给下一次核对。
      const allowStash = !state.writable
      await queue.sendNext((text, options) => submit(text, { ...options, allowStash }), queue.turn)
    }
    if (pollGeneration === current) pollGeneration = undefined
    if (!polling() || generation !== current) return
    // 未声明事件能力的服务、选择器及输入不稳定时仍保持原频率。
    const push = latest?.chatEvents && unsubscribe && !pickerSession && !unconfirmed &&
      !state.sending && (state.writable || state.working) && !state.blocked
    // 后台只为排队消息回读，靠 Hook 通知唤醒，兜底间隔放宽。
    const interval = !visible ? (push ? 8000 : 2500) : push ? (state.working ? 2500 : 8000) : state.working ? 550 : 1200
    timer = setTimeout(poll, dirty ? 50 : interval)
  }

  async function switchPermission(target: TerminalPermissionMode, initial: TerminalPermissionMode,
    cycle: () => Promise<void>, cancelled: () => boolean) {
    // Shift+Tab 的循环取决于 CLI。只有确认屏幕切到新档位后，才允许继续下一步。
    const visited = new Set<TerminalPermissionMode>()
    let mode = initial
    while (mode !== target) {
      const lines = screen()
      if (cancelled() || claudePrompt(lines) !== '' || terminalPermissionMode(lines) !== mode) throw new Error()
      if (visited.has(mode)) return false
      // 已确认 CLI 在计划之后提供完全访问时，普通权限切换不能替用户经过放权档位。用户已为本会话确认重启开放的除外。
      if (target !== 'fullAccess' && mode === 'plan' && state.fullAccessAvailable && latest?.fullAccess !== 'granted') throw new Error()
      visited.add(mode)
      await cycle()
      const patience = screenPatience(3000)
      let candidate: TerminalPermissionMode | undefined
      for (;;) {
        await delay(80)
        const next = screen()
        if (cancelled() || !patience.waiting(!!next && terminalPermissionMode(next) === mode)) throw new Error()
        // xterm 正在回放时读屏会暂时为空，等待两次连续一致的结果，不补发按键。
        if (!next) {
          candidate = undefined
          continue
        }
        if (claudePrompt(next) !== '') throw new Error()
        const changed = terminalPermissionMode(next)
        if (candidate && changed !== candidate) throw new Error()
        if (!changed || changed === mode) continue
        if (!candidate) {
          candidate = changed
          continue
        }
        mode = changed
        break
      }
    }
    return true
  }

  // 结束空闲的 CLI 并在原终端续接同一会话。是否真正进入完全访问仍以重启后的底栏为准。
  async function restartFullAccess(): Promise<boolean> {
    if (disposed || !visible || state.sending || !state.writable || state.working || !rpc.restart) return false
    const current = generation
    pauseQueue()
    clearLive()
    pickerSession = effortQueryRevision = undefined
    actionError = null
    update({ sending: true, permissionTarget: 'fullAccess', delivery: undefined, error: null })
    try {
      await refresh()
      if (disposed || !visible || generation !== current || !latest || !state.writable || latest.fullAccess !== 'restart') throw new Error()
      // 重启会清空 CLI 输入框和后台状态，用户确认后出现草稿或另一端操作时放弃。
      const prompt = claudePrompt(await settledScreen(() => disposed || !visible))
      if (prompt !== '' && !isSentPrompt(prompt)) throw new Error()
      await rpc.restart({ ...binding, revision: latest.revision, access: 'fullAccess' })
      return true
    } catch {
      actionError = t('未能重启对话，请在终端查看当前状态。')
      return false
    } finally {
      update({ sending: false, permissionTarget: undefined, error: actionError ?? state.error })
      if (!disposed && visible) void refresh()
    }
  }

  async function pickCommand(choice: string, initial?: TerminalCommandPicker): Promise<boolean> {
    const active = pickerSession
    let picker = initial ?? state.picker
    if (!active || !picker || disposed || !visible || (!initial && state.sending) || state.blocked) return false
    if (choice !== 'cancel' && (picker.kind === 'confirm' ? choice !== 'confirm' : !picker.levels.includes(choice))) return false
    const valid = () => !disposed && visible && active === pickerSession && Date.now() < active.expires
    const write = async (action: TerminalCommandPickerAction) => {
      // 每一步都核对同一用户点选的面板与输入版本，防止切到审批、接管或断线后继续发键。
      await refresh()
      // 高档位动画持续刷新。xterm 尚未渲染到最新序号时只等待读屏，不重发上一键。
      let frame = screen()
      for (let retry = 0; !frame && valid() && retry < 10; retry++) {
        await delay(40)
        frame = screen()
      }
      if (!valid() || !picker || latest?.revision !== active.revision ||
          !samePicker(picker, terminalCommandPicker(frame, active.command, active.effortTarget))) throw new Error()
      const result = await rpc.input({ ...binding, revision: active.revision, sendId: active.sendId, action })
      if (!valid()) throw new Error()
      active.revision = result.revision
      const patience = screenPatience(3000)
      // 屏幕可能滞后于写入回执。等到面板确实改变或退回空提示符，不重发超时的按键。
      for (;;) {
        await delay(80)
        const lines = screen()
        const next = lines ? terminalCommandPicker(lines, active.command, active.effortTarget) : undefined
        if (!valid() || !patience.waiting(samePicker(picker, next))) throw new Error()
        if (!lines) continue
        // 手机可能先收到新档位，再收到折行费用说明的擦除。方向键后只等完整面板，不补发按键。
        if (!next && (action === 'effortLeft' || action === 'effortRight') && isEffortRedrawing(lines)) continue
        if (!next && claudePrompt(lines) !== '') throw new Error()
        if (!next && active.effortTarget && action !== 'cancelPicker') {
          // 退回输入框本身不代表保存成功。只认本次命令回执，终端太矮时核对输入框旁的真实档位。
          const reported = terminalEffortResult(lines, active.command)
          if (reported && reported !== active.effortTarget) throw new Error()
          if (!reported && terminalScreenEffort(lines, 'confirmation') !== active.effortTarget) continue
        }
        if (!samePicker(picker, next)) return next
      }
    }
    actionError = null
    update({ sending: true, error: null })
    try {
      if (choice === 'cancel') {
        const next = await write('cancelPicker')
        // 强度确认框的 Esc 会退回选择器；只有确认已回到原菜单才继续退出。
        if (picker.kind === 'confirm' && picker.setting === 'effort' && next?.kind === 'effort') {
          picker = next
          await write('cancelPicker')
        }
        // 旧服务以输入版本标记档位是否过期。正常退出只读面板时，先用新版本回读空提示符。
        if (active.command === '/effort' && !active.effortTarget) await refresh()
        if (pickerSession === active) pickerSession = undefined
        return true
      } else if (picker.kind === 'confirm') {
        await write('confirmSwitch')
        active.resultUntil = Date.now() + SLOW_SCREEN_MS
      } else {
        const levels = picker.levels
        let at = levels.indexOf(picker.selected)
        const to = levels.indexOf(choice)
        while (at !== to) {
          const step = Math.sign(to - at)
          const next = await write(step < 0 ? 'effortLeft' : 'effortRight')
          at += step
          if (next?.kind !== 'effort' || next.selected !== levels[at]) throw new Error()
          picker = next
        }
        // 只写当前会话的保存键，不改默认档位。缓存变更提示必须再由用户确认。
        active.effortTarget = choice
        await write('effortSession')
      }
      return valid()
    } catch {
      pickerSession = undefined
      actionError = t('无法确认命令是否已执行，请先检查终端，避免重复操作。')
      errorResolved = commandSettled(active.revision)
      return false
    } finally {
      // 从模型菜单直接切档时，外层 submit 负责解除发送锁并回读最终结果。
      if (!initial) {
        update({ sending: false, picker: undefined, error: actionError })
        if (!disposed && visible) void refresh()
      } else {
        update({ picker: undefined })
      }
    }
  }

  const hasTask = (id: string) => !!state.backgroundTasks?.some((task) => task.id === id)

  type WriteInput = (action: TerminalChatInputParams['action'], body?: string, screenSeq?: number) => Promise<void>

  /** 操作本次聊天打开的 CLI 面板。每次按键都带上核对过的那一帧序号，画面变了目标会拒绝。 */
  function panelDriver<P>(parse: (lines: string[]) => { panel: P; text: string } | undefined, write: WriteInput,
    revision: () => string, cancelled: () => boolean) {
    const read = () => {
      const lines = screen()
      const parsed = lines && parse(lines)
      const seq = rpc.screenSeq?.()
      return parsed && seq ? { ...parsed, seq } : undefined
    }
    type Frame = NonNullable<ReturnType<typeof read>>
    // 计时和额度等数字会自行跳动，不算对按键的反应。
    const stamp = () => screen()?.join('\n').replace(/\d+/gu, '#')
    // 刚写出命令时，只有命令仍留在输入框里才算还没处理到。
    let origin = claudePrompt(screen()) ? stamp() : undefined
    const send: WriteInput = (action, body, screenSeq) => {
      origin = stamp()
      return write(action, body, screenSeq)
    }
    const waitFor = async <T,>(next: () => T | undefined): Promise<T> => {
      const patience = screenPatience(3000)
      while (!cancelled() && !state.blocked && patience.waiting(origin !== undefined && stamp() === origin)) {
        const found = next()
        if (found) return found
        await waitForScreen()
      }
      throw new Error()
    }
    const press = async (action: TerminalTaskAction | TerminalRewindAction, current: () => Frame | undefined) => {
      for (let retry = 0; ; retry++) {
        const frame = await waitFor(current)
        const before = revision()
        try {
          await send(action, undefined, frame.seq)
          return frame
        } catch (error) {
          // 请求途中重绘（如任务详情每秒刷新运行时长）时目标会拒绝旧帧。输入版本未变说明没有发键，重新核对后再试。
          if (retry >= 5 || cancelled()) throw error
          await refresh()
          if (latest?.revision !== before) throw error
        }
      }
    }
    return { read, waitFor, press, send }
  }

  /**
   * 在刚打开的回退菜单里选中用户编辑的那条消息，只恢复对话。逐条核对菜单与会话记录，确认页再核对一次正文。
   * 对不上时收起菜单并报错，不选择其他消息，也不恢复代码。
   */
  async function rewindInMenu(id: string, write: WriteInput, revision: () => string, cancelled: () => boolean) {
    const walk = terminalRewindWalk(entries, id, !before)
    const { read, waitFor, press, send } = panelDriver((lines) => {
      const panel = terminalRewindMenu(lines)
      return panel && { panel, text: panel.kind === 'list' ? rewindListPosition(lines) : rewindBody(lines)!.join('\n') }
    }, write, revision, cancelled)
    const readList = () => {
      const frame = read()
      return frame?.panel.kind === 'list' ? { ...frame, panel: frame.panel } : undefined
    }
    const readConfirm = () => {
      const frame = read()
      return frame?.panel.kind === 'confirm' ? { ...frame, panel: frame.panel } : undefined
    }
    let restoring = false
    let already = false
    try {
      if (!walk) throw new Error()
      let frame = await waitFor(readList)
      for (let steps = 0; ; steps++) {
        const { text, panel } = frame
        const action = walk.step(panel)
        already = action === 'done'
        if (already) break
        const same = () => {
          const current = readList()
          return current?.text === text ? current : undefined
        }
        if (action === 'open') {
          await press('rewindOpen', same)
          break
        }
        // 已到最早一条仍没有对上。
        if (!action || steps >= 200 || (panel.selected !== undefined && !panel.above.length && !panel.more)) throw new Error()
        await press('rewindUp', same)
        frame = await waitFor(() => {
          const next = readList()
          return next && next.text !== text ? next : undefined
        })
      }
      if (!already) {
        const { target } = walk
        const checked = () => {
          const current = readConfirm()
          if (current && (!matchesRewindMessage(current.panel.message, target) ||
            !current.panel.options.includes(RESTORE_CONVERSATION))) throw new Error()
          return current
        }
        for (let confirm = await waitFor(checked), steps = 0; confirm.panel.option !== RESTORE_CONVERSATION; steps++) {
          const { option } = confirm.panel
          if (steps >= confirm.panel.options.length) throw new Error()
          await press('rewindDown', () => {
            const current = checked()
            return current?.panel.option === option ? current : undefined
          })
          confirm = await waitFor(() => {
            const current = checked()
            return current && current.panel.option !== option ? current : undefined
          })
        }
        await press('rewindRestore', () => {
          const current = checked()
          if (current?.panel.option !== RESTORE_CONVERSATION) return
          restoring = true
          return current
        })
        await waitFor(() => claudePrompt(screen()) !== null || undefined)
      }
    } catch (error) {
      // 确认页还在说明回车没有生效，照常收起。若目标已写出过回车，会拒绝再按 Esc，仍按无法确认处理。
      if (restoring && !readConfirm()) throw error
      restoring = false
    }
    if (restoring) {
      // CLI 把原文退回输入框，清掉后再发送修改后的正文。没清成时由发送前的草稿检查处理。
      const deadline = Date.now() + 1500
      while (!cancelled() && !claudePrompt(screen()) && Date.now() < deadline) await waitForScreen()
      const seq = rpc.screenSeq?.()
      if (cancelled() || !seq || !claudePrompt(screen())) return
      await send('rewindClear', undefined, seq).then(() => waitFor(() => claudePrompt(screen()) === '' || undefined)).catch(() => {})
      return
    }
    // 恢复范围里按 Esc 先回到列表，最多按两次。确认仍是本次菜单才按。
    for (let i = 0; i < 2 && !cancelled(); i++) {
      const open = await settledScreen(cancelled)
      const step = terminalRewindStep(open)
      if (!step) break
      await send('rewindClose', undefined, rpc.screenSeq?.() || undefined)
      await waitFor(() => {
        const lines = screen()
        return (lines && terminalRewindStep(lines) !== step) || undefined
      }).catch(() => {})
    }
    if (!already) throw new RewindUnavailable()
    await waitFor(() => claudePrompt(screen()) === '' || undefined)
  }

  /**
   * 在刚打开的 /tasks 面板里停止用户确认的那一项。列表只显示截断的命令，因此先进详情核对完整命令再按停止键。
   * 找不到或对不上时收起面板并报错，不停止其他任务。
   */
  async function stopTaskInPanel(task: TerminalBackgroundTask, write: WriteInput, revision: () => string, cancelled: () => boolean) {
    const command = task.command ?? ''
    const { read, waitFor, press, send } = panelDriver((lines) => {
      const panel = terminalTaskPanel(lines)
      return panel && { panel, text: lines.join('\n') }
    }, write, revision, cancelled)
    try {
      const running = state.backgroundTasks ?? []
      const newer = running.slice(running.findIndex(({ id }) => id === task.id) + 1)
      let frame = await waitFor(read)
      for (let steps = 0, passed = 0; frame.panel.kind === 'list'; steps++) {
        const { label } = frame.panel
        if (!label || steps >= 100) throw new Error()
        const same = () => {
          const current = read()
          return current?.panel.kind === 'list' && current.panel.label === label ? current : undefined
        }
        // 命令相同或截断后相同的任务从新到旧排列，跳过更晚启动的几项。
        if (matchesTaskCommand(label, command) && passed++ === newer.filter((item) => item.command && matchesTaskCommand(label, item.command)).length) {
          await press('taskOpen', same)
          frame = await waitFor(() => {
            const next = read()
            return next?.panel.kind === 'detail' ? next : undefined
          })
        } else {
          // 与实际发键的那一帧比较，之前的重绘不能当成光标已移动。
          const { text } = await press('taskDown', same)
          frame = await waitFor(() => {
            const next = read()
            return next && next.text !== text ? next : undefined
          })
        }
      }
      await press('taskStop', () => {
        const current = read()
        if (current?.panel.kind !== 'detail') return
        const { command: shown, running: active } = current.panel
        // 详情也会截断很长的命令，此时不能有其他任务以同样的内容开头。
        if (!active || !matchesTaskCommand(shown, command) || (shown.endsWith('…') &&
          running.some((item) => item.command && bareCommand(item.command) !== bareCommand(command) && matchesTaskCommand(shown, item.command)))) throw new Error()
        return current
      })
      await waitFor(() => read()?.panel.kind !== 'detail' && (read() || claudePrompt(screen()) === '') || undefined)
    } catch {
      // 任务可能在操作途中自行结束，由下面的结束通知判断。
    }
    // 停掉最后一项时 CLI 会自行收起面板。最多按两次 Esc，确认仍是本次面板才按。
    for (let i = 0; i < 2 && !cancelled(); i++) {
      await settledScreen(cancelled)
      const open = screen()
      const seq = rpc.screenSeq?.()
      if (!open || !seq || claudePrompt(open) !== null || !isTaskPanelOpen(open)) break
      await send('taskClose', undefined, seq)
      await waitFor(() => claudePrompt(screen()) === '' || undefined).catch(() => {})
    }
    for (let i = 0; i < 12 && !cancelled(); i++) {
      await refresh()
      if (!hasTask(task.id)) return
      await delay(250)
    }
    throw new Error()
  }

  async function submit(text: string, { allowStash = false, images = [], imagePreviews, stop = false, permission, onWrite, onAttempt, onLateConfirmation, turn, setting, live, effortStatus = false, queued = false, task, rewind }: {
    allowStash?: boolean
    live?: 'steer' | 'insert'
    /** 来自排队：失败时正文仍留在队列，不再另显示失败气泡。 */
    queued?: boolean
    images?: string[]
    imagePreviews?: string[]
    stop?: boolean
    permission?: TerminalPermissionMode
    onWrite?: () => void
    onAttempt?: (attempted?: boolean) => void
    onLateConfirmation?: (nextTurn?: string) => void
    turn?: string
    setting?: TerminalModelSetting
    effortStatus?: boolean
    /** 经 /tasks 面板停止的后台命令。 */
    task?: TerminalBackgroundTask
    /** 随 /rewind 提交，要退回到其之前的消息。 */
    rewind?: string
  }) {
    const running = stop || !!live
    const canLive = () => live === 'steer' ? state.canSteer : state.canInsert
    // 技能和压缩与普通消息一样在提交后由 CLI 恢复终端草稿。其他命令会打开面板或读取空输入框，仍须先处理草稿。
    const manualMessage = allowStash && (!isTerminalDirective(text, state.pathMessages) ||
      (!images.length && (isTerminalCompactCommand(text) ||
        (queued ? !!terminalSkillInvocation(text) : isTerminalChatSkill(text, state.skills)))))
    const canWrite = () => state.writable || (manualMessage && state.canStashPrompt && !state.blocked)
    // 按钮不因暂时读不到输入框而锁住。先恢复并重新核对，写入前仍须满足 canWrite。
    const attempting = allowStash && !queued && !live && !canWrite() && !!state.canAttempt
    if (disposed || !(visible || (queued && background)) || state.sending || !(canWrite() || attempting) || state.working !== running) return false
    // 原终端按键会先改变版本，聊天轮询可能还未读到。只允许处理点击时已经显示的同一份草稿。
    // 命令和切换权限不能暂存草稿，只允许清除已发出又被退回的消息。
    const leftover = !running && !effortStatus && latest?.stashPrompt ? claudePrompt(screen()) : undefined
    let draft = manualMessage || isSentPrompt(leftover) ? leftover : undefined
    const draftSeq = draft ? rpc.screenSeq?.() : undefined
    if (live) {
      if (live === 'steer' && images.length && !state.steerImages) return false
      const imageOnly = images.length > 0 && !text.trim()
      // 技能只有插入时按技能提交：中断并确认空闲后单独发送。引导排队的技能时，正文已改写成普通消息。
      const liveSkill = live === 'insert' && !images.length &&
        (queued ? !!terminalSkillInvocation(text) : isTerminalChatSkill(text, state.skills))
      if (!canLive() || (!imageOnly && !liveSkill && !isTerminalLiveText(text, state.pathMessages))) return false
    }
    if (!stop && !permission && !text.trim() && !images.length) return false
    const initialMode = state.permissionMode
    if (permission && (!state.canCyclePermission || (permission === 'fullAccess'
      ? state.fullAccessAvailable === false : !terminalPermissionModes.includes(permission)))) return false
    const speed = setting && 'fastMode' in setting
    const effort = setting && 'effort' in setting ? setting.effort : undefined
    const effortLevel = terminalEffortCommandLevel(text.trim())
    if (effort !== undefined && (!state.commandPicker || !state.effortPicker || !terminalEffortLevels.includes(effort))) return false
    if (speed && !state.fastModeCommand) return false
    // 接回队列的客户端可能从未加载技能。先识别形状，写入前再按最新目录核对。
    const skill = !stop && !images.length && (queued ? !!terminalSkillInvocation(text) : isTerminalChatSkill(text, state.skills))
    const side = !stop && !images.length && !!state.sideQuestion && isTerminalSideQuestion(text.trim())
    const command = skill || side || !!task || !stop && !images.length &&
      isTerminalChatCommand(text.trim(), !!state.modelIds, !!state.effortPicker, speed, !!state.rewindPicker, effortStatus && !!latest?.effortStatus,
        !!state.effortCommand && !!state.commandPicker)
    if (command) text = text.trim()
    // 会话记录总以一个空格连接技能名和参数。先统一分隔，换行开头的参数也能与转录对上。
    if (skill) text = text.replace(/^(\S+)\s+/u, '$1 ')
    if (!stop && !command && isTerminalDirective(text, state.pathMessages)) {
      actionError = t('请在终端中输入命令。')
      // 这类正文重试也不会成功，交给用户修改。
      if (queued) pauseQueue()
      update({ error: actionError })
      return false
    }
    // 从输入框成功插入后，其余消息跟随新轮。版本变化时交给最新队列的持有端。
    const continueQueueVersion = live === 'insert' && !queued && queue.scheduledTurn ? queue.version : undefined
    const confirm = (nextTurn?: string) => {
      onLateConfirmation?.(nextTurn)
      if (continueQueueVersion && nextTurn && state.queueItems?.length) {
        void queue.replace(state.queueItems, continueQueueVersion, nextTurn)
      }
    }
    // 引导留在原轮。其他手动操作由终端换掉原轮次标识。
    if (!turn && live !== 'steer') pauseQueue()
    clearLive()
    pickerSession = effortQueryRevision = undefined
    const previous = latest
    // 切回终端即放弃未写出的按键，即便在一次 RPC 期间切走又切回也不能继续。
    const current = generation
    const writing = writeGeneration
    // 排队代发可在聊天显示与后台之间切换，只在失去写入能力时放弃；其他操作切走即放弃。
    // 普通消息和技能的手动发送可跨过短暂断线。
    const patient = !stop && !permission && (!command || skill) && !live && !queued
    const left = leftChat()
    let wait: SendWait | undefined
    const cancelled = () => wait?.stopped || (patient ? left() : disposed || (queued
      ? !(visible || background) || writeGeneration !== writing
      : !visible || generation !== current))
    const sendDeadline = Date.now() + CONNECTION_WAIT_MS
    const orStopped = <T,>(request: Promise<T>) => wait ? wait.race(request) : request
    const reread = () => orStopped(patient || attempting ? refreshForSend(canWrite, cancelled, sendDeadline, skill, attempting) : refresh(false, skill))
    // 用户已发起新操作，上一条未确认的发送不再锁住输入，但继续对账，迟到确认仍清除原稿或通知队列。
    if (unconfirmed && unconfirmed !== awaitingDelivery) lateChecks = [...lateChecks, unconfirmed].slice(-LATE_CHECK_LIMIT)
    unconfirmed = undefined
    actionError = null
    let attempted: PendingSubmission | undefined
    // 本端最后一次写入后的输入版本，之后再变说明有其他输入。
    let lastRevision = latest?.revision
    let wrote = false
    let entered = false
    let resume: FailedSend['resume']
    let known = userIds(entries)
    const sendId = crypto.getRandomValues(new Uint32Array(4)).join('-')
    // 技能与普通消息一样立即显示待发送气泡。其他命令不进入对话记录，仍由输入框显示进度。
    const message = !stop && !permission && (!command || skill)
      ? { kind: 'user' as const, id: 'terminal-send-' + sendId, text: text.trim(), sentAt: Date.now(),
        ...(live ? { sendMode: live } : {}),
        images: images.length ? imagePreviews ?? images : undefined,
        ...(images.length > 1 ? { imageNames: images.map((path) => basename(path) || path) } : {}), pending: true }
      : undefined
    if (message) {
      submissionCheck = failedSend = undefined
      wait = beginWait()
    }
    clearTimeout(deliveryTimer)
    update({ sending: true, delivery: message ? 'sending' : undefined,
      ...(message ? { submission: { item: message } } : {}), permissionTarget: permission, error: null })
    try {
      await reread()
      // 停止只是 Esc；普通消息粘贴前还会在稳定画面上核对输入框。刚从终端切回、或终端里刚按过键时，
      // 点击时的版本可能已旧，这两种直接采用刚读到的新版本，不让第一次发送白白失败。
      const adoptRevision = stop || attempting || (!!message && !command && !live && !queued)
      if (cancelled() || !latest || (!previous && !attempting) || !canWrite() || state.working !== running ||
        (!live && !adoptRevision && latest.revision !== previous?.revision &&
          !(draftSeq && state.canStashPrompt && rpc.screenSeq?.() === draftSeq))) throw new Error()
      // 点击时读不到输入框，恢复后才看到的草稿同样由 CLI 暂存，发出后恢复。
      if (attempting && !draft && state.canStashPrompt) draft = claudePrompt(screen()) || undefined
      const inputRevision = latest.revision
      if (live && (!canLive() || previous?.queueTurn !== latest.queueTurn || !latest.after)) throw new Error()
      // 增量页可能停在条数或字节上限。先追读到文件末尾，以完整游标界定本次新增的用户记录。
      for (let i = 0; i < 8 && (!command || live) && !stop && !permission && latest?.deliveryCheck && latest.incompleteTail; i++) {
        if (!latest.entries.length) await delay(50)
        await reread()
        if (cancelled() || !latest || !canWrite() || latest.revision !== inputRevision || state.working !== running) throw new Error()
      }
      if (!latest) throw new Error()
      let start = latest
      known = userIds(entries)
      if (turn && (turn !== start.queueTurn || !queueTurnEnded(start))) {
        // 原轮已变化，正文仍在队列里，撤下本次预览气泡。
        if (message && state.submission?.item.id === message.id) update({ submission: undefined })
        return false
      }
      if (setting && (start.model !== previous?.model || (speed ? !state.fastModeCommand : !state.commandPicker))) throw new Error()
      // 插入在中断前先核对技能存在，避免白白打断当前轮；空闲状态在中断后再核对。
      if (skill && (!isTerminalChatSkill(text, start.skills) || start.status?.source !== 'hook' ||
        (!live && start.status.state !== 'idle' && start.status.state !== 'done'))) {
        actionError = t('技能已不可用，请重新选择或前往终端。')
        if (queued) pauseQueue()
        // 尚未写入终端，撤下预览气泡，正文由输入框恢复。
        if (message && state.submission?.item.id === message.id) update({ submission: undefined })
        return false
      }
      if (side && (!start.sideQuestion || !state.sideQuestion)) throw new Error()
      if (task && (!start.stopTask || !state.canStopTask)) throw new Error()
      if (rewind && (!start.rewindTo || !state.canRewindTo)) throw new Error()
      if (command && !skill && !side && !task && !isTerminalChatCommand(text, !!start.modelIds, !!start.effortPicker, speed,
        !!start.rewindPicker && !!state.rewindPicker, effortStatus && !!start.effortStatus && state.commandPicker,
        !!start.effortCommand && state.commandPicker)) throw new Error()
      let bodyDigest: string | undefined
      let revision = lastRevision = start.revision
      const writeInput = async (action: TerminalChatInputParams['action'], body?: string, screenSeq?: number) => {
        // 请求一旦发出，目标可能已写入终端。此后失败须让用户核对输入框，只能用同一版本和发送 ID 重发原请求。
        wrote = true
        onWrite?.()
        const params = { ...binding, revision, sendId, action, text: body, ...(screenSeq === undefined ? {} : { screenSeq }) }
        // 暂存和清除草稿只认当时那一帧画面，不重发。
        const result = await orStopped(patient && action !== 'stashPrompt' && action !== 'clearSentPrompt' ? sendInput(params, cancelled) : rpc.input(params))
        if (action === 'paste' || action === 'steer' || action === 'skill') bodyDigest = result.bodyDigest
        revision = lastRevision = result.revision
      }
      const writeKey = async (action: 'cyclePermission' | 'stop') => {
        if (cancelled() || !(await settledScreen(cancelled)) || cancelled() || state.blocked) throw new Error()
        await writeInput(action)
      }
      if (draft && state.canStashPrompt) {
        const frame = await settledScreen(cancelled)
        const seq = rpc.screenSeq?.()
        if (cancelled() || state.blocked || !seq || claudePrompt(frame) !== draft || promptStashed(frame) !== false) throw new Error()
        // 停止后退回或反复恢复的旧消息已在会话记录里，直接清除。其余内容可能是没写完的草稿，交给 CLI 暂存。
        const sent = isSentPrompt(draft)
        if (!sent && !manualMessage) throw new Error()
        const returned = returnedPrompt(draft)
        await writeInput(sent ? 'clearSentPrompt' : 'stashPrompt', undefined, seq)
        const emptied = (lines: string[] | null) => claudePrompt(lines) === '' && (sent || !!promptStashed(lines))
        // CLI 负责保存并在提交后恢复原文和光标。不自行清空、重建草稿或重复按 Ctrl+S。
        const patience = screenPatience(3000)
        while (!cancelled() && !state.blocked && patience.waiting(claudePrompt(screen()) === draft)) {
          const next = screen()
          if ((rpc.screenSeq?.() ?? 0) > seq && emptied(next)) break
          await waitForScreen()
        }
        // CLI 已把这条消息撤出上下文，之后编辑重发时不必再经回退菜单。
        if (returned && emptied(screen())) rewoundTo = returned
        if (permission) {
          // Ctrl+C 后底栏约一秒内显示退出提示，权限档位随后才重新画出。
          const footer = screenPatience(3000)
          while (!cancelled() && !state.blocked && terminalPermissionMode(screen()) !== initialMode && footer.waiting(false)) await waitForScreen()
        }
        // 暂存或清除换了输入版本，技能须按新版本重新核对。
        await refresh(false, skill)
        if (cancelled() || latest?.revision !== revision || !state.writable || (skill && !isTerminalChatSkill(text, latest.skills)) || latest.status?.source !== 'hook' ||
          (latest.status.state !== 'idle' && latest.status.state !== 'done') ||
          (rpc.screenSeq?.() ?? 0) <= seq || !emptied(screen())) throw new Error()
        start = latest
      }
      if (permission) {
        if (!initialMode || !state.canCyclePermission || initialMode !== state.permissionMode) throw new Error()
        const reached = await switchPermission(permission, initialMode, () => writeKey('cyclePermission'), cancelled)
        // 最后一次按键后没有下一次写入校验版本，须排除另一端接管或 Hook 已变更的情况。
        await refresh()
        if (cancelled() || !latest || latest.revision !== revision || !state.canCyclePermission) throw new Error()
        if (!reached) {
          if (permission === 'fullAccess') update({ fullAccessAvailable: false })
          actionError = t('当前对话未提供「{mode}」，已停止切换。', { mode: terminalPermissionLabel(permission) })
          return false
        }
        if (state.permissionMode !== permission) throw new Error()
        return true
      }
      if (stop) {
        stoppedAt = entries.findLast((entry) => entry.kind !== 'thinking' && entry.kind !== 'recap')?.id
        await writeKey('stop')
        return true
      }
      if (live === 'insert') {
        let original = entries.findLast((entry) => entry.kind === 'user' && !entry.steering)
        const frame = await settledScreen(cancelled)
        if (cancelled() || state.blocked || claudePrompt(frame) !== '') throw new Error()
        const beforeInterrupt = rpc.screenSeq?.() ?? 0
        stoppedAt = entries.findLast((entry) => entry.kind !== 'thinking' && entry.kind !== 'recap')?.id
        await writeInput('insert')
        let interrupted = false
        let lateOriginal = false
        let clearedAt: number | undefined
        let readyToInsert: TerminalChatReadResult | undefined
        const patience = screenPatience(4000)
        for (let i = 0; (i < 20 || patience.waiting(!interrupted && latest?.status?.state === 'working')) && !cancelled(); i++) {
          await delay(200)
          await refresh()
          if (cancelled() || !latest || latest.insertId !== (clearedAt === undefined ? sendId : undefined) || latest.revision !== revision ||
            latest.status?.source !== 'hook' || state.blocked || latest.reset || latest.unavailable) throw new Error()
          const users = latest.entries.filter((entry) => entry.kind === 'user' && !entry.steering)
          if (users.length) {
            // 首条问题的转录可能迟于中断。原中断 ID 仍有效时，仅用这条正文核对回填，不能据此直接发送。
            if (users.length !== 1 || lateOriginal || clearedAt !== undefined) throw new Error()
            original = users[0]
            lateOriginal = true
          }
          if (latest.after && latest.after !== start.after) {
            interrupted ||= latest.entries.some((entry) => entry.kind === 'interruption' ||
              (entry.kind === 'toolResult' && entry.interrupted === true))
          }
          if (latest.status.state !== 'idle' || !latest.writable) continue
          const prompt = claudePrompt(screen())
          const seq = rpc.screenSeq?.() ?? 0
          if (clearedAt !== undefined && seq <= clearedAt) continue
          if (prompt) {
            // CLI 可能回填同一轮的原题且不写中断记录。只清除中断后新绘制且与已发送原题完全匹配的纯文本。
            const restored = original?.kind === 'user' && !original.imageCount && !original.bodyDigest &&
              isTerminalLiveText(original.text, true) && matchesPromptBody(prompt, original.text)
            if (clearedAt !== undefined && restored) continue
            if (clearedAt === undefined && latest.clearRestoredPrompt && !latest.incompleteTail &&
              beforeInterrupt > 0 && seq > beforeInterrupt && restored) {
              await writeInput('clearRestoredPrompt', undefined, seq)
              clearedAt = seq
              continue
            }
            if (message && state.submission?.item.id === message.id) update({ submission: undefined })
            actionError = t('终端输入框已有内容，未插入。聊天草稿已保留，请先处理终端输入。')
            errorResolved = inputCleared(lastRevision)
            return false
          }
          if ((clearedAt !== undefined || (interrupted && !lateOriginal)) && latest.after && !latest.incompleteTail && prompt === '') {
            readyToInsert = latest
            break
          }
        }
        if (!readyToInsert || cancelled()) throw new Error()
        start = readyToInsert
        if (skill) {
          // 中断换了输入版本，目标只接受按新版本核对过的技能。
          await refresh(false, true)
          if (cancelled() || !latest || latest.revision !== revision || !latest.writable || state.blocked || latest.status?.source !== 'hook' ||
            latest.status.state !== 'idle' || !isTerminalChatSkill(text, latest.skills)) throw new Error()
          start = latest
        }
      }
      const initial = screen() ?? []
      const panelCommand = side ? text : command && /^\/(?:usage|compact|context)(?: |$)/u.test(text) ? text.split(' ', 1)[0] : undefined
      const prior = panelCommand ? readTerminalPanel(initial, start.status, panelCommand)?.text : undefined
      if (!command) priorReply = replyFrame(initial, { kind: 'user', id: sendId, text, imageCount: images.length })
      let expected = ''
      let textPrefix: string | undefined
      const paste = async (body: string, image: boolean, last: boolean) => {
        const before = expected
        const prompt = patient ? await settledPrompt(cancelled) : claudePrompt(await settledScreen(cancelled))
        if (cancelled() || state.blocked || prompt !== before) throw new Error()
        await writeInput(live === 'steer' ? image ? 'steerImage' : 'steer' : skill ? 'skill' : command ? 'command' : image ? 'image' : 'paste', body)
        const matches = (prompt: string | null) => prompt !== null && (skill ? matchesSkillEcho(prompt, body) : echoed(before, prompt, body, image))
        // 前面的每一段均已核对。最后一段即使回显迟到，也要与完整输入匹配才能补按回车。
        if (last && message && !live && !queued) resume = { revision, start, bodyDigest, before, matches, command: command ? text : undefined }
        // PTY 写入成功只代表排队。确认 xterm 已画出本次粘贴，再单独发回车。
        const patience = screenPatience(5000 + Math.min(20000, body.length / 32))
        let next: string | null
        const reconnectBy = Date.now() + CONNECTION_WAIT_MS
        // 回显可能比写入 RPC 的响应先到。斜杠命令仍先等原生补全菜单稳定。
        if (command || !rpc.subscribeScreen) await delay(80)
        do {
          if (cancelled()) throw new Error()
          next = claudePrompt(screen(), command ? text : undefined)
          if (next !== null && (command && !skill ? matchesPromptBody(next, body) : matches(next))) {
            expected = next
            if (last && !image && !command) textPrefix = before
            return
          }
          if (command) await delay(80)
          else await waitForScreen()
          // 断线期间看不到回显。接回后画面会补上，再按同样的规则核对。
          if (patient && !connected) patience.extend(Math.min(reconnectBy, Date.now() + PROMPT_SETTLE_MS))
        } while (patience.waiting(next === before))
        throw new Error()
      }
      const hasText = !!text.trim()
      for (const [index, image] of images.entries()) await paste(image, true, !hasText && index === images.length - 1)
      if (hasText) await paste(text, false, true)
      await delay(100)
      // 重绘时分隔线可能先于正文出现。空白或不完整的提示符也要等完整回显，原生菜单则立即停止。
      // 命令粘贴前输入框为空，重绘后只按完整正文核对，不要求与上一帧逐字相同。
      const matchesSubmission = (prompt: string | null | undefined) => prompt != null && (prompt === expected ||
        (textPrefix !== undefined && matchesTextEcho(textPrefix, prompt, text)) || (!!command && (skill ? matchesSkillEcho(prompt, text) : matchesPromptBody(prompt, text))))
      // 慢终端的重绘会分几批到达，斜杠命令的高亮和参数提示也会再重绘一次，多等一会儿，仍只在完整回显时按回车。原生菜单立即停止。
      let promptDeadline = Date.now() + 3000
      const reconnectBy = Date.now() + CONNECTION_WAIT_MS
      let frame = screen()
      let prompt = readClaudePrompt(frame, command ? text : undefined)
      while (!matchesSubmission(prompt) && prompt !== null &&
        !cancelled() && !state.blocked && Date.now() < promptDeadline) {
        await waitForScreen()
        if (patient && !connected) promptDeadline = Math.max(promptDeadline, Math.min(reconnectBy, Date.now() + PROMPT_SETTLE_MS))
        frame = screen()
        prompt = readClaudePrompt(frame, command ? text : undefined)
      }
      if (cancelled() || state.blocked || !matchesSubmission(prompt)) throw new Error()
      if (!command) {
        const check = new TerminalDeliveryCheck(sendId, start, text, images.length, bodyDigest, live === 'steer')
        deliveryDirty = false
        attempted = unconfirmed = { check, seen: userIds(entries), prompt: prompt ?? undefined, confirm: () => confirm(live !== 'steer' && latest?.submitted === sendId
          ? latest.queueTurn ?? latest.queuePendingTurn : undefined),
          settle: queued ? undefined : onLateConfirmation }
        if (message) submissionCheck = attempted
      }
      // 写回车的请求即使失败也可能已到达终端，调用方须按可能已送达处理。
      onAttempt?.()
      // 技能没有提交 Hook：回车请求一旦发出就可能已执行，先记下写回车前的记录，之后据转录回显撤下气泡。
      if (skill && message) submissionCheck = skillEcho(sendId, start, text, userIds(entries), bodyDigest)
      entered = true
      try {
        if (patient && attempted) {
          if (await waitForDelivery(attempted, wait, { revision, cancelled })) return true
          throw new Error()
        }
        await writeInput('submit')
      } catch (error) {
        if (inputRejected(error)) {
          // 回车没有写出：不留待核对状态，按未发送处理，可直接重发或留在队列重试。
          entered = false
          attempted = unconfirmed = undefined
          if (message) submissionCheck = undefined
          onAttempt?.(false)
        }
        throw error
      }
      if (panelCommand && !cancelled()) {
        liveCommand = { name: panelCommand, expires: Date.now() + 120_000, prior, revision, sendId }
        scheduleSample()
      }
      // 写入成功不代表选择或审批已经完成。
      if (command) {
        if (task) {
          await stopTaskInPanel(task, writeInput, () => revision, cancelled)
          return true
        }
        if (rewind) {
          await rewindInMenu(rewind, writeInput, () => revision, cancelled)
          return true
        }
        if (!cancelled() && state.commandPicker && (effortStatus || text === '/effort' || effortLevel || text.startsWith('/model '))) {
          const now = Date.now()
          pickerSession = { command: text, revision, sendId, expires: now + (effortStatus ? SLOW_SCREEN_MS : 120_000), resultUntil: now + SLOW_SCREEN_MS, effortTarget: effortLevel }
          // 刚写回车时屏幕可能仍是命令补全。稍等 CLI 重绘，再读最后一个面板。
          await delay(200)
          update({ writable: false, canCyclePermission: false })
          if (effortLevel) {
            // 只认本次命令的回执或输入框旁的真实档位。缓存较多时 CLI 可能先要求确认重读历史，仍由用户决定。
            // 命令仍留在输入框里说明回车还没处理到。
            const patience = screenPatience(5000)
            while (!cancelled() && patience.waiting(!!claudePrompt(screen()))) {
              const lines = screen()
              if (lines && terminalCommandPicker(lines, text, effortLevel)) return true
              if (lines && claudePrompt(lines) === '' &&
                (terminalEffortResult(lines, text) ?? terminalScreenEffort(lines, 'confirmation')) === effortLevel) return true
              await delay(80)
            }
            if (cancelled()) return false
            pickerSession = undefined
            throw new Error()
          }
          if (effort) {
            // 菜单中点选的档位仅对刚发出的 /effort 有效。等待重绘期间不重发命令，也不自动确认重读历史。
            const patience = screenPatience(3000)
            while (!cancelled() && pickerSession?.sendId === sendId && patience.waiting(!!claudePrompt(screen()))) {
              const panel = terminalCommandPicker(screen(), text)
              if (panel?.kind === 'effort') return await pickCommand(effort, panel)
              await delay(80)
            }
            if (cancelled()) return false
            pickerSession = undefined
            throw new Error()
          }
        }
        if (message && state.submission?.item.id === message.id) {
          // 回车已写出即算发出。气泡保留到转录回显，再换成真实记录。
          submissionCheck = skillEcho(sendId, start, text, submissionCheck?.seen ?? userIds(entries), bodyDigest)
          update({ submission: { item: { ...message, pending: false } } })
        }
        // 技能没有提交 Hook，目标在写出回车时新建排队标识。后面的消息跟随技能这一轮；旧目标不提供时仍转为暂停。
        if (skill && (queued || continueQueueVersion)) {
          await refresh()
          const nextTurn = latest?.queueTurn ?? latest?.queuePendingTurn
          // 仍是发送前的标识说明目标没有为技能换轮，不能据此在技能运行途中放行。
          confirm(nextTurn === start.queueTurn ? undefined : nextTurn)
        }
        return true
      }
      // 只接受官方提交或本次引导的入队记录。回执丢失时保留草稿，禁止自动重发。
      if (attempted) {
        attempted.revision = revision
        if (await waitForDelivery(attempted, wait)) {
          if (queued || continueQueueVersion) attempted.confirm?.()
          return true
        }
      }
      throw new Error()
    } catch (error) {
      if (effortStatus) return false
      const result = attempted?.check.result(latest?.submitted) ?? 'sending'
      unconfirmed = result === 'sending' || result === 'submitted' ? attempted : undefined
      if (message && state.submission?.item.id === message.id) {
        const echoed = !!state.submission.echoedId
        // 排队消息失败或待核对时正文都显示在队列里，再留气泡会重复显示同一内容。
        // 技能没有投递核对，回车请求一旦发出就按可能已执行处理。
        const maybeSent = !!attempted || entered
        update({ submission: echoed || queued ? undefined :
          { item: { ...message, pending: false, sendError: maybeSent ? 'unconfirmed' : 'failed' } } })
        // 回车尚未写出，内容必定没有送达，可从气泡原样重发。
        if (!maybeSent && !queued && !live && !echoed) {
          failedSend = { item: message, text, images, imagePreviews, confirm: onLateConfirmation, sendId, resume: wrote ? resume : undefined,
            echo: command || !previous ? undefined
              : { check: new TerminalDeliveryCheck(sendId, previous, text, images.length, resume?.bodyDigest), seen: known } }
          if (historyKey && resume && !command) {
            rememberPaste(historyKey, { revision: resume.revision, sendId, text, images, before: resume.before,
              bodyDigest: resume.bodyDigest, confirm: onLateConfirmation })
          }
        }
      }
      if (attempted || message) update({ writable: false, canCyclePermission: false,
        ...(attempted ? { delivery: result === 'mismatch' ? 'mismatch' : 'unknown' } : {}) })
      // 用户停止等待后，队列不能马上自动再发一次。
      if (wait?.stopped && queued) pauseQueue()
      // 排队消息尚未写入终端就放弃时（如回合收尾时读屏未就绪），由队列在原轮自动重试，不打扰用户。
      if (queued && turn && !wrote && !attempted) return false
      actionError = wait?.stopped ? stoppedWaitError(entered, wrote, result)
        : stop ? t('无法确认停止，请切到终端检查。')
        : live === 'insert' && !attempted && !entered ? t('未能安全插入，已保留草稿。请检查终端。')
        : permission ? t('未能确认权限模式切换，请在终端查看当前模式。')
        : task && entered ? t('无法确认后台任务已停止，请在终端输入 /tasks 查看。')
        : error instanceof RewindUnavailable ? t('未能回退到这条消息，对话没有变化，修改已保留。可打开回退菜单手动选择。')
        : command && entered ? t('无法确认命令是否已执行，请先检查终端，避免重复操作。')
        // 回车没有写出，命令一定没有执行。
        : command && !message ? t('命令尚未执行，请检查终端输入框后重试。')
        : patient && !wrote && (error instanceof SendTimeout || !latest || !connected) ? t('连接不稳定，消息尚未发出，草稿已保留。请稍后重试。')
        : attempting && !wrote ? menuOpen() ? t('终端正停在菜单或提示中，消息尚未发出，草稿已保留。请先完成选择。')
          : latest?.writable && claudePrompt(screen()) ? t('终端输入框里还有内容，消息尚未发出，草稿已保留。请处理后重新发送。')
          : t('终端暂时没有响应，消息尚未发出，草稿已保留。可以再次点击发送。')
        : !attempted ? t('终端输入未能核对，草稿已保留。请检查终端输入框。')
        : deliveryError(result)
      errorResolved = stop ? (page) => page.status?.source === 'hook' && (page.status.state === 'idle' || page.status.state === 'done')
        // 回车可能已写出的消息不看输入框：是否送达仍未知，提示留到用户另起提问或重新操作。
        : task && entered ? () => !hasTask(task.id)
        : attempting && !wrote ? (page, prompt) => page.writable && prompt === ''
        : attempted || (message && entered) ? undefined : command && entered ? commandSettled(lastRevision) : inputCleared(lastRevision)
      return false
    } finally {
      if (wait) endWait()
      update({ sending: false, slowSend: undefined, delivery: state.delivery === 'sending' ? undefined : state.delivery,
        permissionTarget: undefined, error: actionError ?? state.error })
      if (!disposed && visible && (!permission || actionError)) void refresh()
    }
  }

  async function retry(id: string, draft?: { text: string; images: readonly string[]; confirm?: () => void }): Promise<boolean> {
    const failed = failedSend
    if (!failed || failed.item.id !== id || disposed || !visible || state.sending || !state.canRetry) return false
    const resume = failed.resume && latest?.revision === failed.resume.revision ? failed.resume : undefined
    if (draft && (!resume || !canResumeTerminalDraft(state, draft.text, draft.images))) return false
    if (state.working) {
      // 正在回答别的提问：与输入框一致，排到本轮之后发送。
      const queued = await enqueue(failed.text, failed.images)
      if (!queued) return false
      if (failedSend === failed) {
        failedSend = undefined
        actionError = null
        if (historyKey && interruptedPastes.get(historyKey)?.sendId === failed.sendId) interruptedPastes.delete(historyKey)
        update({ submission: undefined, canRetry: false, error: null })
      }
      failed.confirm?.()
      return true
    }
    if (!resume) {
      // 终端输入框为空或可先暂存：按普通发送再走一遍完整核对，新气泡替换失败气泡。
      const sent = await submit(failed.text, { allowStash: true, images: failed.images, imagePreviews: failed.imagePreviews, onLateConfirmation: failed.confirm })
      if (sent) failed.confirm?.()
      return sent
    }
    // 完整回显与目标版本仍匹配时，沿用原发送 ID 补按回车。
    const left = leftChat()
    const wait = beginWait()
    const cancelled = () => wait.stopped || left()
    const item = { ...failed.item, sendError: undefined, sentAt: Date.now() }
    const pending: PendingSubmission = {
      check: new TerminalDeliveryCheck(failed.sendId, resume.start, failed.text, failed.images.length, resume.bodyDigest, false),
      confirm: draft ? draft.confirm : failed.confirm,
      settle: draft ? draft.confirm : failed.confirm,
    }
    let attempted = false
    failedSend = undefined
    actionError = null
    clearLive()
    clearTimeout(deliveryTimer)
    update({ sending: true, delivery: 'sending', submission: { item }, resumeText: undefined, resumeImages: undefined, error: null })
    try {
      const deadline = Date.now() + CONNECTION_WAIT_MS
      await byDeadline(wait.race(refresh()), deadline)
      while (!latest && !cancelled() && Date.now() < deadline) {
        await delay(CONNECTION_RETRY_MS)
        if (Date.now() >= deadline) throw new SendTimeout()
        await byDeadline(wait.race(refresh()), deadline)
      }
      const frame = await settledScreen(cancelled)
      const status = latest?.status
      const prompt = claudePrompt(frame, resume.command)
      if (cancelled() || latest?.revision !== resume.revision || latest.submitted === failed.sendId || status?.source !== 'hook' ||
          (status.state !== 'idle' && status.state !== 'done') ||
          !resume.matches(prompt)) throw new Error()
      if (resume.command) {
        // 技能没有提交 Hook：回车写出即算发出，之后只等转录回显替换气泡。
        attempted = true
        await wait.race(sendInput({ ...binding, revision: resume.revision, sendId: failed.sendId, action: 'submit' }, cancelled))
        submissionCheck = skillEcho(failed.sendId, resume.start, failed.text, userIds(entries), resume.bodyDigest)
        update({ submission: { item: { ...item, pending: false } } })
        failed.confirm?.()
        return true
      }
      deliveryDirty = false
      // 原发送之后 CLI 可能在空闲时又追加了记录，按刚读到的游标界定本次新增的用户记录，不沿用原发送时的旧游标。
      pending.check = new TerminalDeliveryCheck(failed.sendId, latest, failed.text, failed.images.length, resume.bodyDigest, false)
      pending.seen = userIds(entries)
      pending.prompt = prompt ?? undefined
      unconfirmed = submissionCheck = pending
      attempted = true
      if (historyKey && interruptedPastes.get(historyKey)?.sendId === failed.sendId) interruptedPastes.delete(historyKey)
      if (await waitForDelivery(pending, wait, { revision: resume.revision, cancelled })) {
        if (!draft) failed.confirm?.()
        return true
      }
      throw new Error()
    } catch (error) {
      if (inputRejected(error)) {
        attempted = false
        submissionCheck = undefined
      }
      const skill = !!resume.command
      const outcome = attempted && !skill ? pending.check.result(latest?.submitted) : 'sending'
      unconfirmed = attempted && !skill && (outcome === 'sending' || outcome === 'submitted') ? pending : undefined
      if (state.submission?.item.id === item.id) {
        update({ submission: state.submission.echoedId ? undefined :
          { item: { ...item, pending: false, sendError: attempted ? 'unconfirmed' : 'failed' } } })
      }
      if (attempted) update({ writable: false, ...(skill ? {} : { delivery: outcome === 'mismatch' ? 'mismatch' : 'unknown' }) })
      // 回车没写出时仍可再试。
      else failedSend = { ...failed, item }
      actionError = wait.stopped ? stoppedWaitError(attempted, true, outcome)
        : attempted && skill ? t('无法确认命令是否已执行，请先检查终端，避免重复操作。')
        : attempted ? deliveryError(outcome) : t('终端输入未能核对，草稿已保留。请检查终端输入框。')
      errorResolved = attempted ? undefined : inputCleared(resume.revision)
      return false
    } finally {
      endWait()
      update({ sending: false, slowSend: undefined, delivery: state.delivery === 'sending' ? undefined : state.delivery, error: actionError ?? state.error })
      if (!disposed && visible) void refresh()
    }
  }

  /** 引导排队中的技能：按最新技能列表核对后改写成普通正文，写进当前轮。 */
  async function steerSkill(text: string, turn: string, options: Parameters<typeof submit>[1]) {
    const writing = generation
    await refresh(false, true)
    if (disposed || !visible || generation !== writing || latest?.queueTurn !== turn) return false
    const body = terminalSkillSteerText(text, state.skills)
    if (body) return submit(body, options)
    actionError = terminalSkillSteerBlock(text, state.skills) ?? t('技能已不可用，请重新选择或前往终端。')
    update({ error: actionError })
    return false
  }

  function enqueue(text: string, images: string[] = []): boolean | Promise<boolean> {
    if (!state.canQueue || state.sending || queue.unverified ||
      !isQueueMessage(text, images, { allowSkill: state.queueSkills && isTerminalChatSkill(text, state.skills), allowCompact: state.queueCompact,
        pathMessages: !!state.pathMessages })) return false
    // 新队列可绑定暂时不可写的原轮。已失去归属的旧消息等空闲后由用户确认发送。
    const turn = state.queueItems?.length ? queue.scheduledTurn
      : latest?.queuePendingTurn ?? (latest?.status?.source === 'hook' ? latest.queueTurn : undefined)
    return queue.add(text, images, turn)
  }

  return {
    start() {
      if (started || disposed) return
      started = true
      startedAt = Date.now()
      unsubscribe = rpc.subscribe?.(onEvent)
      unsubscribeScreen = rpc.subscribeScreen?.(() => {
        screenWake?.()
        // 首次接入时读取与终端回放各走各的，常是先读到会话已确认、后画出输入框。此时据已有读数直接开放输入，不再多等一次往返；
        // 随后仍补读一次，写入前也会重新核对。会话尚未确认时只补读一次，以免漏掉接回前的启动通知。
        if (visible && latest && !inputReadyOnce && !state.sending && claudePrompt(screen()) === '') {
          const { writable, status } = latest
          if (writable && !unconfirmed && status?.source === 'hook' && (status.state === 'idle' || status.state === 'done')) {
            inputReadyOnce = true
            notReadySince = undefined
            update({ starting: false, writable: true, notice: null })
            scheduleRead(0)
          } else if (writable || !startupPromptRead) {
            startupPromptRead = true
            scheduleRead(0)
          }
        }
        // 空闲终端的手动输入不一定触发 Hook。输入框从空变为非空或清空时尽快刷新一次。
        if (visible && latest?.stashPrompt && latest.writable && !state.sending && !state.working && !state.blocked) {
          const prompt = claudePrompt(screen())
          if (prompt !== null && (state.canStashPrompt ? !prompt : state.writable && !!prompt)) scheduleRead(50)
        }
        // 画面已经解析，只需合并一帧内的连续输出。预览仍由两次采样确认。
        if (state.working || state.blocked || liveCommand) scheduleSample(16)
      })
      onState(state)
      if (polling()) void poll()
    },
    setConnection(nextViewing, nextConnected) {
      if (viewing !== nextViewing) viewGeneration++
      viewing = nextViewing
      connected = nextConnected
      screenWake?.()
    },
    setVisible(next, nextBackground = false) {
      if (disposed || (visible === next && background === nextBackground)) return
      const changed = visible !== next
      const writable = visible || background
      visible = next
      background = nextBackground
      if (writable !== (visible || background)) writeGeneration++
      if (!changed) {
        // 只是后台代发条件变化：失去条件时挂起原轮，恢复后按原间隔回读。
        if (!visible && !background) suspendQueue()
        clearTimeout(timer)
        if (started && polling()) void poll()
        return
      }
      if (!visible) {
        effortRecovery = latest?.effortStatus && latest.effortRevision !== undefined
          ? { initialRevision: latest.effortRevision } : undefined
        clearLive()
        dirty = false
        subagentCursor = undefined
        // 不能后台代发时停止代发，但保留原轮。回来时排队标识未变才继续；在终端输入会让目标换掉标识，转为暂停。
        if (!background) suspendQueue()
        pickerSession = effortQueryRevision = undefined
        // 旧目标没有档位版本，察觉不到隐藏期间在原终端的接管，只能清空。新目标回来后按档位版本判断是否失效，
        // 不清空已识别的档位：CLI 只在启动或切换时短暂画出档位，回来时屏幕上多半已读不到。
        update({ picker: undefined, fastMode: undefined,
          ...(latest?.effortRevision === undefined ? { effort: undefined } : {}) })
      } else if (effortRecovery) {
        effortRecovery.expiresAt = Date.now() + 5000
      }
      generation++
      screenWake?.()
      clearTimeout(timer)
      if (started && polling()) void poll()
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (historyKey && historyVersion !== undefined) {
        rememberTerminalChatHistory(historyKey, {
          version: historyVersion, entries, before, baseBefore, earlierPages, after, subagentCursor, confirmedSteers, taskEnds,
          view: { items: state.items, history, subagents: state.subagents, backgroundTasks: state.backgroundTasks, tokenUsage: state.tokenUsage },
        })
      }
      unsubscribe?.()
      unsubscribeScreen?.()
      screenWake?.()
      deliveryWake?.()
      clearLive()
      clearTimeout(timer)
      clearTimeout(deliveryTimer)
      clearTimeout(slowTimer)
      clearTimeout(prefetchTimer)
      void settleAfterDispose([...lateChecks, ...(unconfirmed ? [unconfirmed] : [])].filter(({ settle }) => settle))
    },
    send: (text, images = [], onLateConfirmation, imagePreviews) => {
      if (state.resumeText !== undefined) {
        return failedSend ? retry(failedSend.item.id, { text, images, confirm: onLateConfirmation }) : Promise.resolve(false)
      }
      return submit(text, { allowStash: true, images, onLateConfirmation, imagePreviews })
    },
    async resend(id, text, images = [], onLateConfirmation, imagePreviews) {
      // 刚发出就停止的消息已由 CLI 自行撤回，清除输入框后直接发送。
      if (state.canStashPrompt && returnedPrompt(claudePrompt(screen())) === id) rewoundTo = id
      if (rewoundTo !== id) {
        if (!state.canRewindTo || await submit('/rewind', { rewind: id }) !== true) return false
        rewoundTo = id
        // 菜单打开期间输入框不可写，重新核对后再发送。
        await refresh()
      }
      return submit(text, { allowStash: true, images, onLateConfirmation, imagePreviews })
    },
    retry,
    steer: (text, onLateConfirmation) => submit(text, { live: 'steer', onLateConfirmation }),
    insert: (text, onLateConfirmation) => submit(text, { live: 'insert', onLateConfirmation }),
    async setModelOption(model, setting) {
      if (!model || model !== state.model) return false
      // 旧目标不接受带档位的命令，仍逐格操作面板。
      const command = 'effort' in setting ? state.effortCommand ? '/effort ' + setting.effort : '/effort' : setting.fastMode ? '/fast on' : '/fast off'
      return submit(command, { setting })
    },
    closeSideQuestion, respond,
    async stopTask(id) {
      const task = state.backgroundTasks?.find((item) => item.id === id)
      return !!task?.command && !!state.canStopTask && await submit('/tasks', { task }) === true
    },
    async pickCommand(choice) {
      const picker = state.picker
      if (picker?.kind !== 'effort' || !state.effortCommand || !picker.levels.includes(choice)) return pickCommand(choice)
      // 目标支持直接切档时，先退出面板再提交所选档位，不逐格移动光标。
      if (!await pickCommand('cancel')) return false
      if (choice === picker.selected) return true
      await refresh()
      return submit('/effort ' + choice, { setting: { effort: choice } })
    },
    setPermissionMode: (mode) => mode === 'fullAccess' && state.fullAccessRestart && state.canCyclePermission
      ? restartFullAccess() : submit('', { permission: mode }),
    async stop() { await submit('', { stop: true }) },
    stopWaiting() { activeWait?.stop() },
    earlier: () => refresh(true),
    async loadSkills() {
      // 工作目录可能在上一次读取途中变化，等它结束后再读，不能沿用旧目录的列表。
      while (skillsLoad) await skillsLoad
      if (disposed) return undefined
      if (!visible || state.sending) {
        skillsWanted = true
        return state.skills
      }
      update({ skillsLoading: true })
      skillsLoad = refresh(false, true).finally(() => {
        skillsLoad = undefined
        update({ skillsLoading: false })
      })
      await skillsLoad
      return state.skills
    },
    enqueue,
    replaceQueue(items, version) {
      return !state.sending && queue.replace(items, version, queue.scheduledTurn)
    },
    async beginQueueEdit(version) {
      if (state.queueItems && !state.sending) return queue.beginEdit(version)
    },
    finishQueueEdit(items, version) {
      return !state.sending && queue.finishEdit(items, version, latest?.queueTurn ?? latest?.queuePendingTurn)
    },
    async sendQueue() {
      // 用户主动发送与输入框一致：终端留有草稿时先由 CLI 暂存，发出后恢复。
      if (!state.queuePaused || state.queueUnverified || state.sending || state.working || state.blocked ||
        !(state.writable || state.canStashPrompt)) return false
      return queue.sendNext((text, options) => submit(text, { ...options, allowStash: true }))
    },
    sendQueuedItem(index, version, mode) {
      const turn = latest?.queueTurn
      if (state.sending || !turn || !(mode === 'steer' ? state.canSteer : state.canInsert)) return false
      return queue.sendItem(index, version, mode, (text, options) => {
        if (latest?.queueTurn !== turn) return Promise.resolve(false)
        const live = { ...options, live: mode }
        return mode === 'steer' && !options.images.length && terminalSkillInvocation(text)
          ? steerSkill(text, turn, live) : submit(text, live)
      }, !!state.steerImages, !!state.pathMessages)
    },
    removeQueued(index) {
      if (!state.sending) void queue.remove(index)
    },
  }
}
