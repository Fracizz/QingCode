import { ChatQueue } from './terminalQueue'
import { CLAUDE_TERMINAL_COMMANDS, isTerminalChatCommand, isTerminalChatSkill, isTerminalLiveText, type TerminalChatSkill } from '../../protocol/src/terminalChat'
import { t, translateMessage } from '../../protocol/src/i18n'
import { effortLabel } from './modelText'
import type { ModelOption } from './modelSelection'
import type {
  TerminalChatInputParams, TerminalChatInputResult, TerminalChatReadParams, TerminalChatReadResult, TerminalCommandPickerAction,
  TerminalQueueItem, TerminalQueueParams, TerminalQueueSnapshot,
} from '../../protocol/src/terminalChat'
import type { TerminalSubagent, TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import type { ItemView } from './conversationState'
import { matchesPromptBody, readTerminalPanel, replyFrame, terminalPanelOptions, stablePreview, type TerminalPanel } from './terminalLive'
import { groupTurns } from './turnGroups'
import { terminalHistory, type TerminalHistory } from './terminalHistory'
import { terminalTranscriptItems, terminalTranscriptPlan } from './terminalTranscript'
import type { PlanView } from './plan'
import type { TerminalScreenLines } from './terminalChatScreen'
import { TerminalDeliveryCheck, type TerminalDelivery } from './terminalDelivery'
import { isEffortRedrawing, terminalCommandPicker, terminalCommandResult, terminalEffortLevels, terminalScreenEffort, type TerminalCommandPicker } from './terminalCommandPicker'
import { terminalPermissionFooter, terminalPermissionLabel, terminalPermissionMode, terminalPermissionModes, type TerminalPermissionMode } from './terminalPermissions'

export type { TerminalCommandPicker } from './terminalCommandPicker'

export type TerminalChatRpc = {
  queue?(params: TerminalQueueParams): Promise<TerminalQueueSnapshot>
  queueDelivered?(images: string[]): void
  subscribe?(listener: (name: string, payload: unknown) => void): () => void
  read(params: TerminalChatReadParams): Promise<TerminalChatReadResult>
  input(params: TerminalChatInputParams): Promise<TerminalChatInputResult>
}
export type TerminalChatState = {
  tokenUsage?: TerminalChatReadResult['tokenUsage']
  /** 最近一次 TodoWrite 的任务清单。 */
  plan?: PlanView
  /** 空闲时 CLI 输入框里的灰显建议。 */
  promptSuggestion?: string
  skills?: readonly TerminalChatSkill[]
  skillsLoading?: boolean
  subagents?: TerminalSubagent[]
  preview?: string
  panel?: TerminalPanel
  delivery?: TerminalDelivery
  model?: string
  modelIds?: boolean
  effortPicker?: boolean
  fastModeCommand?: boolean
  fastMode?: boolean
  commandPicker?: boolean
  rewindPicker?: boolean
  history?: TerminalHistory
  commandNotice?: string
  picker?: TerminalCommandPicker
  effort?: string
  permissionMode?: TerminalPermissionMode
  permissionTarget?: TerminalPermissionMode
  canCyclePermission?: boolean
  canQueue?: boolean
  canSteer?: boolean
  canInsert?: boolean
  queued?: readonly string[]
  queueItems?: TerminalQueueItem[]
  queueVersion?: string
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
  working: boolean
  blocked: boolean
  writable: boolean
  error: string | null
  notice: string | null
}

export function terminalCommandOptions(state: Pick<TerminalChatState, 'modelIds' | 'effortPicker' | 'commandPicker'> | null) {
  const descriptions = {
    model: t('切换模型'), permissions: t('管理权限规则'), effort: state?.commandPicker ? t('调整思考强度') : t('在终端中调整思考强度'), compact: t('压缩对话'), context: t('上下文'),
    cost: t('费用'), usage: t('用量'), status: t('状态'), plan: t('计划模式'), help: t('帮助'),
  }
  return CLAUDE_TERMINAL_COMMANDS
    .filter((name) => isTerminalChatCommand('/' + name, !!state?.modelIds, !!state?.effortPicker))
    .map((name) => ({ name, description: descriptions[name] }))
}

/** 聊天只提示命令已提交，用户自行决定何时切换视图。 */
export function terminalCommandNotice(text: string): string {
  const command = text.trim()
  // 不带参数的 /model 需要在 CLI 里选择。提交指定模型不代表 CLI 已经切换成功。
  return command.startsWith('/model ')
    ? t('已发送 {command}，会话确认后将更新模型名称。', { command })
    // /compact 可附带用户正文，提示里只展示命令名。
    : t('已发送 {command}，可切换到「终端」查看或继续操作。', { command: command.split(' ', 1)[0]! })
}

/** 终端只标记当前会话上报过的模型，不能拿结构化对话的偏好或默认模型补选。 */
export function terminalModelChoices(models: ModelOption[], model: string | undefined,
  modelIds: boolean, hidden: readonly string[] | undefined,
  capabilities?: Pick<TerminalChatState, 'effortPicker' | 'commandPicker' | 'fastModeCommand' | 'fastMode' | 'effort'>) {
  // /model 成功时可能只回报 “Opus 5.5”。仅接受唯一的完整名称，不按系列、前缀或列表顺序猜测。
  const name = model?.replace(/^Claude /u, '')
  const named = models.filter((item) => item.model !== 'default' && item.displayName.replace(/^Claude /u, '') === name)
  const selected = models.find((item) => item.model === model) ??
    models.find((item) => item.model !== 'default' && model && item.resolvedModel === model) ??
    (named.length === 1 ? named[0] : undefined)
  const show = model && !selected?.hidden && !hidden?.includes(model) && !(selected && hidden?.includes(selected.model))
  // 与主聊天一致：会话尚未回报强度时显示所选模型的默认档；模型不支持强度时不显示。
  const effort = selected && !selected.efforts.length ? undefined
    : capabilities?.effort ?? (show ? selected?.defaultEffort ?? undefined : undefined)
  return {
    effort,
    options: models.filter((item) => !item.hidden && isTerminalChatCommand('/model ' + item.model, modelIds)),
    selected: show ? selected?.model : undefined,
    efforts: show && capabilities?.commandPicker && capabilities.effortPicker
      ? selected?.efforts.filter(({ value }) => terminalEffortLevels.includes(value)) ?? [] : [],
    speedId: capabilities?.fastMode === undefined ? undefined : capabilities.fastMode ? 'fast' : null,
    speeds: show && capabilities?.fastModeCommand && selected?.supportsFastMode ? [
      { id: null, label: t('标准'), description: terminalSpeedConfirmation(false), boltCount: 0 },
      { id: 'fast', label: t('快速'), description: terminalSpeedConfirmation(true), boltCount: 1 },
    ] : [],
    label: show ? translateMessage(selected?.displayName ?? model) : t('模型'),
    tooltip: show ? model : undefined,
  }
}

export type TerminalModelSetting = { effort: string } | { fastMode: boolean }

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
}

function samePicker(a: TerminalCommandPicker, b?: TerminalCommandPicker): boolean {
  return a.kind === 'effort' ? b?.kind === 'effort' && a.selected === b.selected
    : b?.kind === 'confirm' && a.setting === b.setting && a.target === b.target
}

type PendingSubmission = { check: TerminalDeliveryCheck; revision?: string; confirm?: () => void }

function deliveryError(result: TerminalDelivery) {
  if (result === 'mismatch') return t('会话记录中的正文或图片数量与发送内容不符，已保留草稿。请检查终端，避免重复发送。')
  if (result === 'unknown' || result === 'submitted') return t('已提交，暂未核对到完整内容。草稿已保留，请检查终端，避免重复发送。')
  return t('未确认发送，草稿已保留。请先检查终端，避免重复发送。')
}

// 终端没有结构化 turn 元数据，中断已映射为消息。等待审批时仍要展示当前步骤。
export function terminalChatTimeline(items: readonly ItemView[], active: boolean) {
  return groupTurns(items, undefined, active, { includeSubagents: true })
    .filter((entry) => entry.kind === 'item' || entry.kind === 'tools' || entry.kind === 'work')
}

/** 首屏至少带出的用户轮数与最多补读的页数：与主聊首屏相近，又不让大会话一次读太多。 */
const BACKFILL_TURNS = 3
const BACKFILL_PAGES = 3

export type TerminalChatController = {
  start(): void
  setVisible?(visible: boolean): void
  dispose(): void
  /** 返回 false 后仍可能收到同一提交的回执。调用方仅可清除未再编辑的原草稿。 */
  send(text: string, images?: string[], onLateConfirmation?: () => void): Promise<boolean>
  steer?(text: string, onLateConfirmation?: () => void): Promise<boolean>
  insert?(text: string, onLateConfirmation?: () => void): Promise<boolean>
  /** 引导或插入一条排队消息（与主聊排队行的「引导」「插入」一致）；送达后移出队列，未送达时继续排队。 */
  sendQueued?(index: number, mode: 'steer' | 'insert'): Promise<boolean>
  setModelOption(model: string, setting: TerminalModelSetting): Promise<boolean>
  pickCommand(choice: string): Promise<boolean>
  /** 用户点选审批或提问面板的编号选项；面板已变化或目标不支持时返回 false。 */
  choosePanel?(index: number, panelText: string): Promise<boolean>
  setPermissionMode(mode: TerminalPermissionMode): Promise<boolean>
  stop(): Promise<void>
  earlier(): Promise<void>
  loadSkills?(): Promise<void>
  enqueue?(text: string, images?: string[]): boolean | Promise<boolean>
  replaceQueue?(items: TerminalQueueItem[], version: string): boolean | Promise<boolean>
  finishQueueEdit?(items: TerminalQueueItem[] | undefined, version: string): boolean | Promise<boolean>
  beginQueueEdit?(version: string): Promise<string | undefined>
  sendQueue?(): Promise<boolean>
  removeQueued?(index: number): void
}

// 只查最后两条分隔线之间的输入区。上方的历史消息可能包含提示符和审批文案。
export function claudePrompt(lines: string[] | null, command?: string): string | null {
  if (!lines) return null
  let bottom = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^\s*─{8}/u.test(lines[i]!)) continue
    if (bottom < 0) {
      bottom = i
      continue
    }
    const input = lines.slice(i + 1, bottom).join('\n').trim()
    if (!/^❯(?:\s|$)/u.test(input)) return null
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
  return null
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function echoed(before: string, next: string, text: string, image: boolean) {
  if (!next.startsWith(before) || next === before) return false
  const added = next.slice(before.length)
  if (image) return /^\[Image #\d+\]$/u.test(added.trim())
  if (/^\[Pasted text #\d+(?: \+\d+ lines?)?\]$/iu.test(added.trim())) return true
  return matchesPromptBody(added, text) || (!!before && added.startsWith(' ') && matchesPromptBody(added.slice(1), text))
}

export function createTerminalChat(
  rpc: TerminalChatRpc, screen: () => string[] | null, onState: (state: TerminalChatState) => void,
  binding: { termId: string; sessionId: string },
): TerminalChatController {
  let disposed = false
  let started = false
  let visible = true
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
  let subagentCursor: string | undefined
  let liveCommand: { name: string; expires: number; revision: string; prior?: string } | undefined
  let priorReply: string | undefined
  let stoppedAt: string | undefined
  let sampleTimer: ReturnType<typeof setTimeout> | undefined
  let previousFrame: string | undefined
  let pollGeneration: number | undefined
  let dirty = false
  let before: string | undefined
  let after: string | undefined
  let entries: TerminalTranscriptEntry[] = []
  let history: TerminalHistory | undefined
  let latest: TerminalChatReadResult | undefined
  let actionError: string | null = null
  let unconfirmed: PendingSubmission | undefined
  let deliveryTimer: ReturnType<typeof setTimeout> | undefined
  function delivered(result: 'accepted' | 'verified' | 'queued') {
    unconfirmed = undefined
    actionError = null
    update({ delivery: result, error: null })
    clearTimeout(deliveryTimer)
    if (!disposed) deliveryTimer = setTimeout(() => update({ delivery: undefined }), 4000)
  }
  let pickerSession: PickerSession | undefined
  let modelNotice: { text: string; expires: number } | undefined
  const queue = new ChatQueue(rpc, binding, update, () => !disposed && visible)
  function pauseQueue() { queue.pause() }
  let choosing = false
  // 读屏、回读或可见性的短暂变化不代表原轮已变，只挂起；轮次变化、审批与接管仍由目标作废排队标识。
  function suspendQueue() { queue.suspend() }
  let reading: Promise<void> | undefined
  /** 首页或重置后的整页可能只含一两轮（大段工具输出或截图占满单页上限），随后自动补读更早几页。 */
  let backfill = false
  let state: TerminalChatState = {
    items: [], loading: true, hasEarlier: false, sending: false, working: false,
    blocked: false, writable: false, error: null, notice: null,
  }
  // 会话记录里的消息与本端正在发送的占位分开保存，占位只在记录写入本条消息前显示。
  let transcript: ItemView[] = []
  let outgoing: { item: ItemView; expires: number } | undefined
  let outgoingTimer: ReturnType<typeof setTimeout> | undefined
  let published: { transcript: ItemView[]; outgoing?: ItemView; items: ItemView[] } = { transcript, items: state.items }
  function visibleItems(): ItemView[] {
    if (outgoing && outgoing.expires <= Date.now()) outgoing = undefined
    const item = outgoing?.item
    if (published.transcript !== transcript || published.outgoing !== item) {
      published = { transcript, outgoing: item, items: item ? [...transcript, item] : transcript }
    }
    return published.items
  }
  function clearOutgoing() {
    clearTimeout(outgoingTimer)
    outgoing = undefined
    update({ items: visibleItems() })
  }
  // 屏幕上读到的强度在后续回读时可能被命令回显挤出输入框附近，同一会话内保留最近一次读数。
  let screenEffort: string | undefined
  function update(patch: Partial<TerminalChatState>) {
    if (disposed) return
    if ((Object.keys(patch) as (keyof TerminalChatState)[]).every((key) => state[key] === patch[key])) return
    state = { ...state, ...patch }
    onState(state)
  }

  // 终端重绘只在本地采样，不能为每一帧向 SSH 目标发 RPC。
  function sample(lines: string[] | null) {
    if (disposed || !visible) return
    const status = latest?.status
    if (liveCommand && (liveCommand.expires < Date.now() || status?.state === 'blocked')) liveCommand = undefined
    const last = entries.findLast((entry) => entry.kind !== 'thinking')
    if (last?.id !== stoppedAt) stoppedAt = undefined
    const candidate = lines && status?.state === 'working' && status.source === 'hook' && !latest?.unavailable &&
      !stoppedAt && !state.sending ? replyFrame(lines, last) : undefined
    // 连续发送相同提问时，旧的完整回复可能仍在屏幕上。
    const frame = candidate !== priorReply ? candidate : undefined
    const preview = stablePreview(previousFrame, frame)
    previousFrame = frame
    // SSH 上屏幕可比提交后的首次回读先到。仅等新版本确认，不能按上一版取消命令。
    const command = liveCommand?.revision === latest?.revision ? liveCommand?.name : undefined
    const current = lines ? readTerminalPanel(lines, status, command) : undefined
    const panel = current?.text !== liveCommand?.prior ? current : undefined
    // CLI 的模式选择早于 PermissionRequest。看到完整面板就暂停排队，下一次回读再恢复可写性。
    const deciding = panel?.kind === 'mode' || panel?.kind === 'permission' || panel?.kind === 'question'
    if (deciding) suspendQueue()
    update({ preview: deciding ? undefined : preview,
      panel: panel && panel.kind === state.panel?.kind && panel.text === state.panel.text ? state.panel : panel,
      ...(deciding ? { working: false, blocked: true, writable: false, canQueue: false, canSteer: false, canInsert: false } : {}) })
    if (frame && frame !== preview) scheduleSample()
  }

  function scheduleSample() {
    if (sampleTimer || disposed || !visible) return
    sampleTimer = setTimeout(() => {
      sampleTimer = undefined
      sample(screen())
    }, 100)
  }

  function clearLive() {
    clearTimeout(sampleTimer)
    sampleTimer = previousFrame = liveCommand = priorReply = undefined
    update({ preview: undefined, panel: undefined })
  }

  function onEvent(name: string, payload: unknown) {
    if (disposed || !visible || !payload || typeof payload !== 'object') return
    const event = payload as { termId?: string; sessionId?: string }
    if (event.termId !== binding.termId) return
    if (name === 'term.data') {
      if (state.working || state.blocked || liveCommand) scheduleSample()
      return
    }
    if (name === 'term.chatChanged') {
      if (event.sessionId !== binding.sessionId) return
    } else if (name !== 'term.activity' && name !== 'term.exit') return
    if (name === 'term.exit') clearLive()
    // 合并同一批 Hook 和文件通知。读取过程中到来的变化保留一次补读。
    if (dirty) return
    dirty = true
    if (pollGeneration === generation) return
    clearTimeout(timer)
    timer = setTimeout(poll, 50)
  }

  async function read(earlier = false, includeSkills = false) {
    if (disposed) return
    try {
      const queueVersion = queue.version
      const page = await rpc.read({ ...binding, includeImages: true, ...(rpc.queue ? { queueVersion } : {}),
        ...(includeSkills ? { includeSkills: true } : {}), ...(earlier ? { before } : { after, subagentCursor }) })
      if (disposed) return
      queue.observe(page.queue, queueVersion)
      const revisionChanged = latest?.revision !== page.revision
      // 会话文件可能晚于本次 CLI 回显。旧回执不能盖掉刚确认的档位，后续以新回执为准。
      const samePickerInput = pickerSession?.command === '/effort' && pickerSession.revision === page.revision
      let effort = (revisionChanged && !samePickerInput) || page.model !== latest?.model || page.effort !== latest?.effort
        ? page.effort : state.effort ?? page.effort
      latest = page
      if (liveCommand && liveCommand.revision !== page.revision) liveCommand = undefined
      // 超时后继续用原发送 ID 对账。接管或切换版本本身不能算作发送成功。
      if (unconfirmed) {
        const { check, confirm } = unconfirmed
        check.observe(page, after, entries, earlier, unconfirmed.revision)
        const result = check.result(page.submitted)
        if (result === 'accepted' || result === 'verified' || result === 'queued') {
          delivered(result)
          if (!state.sending) confirm?.()
        } else if (result === 'submitted' && state.sending) {
          update({ delivery: result })
        } else if (result === 'mismatch' || result === 'unknown') {
          // 边界失效或正文不符后，即使下一条正文完全相同也不能再补认本次发送。
          unconfirmed = undefined
          actionError = deliveryError(result)
          update({ delivery: result })
        }
      }
      let tokenUsage = state.tokenUsage
      if (page.reset || (!earlier && (!after || page.tokenUsage !== undefined))) tokenUsage = page.tokenUsage
      let subagents = state.subagents
      if (page.reset) screenEffort = undefined
      if (!page.unavailable) {
        if (!earlier || page.reset) {
          if (page.reset || page.subagents || page.subagentCursor !== subagentCursor) subagents = page.subagents
          subagentCursor = page.subagentCursor
        }
        const replace = page.reset || (!earlier && !after)
        if (replace) backfill = true
        if (replace || page.entries.length) {
          entries = replace ? page.entries : earlier ? [...page.entries, ...entries] : [...entries, ...page.entries]
          history = terminalHistory(entries)
        }
        if (replace || page.entries.length || subagents !== state.subagents) transcript = terminalTranscriptItems(entries, subagents)
        if (replace || page.entries.length) {
          const plan = terminalTranscriptPlan(entries)
          if (JSON.stringify(plan) !== JSON.stringify(state.plan)) update({ plan })
        }
        if (replace || earlier) before = page.before
        if (replace || !earlier) after = page.after
        // 记录里出现新的用户消息后改由记录显示，撤下本端的发送占位。
        if (outgoing && !earlier && !replace && page.entries.some((entry) => entry.kind === 'user')) {
          clearTimeout(outgoingTimer)
          outgoing = undefined
        }
      }
      const items = visibleItems()
      const working = page.status?.state === 'working'
      const blocked = page.status?.state === 'blocked'
      const lines = screen()
      let picker: TerminalCommandPicker | undefined
      const idle = page.status?.source === 'hook' && (page.status.state === 'idle' || page.status.state === 'done')
      const commandPicker = !!page.commandPicker && idle
      // 聊天记录中的切换提示可随历史回看。只有回执尚未写入时才需要短暂显示终端回显。
      const switched = !earlier && page.entries.some((entry) => entry.kind === 'modelSwitch' || entry.kind === 'effortSwitch')
      if (switched || revisionChanged || page.model !== state.model || (modelNotice && modelNotice.expires <= Date.now())) modelNotice = undefined
      if (pickerSession) {
        const active = pickerSession
        if (!commandPicker || !page.writable || active.revision !== page.revision || Date.now() >= active.expires) {
          pickerSession = undefined
        } else if (lines) {
          picker = terminalCommandPicker(lines, active.command, active.effortTarget)
          if (picker && state.picker && samePicker(state.picker, picker)) picker = state.picker
          if (!picker && claudePrompt(lines) === '') {
            const result = terminalCommandResult(lines, active.command)
            if (active.command === '/effort') {
              const confirmed = result ?? terminalScreenEffort(lines, 'confirmation')
              if (active.effortTarget && confirmed === active.effortTarget) {
                effort = confirmed
                if (!switched) modelNotice = {
                  text: t('思考强度已切换为{effort}', { effort: effortLabel(confirmed) }), expires: Date.now() + 4500,
                }
              }
            } else if (!switched) {
              const text = result ? t('当前终端模型为 {model}。', { model: result }) : terminalCommandNotice(active.command)
              modelNotice = { text, expires: Date.now() + 4500 }
            }
            pickerSession = undefined
          }
        }
      }
      // 旧 daemon 的 writable 不含待确认状态。版本未改变时禁止重复提交或切权限。
      const prompt = claudePrompt(lines)
      if (lines && prompt !== null && idle && !page.effort && !effort) {
        effort = terminalScreenEffort(lines) ?? screenEffort
        screenEffort = effort
      }
      // 引导不一定触发提交 Hook。等待入队记录期间不能再次引导，但仍允许用户主动停止。
      const awaitingHook = unconfirmed?.revision === page.revision && unconfirmed.check.sendId !== page.submitted &&
        !(working && unconfirmed.check.sendId === page.steerId)
      const ready = page.writable && !awaitingHook && !!lines && (working || prompt === '')
      const notice = prompt || picker || modelNotice ? null : !blocked && !state.sending && !ready && !actionError
        ? t('请到终端检查提示或未发送的输入。')
        : page.unavailable ? t('尚未读到会话记录，可在终端查看实时输出。') : null
      // 运行中底栏与 esc to interrupt 同行的标记仍用于展示当前档位；弹出选择器等读不到标记时沿用上次档位，
      // 避免置灰的按钮退回默认图标。切换只认空闲时屏幕上实时读到的标记。
      const footer = terminalPermissionFooter(lines)
      const permissionMode = footer.mode ?? state.permissionMode
      const canCyclePermission = !!footer.mode && !footer.busy && !!page.permissionCycle && ready && idle
      const canQueue = !!page.queueTurn && working && ready && page.status?.source === 'hook'
      // 运行中可能正在编辑原始终端草稿。没有可核对的空提示符和完整游标时，只提供普通排队。
      const canLive = canQueue && prompt === '' && !!page.deliveryCheck && !!after && !page.incompleteTail &&
        !page.unavailable && !page.reset && !unconfirmed
      queue.adopt(page.queueTurn, canQueue)
      // 换轮、中断、推断状态或终端里留有草稿都需要用户核对。审批与提问期间目标暂时收回排队标识，
      // 处理完同一轮继续时原样恢复；读屏暂缺、等待回执或回合收尾时同样只挂起，之后自动恢复，与主聊一致不显示暂停。
      const hooked = page.status?.source === 'hook'
      const broken = !hooked || (!working && !blocked && (page.status!.state !== 'done' || (!!lines && prompt !== '')))
      const pending = hooked && (working || blocked) && !page.queueTurn
      if (queue.turn && (broken || (!!page.queueTurn && queue.turn !== page.queueTurn))) pauseQueue()
      else if (queue.turn && (!ready || pending)) suspendQueue()
      else queue.reconcile(page.queueTurn, ready, broken, pending)
      // 与主聊的建议回复一致：仅在空闲、可写且 CLI 输入框为空时展示灰显建议。
      const promptSuggestion = ready && idle && prompt === '' ? (lines as TerminalScreenLines | null)?.suggestion : undefined
      update({ picker: state.sending && picker?.kind === 'effort' ? undefined : picker, commandPicker, promptSuggestion,
        history: page.unavailable || page.incompleteTail ? undefined : history, rewindPicker: !!page.rewindPicker && idle,
        commandNotice: modelNotice?.text, effort, canQueue, items, tokenUsage, subagents, model: page.model,
        canSteer: canLive && !!page.steer, canInsert: canLive && !!page.insert,
        fastModeCommand: !!page.fastModeCommand && idle, fastMode: page.fastMode,
        ...(includeSkills ? { skills: page.skills } : {}),
        modelIds: page.modelIds, effortPicker: page.effortPicker, permissionMode, canCyclePermission,
        loading: false, hasEarlier: !!before, historyBefore: before, working, blocked, writable: ready && !blocked, error: actionError, notice })
      if (page.reset) clearLive()
      else sample(lines)
    } catch {
      clearLive()
      subagentCursor = undefined
      latest = undefined
      update({ canSteer: false, canInsert: false })
      if (includeSkills) update({ skills: undefined })
      pickerSession = modelNotice = undefined
      suspendQueue()
      update({ picker: undefined, commandNotice: undefined, effort: undefined, fastMode: undefined, canQueue: false, loading: false, writable: false, canCyclePermission: false, error: t('读取终端聊天失败，正在重试。') })
    }
  }

  // 向前翻页与增量读取串行，防止后到的快照覆盖已接收的消息。
  async function refresh(earlier = false, includeSkills = false) {
    while (reading) await reading
    if (disposed || (earlier && !before)) return
    reading = read(earlier, includeSkills).finally(() => { reading = undefined })
    await reading
  }
  async function poll() {
    const current = generation
    if (disposed || !visible || pollGeneration === current) return
    pollGeneration = current
    dirty = false
    if (!state.sending) await refresh()
    if (backfill) {
      backfill = false
      for (let i = 0; i < BACKFILL_PAGES && before && !disposed && visible && generation === current && !state.sending &&
        entries.filter((entry) => entry.kind === 'user').length < BACKFILL_TURNS; i++) await refresh(true)
    }
    // 只在可见界面、原轮正常结束且提示符为空时提交一次。先摘除自动触发标记，失败不重试。
    if (!disposed && visible && generation === current && queue.turn && !state.sending &&
        latest?.queueTurn === queue.turn && latest.status?.source === 'hook' && latest.status.state === 'done') {
      await queue.send(submit, queue.turn)
    }
    if (pollGeneration === current) pollGeneration = undefined
    if (disposed || !visible || generation !== current) return
    // 未声明事件能力的服务、选择器及输入不稳定时仍保持原频率。
    const push = latest?.chatEvents && unsubscribe && !pickerSession && !modelNotice && !unconfirmed &&
      !state.sending && (state.writable || state.working) && !state.blocked
    const interval = push ? (state.working ? 2500 : 8000) : state.working ? 550 : 1200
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
      visited.add(mode)
      await cycle()
      const deadline = Date.now() + 3000
      let candidate: TerminalPermissionMode | undefined
      for (;;) {
        await delay(80)
        if (cancelled() || Date.now() >= deadline) throw new Error()
        const next = screen()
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
      const deadline = Date.now() + 3000
      // 屏幕可能滞后于写入回执。等到面板确实改变或退回空提示符，不重发超时的按键。
      for (;;) {
        await delay(80)
        if (!valid() || Date.now() >= deadline) throw new Error()
        const lines = screen()
        if (!lines) continue
        const next = terminalCommandPicker(lines, active.command, active.effortTarget)
        // 手机可能先收到新档位，再收到折行费用说明的擦除。方向键后只等完整面板，不补发按键。
        if (!next && (action === 'effortLeft' || action === 'effortRight') && isEffortRedrawing(lines)) continue
        if (!next && claudePrompt(lines) !== '') throw new Error()
        if (!next && active.effortTarget && action !== 'cancelPicker') {
          // 退回输入框本身不代表保存成功。只认本次命令回执，终端太矮时核对输入框旁的真实档位。
          const reported = terminalCommandResult(lines, active.command)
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
        pickerSession = undefined
        return true
      } else if (picker.kind === 'confirm') {
        await write('confirmSwitch')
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

  async function submit(text: string, { images = [], stop = false, permission, onAttempt, onLateConfirmation, turn, setting, live, skill: queuedSkill }: {
    live?: 'steer' | 'insert'
    /** 排队的技能调用：只按技能提交，技能已不可用时不发送。 */
    skill?: boolean
    images?: string[]
    stop?: boolean
    permission?: TerminalPermissionMode
    onAttempt?: () => void
    onLateConfirmation?: () => void
    turn?: string
    setting?: TerminalModelSetting
  }) {
    const running = stop || !!live
    // 排队技能可能在技能列表未加载时自动发送，先读一次当前技能。
    if (queuedSkill && !state.skills?.length && !disposed && visible && !state.sending) await refresh(false, true)
    const canLive = () => live === 'steer' ? state.canSteer : state.canInsert
    if (disposed || !visible || state.sending || !state.writable || state.working !== running) return false
    if (live && (!canLive() || !isTerminalLiveText(text))) return false
    if (!stop && !permission && !text.trim() && !images.length) return false
    const initialMode = state.permissionMode
    if (permission && (!state.canCyclePermission || !terminalPermissionModes.includes(permission))) return false
    const speed = setting && 'fastMode' in setting
    const effort = setting && 'effort' in setting ? setting.effort : undefined
    if (effort !== undefined && (!state.commandPicker || !state.effortPicker || !terminalEffortLevels.includes(effort))) return false
    if (speed && !state.fastModeCommand) return false
    const skill = !stop && !images.length && isTerminalChatSkill(text, state.skills)
    if (queuedSkill && !skill) {
      actionError = t('技能已不可用，请重新选择或前往终端。')
      update({ error: actionError })
      return false
    }
    const command = skill || !stop && !images.length && isTerminalChatCommand(text.trim(), !!state.modelIds, !!state.effortPicker, speed, !!state.rewindPicker)
    if (command) text = text.trim()
    if (!stop && !command && /^[!/]/u.test(text.trimStart())) {
      actionError = t('请在终端中输入命令。')
      update({ error: actionError })
      return false
    }
    // 引导留在原轮，排队照常；插入开启新一轮，其余排队接到新一轮。其他手动操作暂停自动发送。
    const handedOff = !turn && live === 'insert' && queue.handoff()
    if (!turn && live !== 'steer' && !handedOff) pauseQueue()
    clearLive()
    pickerSession = modelNotice = undefined
    const previous = latest
    // 切回终端即放弃未写出的按键，即便在一次 RPC 期间切走又切回也不能继续。
    const current = generation
    const cancelled = () => disposed || !visible || generation !== current
    unconfirmed = undefined
    actionError = null
    let attempted: PendingSubmission | undefined
    clearTimeout(deliveryTimer)
    // 技能调用在记录里同样是一条用户消息，与普通消息一样发出即显示占位。
    const message = !stop && !permission && (!command || skill) && !live
    let skillSent = false
    clearTimeout(outgoingTimer)
    // 与主聊天一致：普通消息先在记录末尾显示，下方的加载标记代表发送中。
    outgoing = message ? {
      item: { kind: 'user', id: 'terminal-outgoing-' + Date.now(), text, ...(images.length ? { images } : {}), sentAt: Date.now(), pending: true },
      expires: Number.POSITIVE_INFINITY,
    } : undefined
    const sent = outgoing
    update({ sending: true, delivery: message ? 'sending' : undefined, permissionTarget: permission, error: null, items: visibleItems() })
    try {
      await refresh(false, skill)
      if (cancelled() || !latest || !previous || !state.writable || latest.revision !== previous.revision || state.working !== running) throw new Error()
      if (live && (!canLive() || previous.queueTurn !== latest.queueTurn || !latest.after)) throw new Error()
      // 增量页可能停在条数或字节上限。先追读到文件末尾，以完整游标界定本次新增的用户记录。
      for (let i = 0; i < 8 && !command && !stop && !permission && latest?.deliveryCheck && latest.incompleteTail; i++) {
        if (!latest.entries.length) await delay(50)
        await refresh()
        if (cancelled() || !latest || !state.writable || latest.revision !== previous.revision || state.working !== running) throw new Error()
      }
      if (!latest) throw new Error()
      let start = latest
      if (turn && (turn !== start.queueTurn || start.status?.source !== 'hook' || start.status.state !== 'done')) return false
      if (setting && (start.model !== previous.model || (speed ? !state.fastModeCommand : !state.commandPicker))) throw new Error()
      if (skill && (!isTerminalChatSkill(text, start.skills) || start.status?.source !== 'hook' ||
        (start.status.state !== 'idle' && start.status.state !== 'done'))) {
        actionError = t('技能已不可用，请重新选择或前往终端。')
        return false
      }
      if (command && !skill && !isTerminalChatCommand(text, !!start.modelIds, !!start.effortPicker, speed, !!start.rewindPicker && !!state.rewindPicker)) throw new Error()
      const sendId = crypto.getRandomValues(new Uint32Array(4)).join('-')
      let bodyDigest: string | undefined
      let revision = start.revision
      const write = async (action: TerminalChatInputParams['action'], body?: string) => {
        if (cancelled() || !screen() || state.blocked) throw new Error()
        const result = await rpc.input({ ...binding, revision, sendId, action, text: body })
        if (action === 'paste' || action === 'steer') bodyDigest = result.bodyDigest
        revision = result.revision
      }
      if (permission) {
        if (!initialMode || !state.canCyclePermission || initialMode !== state.permissionMode) throw new Error()
        const reached = await switchPermission(permission, initialMode, () => write('cyclePermission'), cancelled)
        // 最后一次按键后没有下一次写入校验版本，须排除另一端接管或 Hook 已变更的情况。
        await refresh()
        if (cancelled() || !latest || latest.revision !== revision || !state.canCyclePermission) throw new Error()
        if (!reached) {
          actionError = t('当前会话未提供「{mode}」，已停止切换。', { mode: terminalPermissionLabel(permission) })
          return false
        }
        if (state.permissionMode !== permission) throw new Error()
        return true
      }
      if (stop) {
        stoppedAt = entries.findLast((entry) => entry.kind !== 'thinking')?.id
        await write('stop')
        return true
      }
      if (live === 'insert') {
        // Esc 后工具可能先报失败，或 CLI 把上次问题放回输入框。只在新增中断记录和空闲状态都到达后发新消息。
        stoppedAt = entries.findLast((entry) => entry.kind !== 'thinking')?.id
        await write('insert')
        let interrupted = false
        for (let i = 0; i < 20 && !cancelled(); i++) {
          await delay(200)
          await refresh()
          if (cancelled() || !latest || latest.insertId !== sendId || latest.revision !== revision ||
            latest.status?.source !== 'hook' || state.blocked || latest.reset || latest.unavailable ||
            latest.entries.some((entry) => entry.kind === 'user')) throw new Error()
          if (latest.after && latest.after !== start.after) {
            interrupted ||= latest.entries.some((entry) => entry.kind === 'interruption' ||
              (entry.kind === 'toolResult' && entry.interrupted === true))
          }
          if (latest.status.state !== 'idle' || !latest.writable) continue
          const prompt = claudePrompt(screen())
          // CLI 在首个工具调用前被中断时，可能回填原问题且不写中断记录。不能等用户清空后再突然发送。
          if (prompt) {
            actionError = t('终端输入框已有内容，未插入。聊天草稿已保留，请先处理终端输入。')
            if (handedOff) pauseQueue()
            return false
          }
          if (interrupted && latest.after && !latest.incompleteTail && prompt === '') {
            start = latest
            break
          }
        }
        if (start.insertId !== sendId || cancelled()) throw new Error()
      }
      const initial = screen() ?? []
      const panelCommand = command && /^\/(?:usage|compact|context)(?: |$)/u.test(text) ? text.split(' ', 1)[0] : undefined
      const prior = panelCommand ? readTerminalPanel(initial, start.status, panelCommand)?.text : undefined
      if (!command) priorReply = replyFrame(initial, { kind: 'user', id: sendId, text, imageCount: images.length })
      let expected = ''
      const paste = async (body: string, image: boolean) => {
        if (claudePrompt(screen()) !== expected) throw new Error()
        await write(live === 'steer' ? 'steer' : skill ? 'skill' : command ? 'command' : image ? 'image' : 'paste', body)
        // PTY 写入成功只代表排队。确认 xterm 已画出本次粘贴，再单独发回车。
        const deadline = Date.now() + 5000 + Math.min(20000, body.length / 32)
        do {
          await delay(80)
          if (cancelled()) throw new Error()
          const next = claudePrompt(screen(), command ? text : undefined)
          if (next !== null && (command ? matchesPromptBody(next, body) : echoed(expected, next, body, image))) {
            expected = next
            return
          }
        } while (Date.now() < deadline)
        throw new Error()
      }
      for (const image of images) await paste(image, true)
      if (text.trim()) await paste(text, false)
      await delay(100)
      if (cancelled() || claudePrompt(screen(), command ? text : undefined) !== expected) throw new Error()
      if (!command) {
        const check = new TerminalDeliveryCheck(sendId, start, text, images.length, bodyDigest, live === 'steer')
        attempted = unconfirmed = { check, confirm: onLateConfirmation }
      }
      // 写回车的请求即使失败也可能已到达终端，调用方须按可能已送达处理。
      onAttempt?.()
      await write('submit')
      if (panelCommand && !cancelled()) {
        liveCommand = { name: panelCommand, expires: Date.now() + 120_000, prior, revision }
        scheduleSample()
      }
      // 写入成功不代表选择或审批已经完成。
      if (command) {
        if (!cancelled() && state.commandPicker && (text === '/effort' || text.startsWith('/model '))) {
          pickerSession = { command: text, revision, sendId, expires: Date.now() + 120000 }
          // 刚写回车时屏幕可能仍是命令补全。稍等 CLI 重绘，再读最后一个面板。
          await delay(200)
          update({ writable: false, canCyclePermission: false })
          if (effort) {
            // 菜单中点选的档位仅对刚发出的 /effort 有效。等待重绘期间不重发命令，也不自动确认重读历史。
            const deadline = Date.now() + 3000
            while (!cancelled() && pickerSession?.sendId === sendId && Date.now() < deadline) {
              const panel = terminalCommandPicker(screen(), text)
              if (panel?.kind === 'effort') return await pickCommand(effort, panel)
              await delay(80)
            }
            if (cancelled()) return false
            pickerSession = undefined
            throw new Error()
          }
        }
        skillSent = skill
        return true
      }
      if (attempted) attempted.revision = revision
      // 只接受官方提交或本次引导的入队记录。回执丢失时保留草稿，禁止自动重发。
      for (let i = 0; i < 12 && !disposed; i++) {
        await delay(250)
        await refresh()
        if (!latest) break
        const result = attempted?.check.result(latest.submitted)
        if (result === 'accepted' || result === 'verified' || result === 'queued') return true
        if (result === 'unknown' || result === 'mismatch') break
      }
      throw new Error()
    } catch {
      const result = attempted?.check.result(latest?.submitted) ?? 'sending'
      unconfirmed = result === 'sending' || result === 'submitted' ? attempted : undefined
      if (attempted) update({ writable: false, canCyclePermission: false, delivery: result === 'mismatch' ? 'mismatch' : 'unknown' })
      // 插入未能发出时原轮已被打断或状态不明，剩余排队交给用户确认。
      if (handedOff && !attempted) pauseQueue()
      actionError = stop ? t('无法确认停止，请切到终端检查。')
        : live === 'insert' && !attempted ? t('未能安全插入，已保留草稿。请检查终端。')
        : permission ? t('未能确认权限模式切换，请在终端查看当前模式。')
        : command ? t('无法确认命令是否已执行，请先检查终端，避免重复操作。')
        : deliveryError(result)
      return false
    } finally {
      if (sent && outgoing === sent) {
        const result = attempted?.check.result(latest?.submitted)
        if (skillSent || result === 'accepted' || result === 'verified' || result === 'queued') {
          // 已提交但记录尚未写入：继续显示占位，最多等一分钟，避免消息短暂消失。
          sent.expires = Date.now() + 60_000
          outgoingTimer = setTimeout(() => { if (outgoing === sent) clearOutgoing() }, 60_000)
        } else {
          // 未确认送达时草稿仍保留在输入框，撤下占位避免重复显示。
          outgoing = undefined
        }
      }
      update({ sending: false, delivery: state.delivery === 'sending' ? undefined : state.delivery,
        permissionTarget: undefined, error: actionError ?? state.error, items: visibleItems() })
      if (!disposed && visible && (!permission || actionError)) void refresh()
    }
  }

  return {
    start() {
      if (started || disposed) return
      started = true
      unsubscribe = rpc.subscribe?.(onEvent)
      onState(state)
      if (visible) void poll()
    },
    setVisible(next) {
      if (disposed || visible === next) return
      visible = next
      if (!visible) {
        clearLive()
        dirty = false
        subagentCursor = undefined
        suspendQueue()
        pickerSession = modelNotice = undefined
        update({ picker: undefined, commandNotice: undefined, effort: undefined, fastMode: undefined })
      }
      generation++
      clearTimeout(timer)
      if (visible && started) void poll()
    },
    dispose() {
      disposed = true
      unsubscribe?.()
      clearLive()
      clearTimeout(timer)
      clearTimeout(deliveryTimer)
      clearTimeout(outgoingTimer)
    },
    send: (text, images = [], onLateConfirmation) => submit(text, { images, onLateConfirmation }),
    steer: (text, onLateConfirmation) => submit(text, { live: 'steer', onLateConfirmation }),
    insert: (text, onLateConfirmation) => submit(text, { live: 'insert', onLateConfirmation }),
    async sendQueued(index, mode) {
      const item = state.queueItems?.[index]
      if (!item || item.images.length || state.queueBusy || !isTerminalLiveText(item.text)) return false
      // 先发出再移出队列：未送达时消息继续排队，与主聊一致；迟到的回执同样移除这条。
      const drop = () => { void queue.removeItem(item) }
      const sent = await submit(item.text, { live: mode, onLateConfirmation: drop })
      if (sent) drop()
      return sent
    },
    async setModelOption(model, setting) {
      if (!model || model !== state.model) return false
      const command = 'effort' in setting ? '/effort' : setting.fastMode ? '/fast on' : '/fast off'
      return submit(command, { setting })
    },
    pickCommand: (choice) => pickCommand(choice),
    async choosePanel(index, panelText) {
      // 只响应用户本次点选：核对目标能力、阻塞状态、面板原文和输入版本，一次只写一个编号键。
      const page = latest
      if (disposed || !visible || choosing || state.sending || !page?.panelChoices || !state.blocked) return false
      const status = page.status
      if (status?.source !== 'hook' || status.state !== 'blocked') return false
      const lines = screen()
      const current = lines ? readTerminalPanel(lines, status) : undefined
      if (current?.text !== panelText || state.panel?.text !== panelText ||
        !terminalPanelOptions(current).some((option) => option.index === index)) return false
      choosing = true
      update({ sending: true, error: null })
      try {
        await rpc.input({ ...binding, revision: page.revision, sendId: crypto.getRandomValues(new Uint32Array(4)).join('-'),
          action: 'choose', text: String(index) })
        return true
      } catch {
        actionError = t('未能提交选择，请切到终端检查。')
        update({ error: actionError })
        return false
      } finally {
        choosing = false
        update({ sending: false })
        if (!disposed && visible) void refresh()
      }
    },
    setPermissionMode: (mode) => submit('', { permission: mode }),
    async stop() { await submit('', { stop: true }) },
    earlier: () => refresh(true),
    async loadSkills() {
      if (disposed || !visible || state.sending || state.skillsLoading) return
      update({ skillsLoading: true })
      try { await refresh(false, true) } finally { update({ skillsLoading: false }) }
    },
    enqueue(text, images = []) {
      if (!state.canQueue || state.sending || state.queuePaused || !latest?.queueTurn) return false
      return queue.add(text, images, latest.queueTurn)
    },
    replaceQueue(items, version) {
      return !state.sending && queue.replace(items, version)
    },
    async beginQueueEdit(version) {
      if (state.queueItems && !state.sending) return queue.beginEdit(version)
    },
    finishQueueEdit(items, version) {
      return !state.sending && queue.finishEdit(items, version, state.canQueue ? latest?.queueTurn : undefined)
    },
    async sendQueue() {
      if (!state.queuePaused || state.queueUnverified || state.sending || state.blocked || !state.writable) return false
      if (state.working) {
        if (!state.canQueue || !latest?.queueTurn || !state.queueItems) return false
        return queue.replace(state.queueItems, queue.version, latest.queueTurn)
      }
      return queue.send(submit)
    },
    removeQueued(index) {
      if (!state.sending) void queue.remove(index)
    },
  }
}
