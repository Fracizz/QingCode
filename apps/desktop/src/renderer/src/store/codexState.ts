import type { StoreApi } from 'zustand'
import type {
  AddedQueueAttachment, ApprovalDecision, ApprovalView, CodexRpc, ConversationState, FileRewindResult, ItemView, QueuedMessageSkill, RequestId,
  MessageRevisionMode, SendMode, SessionStatus, SlowSend, TrackedSteer, TurnOverrides, UserInput,
} from '@qn/codex-client'
import { t, threadDisplayStatus } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import type { AccessAddress, AccessMemory, SessionAccessSelection } from '../features/access/accessModel'
import { sessionKey, type AgentAvailability } from '../lib/agents'
import type { Annotation, AnnotationEdit } from '../lib/annotations'
import type { Attachment, SkillRef } from '../lib/attachments'
import type { BackendCodexTransport } from '../lib/codexTransport'
import type { ModelPrefs } from '../lib/models'
import { nextCopyTitle, threadKey, type ThreadSummary } from '../lib/threads'
import type { PendingThreadMode } from './pendingQueue'

export type TargetSession = {
  key: string
  targetId: string
  agent: AgentKind
  rpc: CodexRpc
  transport: BackendCodexTransport
  state: ConversationState
  approvalSubmissions?: ReadonlyMap<RequestId, { threadId: string; token: symbol }>
  threadsAwaitingResume: ReadonlySet<string>
  opened: boolean
  openedConfig: { claudeSdk?: boolean; directory: string | undefined; accessModes: boolean; threadRecovery?: boolean; messageTranslation?: boolean; historyPreview?: boolean; mcpStatus?: boolean; mcpReload?: boolean; backgroundTasks?: boolean } | null
  opening: boolean
  openError: string | null
  openFailure: unknown
  /** 最近一次 codex.open 失败的时间；自动探测在短时间内不再重试，避免每轮结束都重新拉起不可用的 Agent。 */
  openFailedAt?: number | null
  agentVersion: string | null
  lastSeq: number | null
}

/** Identifies the current unsent chat. Leaving it or switching agents advances the draft revision. */
export function draftTranslationKey(state: Pick<CodexState, 'currentTargetId' | 'currentAgent' | 'access'>): string {
  return JSON.stringify([state.currentTargetId, state.currentAgent, state.access.draftRevision])
}

/** 草稿首条消息已发出、会话 id 还没返回时的侧栏占位。 */
export type PendingDraftThread = { targetId: string; cwd: string | null; agent: AgentKind; title: string }

type SendOptions = {
  continuation?: boolean
  agent?: AgentKind
  targetId?: string
  threadId?: string
  /** 完整输入（含图片/附件/技能）；不传则只发 text。 */
  input?: UserInput[]
  mode?: SendMode
  onLateDelivery?: () => void
  onThreadCreated?: (threadId: string) => void
  sideKey?: string
  /** Deliver this message untranslated. */
  skipTranslation?: boolean
  delegate?: boolean
}

export type ChatAddress = { targetId: string; agent: AgentKind; threadId: string }
export type MissingThread = ChatAddress & { title: string | null }
export type PendingUser = Extract<ItemView, { kind: 'user' }>

export type PendingSend = {
  id: number
  /** Same-thread optimistic bubble for this dispatch attempt only. */
  bubbleId?: string
  text: string
  input: UserInput[]
  overrides: TurnOverrides
  /** 排队的会话压缩：按队列顺序执行，不是发给 Agent 的消息。 */
  compact?: boolean
  compactInstructions?: string
  sending?: boolean
  error?: string
}

/** 已提交、还没确认送达的引导；queuedId 有值表示判定未送达、已放回队列。 */
export type SteerRecord = TrackedSteer & {
  chat: ChatAddress
  message: Pick<PendingSend, 'text' | 'input' | 'overrides'>
  accepted?: boolean
  queuedId?: number
}

export function pendingSendKey({ targetId, agent, threadId }: ChatAddress): string {
  return JSON.stringify([targetId, agent, threadId])
}

export type SideChatState = {
  targetId: string
  agent: AgentKind
  cwd: string | null
  parentThreadId: string
  /** 首次发送时创建，之后一直保存在会话列表，侧聊只是它的打开位置。 */
  threadId: string | null
  /** 会话列表刷新前，先显示创建分支时的标题。 */
  title?: string
  draft: string
  draftId: symbol
  attachments?: Attachment[]
  skills?: SkillRef[]
  draftModel?: ModelPrefs
  draftAccess?: SessionAccessSelection
  /** Deliver the first message untranslated. */
  draftSkipTranslation?: true
  annotations: Annotation[]
  open: boolean
  /** 用户已关闭：不占标签，会话、草稿和排队消息保留，可重新打开。 */
  closed?: true
  busy: boolean
  /** 会话尚未建立时，先在侧聊显示首条消息。 */
  initialSend?: PendingUser
  /** 待接回：首次显示时重新订阅并读取历史。 */
  restoring?: true
  firstMessage: string
  expired: boolean
  error: string | null
}

export function newSideChat({ targetId, agent, threadId }: ChatAddress, cwd: string | null): SideChatState {
  return {
    targetId, agent, cwd, parentThreadId: threadId, threadId: null,
    draft: '', draftId: Symbol(), annotations: [], open: false, busy: false, firstMessage: '', expired: false, error: null,
  }
}

export function currentChatKey(state: CodexState): string {
  return JSON.stringify([state.currentTargetId, state.currentCwd, state.currentAgent, state.currentThreadId])
}

export function composerDraftKey(state: Pick<CodexState, 'currentTargetId' | 'currentCwd' | 'currentThreadId'> & Partial<Pick<CodexState, 'currentAgent'>>): string {
  return state.currentThreadId === null
    ? `draft:${JSON.stringify([state.currentTargetId, state.currentCwd])}`
    : JSON.stringify([state.currentTargetId, state.currentCwd, state.currentAgent, state.currentThreadId])
}

/** 同一主聊的第一个侧聊沿用主聊键，其余在后面加换行和序号。JSON 会转义换行，不会与主聊键混淆。 */
export const sideOwnerKey = (sideKey: string): string => sideKey.split('\n', 1)[0]!

let sideKeySeq = 0

export function nextSideKey(state: Pick<CodexState, 'sideChats'>, ownerKey: string): string {
  return state.sideChats[ownerKey] ? `${ownerKey}\n${++sideKeySeq}` : ownerKey
}

/** 主聊名下的全部侧聊，含已关闭的，按创建顺序排列。 */
export function sideKeysOf(state: Pick<CodexState, 'sideChats'>, ownerKey: string): string[] {
  return Object.keys(state.sideChats).filter((key) => sideOwnerKey(key) === ownerKey)
}

/** 占用标签的侧聊，不含已关闭的。 */
export function openSideKeysOf(state: Pick<CodexState, 'sideChats'>, ownerKey: string): string[] {
  return sideKeysOf(state, ownerKey).filter((key) => !state.sideChats[key]!.closed)
}

/** 主聊当前选中的侧聊。没有打开的侧聊时返回主聊键，该键可能属于已关闭的侧聊。 */
export function currentSideKey(state: CodexState): string {
  return activeSideKey(state, currentChatKey(state))
}

export function activeSideKey(state: Pick<CodexState, 'sideChats' | 'activeSides'>, ownerKey: string): string {
  const shown = openSideKeysOf(state, ownerKey)
  const active = state.activeSides[ownerKey]
  return active && shown.includes(active) ? active : shown[0] ?? ownerKey
}

export function currentSideChat(state: CodexState): SideChatState | undefined {
  const side = state.sideChats[currentSideKey(state)]
  return side?.closed ? undefined : side
}

/** 选中并展开一个侧聊，同一主聊名下只有一个处于展开状态。 */
export function showSideState(state: Pick<CodexState, 'sideChats' | 'activeSides'>, sideKey: string): Pick<CodexState, 'sideChats' | 'activeSides'> {
  const ownerKey = sideOwnerKey(sideKey)
  const sideChats = { ...state.sideChats }
  for (const key of sideKeysOf(state, ownerKey)) {
    const side = sideChats[key]!
    if (key === sideKey) sideChats[key] = { ...side, open: true, closed: undefined }
    else if (side.open) sideChats[key] = { ...side, open: false }
  }
  return { sideChats, activeSides: { ...state.activeSides, [ownerKey]: sideKey } }
}

export function isBlankDraft(side: Pick<SideChatState, 'draft' | 'attachments' | 'annotations' | 'skills'>): boolean {
  return !side.draft.trim() && !side.attachments?.length && !side.annotations.length && !side.skills?.length
}

/** A side chat whose first message has not been sent, so it will still branch from the latest history. */
export function isUnsentSide(side: SideChatState): boolean {
  return !side.threadId && !side.busy && !side.initialSend
}

/** 还没写过内容的空白侧聊，可直接拿来用，不必另开。 */
export function isBlankSide(side: SideChatState): boolean {
  return isUnsentSide(side) && !side.draft.trim() &&
    !side.attachments?.length && !side.annotations.length
}

const noApprovals: readonly ApprovalView[] = []

export function isMainChat(state: CodexState, { targetId, agent, threadId }: ChatAddress): boolean {
  return state.currentTargetId === targetId && state.currentAgent === agent && state.currentThreadId === threadId
}

/** 侧聊切到主区前须先处理的原因；没有阻碍时返回 null。 */
export function sidePromotionBlock(side: SideChatState | undefined): string | null {
  if (!side?.threadId) return t('请先打开对话')
  if (side.busy || side.restoring) return t('请先等待当前操作结束')
  // 主聊草稿只在输入框组件内，侧聊草稿无法带过去。
  if (side.draft.trim() || side.attachments?.length || side.annotations.length) return t('请先发送或清空侧聊中未发送的内容')
  return null
}

/** 侧聊自己的会话状态，与主聊状态无关。尚未建立或已断开时为空闲。 */
export function sideChatStatus(state: Pick<CodexState, 'sessions'>, side: SideChatState): SessionStatus {
  if (!side.threadId || side.expired) return 'idle'
  return threadDisplayStatus(state.sessions[sessionKey(side.targetId, side.agent)]?.state.threads, side.threadId)
}

/** 某条主聊名下仍有工作的侧聊，运行中的优先于等待后台工作的。 */
export function runningSideKey(state: CodexState, { targetId, agent, threadId }: ChatAddress): string | undefined {
  let waiting: string | undefined
  for (const [key, side] of Object.entries(state.sideChats)) {
    if (side.targetId !== targetId || side.agent !== agent || side.parentThreadId !== threadId) continue
    const status = sideChatStatus(state, side)
    if (status === 'running') return key
    if (status === 'waiting') waiting ??= key
  }
  return waiting
}

export function sideChatActivity(state: CodexState, chat: ChatAddress): 'running' | 'waiting' | null {
  const key = runningSideKey(state, chat)
  if (key === undefined) return null
  return sideChatStatus(state, state.sideChats[key]!) === 'running' ? 'running' : 'waiting'
}

export function parentAddress(side: SideChatState): ChatAddress {
  return { targetId: side.targetId, agent: side.agent, threadId: side.parentThreadId }
}

export function isOpeningChat(state: CodexState, { targetId, agent, threadId }: ChatAddress): boolean {
  const opening = state.openingThread
  return opening?.targetId === targetId && opening.agent === agent && opening.threadId === threadId
}

export function viewingThread(state: CodexState, chat: ChatAddress): boolean {
  return (isMainChat(state, chat) && !isOpeningChat(state, chat)) || Object.values(state.sideChats).some((side) =>
    side.targetId === chat.targetId && side.agent === chat.agent && side.threadId === chat.threadId
    && side.open && isMainChat(state, parentAddress(side)),
  )
}

/** 草稿态 threadId 为 null。 */
type ViewAddress = { targetId: string; agent: AgentKind; threadId: string | null }

/**
 * 输入框里的 error 是全局字段，会跟着界面显示在任何对话上。
 * 只有失败的对话仍在界面上时才写 error，否则改为短暂提示，避免报错串到别的对话。
 */
export function failureFor(state: CodexState, chat: ViewAddress, message: string): Partial<CodexState> {
  const visible = state.currentTargetId === chat.targetId && state.currentAgent === chat.agent &&
    state.currentThreadId === chat.threadId && !state.openingThread
  return visible ? { error: message } : { notice: message }
}

export function currentThreadApprovals(state: CodexState): readonly ApprovalView[] {
  const { currentTargetId, currentAgent, currentThreadId } = state
  if (!currentTargetId || !currentThreadId || state.openingThread) return noApprovals
  return state.sessions[sessionKey(currentTargetId, currentAgent)]?.state.threads[currentThreadId]?.pendingApprovals ?? noApprovals
}

export function currentSideApprovals(state: CodexState): readonly ApprovalView[] {
  const side = currentSideChat(state)
  if (!side?.open || side.expired || !side.threadId || state.openingThread) return noApprovals
  return state.sessions[sessionKey(side.targetId, side.agent)]?.state.threads[side.threadId]?.pendingApprovals ?? noApprovals
}

type ThreadListScope = { targetId: string; cwd: string | null }
type ThreadListState = ThreadListScope & { threads: ThreadSummary[]; loading: boolean; error: string | null }
export type ThreadRemovalFailure = { message: string; notice?: true }
export type ThreadRemovalOptions = { targetId: string; allowRunning: boolean; closeTerminal?: () => Promise<void> }
export type ThreadChange = 'archive' | 'delete' | 'restore'

export const threadListKey = ({ targetId, cwd }: ThreadListScope) => JSON.stringify([targetId, cwd])
export const noThreads: ThreadSummary[] = []

export function threadListFor(state: CodexState, targetId: string, cwd: string | null): ThreadListState | undefined {
  return state.threadLists[threadListKey({ targetId, cwd })]
}

/** 该项目下正在创建的草稿会话；id 返回后由 rememberLocalThread 插入真实行，占位随之消失。 */
export function pendingDraftFor(state: CodexState, targetId: string, cwd: string | null): PendingDraftThread | null {
  const draft = state.sendingMessage?.draft
  return draft && draft.targetId === targetId && draft.cwd === cwd ? draft : null
}

// 主聊每次状态变化都会查询目录。按不可变列表建立索引，避免每次复制目标上的全部对话。
const threadDirectories = new WeakMap<ThreadSummary[], Map<string, string>>()

export function threadCwd(state: CodexState, targetId: string, agent: AgentKind, threadId: string): string | null {
  const key = threadKey(agent, threadId)
  const fallback = state.currentTargetId === targetId ? state.currentCwd : null
  for (const list of Object.values(state.threadLists)) {
    if (list.targetId !== targetId) continue
    let index = threadDirectories.get(list.threads)
    if (!index) {
      index = new Map(list.threads.map((thread) => [threadKey(thread.agent, thread.id), thread.cwd]))
      threadDirectories.set(list.threads, index)
    }
    const cwd = index.get(key)
    if (cwd !== undefined) return cwd || fallback
  }
  return fallback
}

/** 分支会话的新标题：在该目标已加载的同 agent 会话里找同名系列，原会话不在列表里时不改名。 */
export function forkedThreadTitle(state: CodexState, targetId: string, agent: AgentKind, sourceId: string): string | null {
  const threads = Object.values(state.threadLists)
    .filter((list) => list.targetId === targetId)
    .flatMap((list) => list.threads)
    .filter((thread) => thread.agent === agent)
  const source = threads.find((thread) => thread.id === sourceId)
  return source ? nextCopyTitle(source.title, threads.map((thread) => thread.title)) : null
}

export function currentThreads(state: CodexState): ThreadSummary[] {
  return (state.currentTargetId && threadListFor(state, state.currentTargetId, state.currentCwd)?.threads) || noThreads
}

export type CodexState = {
  sessions: Record<string, TargetSession>
  agents: Record<string, Record<AgentKind, AgentAvailability>>
  currentTargetId: string | null
  currentCwd: string | null
  /** 只看终端对话时独立选择终端组，不在后台打开结构化对话。 */
  draftTerminalScope?: string
  currentThreadId: string | null
  currentAgent: AgentKind
  draftAgentExplicit: boolean
  threadLists: Record<string, ThreadListState>
  /** 主聊变更按 pendingSendKey 互斥，侧栏与发送、侧聊共用同一份状态。 */
  threadChanges: ReadonlyMap<string, ThreadChange>
  slowSends?: Record<string, SlowSend>
  sending: boolean
  /** draft：草稿首条消息正在创建会话（启动 Agent + thread/start），侧栏先显示占位行。 */
  sendingMessage: { key: string; preview?: PendingUser; draft?: PendingDraftThread } | null
  access: AccessMemory
  /** 区分草稿页的每次导航，避免迟到的发送错误覆盖当前页面。 */
  composerDraftRevision: number
  /** The draft (see draftTranslationKey) whose first message is delivered untranslated. */
  draftSkipTranslation?: string
  pendingSends: Record<string, PendingSend[]>
  compacting: Record<string, true>
  error: string | null
  notice: string | null
  sideChats: Record<string, SideChatState>
  /** 主聊键 → 当前选中的侧聊键。 */
  activeSides: Record<string, string>
  init: () => () => void
  setContext: (targetId: string | null, cwd: string | null, refresh?: boolean) => void
  ensureOpen: (targetId: string, agent?: AgentKind) => Promise<boolean>
  /** force 为 true（用户点"重新检测"）时忽略失败冷却，重新打开所有 Agent。 */
  probeAgents: (targetId: string, force?: boolean) => Promise<void>
  /** quiet 保持已加载的列表稳定。navigation 允许切换项目时复用近期成功结果。 */
  refreshThreads: (scope?: ThreadListScope, options?: { quiet?: boolean; navigation?: boolean }) => Promise<void>
  listArchivedThreads: (targetId: string, options?: {
    cwd?: string
    signal?: AbortSignal
    onProgress?: (threads: ThreadSummary[]) => void
  }) => Promise<{ threads: ThreadSummary[]; error: string | null }>
  restoreThread: (targetId: string, thread: ThreadSummary) => Promise<void>
  restoreProjectThreads: (targetId: string, cwd: string, threads: readonly ThreadSummary[]) => Promise<Map<string, string>>
  /** 回到"新会话"草稿态（参考 Codex 的 New thread）：不立即建会话，发第一条消息时再创建，避免留下空会话。 */
  startDraft: (agent?: AgentKind) => void
  /** 目标上新对话的默认 Agent（设置里的默认项，不可用时自动挑选）。 */
  defaultAgentFor: (targetId: string) => AgentKind
  /** 草稿态下切换下一条消息使用的 Agent；已打开会话时 Agent 跟随会话，不可切换。 */
  setDraftAgent: (agent: AgentKind) => void
  setDraftSkipTranslation: (skip: boolean, sideKey?: string) => void
  setAccessMode: (address: AccessAddress, draftRevision: number, mode: SessionAccessSelection, sideKey?: string) => void
  openThread: (threadId: string, agent?: AgentKind, options?: { restoreReadingPosition?: boolean }) => Promise<void>
  loadEarlierHistory: (beforeApply: () => void, sideKey?: string) => Promise<void>
  openingThread: (ChatAddress & { excerpt?: string; hideStale?: boolean; preview?: ConversationState['threads'][string] }) | null
  /** Codex 找不到历史、无法打开的对话；主区显示横幅，提供归档、重试和新建对话。 */
  missingThread: MissingThread | null
  /** 归档无法打开的对话；目标机也找不到它时改为本机归档。 */
  archiveMissingThread: () => Promise<void>
  dismissMissingThread: () => void
  /** 返回是否成功提交；失败时调用方要把输入框内容还回去。 */
  send: (text: string, options?: SendOptions) => Promise<boolean>
  /** 修改后在原对话重发。中断且无法回退时追加新轮次。 */
  retryQuietTurn: (chat: ChatAddress, turnId: string, mode: 'retry' | 'fork', sideKey?: string) => Promise<boolean>
  sendRevision: (chat: ChatAddress, itemId: string, input: UserInput[], options?: { mode?: MessageRevisionMode; sideKey?: string }) => Promise<boolean>
  /** 读取轮次外仍在运行的后台任务（重新打开会话或重连后）。 */
  refreshBackgroundTasks: (chat: ChatAddress) => Promise<void>
  stopBackgroundTask: (chat: ChatAddress, taskId: string) => Promise<boolean>
  /** dryRun 为 false 会改写目标机文件，只能在用户确认后调用；失败时抛出。 */
  rewindFiles: (chat: ChatAddress, turnId: string, dryRun: boolean) => Promise<FileRewindResult>
  sendSide: (text: string, mode: SendMode, knownSkills?: readonly SkillRef[]) => Promise<boolean>
  updateSideDraft: (key: string, draftId: symbol, update: (side: SideChatState) =>
    Partial<Pick<SideChatState, 'draft' | 'attachments' | 'skills' | 'draftModel'>>) => void
  removePendingSend: (chat: ChatAddress, id: number) => void
  /** 把排队消息移到另一条之前或之后；正在发送的消息保持原位。 */
  movePendingSend: (chat: ChatAddress, id: number, anchorId: number, placement: 'before' | 'after') => void
  retryPendingSend: (chat: ChatAddress, originalId?: number) => void
  /** 暂停该排队消息的自动发送并返回释放函数；消息正在发送或已被暂停时返回 null。 */
  holdPendingSend: (chat: ChatAddress, id: number) => ((resume?: boolean) => void) | null
  /** 修改排队消息正文、技能和图片；需先 holdPendingSend。 */
  editPendingSend: (chat: ChatAddress, id: number, text: string, availableSkills?: readonly QueuedMessageSkill[], removedAttachments?: readonly number[], added?: readonly AddedQueueAttachment[]) => boolean
  /** 把排队消息补充到当前一轮；现在不能引导时消息留在队列。 */
  steerPendingSend: (chat: ChatAddress, id: number) => Promise<boolean>
  /** 插入：打断当前一轮后立即发送这条排队消息，其余消息继续排队。 */
  interruptPendingSend: (chat: ChatAddress, id: number) => Promise<boolean>
  /** 把排队消息移到新会话发送，并切换到新会话。 */
  sendPendingInNewThread: (chat: ChatAddress, id: number, mode: PendingThreadMode) => Promise<boolean>
  /** 展开当前侧聊。threadId 指定接回哪个侧聊。 */
  openSideChat: (quote?: string, threadId?: string) => void
  /** 再开一个侧聊，已有空白侧聊时直接选中它。 */
  /** Opens another side chat. A quote joins the current one while that is still unsent. */
  addSideChat: (quote?: string) => void
  selectSideChat: (sideKey: string) => void
  toggleSideChat: () => void
  addSideAnnotation: (quote: string, comment: string) => void
  editSideAnnotation: (id: string, change: AnnotationEdit) => void
  removeSideAnnotation: (id: string) => void
  restartSideChat: () => Promise<void>
  /** 把当前侧聊切到主区继续，成功后不再挂在主聊名下。 */
  promoteSideChat: () => Promise<boolean>
  /** 关闭侧聊标签。已建立的会话保留，可重新打开；还没发送的直接丢弃。 */
  dismissSideChat: (sideKey?: string) => void
  setSideDraft: (draft: string) => void
  clearSideError: () => void
  closeSideChat: () => void
  interrupt: () => Promise<void>
  compactConversation: (instructions?: string, sideKey?: string) => Promise<boolean>
  interruptSide: () => Promise<void>
  respondApproval: (chat: ChatAddress, requestId: RequestId, decision: ApprovalDecision) => Promise<boolean>
  /** 回答 Agent 的提问（item/tool/requestUserInput）；answers 为空对象表示跳过不答。 */
  respondUserInput: (chat: ChatAddress, requestId: RequestId, answers: Record<string, string[]>) => Promise<boolean>
  renameThread: (threadId: string, agent: AgentKind, name: string) => Promise<boolean>
  archiveThread: (threadId: string, agent: AgentKind, options?: ThreadRemovalOptions) => Promise<boolean>
  archiveProjectThreads: (targetId: string, cwd: string, threads: readonly ThreadSummary[]) => Promise<Map<string, string>>
  deleteThread: (threadId: string, agent: AgentKind, options?: ThreadRemovalOptions) => Promise<boolean>
  /** 分叉出新会话并切换过去。 */
  /** lastTurnId：只分叉到该轮为止（含），用于"从这条回复分支"。 */
  forkThread: (threadId: string, agent: AgentKind, lastTurnId?: string, opened?: (id: string) => void) => Promise<boolean>
  clearError: () => void
  clearNotice: () => void
}

export type CodexStore = { get: StoreApi<CodexState>['getState']; set: StoreApi<CodexState>['setState'] }
