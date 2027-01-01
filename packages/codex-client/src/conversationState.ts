import { UNFINISHED_TURN_MESSAGE } from '../../protocol/src/messages'
import { t } from '../../protocol/src/i18n'
import type { PiExtensionUi } from '../../protocol/src/agents'
import type { OutgoingMessageTranslation, QuestionTranslation } from '../../protocol/src/translation'
import type { AnsweredQuestion } from '../../protocol/src/asyncQuestions'
import type { RequestId, Thread, UserInput } from './codex-types'
import type { ThreadHistoryCursor } from './api'
import type { BackgroundTaskView } from './agentControls'
import { finalizeItems } from './conversationItems'
import { errorText, positive, type JsonRecord } from './conversationPayload'
import type { PlanView } from './plan'
import { parseTokenSpeed, type TokenSpeed } from './tokenSpeed'
import type { StepTiming } from './stepTiming'
import type { SubagentItemView, SubagentThreadMetadata } from './subagents'
import type { UserInputQuestion } from './userInput'
import { isActiveThread, isThreadOutcome, threadActivityFromStatus, type ThreadActivity, type ThreadOutcome } from './threadStatus'
import type { SavedThreadConfig } from './threadModel'

export type ConversationState = { threads: Record<string, ThreadView> }

export type ThreadView = {
  id: string
  status: 'idle' | 'running' | 'error'
  activity?: ThreadActivity
  activeTurnId: string | null
  /** 运行中最近一次收到进展的本机时间，用于提示轮次可能卡住。 */
  lastProgressAtMs?: number
  items: ItemView[]
  pendingApprovals: ApprovalView[]
  error?: string
  retry?: TurnRetry
  tokenUsage?: unknown
  sessionUsage?: unknown
  compactInstructions?: true
  /** 目标支持在同一对话中更换 Claude 原生会话。 */
  claudeFirstTurnReset?: true
  subagent?: SubagentThreadMetadata
  historyCursor?: ThreadHistoryCursor | null
  /** 每轮的结果、计时与所含条目，用于显示工作过程和停止提示。 */
  turns?: TurnMeta[]
  /** 关闭分支侧聊时已确认的轮次。会话显示为空闲，轮次仍保留原结果。 */
  acknowledgedTurnId?: string
  /** Thread 上记录的模型与推理强度（Codex 为该会话最近一次的配置），用于恢复会话时的初始选择。 */
  /** serviceTier：undefined 表示历史没回报（如 thread/read），null 表示未开快速等档位。 */
  savedConfig?: SavedThreadConfig
  /** 本机最近一次发送时显式指定的模型与强度，用于判断下一轮是否中途切换了模型。 */
  lastTurnConfig?: SavedThreadConfig
  /** 最新的计划 / TODO 清单；steps 为空表示已清空。 */
  plan?: PlanView
  /** 轮次外仍在运行的后台任务（全量替换）。 */
  backgroundTasks?: BackgroundTaskView[]
  /** Agent 为最近完成的轮次生成的下一条提示词。 */
  promptSuggestion?: { turnId: string; text: string }
  piExtensionUi?: PiExtensionUi
}

export type TurnMeta = {
  tokenSpeed?: TokenSpeed
  id: string
  /** 时序通知沿用实时轮次 ID，即使历史已将该轮换成另一个 ID。 */
  promptSuggestionTurnId?: string
  outcome?: ThreadOutcome
  error?: string
  /** 客户端首次确认轮次开始的时间，不受 SSH 目标的时钟偏差影响。 */
  observedStartAtMs?: number
  /** 实时收到了开始通知，observedStartAtMs 就是开始时间。中途打开的轮次没有此标记。 */
  startObserved?: true
  startedAtMs: number | null
  durationMs: number | null
  itemIds: string[]
}

export type TurnRetry = { attempt?: number; maxAttempts?: number; delayMs?: number }

/** 排队或等待审批时，输入框优先服务已提交的内容。 */
export function availablePromptSuggestion(
  thread: ThreadView | undefined,
  ready: boolean,
  queued: boolean,
  awaitingApproval: boolean,
): string | undefined {
  if (ready && !queued && !awaitingApproval && thread?.status === 'idle') return thread.promptSuggestion?.text
}

export type ItemView =
  | {
      kind: 'user'
      id: string
      clientId?: string
      /** The submitted version of the message, including quoted context and attachment references. */
      translation?: OutgoingMessageTranslation & { answeredQuestions?: AnsweredQuestion[] }
      sendMode?: 'steer' | 'insert'
      steering?: 'currentTurn' | 'nextTurn'
      text: string
      answeredQuestions?: AnsweredQuestion[]
      /** 图片：data URL / http URL（可直接显示），或目标机上的本地图片路径（只显示文件名）。 */
      images?: string[]
      /** 终端聊天中与 images 一一对应的图片文件名，用来还原正文引用。 */
      imageNames?: string[]
      /** 用户附加的文件（目标机绝对路径）。 */
      files?: string[]
      /** 触发的技能名。 */
      skills?: string[]
      inputExtras?: Exclude<UserInput, { type: 'text' }>[]
      sentAt?: number
      /** 本地先渲染的占位消息，收到服务端回显后替换。 */
      pending?: boolean
      /** Start time of a translation request for this pending message. */
      translatingSince?: number
      /** 发送出错时保留本地消息，迟到的同 ID 回显仍可确认送达。 */
      sendError?: 'failed' | 'unconfirmed'
      /** 已提交引导，等待 Agent 在实际处理的轮次中回显。 */
      pendingSteer?: boolean
      /** Agent 已受理提交，正文还没回显。引导要等当前步骤结束才会被读取。 */
      accepted?: true
    }
  | { kind: 'agent'; id: string; text: string; streaming: boolean; commentary?: true; replyTranslation?: string; translationStatus?: 'pending' | 'failed'; model?: string; completedAtMs?: number; asyncQuestions?: UserInputQuestion[]; questionTranslation?: QuestionTranslation; review?: true }
  | { kind: 'reasoning'; id: string; summary: string; streaming: boolean }
  | { kind: 'command'; id: string; command: string; cwd?: string; output: string; outputSnapshot?: true; exitCode?: number | null; status: string
    /** 已转入后台。结果只是启动回执，计时不代表命令的运行时长。 */
    background?: true
    /** Agent 判定命令只在读文件、列目录或搜索时给出，仅 Codex 提供。 */
    explore?: { reads: string[]; searches: number }
    /** 命令执行期间改动的文件，仅 Claude 终端记录提供。 */
    fileChanges?: { path: string; kind: string; diff?: string; authoritativeDiff?: true }[] } & StepTiming
  | { kind: 'fileChange'; id: string; changes: { path: string; kind: string; diff?: string; authoritativeDiff?: true }[]; status: string }
  | SubagentItemView
  | { kind: 'backgroundTask'; id: string; taskId?: string; runId?: string; status: 'completed' | 'failed' | 'stopped' | 'event' | 'message'; summary: string; result: string }
  /** plan 仅退出计划模式的工具条目带有：待批准的完整计划。 */
  | { kind: 'other'; id: string; type: string; summary: string; status?: string; plan?: string;
    /** Context size around a compaction. Only contextCompaction items have it. */
    compaction?: { before?: number; after?: number }
    /** target 是操作的对象，例如读取的文件或搜索的内容。 */
    toolDetails?: { name: string; result: string; target?: string
      /** 其余的简短参数，展开步骤时逐行列出。 */
      args?: [name: string, value: string][]
      /** 工具结果里内嵌的图片（data 地址）。 */
      images?: string[]
      /** 因体积或数量上限没有传来的图片数。 */
      omittedImages?: number } } & StepTiming
  /** 本机提示的 anchor 为对应用户消息 ID；带 tone 的通知来自 Agent。 */
  | { kind: 'notice'; id: string; text: string; recap?: true; anchor?: string; tone?: 'info' | 'warning' | 'error'; images?: string[]; persistent?: true }

export function backgroundTaskLabel(status: Extract<ItemView, { kind: 'backgroundTask' }>['status']): string {
  if (status === 'failed') return t('后台任务失败')
  if (status === 'stopped') return t('后台任务已停止')
  if (status === 'event') return t('后台任务动态')
  if (status === 'message') return t('来自其他 Agent 的消息')
  return t('后台任务已完成')
}

export type ApprovalView = {
  requestId: RequestId
  threadId: string
  itemId?: string
  kind: 'command' | 'fileChange' | 'permissions' | 'other'
  title: string
  detail: string
  method: string
  raw: unknown
  /** 提问或表单的问题；有值时界面按问答渲染，而不是允许/拒绝。 */
  questions?: UserInputQuestion[]
  questionTranslation?: QuestionTranslation
  /** 问答卡片上方的说明。 */
  intro?: string
  /** 不回答按钮的文案；缺省为“跳过”。 */
  skipLabel?: string
  /** 可选的审批决定；缺省表示三种都可以。 */
  decisions?: ApprovalDecision[]
}

export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline'
type ThreadSnapshot = Pick<Thread, 'id' | 'turns'> & Partial<Thread>
export type LoadableThread = ThreadSnapshot | { thread: ThreadSnapshot }

type ThreadStatus = ThreadView['status']

export function ownThread(s: ConversationState, id: string): ThreadView | undefined {
  return Object.hasOwn(s.threads, id) ? s.threads[id] : undefined
}

function emptyThread(id: string): ThreadView {
  return { id, status: 'idle', activeTurnId: null, items: [], pendingApprovals: [] }
}

/** 草稿态还没有 threadId，借这个 id 先承载用户消息；真正会话建好后搬过去。 */
export const DRAFT_THREAD_ID = '__qn-draft__'

export function emptyState(): ConversationState {
  return { threads: {} }
}

export function interruptOnServerRestart(state: ConversationState): ConversationState {
  return endActiveThreads(state, UNFINISHED_TURN_MESSAGE, 'interrupted')
}

export function failActiveThreads(state: ConversationState, error: string): ConversationState {
  return endActiveThreads(state, error, 'failed')
}

function endActiveThreads(state: ConversationState, error: string, activity: 'failed' | 'interrupted'): ConversationState {
  const active = (thread: ThreadView) => thread.status === 'running' || thread.pendingApprovals.length > 0
  const translating = (item: ItemView): item is Extract<ItemView, { kind: 'user' }> => item.kind === 'user' && item.translatingSince !== undefined
  // The node's reply translation jobs end with its process and cannot report a result.
  const translatingReply = (item: ItemView): item is Extract<ItemView, { kind: 'agent' }> => item.kind === 'agent' && item.translationStatus === 'pending'
  const affected = Object.values(state.threads).filter(thread => active(thread) || thread.backgroundTasks?.length ||
    thread.promptSuggestion || thread.items.some(item => translating(item) || translatingReply(item)))
  if (!affected.length) return state
  const threads = { ...state.threads }
  for (const thread of affected) {
    const next: ThreadView = active(thread) ? {
      ...clearError(finalizeItems(thread)),
      status: 'error', activity, activeTurnId: null, pendingApprovals: [], error,
    } : { ...thread }
    const last = thread.turns?.at(-1)
    if (activity === 'interrupted' && active(thread) && last && !last.outcome &&
        (!thread.activeTurnId || last.id === thread.activeTurnId)) {
      next.turns = [...thread.turns!.slice(0, -1), { ...last, outcome: 'interrupted', error }]
    }
    // 后台任务随 Agent 进程结束，进程没了就不会再发清空通知。
    delete next.backgroundTasks
    delete next.promptSuggestion
    if (next.items.some(item => translating(item) || translatingReply(item))) {
      next.items = next.items.map(item => translating(item) ? { ...item, translatingSince: undefined }
        : translatingReply(item) ? { ...item, translationStatus: undefined } : item)
    }
    threads[thread.id] = next
  }
  return { threads }
}

/**
 * 应用 qingcode/backgroundTasks/list 的回包。before 是发请求前看到的列表：
 * 期间收到过更新通知时，回包可能更旧，丢弃它。
 */
export function applyBackgroundTaskList(
  s: ConversationState,
  threadId: string,
  tasks: BackgroundTaskView[],
  before: BackgroundTaskView[] | undefined,
): ConversationState {
  const current = ownThread(s, threadId)
  if (!current || current.backgroundTasks !== before || (!tasks.length && !before?.length)) return s
  return withThread(s, threadId, (thread) => ({ ...thread, backgroundTasks: tasks }))
}

export function applyBackgroundTaskSnapshot(s: ConversationState, tasksByThread: ReadonlyMap<string, BackgroundTaskView[]>): ConversationState {
  const stale = Object.values(s.threads).filter((thread) => thread.backgroundTasks?.length && !tasksByThread.has(thread.id))
  if (!stale.length && !tasksByThread.size) return s
  const threads = { ...s.threads }
  for (const thread of stale) threads[thread.id] = { ...thread, backgroundTasks: [] }
  for (const [id, tasks] of tasksByThread) {
    threads[id] = { ...(ownThread(s, id) ?? emptyThread(id)), backgroundTasks: tasks }
  }
  return { ...s, threads }
}

/** 补读到的更早清单只在还没有任何清单时采用。 */
export function applyEarlierPlan(s: ConversationState, threadId: string, plan: PlanView): ConversationState {
  const current = ownThread(s, threadId)
  if (!current || current.plan) return s
  return withThread(s, threadId, (thread) => ({ ...thread, plan }))
}

/**
 * 记下本轮显式指定的模型与强度；notice 不为空时在本轮的用户消息之前插入提示
 * （消息还没回显时放在末尾，回显的消息会排在它后面）。
 */
export function noteTurnConfig(
  s: ConversationState,
  threadId: string,
  config: SavedThreadConfig,
  notice?: { id: string; text: string; anchor: string },
): ConversationState {
  if (!threadId) return s
  return withThread(s, threadId, (thread) => {
    const next = { ...thread, lastTurnConfig: config }
    if (!notice || thread.items.some((item) => item.id === notice.id)) return next
    const item: ItemView = { kind: 'notice', ...notice }
    const index = thread.items.findIndex((entry) =>
      entry.kind === 'user' && (entry.id === notice.anchor || entry.clientId === notice.anchor))
    const items = index >= 0
      ? [...thread.items.slice(0, index), item, ...thread.items.slice(index)]
      : [...thread.items, item]
    return { ...next, items }
  })
}

/** 点击发送时立刻落一条气泡，不等建会话 / turn 的网络回包。 */
export function addOptimisticUser(
  s: ConversationState,
  threadId: string,
  item: Extract<ItemView, { kind: 'user' }>,
): ConversationState {
  if (!threadId) return s
  return withThread(s, threadId, (thread) => {
    if (thread.items.some((entry) => entry.id === item.id)) return thread
    const next = { ...thread, items: [...thread.items, item] }
    delete next.promptSuggestion
    return next
  })
}

/** turn/start 已应答，但快速中断可能早于消息回显。保留占位以便回显合并，并记录归属。 */
export function linkOptimisticUserToTurn(s: ConversationState, threadId: string, turnId: string, itemId: string): ConversationState {
  const thread = ownThread(s, threadId)
  if (!thread?.turns?.some((turn) => turn.id === turnId) ||
    !thread.items.some((item) => item.id === itemId && item.kind === 'user' && item.pending)) return s
  return withThread(acceptOptimisticUser(s, threadId, itemId), threadId, (view) => upsertTurnMeta(view, turnId, { itemIds: [itemId] }))
}

/** 提交已获应答。提问面板据此收起，送达仍以回显为准。 */
export function acceptOptimisticUser(s: ConversationState, threadId: string, itemId: string): ConversationState {
  const thread = ownThread(s, threadId)
  const index = thread?.items.findIndex((item) => item.kind === 'user' && item.pending && !item.accepted && item.id === itemId) ?? -1
  const item = thread?.items[index]
  if (!thread || item?.kind !== 'user') return s
  const items = thread.items.slice()
  items[index] = { ...item, accepted: true, sendError: undefined, translatingSince: undefined }
  return withThread(s, threadId, (view) => ({ ...view, items }))
}

export function markOptimisticUserFailed(
  s: ConversationState, threadId: string, itemId: string,
  sendError: NonNullable<Extract<ItemView, { kind: 'user' }>['sendError']> = 'failed',
): ConversationState {
  return withThread(s, threadId, (thread) => {
    const index = thread.items.findIndex((item) => item.kind === 'user' && item.pending && item.id === itemId)
    const item = thread.items[index]
    if (item?.kind !== 'user') return thread
    const items = thread.items.slice()
    items[index] = { ...item, pendingSteer: undefined, translatingSince: undefined, sendError,
      ...(sendError === 'failed' && item.translation && { translation: undefined }) }
    return { ...thread, items }
  })
}

/** 新会话建好后把草稿里的占位搬进真实 thread，气泡位置不跳动。 */
export function moveOptimisticUsers(
  s: ConversationState,
  fromThreadId: string,
  toThreadId: string,
): ConversationState {
  const from = ownThread(s, fromThreadId)
  if (!from || !toThreadId) return s
  const pending = from.items.filter((item) => item.kind === 'user' && item.pending === true)
  if (pending.length === 0) return s
  const rest = from.items.filter((item) => !(item.kind === 'user' && item.pending === true))
  const threads = { ...s.threads }
  if (rest.length === 0) delete threads[fromThreadId]
  else threads[fromThreadId] = { ...from, items: rest }
  const target = threads[toThreadId] ?? emptyThread(toThreadId)
  const existing = new Set(target.items.map((item) => item.id))
  threads[toThreadId] = { ...target, items: [...target.items, ...pending.filter((item) => !existing.has(item.id))] }
  return { threads }
}

/** 转入队列或离开草稿时撤掉占位；顺手清掉空的草稿线程。 */
export function dropOptimisticUsers(s: ConversationState, threadIds: string[], itemId?: string): ConversationState {
  const threads = { ...s.threads }
  let changed = false
  for (const id of threadIds) {
    const thread = threads[id]
    if (!thread) continue
    const items = thread.items.filter((item) => !(item.kind === 'user' && item.pending === true && (itemId === undefined || item.id === itemId)))
    if (items.length === thread.items.length) continue
    changed = true
    if (items.length === 0 && id === DRAFT_THREAD_ID) delete threads[id]
    else threads[id] = { ...thread, items }
  }
  return changed ? { threads } : s
}

/** 切换目标 / 会话 / 回到新会话时清掉遗留的草稿占位。 */
export function clearDraftThread(s: ConversationState): ConversationState {
  return dropOptimisticUsers(s, [DRAFT_THREAD_ID])
}

/** 记录的精度。流式增量每秒几十条，不必每条都更新。 */
const PROGRESS_PRECISION_MS = 5_000

export function withProgress(thread: ThreadView): ThreadView {
  const now = Date.now()
  const last = thread.lastProgressAtMs
  return thread.status !== 'running' || (last !== undefined && now >= last && now - last < PROGRESS_PRECISION_MS)
    ? thread : { ...thread, lastProgressAtMs: now }
}

export function withThread(
  s: ConversationState,
  id: string,
  update: (thread: ThreadView) => ThreadView,
): ConversationState {
  if (!id) return s
  const current = ownThread(s, id) ?? emptyThread(id)
  const updated = update(current)
  if (updated === current) return s
  return { threads: { ...s.threads, [id]: updated } }
}

export function clearError(thread: ThreadView): ThreadView {
  const next = { ...thread }
  delete next.error
  delete next.retry
  return next
}

/**
 * 停止按钮要用的 turn id。会话显示运行中却没记下 activeTurnId 时（例如重连后只收到
 * thread/status/changed、错过了 turn/started），退回最后一个未结束的轮次；仍没有则返回空串，
 * Claude/pi 只按 threadId 中断。返回 null 表示确实没有可中断的轮次。
 */
export function interruptTurnIdOf(view: ThreadView | undefined): string | null {
  if (!view) return null
  if (view.activeTurnId) return view.activeTurnId
  if (view.status !== 'running') return null
  return view.turns?.findLast((turn) => !turn.outcome)?.id ?? ''
}

export function statusFromActivity(activity: ThreadActivity = 'idle'): ThreadStatus {
  if (isActiveThread(activity)) return 'running'
  if (activity === 'failed') return 'error'
  return 'idle'
}

export function withStatus(s: ConversationState, id: string, value: unknown): ConversationState {
  const activity = threadActivityFromStatus(value)
  if (!activity) return s
  const status = statusFromActivity(activity)
  return withThread(s, id, (thread) => {
    // Agent 的 idle 通知只表示已停止执行，不能覆盖最后一轮的结果。
    if (activity === 'idle' && isThreadOutcome(thread.activity)) return thread
    // Codex 可能先报 idle，再发本轮结算。先保全已收到的重试原因。
    const previous = status === 'idle' && thread.retry && thread.error && thread.activeTurnId
      ? upsertTurnMeta(thread, thread.activeTurnId, { error: thread.error }) : thread
    const next: ThreadView = {
      ...previous,
      status,
      activity,
      activeTurnId: status === 'running' ? thread.activeTurnId : null,
      pendingApprovals: status === 'running' ? thread.pendingApprovals : [],
    }
    // active 通知仍可在等待重试时到达，实际输出恢复时才清掉重试原因。
    return status !== 'error' && (status !== 'running' || thread.status !== 'running') ? clearError(next) : next
  })
}

export function turnMeta(
  existing: TurnMeta | undefined,
  turnId: string,
  patch: { record?: JsonRecord | null; itemIds?: string[]; error?: string; startObserved?: boolean },
): TurnMeta {
  const record = patch.record ?? null
  const promptSuggestionTurnId = typeof record?.promptSuggestionTurnId === 'string'
    ? record.promptSuggestionTurnId : existing?.promptSuggestionTurnId
  const tokenSpeed = parseTokenSpeed(record?.tokenSpeed) ?? existing?.tokenSpeed
  const outcome = isThreadOutcome(record?.status) ? record.status : existing?.outcome
  const error = outcome === 'completed' ? undefined : patch.error ?? errorText(record?.error) ?? existing?.error
  const observedStartAtMs = outcome ? undefined
    : existing?.observedStartAtMs ?? (record?.status === 'inProgress' ? Date.now() : undefined)
  const startObserved = observedStartAtMs !== undefined &&
    (existing?.startObserved || (patch.startObserved === true && existing?.observedStartAtMs === undefined))
  const startedSec = positive(record?.startedAt)
  const completedSec = positive(record?.completedAt)
  // 旧版 daemon 在运行中的快照里把读取时刻当作开始时间，已有记录时不覆盖。
  const startedAtMs = startedSec === null || (!outcome && existing?.startedAtMs != null)
    ? existing?.startedAtMs ?? null : startedSec * 1000

  let durationMs = existing?.durationMs ?? null
  const explicit = record?.durationMs
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) durationMs = explicit
  else if (durationMs === null && startedAtMs !== null) {
    const completedAtMs = completedSec === null ? null : completedSec * 1000
    if (completedAtMs !== null && completedAtMs >= startedAtMs) durationMs = completedAtMs - startedAtMs
  }

  const itemIds = new Set(existing?.itemIds)
  for (const id of patch.itemIds ?? []) if (id) itemIds.add(id)
  if (
    existing &&
    existing.tokenSpeed === tokenSpeed &&
    existing.promptSuggestionTurnId === promptSuggestionTurnId &&
    existing.outcome === outcome &&
    existing.error === error &&
    existing.observedStartAtMs === observedStartAtMs &&
    !!existing.startObserved === startObserved &&
    existing.startedAtMs === startedAtMs &&
    existing.durationMs === durationMs &&
    existing.itemIds.length === itemIds.size
  ) {
    return existing
  }
  return { id: turnId, ...(tokenSpeed && { tokenSpeed }), ...(promptSuggestionTurnId ? { promptSuggestionTurnId } : {}),
    ...(error ? { error } : {}), ...(observedStartAtMs !== undefined ? { observedStartAtMs } : {}),
    ...(startObserved ? { startObserved } : {}),
    ...(outcome ? { outcome } : {}), startedAtMs, durationMs, itemIds: [...itemIds] }
}

/** 本轮用时的起点。中途打开的轮次只能用目标机记录的开始时间。 */
export function turnStartMs(turn: TurnMeta | undefined): number | undefined {
  return (turn?.startObserved ? turn.observedStartAtMs : undefined) ?? turn?.startedAtMs ?? turn?.observedStartAtMs
}

/** 条目所属轮次已有结果：优先按 turnId 判断，缺 turnId 时按条目归属判断。 */
export function finishedTurn(thread: ThreadView, turnId: string, itemId: string): boolean {
  const tail = thread.turns?.at(-1)
  if (tail && turnId && tail.id === turnId) return tail.outcome !== undefined
  return thread.turns?.some((turn) => turn.outcome !== undefined &&
    (turnId ? turn.id === turnId : turn.itemIds.includes(itemId))) ?? false
}

// A completed turn can contain multiple progress messages. Only offer its last assistant reply.
export function finalReplyTurns(thread: ThreadView): Map<string, string> {
  const byId = new Map(thread.items.map(item => [item.id, item]))
  const turns = new Map<string, string>()
  for (const turn of thread.turns ?? []) {
    if (turn.outcome !== 'completed' || turn.id === thread.activeTurnId) continue
    const id = turn.itemIds.findLast(id => byId.get(id)?.kind === 'agent')
    const reply = id && byId.get(id)
    if (reply && reply.kind === 'agent' && !reply.streaming && !reply.commentary && !reply.review &&
        !reply.asyncQuestions?.length && !reply.replyTranslation && reply.text.trim()) turns.set(reply.id, turn.id)
  }
  return turns
}

export function upsertTurnMeta(
  thread: ThreadView,
  turnId: string,
  patch: Parameters<typeof turnMeta>[2],
): ThreadView {
  if (!turnId) return thread
  const turns = thread.turns ?? []
  const tail = turns.length - 1
  const index = turns[tail]?.id === turnId ? tail : turns.findIndex((turn) => turn.id === turnId)
  const existing = turns[index]
  if (existing && !patch.record && !patch.error && patch.itemIds?.length === 1 && existing.itemIds.at(-1) === patch.itemIds[0]) return thread
  const meta = turnMeta(existing, turnId, patch)
  if (meta === existing) return thread
  const next = turns.slice()
  if (index >= 0) next[index] = meta
  else next.push(meta)
  return { ...thread, turns: next }
}
