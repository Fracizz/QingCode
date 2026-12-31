import { browserReload } from './browserHistory'
import { takeHistory } from './historyPreload'
// 手机端全局状态：连接、目标、项目、会话（按目标 + Agent）、对话、模型、文件查看、额度与事件流。IO 全部经 Gateway 注入。
import {
  chatUnavailableMessage,
  agentPresetModelAvailable,
  readAgentAuthStatus,
  mergeDraftInput,
  type AgentAuthReadings,
  type SlowSend,
  piModelProvider,
  type AgentPreset,
  mergeTargetListStates,
  accessForBranch,
  applyBackgroundTaskList,
  applyEarlierPlan,
  applyNotification,
  REPLY_TRANSLATION_METHOD,
  applyServerRequest,
  archiveThread,
  CodexRpc,
  completedPlanExit,
  createMobileChatNotifications, type MobileNotificationType, type TerminalAddress,
  type NotificationGuard,
  createDeltaBuffer,
  emptyState,
  failActiveThreads, interruptOnServerRestart,
  forkThread,
  isActiveThread,
  interruptTurn,
  interruptTurnIdOf,
  isStreamDelta,
  isTargetDisabled,
  isThreadHistoryMissing,
  isOversizeHistoryResponse,
  isMessageDeliveryUnconfirmed,
  isMissingPiExecutable,
  listBackgroundTasks,
  listModels,
  listThreads,
  loadRecentThreadHistory,
  loadThread,
  openThreadHistory,
  pickClaudeSnapshot,
  prependThreadHistory,
  projectPathKey,
  QUOTA_ACTIVITY_EVENT,
  readConversationStoragePath,
  readEarlierPlan,
  readLatestEndedTurnId,
  readQuotaActivity,
  readThreadHistoryPage,
  resolveServerRequest,
  retainDraftAttachments,
  sessionAccessOptions,
  sessionStatus,
  setThreadName,
  startThread,
  stopBackgroundTask,
  stripAttachmentPlaceholders,
  THREAD_LIST_PAGE_SIZE,
  usesMobileAgentHttpReply,
  userAnswerResponse,
  userItemFromInput,
  type ApprovalView,
  AGENT_CAPABILITIES,
  CodexRpcError,
  type ItemView,
  type SessionAccessMode,
  type SessionAccessSelection,
  type ClaudeRateLimitSnapshot,
  type QuotaReading,
  type ConversationState,
  type RequestId,
  type SendMode,
  type ServerNotification,
  type ServerRequest,
  type UserInput,
  type TerminalLaunchModel,
  addDraftQuote,
  defaultBrowsePath,
  t, withoutLeadingImages,
  terminalLaunchModel,
  translateMessage,
} from '@qn/codex-client'
import {
  ACCESS_PREFS_STORAGE_KEY,
  accessPreferenceKey,
  latestPlanExit,
  leavePlanPreference,
  restoreAccessPrefs,
  selectAccess,
  type AccessPrefs,
} from './accessPrefs'
import { create } from 'zustand'
import {
  AGENTS,
  agentLabel,
  archivedThreadKey,
  DEFAULT_AGENT,
  enabledAgents,
  exitedAgent,
  mergeThreadSummaries,
  mobileChatEnabled,
  parseMobileAgents,
  pickDefaultAgent,
  recvAgent,
  recvSessionKey,
  sessionKey,
  sessionListConfig,
  hasListedTitle,
  threadKey,
  withLocalTitle,
  type MobileAgentSettings,
  mobileTerminalView,
} from './agents'
import { announceAccountReady } from './accountState'
import { clearAgentAuthCache, parseAgentReadings, targetAuthCache } from './agentAuthCache'
import { useMobilePreferences } from './mobilePreferences'
import { getWindowNativePort, inLaunchSafeMode } from './native'
import { callDevice, devicePreviewMode, getGateway, serverRpc, type Gateway } from './client'
import type { DraftImage } from './composerLogic'
import {
  parsePrefs,
  prefsFor,
  putThreadPrefs,
  threadPrefsKey,
  toModelOptions,
  type ModelList,
  type ModelPrefs,
} from './models'
import { NativeRequestError } from './native'
import {
  applyTargetState,
  availableApprovalDecisions,
  draftKey,
  errorCode,
  friendlyError,
  HOST_KEY_HINT,
  hostKeyMessage,
  isHostKeyError,
  isRecord,
  makeId,
  mobileApprovalReply,
  parentPath,
  parseConnections,
  parseDrafts,
  parseProjects,
  parseSavedChats,
  parseStoredRecord,
  parseTargets,
  toThreadSummaries,
  type Annotation,
  type ChatDraft,
  type MobileApprovalDecision,
  type RepairReason,
  type SavedChat,
  type ThreadSummary,
} from './state'
import {
  isHeartbeat,
  MobileCodexTransport,
  reconnectDelay,
} from './transport'
import { mobileTurnFits, queuedInput, QUEUE_STORAGE_KEY, restoreQueues, type QueuedSend } from './queuedSends'
import { useSkills } from './skills'
import { deliverTerminalEvent } from './terminalEvents'
import type {
  AgentKind,
  Connection,
  ConnectionStatus,
  Credentials,
  FsEntry,
  FsListResult,
  GatewayEvent,
  Project,
  Target,
  TargetStateEvent,
} from './types'
import type { MobileServerCall } from '@qn/codex-client'
import { accessPreference, activeConnection, chatPathUntrusted, currentCwd, isCachedAddress, modelPrefsOf, sameDraftProject, selectedLocalDraftProjectTrusted, selectedSendAddress, sendKey, storedAccess, type SendAddress } from './store/chatState'
import { createSendQueue, type SendActions } from './store/sendQueue'
import { connectSavedTarget, createAgentSessions, disconnectedHostMessage, isRetryableSessionRecovery, isTargetDisconnected, type AgentSessionActions } from './store/agentSessions'
import { createDesktopConnection, STORAGE_ACTIVE, STORAGE_CONNECTIONS, type DesktopConnectionActions, type FormState } from './store/desktopConnection'
import { createFileViewer, type FileViewerActions, type ViewerState } from './store/fileViewer'
import { createMobileQuota, type QuotaActions, type RateLimitEntry } from './store/quota'
import { clearCachedHistory, clearCachedThread, readCachedHistory, saveCachedHistory, type CachedHistory } from './offlineHistory'
import { OFFLINE_DRAFTS_KEY, OFFLINE_DRAFT_SELECTION_KEY, restoreLocalDrafts, type LocalConversationDraft, type PendingDraftSend } from './offlineDrafts'
import { toast } from './toast'
import { readCachedWorkspaceProject, updateWorkspaceProjects, useWorkspace, workspaceProject } from './workspace'
import { createLocalDraftDelivery } from './store/offlineDraftDelivery'

export { releaseEventStream, type FormState } from './store/desktopConnection'
export type { DiffRequest, ViewerState } from './store/fileViewer'
export type { RateLimitEntry } from './store/quota'
export type { QueuedThreadMode } from './store/sendQueue'
export {
  chatPathUntrusted, currentCwd, displayedAccessMode, modelPrefsOf, selectedAccessMode, selectedAccessPreference, selectedCompactionBlockedReason,
  selectedCompactionStarting, selectedPlanReturn, selectedQueuedSends,
} from './store/chatState'

type JsonRecord = Record<string, unknown>

/** 连接失败信息看起来像认证失败（密码错/过期）时，重新弹密码框。 */
const AUTH_ERROR_RE = /auth|认证|密码|password/i
const STORAGE_MODEL_PREFS = 'modelPrefs'
const STORAGE_DESKTOP_MODEL_PREFS = 'desktopModelPrefs'
const STORAGE_DRAFTS = 'chatDrafts'
const STORAGE_SAVED_CHATS = 'savedChats'
const STORAGE_ARCHIVED_THREADS = 'archivedThreads'
// pi 等 Agent 在会话进程启动前返回空模型列表，空列表隔一段时间允许重取。
const EMPTY_MODELS_RETRY_MS = 15_000
const AGENT_SETTINGS_MAX_AGE_MS = 60_000
export type Page = 'connections' | 'form' | 'workspace' | 'targets' | 'projects' | 'threads' | 'chat'

export type CredentialPrompt = { targetId: string; name: string }

export type MissingThread = { desktopId: string; targetId: string; agent: AgentKind; threadId: string; title: string | null }

type TargetAgentAuth = {
  scope: string
  startedAt: number
  manual: boolean
  failed: AgentKind[]
  checking: boolean
  readings: AgentAuthReadings
}

export type DirectoryState = {
  targetId: string
  path: string
  entries: FsEntry[]
  parent: string | null
  /** Windows 目标的盘符，其他目标为空。 */
  drives: string[]
  /** 已勾选的目录完整路径，切换目录时保留。 */
  selected: string[]
  loading: boolean
  error: string | null
  saving: boolean
  confirming?: boolean
}

/** 一个目标上一个 Agent 的会话通道（键 = sessionKey(targetId, agent)）。 */
export type AgentSession = {
  key: string
  targetId: string
  agent: AgentKind
  rpc: CodexRpc
  transport: MobileCodexTransport
  resumedCodexThreads: Set<string>
  loadedThreads: Set<string>
  queueHistoryPending: Set<string>
  state: ConversationState
  opened: boolean
  linkInterrupted?: boolean
  recoveryError?: string
  restartEpoch?: number
  claudeSdk?: boolean
  accessSupported?: boolean
  threadRecovery?: boolean
  backgroundTasksSupported?: boolean
  activeTurnAccess?: Record<string, { turnId: string; mode: SessionAccessMode }>
  opening: boolean
  openError: string | null
  openErrorCode?: string
  lastSeq: number | null
}

export type { SendMode }
type DiscoveredThread = ThreadSummary & { targetId: string; projectId: string }

export type ListedConversation = Pick<ThreadSummary, 'title' | 'preview' | 'agent' | 'id'> & {
  projectId: string
  targetId: string
  from: Page
}

// Show the selected row immediately. Keep the confirmed chat, draft and return route intact until history arrives.
export function pendingConversation(state: AppState): ListedConversation | undefined {
  const opening = state.openingThread
  return opening?.desktopId === state.activeId && opening?.listed?.from === state.page ? opening.listed : undefined
}

type WorkspaceProject = {
  listed?: Pick<ThreadSummary, 'title' | 'preview'>
  project: Project
  projects: Project[]
  threads: ThreadSummary[]
}

export type AppState = FileViewerActions & QuotaActions & SendActions & DesktopConnectionActions & AgentSessionActions & {
  page: Page
  unanimatedNavigation: number
  targetsReturnPage: 'connections' | 'workspace'
  projectsReturnPage: 'targets' | 'workspace'
  chatReturnPage: 'workspace' | 'threads'
  threadsReturnPage: 'workspace' | 'projects'
  booting: boolean
  mock: boolean
  connections: Connection[]
  activeId: string | null
  connectionStatus: Record<string, ConnectionStatus>
  connectionVersionErrors: Record<string, string>
  connectionLatencyMs: Record<string, number | null>
  needsRepair: Record<string, RepairReason>
  form: FormState | null
  credential: CredentialPrompt | null
  directory: DirectoryState | null
  eventsConnected: boolean
  eventsError: string | null
  /** 本次回到前台的时间，后台为 null，启动后还没进过后台时为 0。连接提示据此重新计时。 */
  foregroundSince: number | null
  targets: Target[]
  targetStates: Record<string, TargetStateEvent>
  targetErrors: Record<string, string>
  connectingId: string | null
  projects: Project[]
  projectsLoading: boolean
  selectedTargetId: string | null
  selectedProjectId: string | null
  /** 设置尚未读取时只用 Codex。 */
  agentSettings: MobileAgentSettings | null
  agentAuth: Record<string, TargetAgentAuth | undefined>
  legacyAgentSettings: boolean
  threads: ThreadSummary[]
  archivedThreads: Record<string, true>
  threadsLoading: boolean
  threadsError: string | null
  /** 单个 Agent 打开或列会话失败的提示，不影响其他 Agent。 */
  agentErrors: Partial<Record<AgentKind, string>>
  selectedThreadId: string | null
  cachedConversation: (SendAddress & Omit<CachedHistory, 'thread'>) | null
  selectedLocalDraftId: string | null
  localDrafts: Record<string, LocalConversationDraft>
  openingThread: (SendAddress & { listed?: ListedConversation }) | null
  /** 当前对话（或待建会话）所属 Agent。 */
  selectedAgent: AgentKind
  sessions: Record<string, AgentSession>
  threadAccessModes: AccessPrefs
  models: Record<string, ModelList>
  modelPrefs: Record<string, ModelPrefs>
  rateLimits: Record<string, RateLimitEntry>
  claudeRateLimits: Record<string, ClaudeRateLimitSnapshot>
  quotaReadings: Record<string, QuotaReading>
  cachedQuotaTargets: Target[]
  claudeCosts: Record<string, number>
  viewer: ViewerState | null
  annotations: Annotation[]
  draftKeys: readonly string[]
  draftText: string
  draftImages: readonly DraftImage[]
  approvalSubmitting: Record<string, boolean>
  slowSends?: Record<string, SlowSend>
  sending: boolean
  sendPreviews: Record<string, Extract<ItemView, { kind: 'user' }> & { awaitingFirstEcho?: true }>
  compactingThreads: Record<string, true>
  queuedSends: Record<string, QueuedSend[]>
  /** 已发出、等待 Agent 回显的引导消息，按 sendKey 分组，仅存内存。 */
  backgroundConnectionEnabled: boolean
  error: string | null
  notice: string | null
  /** Codex 找不到历史、无法打开的对话；由悬浮提示常驻显示并提供归档。 */
  missingThread: MissingThread | null

  loadTargets: (reason?: 'reuse' | 'refresh' | 'activate') => Promise<void>
  /** known：本次连接已读到过设置就直接沿用，不等过期重读；电脑上的改动由事件通知。 */
  loadAgentSettings: (reason?: 'known' | 'reuse' | 'refresh' | 'invalidate') => Promise<void>
  loadLastAgentAuth: (targetId: string) => Promise<void>
  detectAgentAuth: (targetId: string, piProvider?: string) => Promise<void>
  requestConnect: (id: string) => void
  submitCredentials: (password: string, remember: boolean) => Promise<void>
  cancelCredentials: () => void
  connect: (id: string, credentials: Credentials) => Promise<void>
  disconnectTarget: (id: string) => Promise<void>
  selectTarget: (id: string) => Promise<void>
  selectProject: (id: string, workspace?: WorkspaceProject) => Promise<void>
  cancelPendingNavigation: () => void
  openDirectory: (targetId?: string) => Promise<void>
  browseDirectory: (path: string) => Promise<void>
  closeDirectory: () => void
  toggleDirectory: (path: string) => void
  confirmDirectory: (confirming: boolean) => void
  chooseDirectory: (trusted: boolean) => Promise<void>
  /**
   * skipFailed：后台刷新（如 turn 完成后）不重试已确认打不开的 Agent，避免反复拉起。
   * untilFirstPage：各 Agent 的首页到达就返回（下拉刷新用），其余分页在后台继续合并。
   */
  refreshThreads: (options?: { skipFailed?: boolean; untilFirstPage?: boolean }) => Promise<void>
  /** manual：下拉刷新，打开目标机上尚未运行的 Agent 读取会话。 */
  /** 终端聊天的首条消息已送达：CLI 写出会话记录前，先用这条消息在列表里占位。 */
  rememberSentThread: (address: SendAddress, cwd: string, text: string) => void
  discoverWorkspaceSessions: (projects: readonly Project[], manual?: boolean, onlyAgent?: AgentKind) => Promise<DiscoveredThread[]>
  newThread: (agent?: AgentKind, workspace?: WorkspaceProject, preset?: AgentPreset, signal?: AbortSignal) => Promise<boolean>
  openLocalDraft: (agent: AgentKind, workspace: WorkspaceProject, preset?: AgentPreset, signal?: AbortSignal) => Promise<boolean>
  openSavedLocalDraft: (id: string, workspace: WorkspaceProject) => boolean
  cancelLocalDraftSend: () => Promise<boolean>
  continueLocalDraftConversation: () => Promise<boolean>
  openThread: (id: string, agent?: AgentKind, workspace?: WorkspaceProject, options?: {
    restoring?: boolean; targetId?: string; refreshing?: boolean; attempt?: number
  }) => Promise<boolean>
  restoreLocalConversation: (chat?: SavedChat) => Promise<boolean>
  loadEarlierHistory: (beforeApply: () => void) => Promise<void>
  readStoragePath: (targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>) => Promise<string | null>
  archiveConversation: (targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>) => Promise<void>
  /** 归档无法打开的对话；目标机也找不到它时改为只在手机上归档。 */
  archiveMissingThread: (missing: MissingThread) => Promise<void>
  clearMissingThread: () => void
  listArchivedConversations: (project: Pick<Project, 'targetId' | 'path'>, options?: {
    signal?: AbortSignal
    onFirstPage?: (threads: ThreadSummary[]) => void
  }) => Promise<{ threads: ThreadSummary[]; error: string | null }>
  restoreConversation: (targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>) => Promise<void>
  /** 返回 'local' 表示目标机不支持原生重命名，由调用方记在本机。 */
  renameConversation: (targetId: string, threadId: string, name: string, agent?: AgentKind) => Promise<'native' | 'local'>
  /** 默认从当前对话分支。字符串指定截止轮次，列表入口直接指定来源对话和项目。 */
  forkConversation: (from?: string | { thread: DiscoveredThread; project: Project }, onOpened?: (id: string) => void) => Promise<boolean>
  setDraftText: (text: string, images?: readonly DraftImage[]) => void
  setDraftSkipTranslation: (skip: boolean) => void
  setAccessMode: (mode: SessionAccessSelection) => void
  /** 读取当前会话轮次外仍在运行的后台任务（打开会话或重连后）。 */
  refreshBackgroundTasks: () => Promise<void>
  /** 停止当前会话的一个后台任务；返回是否已提交。 */
  stopBackgroundTask: (taskId: string) => Promise<boolean>
  interrupt: () => Promise<void>
  respondApproval: (requestId: RequestId, decision: MobileApprovalDecision, guard?: NotificationGuard) => Promise<boolean>
  /** 回答 Agent 的提问（item/tool/requestUserInput）；answers 为空对象表示跳过。 */
  respondUserInput: (requestId: RequestId, answers: Record<string, string[]>, guard?: NotificationGuard) => Promise<boolean>
  loadModels: (targetId: string, agent: AgentKind, force?: boolean) => Promise<void>
  /** 用户手动改选只更新当前会话。 */
  setModelPrefs: (targetId: string, agent: AgentKind, prefs: ModelPrefs, threadId: string | null) => void
  /** 只把选择固定到会话上（发送时使用），不改默认。 */
  rememberThreadPrefs: (targetId: string, agent: AgentKind, threadId: string, prefs: ModelPrefs) => void
  /** 新建 Claude 终端对话的启动模型与强度，取该电脑上 Claude 的新会话默认。 */
  terminalLaunchModel: (desktopId: string, targetId: string) => TerminalLaunchModel
  /** 终端里确认的模型或强度切换，与主聊天发送后一样记为 Claude 的新会话默认。 */
  rememberTerminalModel: (desktopId: string, targetId: string, patch: TerminalLaunchModel) => void
  addAnnotation: (quote: string, comment?: string, expectedDraftKey?: string) => void
  updateAnnotation: (id: string, comment: string) => void
  removeAnnotation: (id: string) => void
  handleGatewayEvent: (event: GatewayEvent) => void
  goBack: () => boolean
  clearError: () => void
  clearNotice: () => void
}

/** 当前目标上启用的 Agent（旧桌面只有 Codex）。 */
export const targetAgents = (state: Pick<AppState, 'agentSettings'>, targetId: string | null): AgentKind[] =>
  targetId ? enabledAgents(state.agentSettings, targetId) : [DEFAULT_AGENT]

/** 已确认打开失败的 Agent；新建会话的默认选择会跳过它们。 */
export const unavailableAgents = (
  state: Pick<AppState, 'sessions'>,
  targetId: string,
  agents: readonly AgentKind[],
): Set<AgentKind> =>
  new Set(
    agents.filter((agent) => {
      const session = state.sessions[sessionKey(targetId, agent)]
      return Boolean(session && !session.opened && !session.opening && session.openError)
    }),
  )

// 兼容旧目标服务的文案。Codex 返回 internal，Claude 和 pi 的错误码也用于其他启动故障。
function isMissingAgentExecutable(message: string | null | undefined): boolean {
  return isMissingPiExecutable(message) || /^未找到 (?:codex 命令：|claude(?: \(|；))/.test(message ?? '')
}

export const defaultAgentFor = (
  state: Pick<AppState, 'agentSettings' | 'sessions'>,
  targetId: string,
): AgentKind => {
  const agents = targetAgents(state, targetId)
  const settings = state.agentSettings
  const preferred = settings?.defaultAgents ? settings.defaultAgents[targetId] : settings?.defaultAgent
  return pickDefaultAgent(preferred, agents, unavailableAgents(state, targetId, agents))
}

let refreshToken = 0
const THREAD_NAVIGATION_TIMEOUT_MS = 30_000
const TARGET_LIST_MAX_AGE_MS = 15_000
type RemovedThreadsListener = (
  desktopId: string, targetId: string, agent: AgentKind, ids: ReadonlySet<string>, reason: 'archive' | 'empty',
) => void
const removedThreadsListeners = new Set<RemovedThreadsListener>()

/** 工作台按增量合并，需显式移除已归档的会话和目标确认的空记录。 */
export function onThreadsRemoved(listener: RemovedThreadsListener): () => void {
  removedThreadsListeners.add(listener)
  return () => { removedThreadsListeners.delete(listener) }
}

type ForkListener = (desktopId: string, thread: { targetId: string; agent: AgentKind; id: string }) => void
const forkListeners = new Set<ForkListener>()

/** 手机创建聊天分支后回调，供会话列表记录分支标记（Claude、pi 的列表不带分支来源）。 */
export function onThreadForked(listener: ForkListener): () => void {
  forkListeners.add(listener)
  return () => { forkListeners.delete(listener) }
}

const notifyThreadForked = (desktopId: string, targetId: string, agent: AgentKind, id: string): void => {
  for (const listener of forkListeners) listener(desktopId, { targetId, agent, id })
}

type LocalThreadListener = (desktopId: string, targetId: string, thread: ThreadSummary) => void
const localThreadListeners = new Set<LocalThreadListener>()

/** 新会话的首条消息已发出、目标机的列表还没返回时回调，工作台据此立即显示这条会话。 */
export function onLocalThread(listener: LocalThreadListener): () => void {
  localThreadListeners.add(listener)
  return () => { localThreadListeners.delete(listener) }
}

type ServerEvtListener = (desktopId: string, targetId: string, name: string, payload: unknown) => void
const serverEvtListeners = new Set<ServerEvtListener>()

/** 订阅当前电脑转发来的目标机 server evt（如共享未读 thread.unread）。 */
export function onServerEvt(listener: ServerEvtListener): () => void {
  serverEvtListeners.add(listener)
  return () => { serverEvtListeners.delete(listener) }
}

type WorkspaceActivityListener = (desktopId: string, targetId: string, agent: AgentKind) => void
const workspaceActivityListeners = new Set<WorkspaceActivityListener>()

export function onWorkspaceActivity(listener: WorkspaceActivityListener): () => void {
  workspaceActivityListeners.add(listener)
  return () => { workspaceActivityListeners.delete(listener) }
}

export type ComposerDraft = ChatDraft & { images?: readonly DraftImage[] }

export function notificationsEnabled(category?: MobileNotificationType) {
  const { chatNotifications, mutedNotifications } = useMobilePreferences.getState()
  return chatNotifications && (!category || !mutedNotifications.includes(category)) && !!getWindowNativePort()
}

// 只读对话和终端面板可能同时挂载，各自只注销自己的可见记录。
const visibleTerminals = new Set<TerminalAddress>()
export function watchVisibleTerminal(address: TerminalAddress) {
  visibleTerminals.add(address)
  if (notificationsEnabled()) mobileAlerts.opened(address)
  return () => { visibleTerminals.delete(address) }
}

export const mobileAlerts = createMobileChatNotifications(({ method, params }) => {
  const port = getWindowNativePort()
  if (!port) return
  if (method === 'notifications.show') {
    const state = useApp.getState()
    const { address } = params
    if (state.foregroundSince !== null && !state.viewer) {
      if ('termId' in address) {
        for (const visible of visibleTerminals) {
          if (visible.desktopId === address.desktopId && visible.targetId === address.targetId && visible.termId === address.termId) return
        }
      } else {
        const selected = selectedSendAddress(state)
        if (state.page === 'chat' && selected && sendKey(selected) === sendKey(address)) return
      }
    }
  }
  if (port.notificationVersion) void callDevice(method, params).catch(() => undefined)
  else if (method === 'notifications.show') void callDevice(method, { body: params.body }).catch(() => undefined)
}, makeId, notificationsEnabled)

/** 读到目标机的终端列表后校准通知基准，列表里已有的结果不再提醒。 */
export const syncTerminalNotifications: typeof mobileAlerts.syncTerminals = (...args) => {
  if (notificationsEnabled()) mobileAlerts.syncTerminals(...args)
}

export const useApp = create<AppState>((set, get, api) => {
  let targetListRead: {
    connection: Connection; epoch: number; streamEpoch: number; beforeEvents: boolean; expiresAt: number; pending?: Promise<void>
  } | undefined
  /** 最近一次读到设置时的连接，事件流重连后失效。 */
  let agentSettingsScope: string | undefined
  let agentSettingsRead: { scope: string; expiresAt: number; pending?: Promise<void> } | undefined
  let threadRefresh: {
    scope: string; agents: AgentKind[]; promise: Promise<void>; firstPages: Promise<void>; controller: AbortController; revision: number
  } | undefined
  /** 会话列表可能已变化（新建、首条消息、轮次结束）时递增；进行中的旧刷新不再被复用。 */
  let threadListRevision = 0
  const workspaceDiscoveries = new Map<string, Promise<ThreadSummary[]>>()
  let navigationEpoch = 0
  let cancelHistoryRetry: (() => void) | undefined
  const beginNavigation = (openingThread: AppState['openingThread'] = null): number => {
    cancelHistoryRetry?.()
    flushDrafts()
    const navigation = ++navigationEpoch
    if (get().openingThread !== openingThread) set({ openingThread })
    return navigation
  }
  let drafts: Record<string, ComposerDraft> = {}
  const sendingDrafts = new Map<string, ComposerDraft>()
  const photoDraftKeys = new Set<string>()
  const noImages: readonly DraftImage[] = []
  let savedChats: Record<string, SavedChat> = {}
  let offlineSelection: Record<string, string> = {}
  const targetLinkEpochs = new Map<string, number>()
  let desktopModelPrefs: Record<string, Record<string, ModelPrefs>> = {}
  const modelLoads = new Map<string, Promise<void>>()
  const completedTurns = new WeakMap<MobileCodexTransport, Set<string>>()
  const approvalFlights = new WeakMap<MobileCodexTransport, Map<RequestId, { threadId: string }>>()
  const archiveFlights = new Set<string>()
  const storageWrites = new Map<string, Promise<void>>()
  /** 已处理过退出计划模式的条目，避免回放或历史读取时又改掉用户之后的选择。 */
  const handledPlanExits = new Set<string>()

  const queueStorageWrite = (key: string, write: () => Promise<void>): Promise<void> => {
    const previous = storageWrites.get(key) ?? Promise.resolve()
    const task = previous.catch(() => undefined).then(write)
    storageWrites.set(key, task)
    void task.catch(() => undefined).finally(() => {
      if (storageWrites.get(key) === task) storageWrites.delete(key)
    })
    return task
  }

  const saveRecord = (key: string, data: unknown): void => {
    const json = JSON.stringify(data)
    void queueStorageWrite(key, () => getGateway().storageSet(key, json))
  }

  const saveAccessPrefs = (threadAccessModes: AccessPrefs): void => {
    set({ threadAccessModes })
    const gateway = getGateway()
    const json = JSON.stringify(threadAccessModes)
    void queueStorageWrite(ACCESS_PREFS_STORAGE_KEY, () => gateway.storageSet(ACCESS_PREFS_STORAGE_KEY, json))
      .catch(() => {
        if (get().threadAccessModes === threadAccessModes) {
          set({ notice: t('无法保存权限设置，本次修改在手机重启后可能丢失。') })
        }
      })
  }

  const clearDesktopAccessPrefs = (desktopId: string): void => {
    const prefix = `[${JSON.stringify(desktopId)},`
    const entries = Object.entries(get().threadAccessModes)
    const remaining = entries.filter(([key]) => !key.startsWith(prefix))
    if (remaining.length !== entries.length) saveAccessPrefs(Object.fromEntries(remaining))
  }

  const writeArchives = (archivedThreads: AppState['archivedThreads']): Promise<void> =>
    getGateway().storageSet(STORAGE_ARCHIVED_THREADS, JSON.stringify(archivedThreads))

  const persistArchives = (): void => {
    void queueStorageWrite(STORAGE_ARCHIVED_THREADS, () => writeArchives(get().archivedThreads))
  }

  const currentDraftKey = (state = get()): string | null => {
    const { activeId, selectedTargetId, selectedProjectId, selectedAgent, selectedThreadId, page } = state
    const conn = activeConnection(state)
    return conn && activeId && selectedTargetId && page === 'chat'
      ? draftKey(activeId, selectedTargetId, selectedProjectId, selectedAgent,
        state.selectedLocalDraftId ? `draft:${state.selectedLocalDraftId}` : selectedThreadId, conn.fp)
      : null
  }

  const composerFields = (key: string | null) => {
    const current = key ? drafts[key] : undefined
    const visible = key && current === sendingDrafts.get(key) ? undefined : current
    return { draftText: visible?.text ?? '', draftImages: visible?.images ?? noImages, annotations: visible?.annotations ?? [] }
  }

  const showDraft = (): void => {
    const state = get()
    const key = currentDraftKey(state)
    const session = state.selectedTargetId && state.sessions[sessionKey(state.selectedTargetId, state.selectedAgent)]
    const flights = session ? approvalFlights.get(session.transport) : undefined
    const approvalSubmitting = Object.fromEntries([...(flights ?? [])]
      .filter(([, flight]) => flight.threadId === state.selectedThreadId)
      .map(([requestId]) => [String(requestId), true]))
    set({ ...composerFields(key), approvalSubmitting })
  }

  let draftTimer: ReturnType<typeof setTimeout> | undefined
  let draftsDirty = false
  let draftWriting = false
  let draftFlushPending = false

  const flushDrafts = (): void => {
    clearTimeout(draftTimer)
    draftTimer = undefined
    if (!draftsDirty) return
    if (draftWriting) {
      draftFlushPending = true
      return
    }
    draftsDirty = false
    draftWriting = true
    // 图片只留在进程内，重启恢复的文字也应去掉这些图片的标签。
    const stored = Object.fromEntries(Object.entries(drafts).flatMap(([key, { text, annotations, images }]) => {
      const body = images?.length ? stripAttachmentPlaceholders(text, images) : text
      return body || annotations.length ? [[key, { text: body, annotations }]] : []
    }))
    // 网页存储同步执行，离开页面时可直接落盘。原生写入期间只保留最新的待写快照。
    void getGateway().storageSet(STORAGE_DRAFTS, JSON.stringify(stored)).catch(() => undefined).finally(() => {
      draftWriting = false
      if (draftFlushPending) {
        draftFlushPending = false
        flushDrafts()
      }
    })
  }

  const persistDrafts = (defer = false, keysChanged = true): void => {
    // 会话栏仅需知道哪些对话存在草稿，输入内容变化时无需重新计算列表。
    if (keysChanged) {
      const keys = Object.keys(drafts)
      const previous = get().draftKeys
      if (keys.length !== previous.length || keys.some((key, index) => key !== previous[index])) set({ draftKeys: keys })
    }
    draftsDirty = true
    if (defer) draftTimer ??= setTimeout(flushDrafts, 250)
    else flushDrafts()
  }

  const saveDraft = (key: string, draft: ComposerDraft, defer = false): void => {
    const existed = Object.hasOwn(drafts, key)
    if (draft.text || draft.annotations.length || draft.images?.length) drafts[key] = draft
    else delete drafts[key]
    photoDraftKeys.delete(key)
    if (draft.images?.length) photoDraftKeys.add(key)
    const evictPhotoDraft = photoDraftKeys.size > 12
    if (evictPhotoDraft) {
      const oldest = photoDraftKeys.values().next().value!
      const { text, annotations, images } = drafts[oldest]!
      const body = stripAttachmentPlaceholders(text, images ?? noImages)
      if (body || annotations.length) drafts[oldest] = { text: body, annotations }
      else delete drafts[oldest]
      photoDraftKeys.delete(oldest)
    }
    persistDrafts(defer, evictPhotoDraft || existed !== Object.hasOwn(drafts, key))
    if (currentDraftKey() === key) set(composerFields(key))
  }

  // 等回执时只从编辑器移走原稿，磁盘上的草稿等送达或入队确认后再清理。
  const hideSendingDraft = (key: string, draft: ComposerDraft): void => {
    sendingDrafts.set(key, draft)
    if (currentDraftKey() === key) set(composerFields(key))
  }

  const finishSendingDraft = (key: string, draft: ComposerDraft, accepted: boolean): void => {
    if (sendingDrafts.get(key) !== draft) return
    sendingDrafts.delete(key)
    const current = drafts[key]
    if (accepted && current === draft) saveDraft(key, { text: '', annotations: [] })
    else if (!accepted && current !== draft) {
      if (!current) saveDraft(key, draft)
      else {
        const merged = mergeDraftInput({ text: draft.text, attachments: draft.images ?? [] },
          { text: current.text, attachments: current.images ?? [] })
        saveDraft(key, { text: merged.text, images: merged.attachments, annotations: [...draft.annotations, ...current.annotations] })
      }
    } else if (currentDraftKey() === key) set(composerFields(key))
  }

  const saveActiveChat = (): void => {
    const { activeId, selectedTargetId, selectedProjectId, selectedThreadId, selectedLocalDraftId, selectedAgent } = get()
    if (!activeId) return
    if (selectedLocalDraftId) offlineSelection[activeId] = selectedLocalDraftId
    else delete offlineSelection[activeId]
    saveRecord(OFFLINE_DRAFT_SELECTION_KEY, offlineSelection)
    if (selectedTargetId && selectedThreadId) {
      savedChats[activeId] = { targetId: selectedTargetId, projectId: selectedProjectId, threadId: selectedThreadId, agent: selectedAgent }
    } else {
      delete savedChats[activeId]
    }
    saveRecord(STORAGE_SAVED_CHATS, savedChats)
  }

  const chatReturnPage = (source: AppState): AppState['chatReturnPage'] => {
    if (source.page === 'chat') return source.chatReturnPage
    return source.page === 'workspace' ? 'workspace' : 'threads'
  }

  const leaveChat = (threads = get().threads): void => {
    const page = get().chatReturnPage
    beginNavigation()
    fileViewer.invalidate()
    set({
      page,
      ...(page === 'workspace' ? { selectedTargetId: null, selectedProjectId: null } : {}),
      selectedThreadId: null,
      selectedLocalDraftId: null,
      cachedConversation: null,
      viewer: null,
      threads,
    })
    showDraft()
    saveActiveChat()
  }

  /** 刚建好、还没发过消息的会话，按 sendKey 记录请求时的项目目录。 */
  const freshThreads = new Map<string, string>()
  /** 已发出首条消息、服务端列表还没返回的会话；列表查到后移除。 */
  const localThreads = new Map<string, { address: SendAddress; summary: ThreadSummary }>()

  /** 首轮结束前 thread/list 可能查不到新会话，发送首条消息时先用本地摘要占位，列表能立即看到。 */
  const rememberLocalThread = (address: SendAddress, input: UserInput[]): void => {
    const key = sendKey(address)
    const cwd = freshThreads.get(key)
    if (cwd === undefined) return
    freshThreads.delete(key)
    addLocalThread(address, cwd, input.flatMap((item) => item.type === 'text' ? [item.text] : []).join('\n'))
  }

  const addLocalThread = (address: SendAddress, cwd: string, message: string): void => {
    const text = withoutLeadingImages(message.trim())
    // 引用批注排在正文前面，标题优先取正文首行。
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
    const now = Date.now()
    const summary: ThreadSummary = {
      id: address.threadId, agent: address.agent, cwd, preview: text.slice(0, 160),
      title: lines.find((line) => !line.startsWith('>')) ?? lines[0] ?? t('未命名对话'),
      createdAt: now, updatedAt: now,
    }
    localThreads.set(sendKey(address), { address, summary })
    threadListRevision += 1
    // 发送途中可能已返回工作台，此时没有选中的项目，由工作台自己按目录归入。
    for (const listener of localThreadListeners) listener(address.desktopId, address.targetId, summary)
    const state = get()
    if (state.activeId !== address.desktopId || state.selectedTargetId !== address.targetId ||
      projectPathKey(currentCwd(state)) !== projectPathKey(cwd)) return
    const listed = state.threads.find((item) => item.id === summary.id && item.agent === summary.agent)
    // 新建后列表可能已先收到这条会话的空白行，用首条消息补上标题，不必等服务端写入摘要。
    if (listed && hasListedTitle(listed)) return
    set({ threads: listed ? state.threads.map((item) => item === listed ? withLocalTitle(item, summary) : item)
      : mergeThreadSummaries([[summary], state.threads]) })
  }

  const changeLocalDrafts = (update: (items: AppState['localDrafts']) => AppState['localDrafts']): Promise<void> =>
    queueStorageWrite(OFFLINE_DRAFTS_KEY, async () => {
      const current = get().localDrafts
      const next = update(current)
      if (next === current) return
      await getGateway().storageSet(OFFLINE_DRAFTS_KEY, JSON.stringify(next))
      set({ localDrafts: next })
    })

  const localSelectionMatches = (item: LocalConversationDraft, state = get()): boolean =>
    state.page === 'chat' && state.activeId === item.desktopId && state.selectedLocalDraftId === item.id

  const showLocalDraft = (item: LocalConversationDraft, workspace: WorkspaceProject): void => {
    const source = get()
    beginNavigation()
    desktopConnection.clearRestore()
    set({ ...workspaceSelection(item.desktopId, workspace), page: 'chat', chatReturnPage: chatReturnPage(source),
      selectedAgent: item.agent, selectedThreadId: null, selectedLocalDraftId: item.id, cachedConversation: null, error: null })
    showDraft()
    saveActiveChat()
  }

  const draftFlights = new Map<string, Promise<void>>()
  const draftRetry = new Map<string, ReturnType<typeof setTimeout>>()
  const draftSaves = new Set<string>()
  const setPendingDraft = (item: LocalConversationDraft, pending: PendingDraftSend | undefined) => changeLocalDrafts((all) => {
    const latest = all[item.id]
    return latest?.pending === item.pending && latest ? { ...all, [item.id]: { ...latest, pending } } : all
  })

  /** 把草稿的访问模式带到新建的会话；计划模式先记原档位，退出或获批后据此恢复。 */
  const rememberDraftAccess = ({ access, preset, planReturn, agent, desktopId, fp, project }: LocalConversationDraft, threadId: string): void => {
    const selection = access ?? preset?.accessMode
    if (!selection || agent === 'pi') return
    const key = accessPreferenceKey({ desktopId, targetId: project.targetId, agent, threadId }, fp)
    const prefs = get().threadAccessModes
    saveAccessPrefs(selectAccess(planReturn ? selectAccess(prefs, key, planReturn) : prefs, key, selection))
  }

  const completeLocalDraft = async (item: LocalConversationDraft, pending: PendingDraftSend, threadId: string, epoch: number): Promise<void> => {
    const navigation = navigationEpoch
    const { id, desktopId, fp, agent, project } = item
    const targetId = project.targetId
    const address = { desktopId, targetId, agent, threadId }
    if (!get().connections.some((conn) => conn.id === desktopId && conn.fp === fp && conn.pairingId === pending.pairingId) ||
      get().needsRepair[desktopId]) return
    if (epoch === desktopConnection.desktopEpoch) {
      freshThreads.set(sendKey(address), project.path)
      rememberLocalThread(address, queuedInput(agent, pending))
      get().rememberThreadPrefs(targetId, agent, threadId, pending.prefs)
      rememberSentModelPrefs(address, pending.prefs)
      rememberDraftAccess(item, threadId)
    }
    const sourceKey = draftKey(desktopId, targetId, project.id, agent, `draft:${id}`, fp)
    if (drafts[sourceKey]) {
      saveDraft(draftKey(desktopId, targetId, project.id, agent, threadId, fp), drafts[sourceKey])
      saveDraft(sourceKey, { text: '', annotations: [] })
    }
    const stillSelected = localSelectionMatches(item)
    if (stillSelected) {
      const threadKey = draftKey(desktopId, targetId, project.id, agent, threadId, fp)
      const echo = get().sessions[sessionKey(targetId, agent)]?.state.threads[threadId]?.items.some((entry) => entry.kind === 'user' && !entry.pending)
      // 回执可能比消息事件先到，切到远端会话时继续显示同一条首发气泡。
      set((state) => ({
        selectedThreadId: threadId, selectedLocalDraftId: null,
        ...(echo ? {} : { sendPreviews: { ...state.sendPreviews,
          [threadKey]: { ...userItemFromInput(pending.sendId, queuedInput(agent, pending)), awaitingFirstEcho: true } } }),
      }))
      showDraft()
      saveActiveChat()
    }
    await changeLocalDrafts((all) => {
      if (all[id]?.pending !== pending) return all
      const next = { ...all }
      delete next[id]
      return next
    })
    const current = get()
    if (stillSelected && navigation === navigationEpoch && !current.openingThread && current.page === 'chat' &&
      current.selectedThreadId === threadId && current.activeId === desktopId &&
      !current.sessions[sessionKey(targetId, agent)]?.state.threads[threadId]?.items.some((entry) => entry.kind === 'user' && !entry.pending)) {
      void current.openThread(threadId, agent, undefined, { refreshing: true, targetId })
    }
  }

  const runLocalDraftSend = createLocalDraftDelivery({
    get, desktopEpoch: () => desktopConnection.desktopEpoch, inBackground: () => desktopConnection.inBackground(),
    agentsForTarget: targetAgents, setPendingDraft, completeLocalDraft,
    rememberCreatedThread: (session, threadId) => {
      if (session.agent === 'codex') session.resumedCodexThreads.add(threadId)
      patchSession(session.key, (current) => current.state.threads[threadId] ? current :
        { ...current, state: loadThread(current.state, { id: threadId, turns: [] }) }, session)
    },
  })

  const resumeLocalDrafts = (attempt = 0): void => {
    const state = get()
    const conn = activeConnection(state)
    if (!conn || !state.eventsConnected || state.needsRepair[conn.id] || desktopConnection.inBackground()) return
    for (const item of Object.values(state.localDrafts)) {
      const { id } = item
      if (item.desktopId !== conn.id || item.fp !== conn.fp || !item.pending || draftFlights.has(id) || draftRetry.has(id)) continue
      if (item.pending.error && (!item.pending.threadId || !item.pending.sendAttempt || !localSelectionMatches(item, state))) continue
      let recheck = false
      const task = runLocalDraftSend(id).catch(async (err: unknown) => {
        const latest = get().localDrafts[id]
        const pending = latest?.pending
        if (!latest || !pending || pending.error || errorCode(err) === 'cancelled') return
        const legacyUnconfirmed = pending.sendAttempt?.via === 'legacy' || (!pending.threadId && pending.createAttempt === 'legacy')
        if (!legacyUnconfirmed && (err instanceof TypeError || isRetryableSessionRecovery(err) ||
          ['operation_pending', 'operation_storage_unavailable'].includes(errorCode(err)))) {
          if (activeConnection(get())?.id === conn.id && get().eventsConnected) {
            draftRetry.set(id, setTimeout(() => { draftRetry.delete(id); resumeLocalDrafts(attempt + 1) }, reconnectDelay(attempt)))
          }
          return
        }
        await setPendingDraft(latest, { ...pending, error: legacyUnconfirmed && isRetryableSessionRecovery(err)
          ? t('发送结果待核对') : friendlyError(err, t('发送失败')) })
        recheck = !!pending.threadId && !!pending.sendAttempt
      }).finally(() => {
        if (draftFlights.get(id) !== task) return
        draftFlights.delete(id)
        if (recheck && localSelectionMatches(item)) resumeLocalDrafts()
      })
      draftFlights.set(id, task)
      void task.catch(() => { if (localSelectionMatches(item)) set({ error: t('无法保存离线消息') }) })
    }
  }

  const openSavedLocalDraft = (id: string, workspace: WorkspaceProject, preparedStream?: number): boolean => {
    const state = get()
    const conn = activeConnection(state)
    const item = state.localDrafts[id]
    if (!conn || state.needsRepair[conn.id] || item?.desktopId !== conn.id || item.fp !== conn.fp) return false
    const { project: saved, agent } = item
    if (saved.id !== workspace.project.id || saved.targetId !== workspace.project.targetId) return false
    // 草稿只记录创建时的项目。重开时沿用当前信任和撤销结果，路径变更时仅保留旧草稿供找回。
    const project = sameDraftProject(saved, workspace.project)
      ? workspace.project : { ...saved, trusted: undefined }
    const projects = workspace.projects.filter((entry) => entry.id !== project.id || entry.targetId !== project.targetId)
    showLocalDraft(item, { ...workspace, project, projects: [...projects, project] })
    if (get().eventsConnected) {
      if (preparedStream !== desktopConnection.eventStreamEpoch) void get().ensureOpen(project.targetId, agent, { waitFor: 'agent' })
      resumeLocalDrafts()
    }
    return true
  }

  /** 把本地占位补进服务端列表；服务端已返回的以服务端为准。 */
  const withLocalThreads = (desktopId: string, targetId: string, cwd: string | undefined, listed: ThreadSummary[]): ThreadSummary[] => {
    const known = new Map(listed.map((item) => [threadKey(item.agent, item.id), item]))
    const path = cwd === undefined ? undefined : projectPathKey(cwd)
    const missing: ThreadSummary[] = []
    const titled = new Map<string, ThreadSummary>()
    for (const [key, { address, summary }] of localThreads) {
      if (address.desktopId !== desktopId || address.targetId !== targetId) continue
      const row = known.get(threadKey(summary.agent, summary.id))
      // 服务端已有正式标题才移除占位；还是空白行时先沿用首条消息作标题。
      if (row && hasListedTitle(row)) localThreads.delete(key)
      else if (row) titled.set(threadKey(row.agent, row.id), withLocalTitle(row, summary))
      else if (path === undefined || projectPathKey(summary.cwd) === path) missing.push(summary)
    }
    const rows = titled.size ? listed.map((item) => titled.get(threadKey(item.agent, item.id)) ?? item) : listed
    return missing.length ? mergeThreadSummaries([missing, rows]) : rows
  }

  /** 首页按电脑查找的会话不经过 withLocalThreads，同样补上首条消息标题。 */
  const withLocalTitles = <T extends ThreadSummary>(desktopId: string, targetId: string, rows: T[]): T[] => rows.map((row) => {
    if (hasListedTitle(row)) return row
    const local = localThreads.get(sendKey({ desktopId, targetId, agent: row.agent, threadId: row.id }))
    return local ? withLocalTitle(row, local.summary) : row
  })

  const renameLocalThread = (targetId: string, agent: AgentKind, threadId: string, title: string): void => {
    for (const entry of localThreads.values()) {
      if (entry.address.targetId === targetId && entry.summary.agent === agent && entry.summary.id === threadId) {
        entry.summary = { ...entry.summary, title }
      }
    }
  }

  const isArchived = (desktopId: string, targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>): boolean =>
    get().archivedThreads[archivedThreadKey(desktopId, targetId, thread)] === true

  const workspaceSelection = (desktopId: string, { project, projects, threads }: WorkspaceProject) => ({
    selectedTargetId: project.targetId,
    selectedProjectId: project.id,
    projects,
    projectsLoading: false,
    threads: threads.filter((thread) => !isArchived(desktopId, project.targetId, thread)),
    threadsLoading: false,
    threadsError: null,
    agentErrors: {},
  })

  const runtimeOf = (address: SendAddress) => get().agentSettings?.agents[address.targetId]?.[address.agent]?.runtimeId

  const saveConversationCache = (address: SendAddress): void => {
    const state = get()
    const conn = activeConnection(state)
    const session = state.sessions[sessionKey(address.targetId, address.agent)]
    const thread = session?.state.threads[address.threadId]
    if (!conn || conn.id !== address.desktopId || state.needsRepair[conn.id] || !thread || !session?.loadedThreads.has(address.threadId) ||
      isArchived(conn.id, address.targetId, { id: address.threadId, agent: address.agent })) return
    void saveCachedHistory(conn, address, thread, runtimeOf(address)).catch(() => undefined)
  }

  const showCachedConversation = async (conn: Connection, address: SendAddress, valid: () => boolean) => {
    const key = sessionKey(address.targetId, address.agent)
    const memory = get().sessions[key]?.state.threads[address.threadId]
    const saved = await readCachedHistory(conn, address, runtimeOf(address)).catch(() => null)
    if (!valid()) return null
    if (!memory?.items.length && !saved) return null
    const session = sessionFor(address.targetId, address.agent)
    if (saved) {
      patchSession(key, (value) => {
        // 审批可能先于正文回放。冲刷增量后再取实时状态，不能用离线页的空请求列表覆盖它。
        const current = value.state.threads[address.threadId]
        if (current?.items.length) return value
        const thread = current
          ? { ...saved.thread, ...current, items: saved.thread.items }
          : saved.thread
        return { ...value, state: { threads: { ...value.state.threads, [address.threadId]: thread } } }
      }, session)
    }
    return { ...address, syncedAt: saved?.syncedAt ?? 0, partial: saved?.partial ?? false, position: saved?.position }
  }

  const recordProjectVisit = async (conn: Connection, { id, targetId, name, path }: Project): Promise<void> => {
    // 最近访问时间写入失败时，仍然可以打开会话。
    await getGateway().rpc(conn, 'projects.save', { id, targetId, name, path }).catch(() => undefined)
  }

  const forgetArchivedChat = (desktopId: string, targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>): void => {
    localThreads.delete(sendKey({ desktopId, targetId, agent: thread.agent, threadId: thread.id }))
    const matches = (chat: SavedChat | null | undefined) =>
      chat?.targetId === targetId && chat.agent === thread.agent && chat.threadId === thread.id
    const current = get()
    const connection = current.connections.find((item) => item.id === desktopId)
    if (connection) {
      void clearCachedThread(connection, { targetId, agent: thread.agent, threadId: thread.id })
      const key = accessPreferenceKey({ desktopId, targetId, agent: thread.agent, threadId: thread.id }, connection.fp)
      if (key in current.threadAccessModes) {
        const next = { ...current.threadAccessModes }
        delete next[key]
        saveAccessPrefs(next)
      }
    }
    if (current.activeId === desktopId) {
      const key = sessionKey(targetId, thread.agent)
      const session = current.sessions[key]
      if (session?.activeTurnAccess?.[thread.id]) {
        const activeTurnAccess = { ...session.activeTurnAccess }
        delete activeTurnAccess[thread.id]
        patchSession(key, (value) => ({ ...value, activeTurnAccess }), session)
      }
      if (matches(desktopConnection.pendingRestore)) desktopConnection.clearRestore()
      if (current.selectedTargetId === targetId) {
        const threads = current.threads.filter((item) => item.agent !== thread.agent || item.id !== thread.id)
        if (current.page === 'chat' && current.selectedAgent === thread.agent && current.selectedThreadId === thread.id) {
          leaveChat(threads)
        } else if (threads.length !== current.threads.length) {
          set({ threads })
        }
      }
    }
    if (matches(savedChats[desktopId])) {
      delete savedChats[desktopId]
      saveRecord(STORAGE_SAVED_CHATS, savedChats)
    }
  }

  const recordArchive = (desktopId: string, targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>): void => {
    const key = archivedThreadKey(desktopId, targetId, thread)
    if (get().archivedThreads[key]) return
    // Claude/pi 的归档存在目标机上，thread/list 已排除归档会话，手机不再另记一份。
    if (thread.agent === 'codex') {
      set({ archivedThreads: { ...get().archivedThreads, [key]: true } })
      persistArchives()
    }
    sendQueue.updateQueue(sendKey({ desktopId, targetId, agent: thread.agent, threadId: thread.id }), () => [])
    forgetArchivedChat(desktopId, targetId, thread)
    for (const listener of removedThreadsListeners) listener(desktopId, targetId, thread.agent, new Set([thread.id]), 'archive')
  }

  /** 旧版只记在手机上的 Claude/pi 归档：补写到目标机后删掉本地记录，电脑端随之隐藏。 */
  const migrateLocalArchives = (desktopId: string, session: AgentSession, threads: readonly ThreadSummary[]): void => {
    for (const thread of threads) {
      const key = archivedThreadKey(desktopId, session.targetId, thread)
      if (!get().archivedThreads[key] || archiveFlights.has(key)) continue
      archiveFlights.add(key)
      void archiveThread(session.rpc, thread.id).then(() => {
        if (get().activeId !== desktopId) return
        const archivedThreads = { ...get().archivedThreads }
        delete archivedThreads[key]
        set({ archivedThreads })
        persistArchives()
      }).catch(() => undefined).finally(() => archiveFlights.delete(key))
    }
  }

  const conversationSession = async (targetId: string, agent: AgentKind, epoch: number) => {
    const ready = await get().ensureOpen(targetId, agent)
    if (epoch !== desktopConnection.desktopEpoch) throw new Error(t('电脑连接已切换'))
    const session = get().sessions[sessionKey(targetId, agent)]
    if (!ready || !session) throw new Error(session?.openError ?? t('对话连接未就绪'))
    return session
  }

  const listVisibleThreads = async (desktopId: string, session: AgentSession, cwd?: string | string[], limit?: number,
    options?: NonNullable<Parameters<typeof listThreads>[3]> & { isCurrent?: () => boolean }) => {
    const before = get().archivedThreads
    const page = await listThreads(session.rpc, cwd, limit, options)
    if (options?.isCurrent && !options.isCurrent()) return []
    const threads = toThreadSummaries(page, session.agent)
    if (session.agent === 'claude' && page.emptySessionIds?.length && get().activeId === desktopId
      && get().sessions[session.key]?.transport === session.transport) {
      const ids = new Set(page.emptySessionIds)
      for (const listener of removedThreadsListeners) listener(desktopId, session.targetId, session.agent, ids, 'empty')
    }
    if (session.agent === 'codex' && get().activeId === desktopId && get().sessions[session.key]?.transport === session.transport) {
      // 归档之后发出的查询可以确认用户已在电脑上恢复会话。
      const restored = threads.map((thread) => archivedThreadKey(desktopId, session.targetId, thread))
        .filter((key) => before[key] && get().archivedThreads[key])
      if (restored.length) {
        const archivedThreads = { ...get().archivedThreads }
        for (const key of restored) delete archivedThreads[key]
        set({ archivedThreads })
        persistArchives()
      }
    }
    if (session.agent !== 'codex' && get().activeId === desktopId) migrateLocalArchives(desktopId, session, threads)
    return threads.filter((thread) => !isArchived(desktopId, session.targetId, thread))
  }

  /** 首页查找会话时按需打开 Agent。目标未就绪时交给就绪后的补查；自动刷新不反复拉起已确认打不开的 Agent。 */
  const openForDiscovery = async (targetId: string, agent: AgentKind, epoch: number, manual: boolean): Promise<AgentSession | null> => {
    const state = get()
    const target = state.targetStates[targetId]
    if (target && target.state !== 'ready') return null
    if (!manual && unavailableAgents(state, targetId, [agent]).size) return null
    // 列表只需已接回的通道。通过 status + attach 发现的 Agent 未必声明访问模式，
    // 无需为这次下拉再做一次 open、attach 和模型预取。
    const existing = state.sessions[sessionKey(targetId, agent)]
    const sdk = mobileTerminalView(state.agentSettings, targetId, agent) === 'sdk'
    if (existing?.opened && !existing.linkInterrupted && !desktopConnection.reconnectTask && !!existing.claudeSdk === sdk) return existing
    if (!(await get().ensureOpen(targetId, agent, { waitFor: 'agent', prefetchModels: false })) || epoch !== desktopConnection.desktopEpoch) return null
    const session = get().sessions[sessionKey(targetId, agent)]
    return session?.opened ? session : null
  }

  const clearArchivedThreads = (desktopId: string): void => {
    const prefix = `[${JSON.stringify(desktopId)},`
    const entries = Object.entries(get().archivedThreads)
    const remaining = entries.filter(([key]) => !key.startsWith(prefix))
    if (entries.length === remaining.length) return
    const archivedThreads = Object.fromEntries(remaining)
    set({ archivedThreads })
    persistArchives()
  }

  const saveModelPrefs = (modelPrefs: Record<string, ModelPrefs>, desktopId = get().activeId): void => {
    if (!desktopId) return
    desktopModelPrefs[desktopId] = modelPrefs
    if (get().activeId === desktopId) set({ modelPrefs })
    saveRecord(STORAGE_DESKTOP_MODEL_PREFS, desktopModelPrefs)
  }

  function rememberSentModelPrefs(address: SendAddress, sent: ModelPrefs, seen?: ModelPrefs['seen']): void {
    const { desktopId, targetId, agent, threadId } = address
    const sessionId = sessionKey(targetId, agent)
    const state = get()
    let table = state.activeId === desktopId ? state.modelPrefs : (desktopModelPrefs[desktopId] ?? {})
    const key = threadPrefsKey(sessionId, threadId)
    const own = table[key]
    // 保留发送以后做的改选，只更新用来与历史对照的配置。
    if (own && seen) table = putThreadPrefs(table, key, { ...own, seen })
    saveModelPrefs({ ...table, [agent]: sent }, desktopId)
  }

  const removeSavedDesktopState = (id: string): void => {
    void clearCachedHistory(id)
    delete offlineSelection[id]
    saveRecord(OFFLINE_DRAFT_SELECTION_KEY, offlineSelection)
    void changeLocalDrafts((drafts) => Object.fromEntries(Object.entries(drafts).filter(([, item]) => item.desktopId !== id)))
    delete savedChats[id]
    delete desktopModelPrefs[id]
    for (const key of sendingDrafts.keys()) if (key.startsWith(`[${JSON.stringify(id)},`)) sendingDrafts.delete(key)
    for (const key of Object.keys(drafts)) {
      if (!key.startsWith(`[${JSON.stringify(id)},`)) continue
      delete drafts[key]
      photoDraftKeys.delete(key)
    }
    saveRecord(STORAGE_SAVED_CHATS, savedChats)
    saveRecord(STORAGE_DESKTOP_MODEL_PREFS, desktopModelPrefs)
    persistDrafts()
    clearArchivedThreads(id)
    clearDesktopAccessPrefs(id)
    sendQueue.discardDesktopQueue(id)
  }

  // 每个会话对象各自缓冲流式增量（见 createDeltaBuffer），按 key 记录当前会话的缓冲；
  // 任何会话写入前先冲刷，保证写入顺序与到达顺序一致。
  const deltaBuffers = new Map<string, ReturnType<typeof createDeltaBuffer>>()

  const patchSession = (key: string, update: (session: AgentSession) => AgentSession, source?: AgentSession): void => {
    deltaBuffers.get(key)?.flush(key)
    writeSession(key, update, source)
  }

  const writeSession = (key: string, update: (session: AgentSession) => AgentSession, source?: AgentSession): void => {
    set((state) => {
      const session = state.sessions[key]
      if (!session || (source && session.transport !== source.transport)) return state
      const next = update(session)
      return next === session ? state : { sessions: { ...state.sessions, [key]: next } }
    })
  }

  /** 计划获批后切回选计划模式前的档位；服务端不发模式变化通知。 */
  const leavePlan = (address: SendAddress): void => {
    const connection = get().connections.find((item) => item.id === address.desktopId)
    if (!connection) return
    const prefs = get().threadAccessModes
    const next = leavePlanPreference(prefs, accessPreferenceKey(address, connection.fp))
    if (next === prefs) return
    saveAccessPrefs(next)
    // 本轮开始时记下的计划档位已经过期。
    patchSession(sessionKey(address.targetId, address.agent), (value) => {
      if (value.activeTurnAccess?.[address.threadId]?.mode !== 'plan') return value
      const activeTurnAccess = { ...value.activeTurnAccess }
      delete activeTurnAccess[address.threadId]
      return { ...value, activeTurnAccess }
    })
  }

  /** 离开期间电脑端批准过计划（没收到完成通知）时，读到的历史里会多出一条已完成的退出计划条目。 */
  const reconcilePlanExit = (address: SendAddress): void => {
    const pref = storedAccess(get(), address)
    if (typeof pref !== 'object') return
    const view = get().sessions[sessionKey(address.targetId, address.agent)]?.state.threads[address.threadId]
    const latest = latestPlanExit(view?.items)
    if (!latest || latest === pref.seenExit || handledPlanExits.has(latest)) return
    handledPlanExits.add(latest)
    leavePlan(address)
  }

  /** 分支不继承单独提升的权限，并记录从历史继承来的计划批准。 */
  const rememberBranchAccess = (source: SendAddress, threadId: string, items: readonly ItemView[] | undefined): SessionAccessSelection => {
    const state = get()
    const connection = state.connections.find((item) => item.id === source.desktopId)
    if (!connection) return 'inherit'
    const previous = storedAccess(state, source)
    const defaults = state.agentSettings?.globalAccessModes
    const mode = accessForBranch(source.agent, defaults, accessPreference(state, source) ?? 'inherit')
    if (mode === 'inherit') return mode
    const key = accessPreferenceKey({ ...source, threadId }, connection.fp)
    const back = typeof previous === 'object' ? accessForBranch(source.agent, defaults, previous.back) : 'inherit'
    const prefs = mode === 'plan' ? { ...state.threadAccessModes, [key]: back } : state.threadAccessModes
    saveAccessPrefs(selectAccess(prefs, key, mode, latestPlanExit(items)))
    return mode
  }

  const readBackgroundTasks = async (session: AgentSession, threadId: string): Promise<void> => {
    const before = get().sessions[session.key]?.state.threads[threadId]?.backgroundTasks
    try {
      const tasks = await listBackgroundTasks(session.rpc, threadId)
      patchSession(session.key, (value) => {
        const state = applyBackgroundTaskList(value.state, threadId, tasks, before)
        return state === value.state ? value : { ...value, state }
      }, session)
    } catch {
      // 旧版目标服务没有这个方法，等实时通知即可。
    }
  }

  const resetSessions = (): void => {
    freshThreads.clear()
    localThreads.clear()
    useSkills.getState().invalidate()
    for (const session of Object.values(get().sessions)) {
      session.rpc.dispose()
      session.transport.dispose()
    }
    agentSessions.clearOpening()
    desktopConnection.clearReconnectTask()
    targetLinkEpochs.clear()
    quota.clear()
    sendQueue.resetFlights()
    set({ compactingThreads: {}, agentAuth: {} })
  }

  const serverReq = async (targetId: string, request: MobileServerCall): Promise<unknown> => {
    const conn = activeConnection(get())
    if (!conn) throw new Error(t('尚未选择电脑'))
    const epoch = desktopConnection.desktopEpoch
    try {
      return await serverRpc(conn, { targetId, ...request })
    } catch (err) {
      desktopConnection.markRepairError(conn, epoch, err)
      throw err
    }
  }

  async function refreshAgentAuth(targetId: string, manual: boolean, selectedProvider?: string) {
    const epoch = desktopConnection.desktopEpoch
    await get().loadAgentSettings('reuse')
    const state = get()
    const conn = activeConnection(state)
    if (epoch !== desktopConnection.desktopEpoch || !conn || !state.eventsConnected || state.targetStates[targetId]?.state !== 'ready') return
    const agents = targetAgents(state, targetId)
    const prefs = state.agentSettings?.agents[targetId]
    const provider = piModelProvider(state.models[sessionKey(targetId, 'pi')]?.models.find(model => model.isDefault)?.model)
    const scope = JSON.stringify([conn.id, conn.fp, targetId, agents.map(agent => [agent, prefs?.[agent]?.runtimeId]), provider])
    const previous = state.agentAuth[targetId]
    const same = previous?.scope === scope ? previous : undefined
    const startedAt = Date.now()
    if (same && (same.checking || (startedAt - same.startedAt < 2_000 && (!manual || same.manual)))) return

    const cache = targetAuthCache(conn, targetId, prefs)
    const readings = { ...cache.read(), ...same?.readings }
    const failed = new Set(same?.failed)
    const attempt: TargetAgentAuth = { scope, startedAt, manual, checking: true, readings, failed: [...failed] }
    set({ agentAuth: { ...state.agentAuth, [targetId]: attempt } })
    const isCurrent = () => get().agentAuth[targetId] === attempt
    const next = { ...readings }
    if (!manual) {
      try {
        const snapshot = parseAgentReadings(await getGateway().rpc(conn, 'mobile.agentAuth', { id: targetId }))
        if (!isCurrent()) return
        for (const agent of agents) {
          const row = snapshot[agent]
          if (!row || (agent === 'pi' && provider && row.provider !== provider)) continue
          if (row.status === 'unknown') failed.add(agent)
          else {
            next[agent] = row
            failed.delete(agent)
          }
        }
      } catch {
        if (!isCurrent()) return
        // 旧网关或快照暂不可读时，继续使用本地记录，缺项走目标检测。
      }
    }

    await Promise.all(agents.map(async (agent) => {
      const current = next[agent]
      const wanted = agent === 'pi' ? provider ?? selectedProvider ?? current?.provider : undefined
      if (agent === 'pi' && !wanted) return
      const matches = current && current.provider === wanted && current.status !== 'unknown'
      if (!manual && (matches || failed.has(agent))) return
      const status = await readAgentAuthStatus(() => serverReq(targetId, {
        method: 'agent.authStatus', params: { agent, ...(wanted ? { provider: wanted } : {}), ...(manual ? { force: true } : {}) },
      }))
      if (status === 'unknown') {
        failed.add(agent)
        if (matches) return
      } else failed.delete(agent)
      next[agent] = { status, ...(wanted ? { provider: wanted } : {}) }
    }))
    if (!isCurrent()) return
    cache.save(next)
    set({ agentAuth: { ...get().agentAuth, [targetId]: { ...attempt, checking: false, readings: next, failed: [...failed] } } })
  }

  const quota = createMobileQuota({
    getState: get,
    setState: set,
    desktopEpoch: () => desktopConnection.desktopEpoch,
    eventStreamEpoch: () => desktopConnection.eventStreamEpoch,
    targetLinkEpoch: (targetId) => targetLinkEpochs.get(targetId),
    inBackground: () => desktopConnection.inBackground(),
    pauseQueues: (scope, message) => sendQueue.pauseQueues(scope, message),
    queueStorageWrite,
  })
  const fileViewer = createFileViewer({ getState: get, setState: set }, currentCwd, serverReq)

  const sessionFor = (targetId: string, agent: AgentKind): AgentSession => {
    const key = sessionKey(targetId, agent)
    const existing = get().sessions[key]
    if (existing) return existing

    const epoch = desktopConnection.desktopEpoch
    const conn = activeConnection(get())!
    const transport = new MobileCodexTransport(
      targetId,
      async (msg) => {
        if (epoch !== desktopConnection.desktopEpoch) throw new Error(t('电脑连接已切换'))
        // agent 直接放进 params：网关与 backend 都按 params.agent 路由，旧桌面会忽略它。
        const current = activeConnection(get()) ?? conn
        try {
          if (isRecord(msg) && msg.method === 'turn/start' && isRecord(msg.params)) {
            const { mobileAccessMode: access, ...params } = msg.params
            if (isRecord(access)) {
              return await getGateway().rpc(current, 'mobile.turn.start', {
                targetId, agent, ...access, msg: { ...msg, params }, replyViaHttp: true,
              })
            }
            return await getGateway().rpc(current, 'codex.send', { targetId, agent, msg, replyViaHttp: true })
          }
          if (isRecord(msg) && typeof msg.method === 'string' && usesMobileAgentHttpReply(msg.method)) {
            return await getGateway().rpc(current, 'codex.send', { targetId, agent, msg, replyViaHttp: true })
          }
          return await getGateway().rpc(current, 'codex.send', { targetId, agent, msg })
        } catch (err) {
          desktopConnection.markRepairError(current, epoch, err)
          if (epoch === desktopConnection.desktopEpoch && ['access_mode_changed', 'access_settings_unavailable'].includes(errorCode(err))) {
            void get().loadAgentSettings('invalidate')
          }
          throw err
        }
      },
      agent,
    )
    const rpc = new CodexRpc(transport, { timeoutMs: 30_000 })
    const session: AgentSession = {
      key,
      targetId,
      agent,
      rpc,
      transport,
      resumedCodexThreads: new Set(),
      loadedThreads: new Set(),
      queueHistoryPending: new Set(),
      state: emptyState(),
      opened: false,
      opening: false,
      openError: null,
      lastSeq: null,
    }
    // 换了新会话对象（重连等）时丢弃旧会话还没写入的增量。
    deltaBuffers.get(key)?.drop(key)
    const deltas = createDeltaBuffer((_, list) => {
      if (epoch !== desktopConnection.desktopEpoch) return
      writeSession(key, (current) => ({ ...current, state: list.reduce(applyNotification, current.state) }), session)
    })
    deltaBuffers.set(key, deltas)
    set((state) => ({ sessions: { ...state.sessions, [key]: session } }))

    rpc.onNotification((notification: ServerNotification) => {
      if (epoch !== desktopConnection.desktopEpoch) return
      // 流式增量没有副作用，先缓冲、定时合并写入，避免手机 WebView 每个增量都整页重渲染。
      if (isStreamDelta(notification)) {
        deltas.push(key, notification)
        return
      }
      const rawParams: unknown = notification.params
      const params = isRecord(rawParams) ? rawParams : null
      const method = (notification as unknown as JsonRecord).method
      if (agent === 'pi' && quota.policy.observeLegacyTurn(key, notification)) void get().refreshPiQuota(targetId)
      if (agent === 'codex' && quota.policy.observeLegacyTurn(key, notification)) {
        void get().refreshRateLimits(targetId)
      }
      const resolutionId = method === 'serverRequest/resolved' ? params?.requestId ?? params?.id : null
      const resolved = typeof resolutionId === 'string' || typeof resolutionId === 'number' ? resolutionId : null
      if (resolved !== null) approvalFlights.get(transport)?.delete(resolved)
      const selected = get()
      const currentThreadId = selected.selectedThreadId
      const visibleResolution = resolved !== null && currentThreadId !== null
        && selected.selectedTargetId === targetId && selected.selectedAgent === agent
        && selected.sessions[key]?.state.threads[currentThreadId]?.pendingApprovals.some((item) => item.requestId === resolved)
      patchSession(key, (current) => ({
        ...current,
        state: resolved !== null ? resolveServerRequest(current.state, resolved) : applyNotification(current.state, notification),
      }), session)
      sendQueue.confirmSteer({ desktopId: conn.id, targetId, agent }, notification)
      if (method === REPLY_TRANSLATION_METHOD && params?.status === 'ready' && typeof params.threadId === 'string' &&
        !agentSessions.isRecovering(key) && !get().sessions[key]?.linkInterrupted) {
        saveConversationCache({ desktopId: conn.id, targetId, agent, threadId: params.threadId })
      }
      if (method === 'turn/completed' && typeof params?.threadId === 'string') {
        const address = { desktopId: conn.id, targetId, agent, threadId: params.threadId }
        sendQueue.scheduleSteerCheck(address)
        if (!agentSessions.isRecovering(key) && !get().sessions[key]?.linkInterrupted) saveConversationCache(address)
        const draft = selected.selectedLocalDraftId ? selected.localDrafts[selected.selectedLocalDraftId] : undefined
        if (draft?.pending?.error && draft.pending.threadId === address.threadId && draft.project.targetId === targetId && draft.agent === agent) {
          resumeLocalDrafts()
        }
      }
      // 另一端或本机批准了计划，访问模式切回选计划模式前的档位。
      const planExit = completedPlanExit(notification)
      if (planExit && !handledPlanExits.has(planExit.itemId)) {
        handledPlanExits.add(planExit.itemId)
        leavePlan({ desktopId: conn.id, targetId, agent, threadId: planExit.threadId })
      }
      if (agent === 'codex') {
        quota.onCodexNotification(targetId, notification)
        if (typeof params?.threadId === 'string') {
          if (method === 'thread/closed' || method === 'thread/deleted') {
            session.resumedCodexThreads.delete(params.threadId)
            session.loadedThreads.delete(params.threadId)
            if (method === 'thread/deleted') void clearCachedThread(conn, { targetId, agent, threadId: params.threadId })
          }
        }
      }
      if (method === 'thread/name/updated' && typeof params?.threadName === 'string' &&
        typeof params.threadId === 'string' && get().selectedTargetId === targetId) {
        const { threadId, threadName } = params
        renameLocalThread(targetId, agent, threadId, threadName)
        set(({ threads }) => ({ threads: threads.map(item => item.agent === agent && item.id === threadId ? { ...item, title: threadName } : item) }))
      }
      if (method === 'thread/reverted' && typeof params?.threadId === 'string') session.loadedThreads.delete(params.threadId)
      // Claude/pi 的 server 同样发出归档通知，电脑端归档后手机也要随之隐藏。
      if (method === 'thread/archived' && typeof params?.threadId === 'string') {
        session.resumedCodexThreads.delete(params.threadId)
        session.loadedThreads.delete(params.threadId)
        recordArchive(conn.id, targetId, { id: params.threadId, agent })
      }
      if (method === 'thread/unarchived' && get().selectedTargetId === targetId) {
        void get().refreshThreads({ skipFailed: true })
      }
      if (method === 'turn/completed') {
        const turn = isRecord(params?.turn) ? params.turn : null
        const turnId = turn?.id ?? params?.turnId
        if (typeof turnId === 'string') {
          const turns = completedTurns.get(transport) ?? new Set<string>()
          turns.add(turnId)
          if (turns.size > 1024) {
            const oldest = turns.values().next().value
            if (oldest !== undefined) turns.delete(oldest)
          }
          completedTurns.set(transport, turns)
        }
        if (typeof params?.threadId === 'string' && !agentSessions.isRecovering(key) && !get().sessions[key]?.linkInterrupted
          && get().sessions[key]?.state.threads[params.threadId]?.status !== 'running') {
          const address = { desktopId: conn.id, targetId, agent, threadId: params.threadId }
          if (turn?.status === 'completed') void sendQueue.flushQueue(address)
          else if (turn?.status !== 'interrupted' || !sendQueue.isReplacing(sendKey(address))) {
            // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
            sendQueue.pauseQueue(sendKey(address), '上一轮未完成，队列已暂停')
          }
        }
      } else if (method === 'error' && !agentSessions.isRecovering(key) && !get().sessions[key]?.linkInterrupted
        && typeof params?.threadId === 'string' && params.willRetry !== true
        && get().sessions[key]?.state.threads[params.threadId]?.status !== 'running') {
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        sendQueue.pauseQueue(sendKey({ desktopId: conn.id, targetId, agent, threadId: params.threadId }), '上一轮未完成，队列已暂停')
      }
      if (visibleResolution) {
        set((state) => {
          const approvalSubmitting = { ...state.approvalSubmitting }
          delete approvalSubmitting[String(resolved)]
          return { approvalSubmitting }
        })
      }
      // Claude 和 pi 的会话进程就绪后会广播新的模型表。
      if (method === 'qingcode/models/updated') void get().loadModels(targetId, agent, true)
      if (agent === 'claude' && method === 'account/rateLimits/updated') {
        const snapshot = pickClaudeSnapshot(notification)
        if (snapshot) quota.applyClaude(conn.id, targetId, snapshot)
      } else if (agent === 'claude' && method === 'thread/tokenUsage/updated') {
        const threadId = params?.threadId
        const turnId = params?.turnId
        const cost = isRecord(params?.tokenUsage) ? params.tokenUsage.estimatedCostUsd : null
        if (typeof threadId === 'string' && typeof turnId === 'string' && typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
          const costKey = JSON.stringify([targetId, threadId])
          set((state) => ({
            claudeCosts: { ...state.claudeCosts, [costKey]: cost },
          }))
        }
      }
      if (method === 'turn/completed' || method === 'thread/started') {
        threadListRevision += 1
        if (get().selectedTargetId === targetId) void get().refreshThreads({ skipFailed: true })
      }
    })
    rpc.onServerRequest((request: ServerRequest) => {
      // 审批只入队等用户点；手机端任何路径都不自动应答（docs/agent-adapters.md R7）。
      patchSession(key, (current) => ({
        ...current,
        state: applyServerRequest(current.state, request),
      }), session)
    })
    return session
  }

  const clearPendingApprovals = (session: AgentSession): void => {
    approvalFlights.get(session.transport)?.clear()
    patchSession(session.key, (value) => ({
      ...value,
      state: {
        threads: Object.fromEntries(
          Object.entries(value.state.threads).map(([id, thread]) => [id, { ...thread, pendingApprovals: [] }]),
        ),
      },
    }), session)
    if (get().selectedTargetId === session.targetId && get().selectedAgent === session.agent) {
      set({ approvalSubmitting: {} })
    }
  }

  const reconcilePendingApprovals = (session: AgentSession, pending: Set<RequestId>): void => {
    const flights = approvalFlights.get(session.transport)
    const selected = get()
    const visible = selected.selectedTargetId === session.targetId && selected.selectedAgent === session.agent
    const submitting = { ...selected.approvalSubmitting }
    let changed = false
    for (const [id, flight] of flights ?? []) {
      if (pending.has(id)) continue
      flights?.delete(id)
      if (visible && flight.threadId === selected.selectedThreadId) {
        delete submitting[String(id)]
        changed = true
      }
    }
    patchSession(session.key, (value) => {
      const stale = new Set(Object.values(value.state.threads).flatMap(({ pendingApprovals }) =>
        pendingApprovals.filter(({ requestId }) => !pending.has(requestId)).map(({ requestId }) => requestId)))
      return stale.size ? { ...value, state: [...stale].reduce(resolveServerRequest, value.state) } : value
    }, session)
    if (changed) set({ approvalSubmitting: submitting })
  }

  /** 对所选 Agent 仍未决的请求提交回复，由 resolved 事件或回放快照收尾。 */
  const replyServerRequest = async (
    requestId: RequestId,
    check: (approval: ApprovalView, agent: AgentKind) => string | null,
    build: (approval: ApprovalView) => unknown,
    guard?: NotificationGuard,
  ): Promise<boolean> => {
    const state = get()
    const { selectedTargetId, selectedThreadId, selectedAgent, sessions, approvalSubmitting } = state
    const address = selectedSendAddress(state)
    if (address && isCachedAddress(state, address)) return false
    const submittingKey = String(requestId)
    if (!selectedTargetId || !selectedThreadId || approvalSubmitting[submittingKey]) return false
    const session = sessions[sessionKey(selectedTargetId, selectedAgent)]
    const approval = session?.state.threads[selectedThreadId]?.pendingApprovals.find((item) => item.requestId === requestId)
    if (!session || !approval) return false
    const invalid = check(approval, selectedAgent)
    if (invalid) {
      set({ error: invalid })
      return false
    }
    const flight = { threadId: selectedThreadId }
    const flights = approvalFlights.get(session.transport) ?? new Map<RequestId, typeof flight>()
    if (flights.has(requestId)) return false
    flights.set(requestId, flight)
    approvalFlights.set(session.transport, flights)
    const epoch = desktopConnection.desktopEpoch
    const navigation = navigationEpoch
    const isCurrent = () => epoch === desktopConnection.desktopEpoch && navigation === navigationEpoch
    let acknowledged = false
    set({ approvalSubmitting: { ...approvalSubmitting, [submittingKey]: true }, error: null })
    try {
      const desktopId = get().activeId
      if (!desktopId || !(await desktopConnection.waitForEvents(desktopId, isCurrent))) {
        if (isCurrent()) set({ error: t('事件连接已断开') })
        return false
      }
      await agentSessions.waitForRecovery(session.key)
      if (!isCurrent() || flights.get(requestId) !== flight) return false
      const current = get().sessions[session.key]
      if (!get().eventsConnected || current?.transport !== session.transport || !current.opened || current.linkInterrupted) {
        set({ error: t('对话连接已断开，操作时会尝试重新连接') })
        return false
      }
      const pending = current.state.threads[selectedThreadId]?.pendingApprovals
      const latest = pending?.find((item) => item.requestId === requestId)
      if (!latest || (guard && (!notificationsEnabled() || get().foregroundSince === null || guard.raw !== JSON.stringify(latest.raw)))) return false
      await session.transport.respond(approval.requestId, build(approval), guard)
      acknowledged = true
      // HTTP 确认网关收到响应。桌面也可能先处理，等目标服务同步待处理状态。
      return true
    } catch (err) {
      if (!isCurrent()) return false
      const pending = get().sessions[session.key]?.state.threads[selectedThreadId]?.pendingApprovals
      if (!pending?.some((item) => item.requestId === requestId)) return true
      set({ error: friendlyError(err, t('提交审批失败')) })
      return false
    } finally {
      if (!acknowledged && flights.get(requestId) === flight) {
        flights.delete(requestId)
        const current = get()
        if (epoch === desktopConnection.desktopEpoch && current.selectedTargetId === selectedTargetId
          && current.selectedAgent === selectedAgent && current.selectedThreadId === selectedThreadId) {
          const updated = { ...current.approvalSubmitting }
          delete updated[submittingKey]
          set({ approvalSubmitting: updated })
        }
      }
    }
  }

  const sendQueue = createSendQueue({
    getState: get,
    setState: set,
    epochs: {
      get desktop() { return desktopConnection.desktopEpoch },
      get stream() { return desktopConnection.eventStreamEpoch },
      get navigation() { return navigationEpoch },
    },
    inBackground: () => desktopConnection.inBackground(),
    reconnecting: () => desktopConnection.reconnectTask !== null,
    queueStorageWrite,
    drafts: { key: currentDraftKey, get: (key) => drafts[key], save: saveDraft,
      hide: hideSendingDraft, finish: finishSendingDraft, show: showDraft, saveActiveChat },
    patchSession,
    withSession: (targetId, agent, nav, waitFor) => agentSessions.withSession(targetId, agent, nav, waitFor),
    waitForEvents: (desktopId, isCurrent) => desktopConnection.waitForEvents(desktopId, isCurrent),
    reloadConversation: (session, threadId, isCurrent) => agentSessions.reloadConversation(session, threadId, isCurrent),
    waitForRecovery: (key) => agentSessions.waitForRecovery(key),
    retryQueueHistory: (conn, session, threadId) => agentSessions.retryQueueHistory(conn, session, threadId),
    flushDeltas: (key) => deltaBuffers.get(key)?.flush(key),
    turnCompleted: (session, turnId) => completedTurns.get(session.transport)?.has(turnId) === true,
    isArchived,
    rememberBranchAccess,
    isFreshThread: (key) => freshThreads.has(key),
    rememberFreshThread: (key, cwd) => { freshThreads.set(key, cwd) },
    rememberLocalThread,
    rememberForkedThread: (address, threadId) => notifyThreadForked(address.desktopId, address.targetId, address.agent, threadId),
    rememberSentModelPrefs,
    selectSentThread: (threadId) => {
      const opened = beginNavigation()
      desktopConnection.clearRestore()
      set({ selectedThreadId: threadId, error: null })
      showDraft()
      saveActiveChat()
      return opened
    },
  })

  async function hydrateDesktopState(gateway: Gateway): Promise<boolean> {
    try {
      const optional = (key: string) => gateway.storageGet(key).catch(() => null)
      const [webSession, raw, active, legacyPrefs, prefs, storedDrafts, chats, archives, queues, accessPrefs, local, selection] = await Promise.all([
        gateway.browser?.readSession(),
        gateway.browser ? null : gateway.storageGet(STORAGE_CONNECTIONS),
        gateway.browser ? null : gateway.storageGet(STORAGE_ACTIVE),
        optional(STORAGE_MODEL_PREFS),
        optional(STORAGE_DESKTOP_MODEL_PREFS),
        optional(STORAGE_DRAFTS),
        optional(STORAGE_SAVED_CHATS),
        optional(STORAGE_ARCHIVED_THREADS),
        optional(QUEUE_STORAGE_KEY),
        optional(ACCESS_PREFS_STORAGE_KEY),
        optional(OFFLINE_DRAFTS_KEY),
        optional(OFFLINE_DRAFT_SELECTION_KEY),
      ])
      const connections = webSession ? [webSession] : parseConnections(raw)
      const selected = webSession?.id ?? active
      const activeId = connections.some((item) => item.id === selected) ? selected : null
      drafts = parseDrafts(storedDrafts)
      savedChats = parseSavedChats(chats)
      offlineSelection = Object.fromEntries(Object.entries(parseStoredRecord(selection)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      desktopModelPrefs = Object.fromEntries(Object.entries(parseStoredRecord(prefs))
        .map(([id, value]) => [id, parsePrefs(JSON.stringify(value))]))
      if (activeId && !prefs && legacyPrefs) {
        desktopModelPrefs[activeId] = parsePrefs(legacyPrefs)
        saveRecord(STORAGE_DESKTOP_MODEL_PREFS, desktopModelPrefs)
      }
      const archivedThreads = Object.fromEntries(Object.entries(parseStoredRecord(archives))
        .flatMap(([key, value]) => value === true ? [[key, true] as const] : []))
      set({ connections, archivedThreads, draftKeys: Object.keys(drafts), queuedSends: restoreQueues(queues, connections, archivedThreads), localDrafts: restoreLocalDrafts(local, connections),
        threadAccessModes: restoreAccessPrefs(accessPrefs, connections, archivedThreads), booting: false, error: null })
      if (activeId) {
        const resume = webSession ? browserReload(webSession) : null
        if (resume?.chat) savedChats[activeId] = resume.chat
        const page = webSession ? (resume || webSession.hubDeviceId ? 'workspace' : 'connections') : devicePreviewMode() ? 'connections' : 'workspace'
        const restore = webSession ? !!resume?.chat : page === 'workspace' && !inLaunchSafeMode()
        if (resume?.chat) delete offlineSelection[activeId]
        await get().activate(activeId, page, { startup: true, restore })
      }
      else void get().refreshStatuses('reuse')
      return true
    } catch (err) {
      set({ booting: false, error: friendlyError(err, t('读取本地连接失败')) })
      return false
    }
  }

  const agentSessions = createAgentSessions({
    getState: get,
    setState: set,
    connection: () => desktopConnection,
    navigationEpoch: () => navigationEpoch,
    targetLinkEpoch: (targetId) => targetLinkEpochs.get(targetId),
    sessionFor,
    patchSession,
    clearPendingApprovals,
    readClaudeQuota: quota.readClaude,
    conversationRecovered: (address) => {
      const state = get()
      if (isCachedAddress(state, address)) {
        const opening = state.openingThread
        if (opening && sendKey(opening) === sendKey(address)) set({ cachedConversation: null, openingThread: null, error: null })
        else set({ cachedConversation: null })
      }
      saveConversationCache(address)
    },
    reconcilePlanExit,
    scheduleSteerCheck: sendQueue.scheduleSteerCheck,
    pendingQueueAddresses: sendQueue.pendingQueueAddresses,
    pauseQueue: sendQueue.pauseQueue,
    resumeQueue: sendQueue.resumeQueue,
  })

  // 工作台切换设备时不打开上次的聊天页。原网关尚未接管的队列也要接回对应通道，先核对轮次再续发。
  const resumeConnectedQueue = async (address: SendAddress): Promise<void> => {
    const { desktopId, targetId, agent, threadId } = address
    const state = get()
    const conn = activeConnection(state)
    const key = sessionKey(targetId, agent)
    const queueKey = sendKey(address)
    if (!conn || conn.id !== desktopId) return
    if (desktopConnection.inBackground() || state.page !== 'workspace' || state.sessions[key]?.state.threads[threadId] ||
      !state.queuedSends[queueKey]?.some((item) => !item.relayAccepted)) {
      sendQueue.resumeQueue(address)
      return
    }
    const restoring = desktopConnection.pendingRestore
    if (inLaunchSafeMode() || (restoring?.targetId === targetId && restoring.agent === agent && restoring.threadId === threadId)) return
    const epoch = desktopConnection.desktopEpoch
    const stream = desktopConnection.eventStreamEpoch
    const current = () => epoch === desktopConnection.desktopEpoch && stream === desktopConnection.eventStreamEpoch &&
      get().eventsConnected && activeConnection(get())?.fp === conn.fp && !desktopConnection.inBackground()
    await Promise.all([get().loadTargets('reuse'), get().loadAgentSettings('reuse')])
    if (!current()) return
    const latest = get()
    const target = latest.targets.find((item) => item.id === targetId)
    if (!target || isTargetDisabled(target) || (!latest.agentSettings && !latest.legacyAgentSettings) ||
      !targetAgents(latest, targetId).includes(agent) || !mobileChatEnabled(latest.agentSettings, targetId, agent) ||
      isArchived(desktopId, targetId, { agent, id: threadId }) || !latest.queuedSends[queueKey]?.length || latest.queuedSends[queueKey]?.[0]?.error) return
    const session = await openForDiscovery(targetId, agent, epoch, false)
    if (!session || !current() || session.linkInterrupted || agentSessions.isRecovering(key) || session.queueHistoryPending.has(threadId)) return
    if (!session.loadedThreads.has(threadId)) {
      session.queueHistoryPending.add(threadId)
      const loaded = await agentSessions.reloadConversation(session, threadId, current)
      if (!current()) return
      if (!loaded) {
        agentSessions.retryQueueHistory(conn, session, threadId)
        return
      }
    }
    sendQueue.resumeQueue(address)
  }

  const desktopConnection = createDesktopConnection({
    getState: get,
    setState: set,
    subscribe: api.subscribe,
    navigationEpoch: () => navigationEpoch,
    beginNavigation,
    noImages,
    queueStorageWrite,
    hydrate: hydrateDesktopState,
    savedChat: (id) => savedChats[id],
    modelPrefs: (id) => desktopModelPrefs[id],
    saveSavedChats: () => saveRecord(STORAGE_SAVED_CHATS, savedChats),
    clearSavedChat: (id) => { delete savedChats[id] },
    clearDesktopAccessPrefs,
    clearArchivedThreads,
    removeSavedDesktopState,
    resetSessions,
    invalidateViewer: fileViewer.invalidate,
    invalidateThreadRefresh: () => {
      refreshToken += 1
      threadRefresh?.controller.abort()
      threadRefresh = undefined
    },
    isArchived,
    targetAgents,
    pauseQueues: sendQueue.pauseQueues,
    discardDesktopQueue: sendQueue.discardDesktopQueue,
    handOffQueues: sendQueue.handOffQueues,
    syncQueues: sendQueue.syncQueues,
    resumeQueue: (address) => { void resumeConnectedQueue(address) },
    flushDrafts,
    takeBackQueues: sendQueue.takeBackQueues,
    hasVersionedQueue: sendQueue.hasVersionedQueue,
    pendingQueueAddresses: sendQueue.pendingQueueAddresses,
    detachQuota: (key) => quota.policy.detach(key),
    restoreQuotaReadings: quota.restoreReadings,
    removeQuotaReadings: quota.removeReadings,
  })

  api.subscribe((state, previous) => {
    if (state.eventsConnected && (!previous.eventsConnected || state.activeId !== previous.activeId ||
      (!!state.selectedLocalDraftId && state.selectedLocalDraftId !== previous.selectedLocalDraftId) ||
      state.targetStates !== previous.targetStates || state.agentSettings !== previous.agentSettings)) resumeLocalDrafts()
  })
  if (typeof window !== 'undefined') window.addEventListener('qn-resume', () => resumeLocalDrafts())

  return {
    page: 'connections',
    unanimatedNavigation: 0,
    targetsReturnPage: 'workspace',
    projectsReturnPage: 'workspace',
    chatReturnPage: 'threads',
    threadsReturnPage: 'projects',
    booting: true,
    mock: false,
    connections: [],
    activeId: null,
    connectionStatus: {},
    connectionVersionErrors: {},
    connectionLatencyMs: {},
    needsRepair: {},
    form: null,
    credential: null,
    directory: null,
    eventsConnected: false,
    eventsError: null,
    foregroundSince: 0,
    targets: [],
    targetStates: {},
    targetErrors: {},
    connectingId: null,
    projects: [],
    projectsLoading: false,
    selectedTargetId: null,
    selectedProjectId: null,
    agentSettings: null,
    agentAuth: {},
    legacyAgentSettings: false,
    threads: [],
    archivedThreads: {},
    threadsLoading: false,
    threadsError: null,
    agentErrors: {},
    selectedThreadId: null,
    selectedLocalDraftId: null,
    localDrafts: {},
    cachedConversation: null,
    openingThread: null,
    selectedAgent: DEFAULT_AGENT,
    sessions: {},
    threadAccessModes: {},
    models: {},
    modelPrefs: {},
    rateLimits: {},
    claudeRateLimits: {},
    quotaReadings: {},
    cachedQuotaTargets: [],
    claudeCosts: {},
    viewer: null,
    annotations: [],
    draftKeys: [],
    draftText: '',
    draftImages: noImages,
    approvalSubmitting: {},
    sending: false,
    sendPreviews: {},
    compactingThreads: {},
    queuedSends: {},
    backgroundConnectionEnabled: true,
    error: null,
    notice: null,
    missingThread: null,

    ...desktopConnection.actions,

    loadTargets: (reason = 'refresh') => {
      const conn = activeConnection(get())
      if (!conn) return Promise.resolve()
      const epoch = desktopConnection.desktopEpoch
      const streamEpoch = desktopConnection.eventStreamEpoch
      const previous = targetListRead
      // 激活电脑时事件流可能还没接通，期间的目标就绪事件不会补发。接通后重新核对，避免跳过运行中的会话。
      const beforeEvents = reason === 'activate' && !get().eventsConnected
      if (previous?.connection === conn && previous.epoch === epoch && previous.streamEpoch === streamEpoch &&
        !(previous.beforeEvents && get().eventsConnected)) {
        if (previous.pending) return previous.pending
        if (reason === 'reuse' && previous.expiresAt > Date.now()) return Promise.resolve()
      }
      const read: NonNullable<typeof targetListRead> = { connection: conn, epoch, streamEpoch, beforeEvents, expiresAt: 0 }
      const beforeRequest = get().targetStates
      targetListRead = read
      read.pending = (async () => {
        try {
          const result = await getGateway().rpc<unknown>(conn, 'targets.list', {})
          if (targetListRead !== read || epoch !== desktopConnection.desktopEpoch || streamEpoch !== desktopConnection.eventStreamEpoch || get().needsRepair[conn.id]) return
          const targets = parseTargets(result)
          read.expiresAt = Date.now() + TARGET_LIST_MAX_AGE_MS
          set((state) => ({
            targets, cachedQuotaTargets: [],
            targetStates: mergeTargetListStates(state.targetStates, beforeRequest, targets),
            connectionStatus: { ...state.connectionStatus, [conn.id]: 'online' },
          }))
        } catch (err) {
          if (targetListRead !== read || epoch !== desktopConnection.desktopEpoch) return
          desktopConnection.markRepairError(conn, epoch, err)
          if (streamEpoch === desktopConnection.eventStreamEpoch && get().eventsConnected) {
            set({ error: friendlyError(err, t('读取目标列表失败')) })
          }
        }
      })().finally(() => { read.pending = undefined })
      return read.pending
    },

    loadAgentSettings: (reason = 'refresh') => {
      const conn = activeConnection(get())
      if (!conn) return Promise.resolve()
      const epoch = desktopConnection.desktopEpoch
      const streamEpoch = desktopConnection.eventStreamEpoch
      const scope = JSON.stringify([conn.id, epoch, streamEpoch])
      if (reason === 'known' && agentSettingsScope === scope && get().agentSettings) return Promise.resolve()
      if (reason !== 'invalidate' && agentSettingsRead?.scope === scope) {
        if (agentSettingsRead.pending) return agentSettingsRead.pending
        if (reason !== 'refresh' && agentSettingsRead.expiresAt > Date.now()) return Promise.resolve()
      }
      // 设置变更通知可能晚于旧请求发出，此时必须重查并丢弃旧结果。
      const read: NonNullable<typeof agentSettingsRead> = { scope, expiresAt: 0 }
      agentSettingsRead = read
      const priorQueueSession = get().agentSettings?.queueSession
      const isCurrent = () => agentSettingsRead === read && epoch === desktopConnection.desktopEpoch &&
        streamEpoch === desktopConnection.eventStreamEpoch && get().activeId === conn.id
      read.pending = (async () => {
        try {
          const result = await getGateway().rpc<unknown>(conn, 'mobile.agents', {})
          if (!isCurrent()) return
          const agentSettings = parseMobileAgents(result)
          if (agentSettings) {
            const currentQueueSession = get().agentSettings?.queueSession
            // 设置回包可能晚于收回回执，保留回执已轮换的代发会话。
            if (agentSettings.queueSession === priorQueueSession && currentQueueSession) agentSettings.queueSession = currentQueueSession
            read.expiresAt = Date.now() + AGENT_SETTINGS_MAX_AGE_MS
            agentSettingsScope = scope
            set({ agentSettings, legacyAgentSettings: agentSettings.globalAccessModes === undefined })
          }
        } catch (err) {
          if (!isCurrent()) return
          // 旧桌面版本没有 mobile.agents：短期内复用 Codex 降级结果。
          if (['forbidden', 'unknown_method', 'method_not_found', '-32601'].includes(errorCode(err))) {
            read.expiresAt = Date.now() + AGENT_SETTINGS_MAX_AGE_MS
            set({ agentSettings: null, legacyAgentSettings: true })
          }
          desktopConnection.markRepairError(conn, epoch, err)
        }
      })().finally(() => {
        read.pending = undefined
        // 旧读取的调用方也等到同一连接上更新的设置就绪。
        if (agentSettingsRead !== read && agentSettingsRead?.scope === scope) return agentSettingsRead.pending
      })
      return read.pending
    },

    loadLastAgentAuth: (targetId) => refreshAgentAuth(targetId, false),
    detectAgentAuth: (targetId, provider) => refreshAgentAuth(targetId, true, provider),

    requestConnect: (id) => {
      const target = get().targets.find((item) => item.id === id)
      if (!target) return
      if (isTargetDisabled(target)) {
        set({ notice: t('目标已禁用，请在电脑的连接设置中启用。') })
        return
      }
      if (target.kind === 'ssh' && target.auth.kind === 'password') {
        // 电脑上已保存密码时直接连（backend 合并已保存凭据）；认证失败再弹框让用户重输。
        if (!target.hasSavedSecret) {
          set({ credential: { targetId: id, name: target.name } })
          return
        }
        void get().connect(id, {}).then(() => {
          const info = get().targetStates[id]
          if (info?.state === 'error' && AUTH_ERROR_RE.test(info.detail ?? '')) {
            set({ credential: { targetId: id, name: target.name } })
          }
        })
        return
      }
      void get().connect(id, {})
    },

    submitCredentials: async (password, remember) => {
      const prompt = get().credential
      if (!prompt) return
      const saving = remember && Boolean(password)
      await get().connect(prompt.targetId, {
        ...(password ? { password } : {}),
        ...(saving ? { remember: true } : {}),
      })
      // 记住成功后刷新目标列表，让"已保存密码"立即生效，下次不再弹框。
      if (saving && get().targetStates[prompt.targetId]?.state !== 'error') {
        targetListRead = undefined
        void get().loadTargets()
      }
    },

    cancelCredentials: () => set({ credential: null }),

    connect: async (id, credentials) => {
      if (isTargetDisabled(get().targets.find((target) => target.id === id))) return
      const conn = activeConnection(get())
      if (!conn) {
        set({ error: t('尚未选择电脑') })
        return
      }
      const epoch = desktopConnection.desktopEpoch
      set((state) => {
        const errors = { ...state.targetErrors }
        delete errors[id]
        return {
          connectingId: id,
          credential: null,
          targetErrors: errors,
          targetStates: applyTargetState(state.targetStates, { id, state: 'connecting' }),
        }
      })
      try {
        // SSH 部署 + 电脑端指纹确认可能超过默认 40s，单独放宽等待。
        await getGateway().rpc(conn, 'target.connect', { id, ...credentials }, undefined, 120_000)
      } catch (err) {
        if (epoch !== desktopConnection.desktopEpoch) return
        desktopConnection.markRepairError(conn, epoch, err)
        if (errorCode(err) === 'target_disabled') {
          set({ notice: friendlyError(err, t('目标已禁用，请在电脑的连接设置中启用。')) })
          void get().loadTargets()
          return
        }
        if (isTargetDisabled(get().targets.find((target) => target.id === id))) return
        const message = hostKeyMessage(err, t('连接失败'))
        set((state) => ({
          targetErrors: { ...state.targetErrors, [id]: message },
          targetStates: applyTargetState(state.targetStates, { id, state: 'error', detail: message }),
          notice: isHostKeyError(err) ? HOST_KEY_HINT : null,
        }))
      } finally {
        if (epoch === desktopConnection.desktopEpoch && get().connectingId === id) set({ connectingId: null })
      }
    },

    disconnectTarget: async (id) => {
      const conn = activeConnection(get())
      if (!conn) return
      const epoch = desktopConnection.desktopEpoch
      try {
        await getGateway().rpc(conn, 'target.disconnect', { id })
        if (epoch !== desktopConnection.desktopEpoch) return
        set((state) => ({ targetStates: applyTargetState(state.targetStates, { id, state: 'idle' }) }))
        quota.clearClaude(id)
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        sendQueue.pauseQueues([conn.id, id], '目标连接中断，队列已暂停')
      } catch (err) {
        if (epoch !== desktopConnection.desktopEpoch) return
        desktopConnection.markRepairError(conn, epoch, err)
        set({ notice: friendlyError(err, t('断开失败')) })
      }
    },

    selectTarget: async (id) => {
      const state = get()
      const conn = activeConnection(state)
      if (!conn) return
      const navigation = beginNavigation()
      desktopConnection.clearRestore()
      const epoch = desktopConnection.desktopEpoch
      const isCurrent = () => epoch === desktopConnection.desktopEpoch && navigation === navigationEpoch && get().selectedTargetId === id
      set({
        selectedTargetId: id,
        selectedProjectId: null,
        selectedThreadId: null,
        projects: [],
        projectsLoading: true,
        threads: [],
        agentErrors: {},
        page: 'projects',
        projectsReturnPage: state.page === 'targets' ? 'targets' : 'workspace',
      })
      showDraft()
      saveActiveChat()
      void get().loadAgentSettings('reuse')
      try {
        const result = await getGateway().rpc<unknown>(conn, 'projects.list', { targetId: id })
        if (!isCurrent()) return
        set({ projects: parseProjects(result), projectsLoading: false })
      } catch (err) {
        if (!isCurrent()) return
        desktopConnection.markRepairError(conn, epoch, err)
        set({ projectsLoading: false, error: friendlyError(err, t('读取项目列表失败')) })
      }
    },

    selectProject: async (id, workspace) => {
      const source = get()
      const conn = activeConnection(source)
      const project = workspace?.project ?? source.projects.find((item) => item.id === id)
      if (!conn || !project) return
      beginNavigation()
      desktopConnection.clearRestore()
      const changedTarget = source.selectedTargetId !== project.targetId
      set({
        selectedProjectId: id,
        selectedThreadId: null,
        threads: [],
        threadsError: null,
        agentErrors: {},
        ...(workspace ? workspaceSelection(conn.id, workspace) : {}),
        threadsLoading: true,
        page: 'threads',
        threadsReturnPage: source.page === 'workspace' ? 'workspace' : 'projects',
        error: null,
      })
      showDraft()
      saveActiveChat()
      if (changedTarget) void get().loadAgentSettings('reuse')
      await Promise.all([get().refreshThreads(), recordProjectVisit(conn, project)])
    },

    cancelPendingNavigation: () => {
      beginNavigation()
      desktopConnection.clearRestore()
    },

    openDirectory: async (targetId = get().selectedTargetId ?? undefined) => {
      const conn = activeConnection(get())
      if (!conn || !targetId) return
      const epoch = desktopConnection.desktopEpoch
      const directory: DirectoryState = { targetId, path: '', entries: [], parent: null, drives: [], selected: [], loading: true, error: null, saving: false }
      set({ directory })
      if (!get().agentSettings) void get().loadAgentSettings('reuse')
      try {
        const home = await serverRpc<{ path: string; drives?: string[] }>(conn, {
          targetId,
          method: 'fs.home',
          params: {},
        })
        if (epoch !== desktopConnection.desktopEpoch || get().directory !== directory) return
        set({ directory: { ...directory, drives: home.drives ?? [] } })
        const start = defaultBrowsePath(home)
        await get().browseDirectory(start)
        if (epoch !== desktopConnection.desktopEpoch) return
        // 默认起点不可读时退回主目录；用户已进入其他目录或关闭弹窗时不处理。
        const opened = get().directory
        if (start !== home.path && opened?.targetId === targetId && opened.path === start && opened.error) await get().browseDirectory(home.path)
      } catch (err) {
        if (epoch !== desktopConnection.desktopEpoch || get().directory !== directory) return
        desktopConnection.markRepairError(conn, epoch, err)
        set({ directory: { ...directory, loading: false, error: friendlyError(err, t('读取主目录失败')) } })
      }
    },

    browseDirectory: async (path) => {
      const conn = activeConnection(get())
      const current = get().directory
      if (!conn || !current || current.saving) return
      const { targetId } = current
      const epoch = desktopConnection.desktopEpoch
      const pending = { ...current, path, parent: parentPath(path), loading: true, error: null }
      set({ directory: pending })
      try {
        const result = await serverRpc<FsListResult>(conn, {
          targetId,
          method: 'fs.list',
          params: { path, dirsOnly: true },
        })
        if (epoch !== desktopConnection.desktopEpoch || get().directory !== pending) return
        const entries = Array.isArray(result.entries) ? result.entries : []
        set({
          directory: {
            ...pending,
            path: typeof result.path === 'string' && result.path ? result.path : path,
            entries: entries.filter((entry) => entry.kind === 'dir' || entry.kind === 'symlink'),
            loading: false,
          },
        })
      } catch (err) {
        if (epoch !== desktopConnection.desktopEpoch || get().directory !== pending) return
        desktopConnection.markRepairError(conn, epoch, err)
        set({
          directory: {
            ...pending,
            entries: [],
            loading: false,
            error: friendlyError(err, t('读取目录失败')),
          },
        })
      }
    },

    closeDirectory: () => set({ directory: null }),

    toggleDirectory: (path) => {
      const directory = get().directory
      if (!directory || directory.loading || directory.saving) return
      const selected = directory.selected.includes(path)
        ? directory.selected.filter((item) => item !== path)
        : [...directory.selected, path]
      set({ directory: { ...directory, selected, error: null } })
    },

    confirmDirectory: (confirming) => {
      const directory = get().directory
      if (!directory?.path || directory.loading || directory.saving) return
      set({ directory: { ...directory, confirming } })
    },

    chooseDirectory: async (trusted) => {
      const state = get()
      const conn = activeConnection(state)
      const dir = state.directory
      const canTrust = state.agentSettings?.projectTrustOnAdd === true
      if (!conn || !dir?.confirming || !dir.path || dir.loading || dir.saving || (trusted && !canTrust)) return
      const { targetId } = dir
      const fromWorkspace = state.page === 'workspace'
      const epoch = desktopConnection.desktopEpoch
      const pending = { ...dir, saving: true, error: null }
      set({ directory: pending })
      const paths = dir.selected.length ? dir.selected : [dir.path]
      const added: Project[] = []
      const failed: string[] = []
      let failure: unknown
      for (const path of paths) {
        try {
          const saved = canTrust
            ? await getGateway().rpc<unknown>(conn, 'mobile.projects.add', { targetId, path, trusted })
            : await getGateway().rpc<unknown>(conn, 'projects.save', { targetId, path, hidden: false })
          const [project] = parseProjects([saved])
          if (!project || project.targetId !== targetId || (isRecord(saved) && saved.hidden === true)) throw new Error(t('添加项目失败'))
          added.push(project)
        } catch (err) {
          failed.push(path)
          failure ??= err
        }
        if (epoch !== desktopConnection.desktopEpoch) return
      }
      if (added.length) {
        updateWorkspaceProjects(conn, added)
        if (!fromWorkspace && get().selectedTargetId === targetId) {
          const ids = new Set(added.map(({ id }) => id))
          set((state) => ({ projects: [...state.projects.filter(({ id }) => !ids.has(id)), ...added] }))
        }
      }
      if (failed.length) desktopConnection.markRepairError(conn, epoch, failure)
      if (get().directory !== pending) return
      if (failed.length) {
        set({ directory: { ...pending, selected: failed, saving: false, error: `${friendlyError(failure, t('添加项目失败'))}\n${failed.join('\n')}` } })
        return
      }
      // 工作台直接添加后保留主机筛选和列表位置；原主机页单选时仍进入新项目。
      if (fromWorkspace || added.length > 1) {
        set({ directory: null })
        toast(t('已添加 {count} 个项目', { count: added.length }), { tone: 'ok' })
        return
      }
      set({ directory: null, selectedProjectId: added[0]!.id, threads: [], agentErrors: {}, page: 'threads', threadsReturnPage: 'projects' })
      await get().refreshThreads()
    },

    ...agentSessions.actions,

    refreshThreads: (options) => {
      const { activeId, selectedProjectId, selectedTargetId: targetId } = get()
      if (!activeId || !targetId) {
        threadRefresh?.controller.abort()
        threadRefresh = undefined
        refreshToken += 1
        set({ threads: [], threadsLoading: false, threadsError: null, agentErrors: {} })
        return Promise.resolve()
      }
      const cwd = currentCwd(get()) || undefined
      const all = targetAgents(get(), targetId)
      const skipped = options?.skipFailed ? unavailableAgents(get(), targetId, all) : new Set<AgentKind>()
      const agents = all.filter((agent) => !skipped.has(agent))
      const scope = JSON.stringify([activeId, targetId, selectedProjectId, cwd])
      const inFlight = threadRefresh
      const sameScope = () => get().activeId === activeId && get().selectedTargetId === targetId &&
        get().selectedProjectId === selectedProjectId && (currentCwd(get()) || undefined) === cwd
      // 列表在旧请求发出后又有变化（如刚发出首条消息）时，等它结束再补拉一次，避免要手动刷新两次。
      if (inFlight?.scope === scope) {
        if (inFlight.revision === threadListRevision && agents.every((agent) => inFlight.agents.includes(agent))) {
          return options?.untilFirstPage ? inFlight.firstPages : inFlight.promise
        }
        return inFlight.promise.then(() => { if (sameScope()) return get().refreshThreads(options) })
      }
      inFlight?.controller.abort()
      const controller = new AbortController()
      const token = ++refreshToken
      const isCurrent = () => token === refreshToken && sameScope()
      // 每个 Agent 收到首页或读完（含失败）即算到达；Codex 的后续分页较慢，下拉刷新不必等完。
      const arrived: Array<() => void> = []
      const firstPages = Promise.all(agents.map(() => new Promise<void>((resolve) => { arrived.push(resolve) }))).then(() => undefined)
      // 读取失败或暂未打开时沿用正在显示的行，避免一次抖动把整组会话清空，重新进入页面后看不到。
      const shownRows = (agent: AgentKind) => isCurrent() ? get().threads.filter((row) => row.agent === agent) : []
      type AgentThreads = { agent: AgentKind; threads: ThreadSummary[]; error: string | null }
      const readAgentThreads = async (agent: AgentKind, onFirstPage: () => void): Promise<AgentThreads> => {
        if (!(await get().ensureOpen(targetId, agent, { waitFor: 'agent' }))) {
          const message = get().sessions[sessionKey(targetId, agent)]?.openError
          if (isMissingAgentExecutable(message)) return { agent, threads: [], error: null }
          return { agent, threads: shownRows(agent), error: message ?? t('{agent} 未就绪', { agent: agentLabel(agent) }) }
        }
        const session = get().sessions[sessionKey(targetId, agent)]
        if (!session) return { agent, threads: shownRows(agent), error: t('{agent} 未就绪', { agent: agentLabel(agent) }) }
        const pages: ThreadSummary[][] = []
        try {
          const threads = await listVisibleThreads(activeId, session, cwd, undefined, {
            signal: controller.signal,
            // Claude 和 pi 的旧版单页接口没有游标，需保留整页。
            ...(agent === 'codex' ? { pageSize: THREAD_LIST_PAGE_SIZE } : {}),
            onPage: (page) => {
              if (!isCurrent()) return
              const threads = toThreadSummaries(page, agent)
                .filter((thread) => !isArchived(activeId, targetId, thread))
              // pages 保留服务端原样，最终由 withLocalThreads 判断占位能否移除。
              pages.push(threads)
              if (pages.length === 1) {
                const listed = new Set(threads.map(({ id }) => id))
                set((state) => ({
                  threads: mergeThreadSummaries([withLocalTitles(activeId, targetId, threads),
                    state.threads.filter((row) => row.agent !== agent || !listed.has(row.id))]),
                }))
                onFirstPage()
              }
            },
          })
          return { agent, threads, error: null }
        } catch (err) {
          // 超时或中途失败时，已读到的分页加上正在显示的行，不把还没读到的会话当成已删除。
          const listed = pages.flat()
          const ids = new Set(listed.map(({ id }) => id))
          const threads = mergeThreadSummaries([listed, shownRows(agent).filter((row) => !ids.has(row.id))])
          return { agent, threads, error: friendlyError(err, t('加载对话列表失败')) }
        }
      }
      const promise = Promise.resolve().then(async () => {
        if (!isCurrent()) return
        const previousErrors = get().agentErrors
        set({ threadsLoading: true, threadsError: null })
        // 各 Agent 并行打开并读取各自的会话列表。未安装的 Agent 直接跳过。
        const results = await Promise.all(agents.map(async (agent, index) => {
          try {
            return await readAgentThreads(agent, arrived[index]!)
          } finally {
            arrived[index]!()
          }
        }))
        if (!isCurrent()) return
        const agentErrors: Partial<Record<AgentKind, string>> = {}
        const kept: ThreadSummary[][] = []
        for (const agent of skipped) {
          const openError = get().sessions[sessionKey(targetId, agent)]?.openError
          if (isMissingAgentExecutable(openError)) continue
          kept.push(shownRows(agent))
          const previous = previousErrors[agent] ?? openError
          if (previous) agentErrors[agent] = previous
        }
        for (const result of results) if (result.error) agentErrors[result.agent] = result.error
        const allFailed = skipped.size === 0 && results.length > 0 && results.every((result) => result.error !== null && !result.threads.length)
        set({
          threads: withLocalThreads(activeId, targetId, cwd, mergeThreadSummaries([...results.map((result) => result.threads), ...kept]))
            .filter((thread) => !isArchived(activeId, targetId, thread)),
          threadsLoading: false,
          agentErrors,
          threadsError: allFailed
            ? results.map((result) => t('{name}：{message}', {
                name: agentLabel(result.agent), message: translateMessage(result.error ?? ''),
              })).join('\n')
            : null,
        })
      }).finally(() => {
        for (const resolve of arrived) resolve()
        if (threadRefresh?.promise === promise) threadRefresh = undefined
      })
      threadRefresh = { scope, agents, promise, firstPages, controller, revision: threadListRevision }
      return options?.untilFirstPage ? firstPages : promise
    },

    rememberSentThread: addLocalThread,

    discoverWorkspaceSessions: async (projects, manual = false, onlyAgent) => {
      const conn = activeConnection(get())
      if (!conn || get().page !== 'workspace' || !get().eventsConnected || !projects.length) return []
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return []
      const epoch = desktopConnection.desktopEpoch
      const streamEpoch = desktopConnection.eventStreamEpoch
      const navigation = navigationEpoch
      const isCurrent = () => {
        const state = get()
        return epoch === desktopConnection.desktopEpoch && streamEpoch === desktopConnection.eventStreamEpoch && navigation === navigationEpoch
          && state.page === 'workspace' && state.eventsConnected && activeConnection(state) === conn
      }
      const candidates = new Map<string, Map<string, Project>>()
      for (const project of projects) {
        const paths = candidates.get(project.targetId) ?? new Map<string, Project>()
        paths.set(projectPathKey(project.path), project)
        candidates.set(project.targetId, paths)
      }
      // 下拉刷新时调用方并行重读设置，先按已知设置查找，设置有变化时由调用方补查。
      await get().loadAgentSettings(manual ? 'known' : 'reuse')
      if (!isCurrent()) return []
      const discovery = await Promise.allSettled([...candidates].flatMap(([targetId, paths]) => {
        const linkEpoch = targetLinkEpochs.get(targetId)
        const pathKeys = [...paths.keys()].sort()
        const cwds = [...paths.values()].map((project) => project.path)
        return targetAgents(get(), targetId).filter((agent) => !onlyAgent || agent === onlyAgent).map(async (agent) => {
          const key = sessionKey(targetId, agent)
          const currentSession = get().sessions[key]
          const restartEpoch = currentSession?.restartEpoch
          const config = () => sessionListConfig(get().agentSettings, targetId, agent)
          const initialConfig = config()
          const isTargetCurrent = () => initialConfig === config() && isCurrent() && linkEpoch === targetLinkEpochs.get(targetId)
            && restartEpoch === get().sessions[key]?.restartEpoch
          // Claude 默认只读会话元数据，打开不会启动 CLI，但 daemon 对它总是报告未运行，只接已运行的 Agent 会漏掉电脑上的会话。
          // 下拉刷新、切换设备和重选当前设备时，未运行的 Codex 和 pi 也一并打开。
          const opens = manual || agent === 'claude'
          // 活动触发的读取独立于进入工作台时已发出的查询，后者可能在新轮次保存前取到了旧时间。
          const reuse = currentSession?.opened && !currentSession.linkInterrupted && !desktopConnection.reconnectTask
          const scope = JSON.stringify([conn.id, epoch, streamEpoch, navigation, targetId, linkEpoch, agent, restartEpoch,
            initialConfig, pathKeys, onlyAgent, opens || reuse])
          let pending = workspaceDiscoveries.get(scope)
          if (!pending) {
            // 项目列表返回后仍可触发刷新，同范围的会话查找共用已发出的请求。
            pending = (async () => {
              const session = opens ? await openForDiscovery(targetId, agent, epoch, manual)
                : await agentSessions.attachExisting(conn, targetId, agent, epoch)
              if (!session || !isTargetCurrent()) return []
              return listVisibleThreads(conn.id, session, cwds, 100, {
                isCurrent: () => isTargetCurrent() && get().sessions[key]?.transport === session.transport && get().sessions[key]?.opened === true,
              })
            })().finally(() => workspaceDiscoveries.delete(scope))
            workspaceDiscoveries.set(scope, pending)
          }
          const threads = await pending
          // 其他 Agent 仍可能在查询，整批返回前再确认这部分结果的连接还有效。
          return (): DiscoveredThread[] => {
            if (!isTargetCurrent() || !get().sessions[key]?.opened) return []
            return withLocalTitles(conn.id, targetId, threads).flatMap((thread) => {
              const project = paths.get(projectPathKey(thread.cwd))
              return project ? [{ ...thread, targetId, projectId: project.id }] : []
            })
          }
        })
      }))
      if (!isCurrent()) return []
      return discovery.flatMap((item) => item.status === 'fulfilled' ? item.value() : [])
    },

    openLocalDraft: async (agent, workspace, preset, signal) => {
      const state = get()
      const conn = activeConnection(state)
      const { project } = workspace
      if (!conn || signal?.aborted || state.needsRepair[conn.id] || !project.path || (preset && preset.agent !== agent)) return false
      const navigation = beginNavigation()
      desktopConnection.clearRestore()
      // 只复用从未编辑或发送过的空白页。旧草稿与待发消息由各自的 ID 找回。
      const existing = Object.values(state.localDrafts).find((item) => item.desktopId === conn.id && item.fp === conn.fp &&
        item.agent === agent && item.project.id === project.id && item.project.targetId === project.targetId &&
        item.project.path === project.path && item.project.trusted === project.trusted &&
        item.preset?.id === preset?.id && item.preset?.model === preset?.model &&
        item.preset?.effort === preset?.effort && item.preset?.accessMode === preset?.accessMode &&
        !item.pending && !item.prefs && !item.access &&
        !draftSaves.has(item.id) && !drafts[draftKey(conn.id, project.targetId, project.id, agent, `draft:${item.id}`, conn.fp)])
      const item = existing ?? { id: makeId(), desktopId: conn.id, fp: conn.fp, project, agent, preset }
      try {
        // 普通对话把通道准备与本机存储并行。仍等草稿保存成功再切页，首发时才创建远端会话。
        const preparedStream = !existing && state.eventsConnected && state.targetStates[project.targetId]?.state === 'ready'
          ? desktopConnection.eventStreamEpoch : undefined
        if (preparedStream !== undefined) void state.ensureOpen(project.targetId, agent, { waitFor: 'agent' })
        if (!existing) await changeLocalDrafts((all) => ({ ...all, [item.id]: item }))
        if (signal?.aborted || navigation !== navigationEpoch || activeConnection(get()) !== conn) return false
        return openSavedLocalDraft(item.id, workspace, preparedStream)
      } catch {
        if (navigation === navigationEpoch) set({ error: t('无法保存离线草稿') })
        return false
      }
    },

    openSavedLocalDraft,

    cancelLocalDraftSend: async () => {
      const id = get().selectedLocalDraftId
      const item = id ? get().localDrafts[id] : undefined
      const pending = item?.pending
      if (!item || !pending || draftSaves.has(item.id) || (pending.createAttempt && (!pending.error || pending.threadId || pending.sendAttempt))) return false
      try {
        await setPendingDraft(item, undefined)
        if (get().localDrafts[item.id]?.pending) return false
        const key = draftKey(item.desktopId, item.project.targetId, item.project.id, item.agent, `draft:${item.id}`, item.fp)
        const current = drafts[key]
        // 用户在排队期间新写的内容继续保留。
        saveDraft(key, { text: [pending.text, current?.text].filter(Boolean).join('\n\n'),
          annotations: [...pending.annotations, ...(current?.annotations ?? [])], images: [...(pending.images ?? []), ...(current?.images ?? [])] })
        return true
      } catch {
        if (localSelectionMatches(item)) set({ error: t('无法保存离线消息') })
        return false
      }
    },

    continueLocalDraftConversation: async () => {
      const state = get()
      const item = state.selectedLocalDraftId ? state.localDrafts[state.selectedLocalDraftId] : undefined
      const pending = item?.pending
      if (!item || !pending?.error || !pending.threadId || !localSelectionMatches(item, state)) return false
      const { project, agent } = item
      // 首发未确认时会话还没有记录，沿用草稿的选择；用户在原对话里改过的不覆盖。
      if (!state.threadAccessModes[accessPreferenceKey({ desktopId: item.desktopId, targetId: project.targetId, agent, threadId: pending.threadId }, item.fp)]) {
        rememberDraftAccess(item, pending.threadId)
      }
      return state.openThread(pending.threadId, agent, { project, projects: state.projects, threads: state.threads })
    },

    newThread: async (agent, workspace, preset, signal) => {
      const source = get()
      const conn = activeConnection(source)
      const targetId = workspace?.project.targetId ?? source.selectedTargetId
      if (!conn || !targetId || signal?.aborted) return false
      const epoch = desktopConnection.desktopEpoch
      const navigation = beginNavigation()
      desktopConnection.clearRestore()
      let finished = false
      const isCurrent = () => !finished && !signal?.aborted && epoch === desktopConnection.desktopEpoch
        && navigation === navigationEpoch && get().page === source.page
      const cwd = workspace?.project.path ?? currentCwd(source)
      const picked = agent ?? defaultAgentFor(source, targetId)
      set({ error: null })
      if (preset && preset.agent !== picked) return false
      // 只在终端运行的 Agent（如 Claude）没有对话草稿，由新建入口改开终端。
      if (!mobileChatEnabled(source.agentSettings, targetId, picked)) {
        set({ error: chatUnavailableMessage() })
        return false
      }
      if (!targetAgents(get(), targetId).includes(picked)) {
        set({ error: t('{agent} 已在电脑设置中关闭', { agent: agentLabel(picked) }) })
        return false
      }
      if (preset && preset.accessMode !== 'default' && workspace?.project.trusted !== true) {
        set({ error: t('请先信任项目再应用此预设') })
        return false
      }
      const streamEpoch = desktopConnection.eventStreamEpoch
      const key = sessionKey(targetId, picked)
      let startSent = false
      let retryTimer: ReturnType<typeof setTimeout> | undefined
      let finishRetry: (() => void) | undefined
      const prepareAgent = async () => {
        for (let attempt = 0; isCurrent(); attempt++) {
          const linkEpoch = targetLinkEpochs.get(targetId)
          const ready = await desktopConnection.whileConnected(() => get().ensureOpen(targetId, picked, { waitFor: 'replay' }))
          if (!isCurrent()) return
          const state = get()
          const session = state.sessions[key]
          if (!state.eventsConnected || streamEpoch !== desktopConnection.eventStreamEpoch) throw new Error(t('事件连接已断开'))
          if (linkEpoch === targetLinkEpochs.get(targetId)) {
            if (ready && session?.opened) return { session, linkEpoch }
            const target = state.targetStates[targetId]?.state
            if (target === 'idle' || target === 'error') throw new Error(disconnectedHostMessage(state, targetId))
            if (session?.openError && !isRetryableSessionRecovery(new NativeRequestError(session.openError, session.openErrorCode))) {
              throw new Error(session.openError)
            }
          }
          // 回放失败或目标换链路时，创建请求还没发出，可以继续等所选 Agent 恢复。
          await new Promise<void>((resolve) => {
            finishRetry = resolve
            retryTimer = setTimeout(resolve, reconnectDelay(attempt))
          })
        }
      }
      const create = async (): Promise<boolean> => {
        const prepared = await prepareAgent()
        if (!prepared || !isCurrent()) return false
        const { session, linkEpoch } = prepared
        const prefs = preset ? { model: preset.model, effort: preset.effort, serviceTier: null } : modelPrefsOf(get(), targetId, picked, null)
        if (preset && preset.accessMode !== 'default' && (!session.accessSupported ||
          !sessionAccessOptions(picked).some((option) => option.mode === preset.accessMode))) {
          throw new Error(t('当前目标不支持预设中的访问模式'))
        }
        if (!get().models[session.key]?.models.length && (prefs.model || prefs.effort || prefs.serviceTier)) {
          // 普通对话可以先打开供用户写草稿，只有命名预设必须先确认模型可用。
          const loading = get().loadModels(targetId, picked)
          if (preset) {
            await desktopConnection.whileConnected(() => loading)
            if (!isCurrent()) return false
          }
        }
        if (preset && !agentPresetModelAvailable(preset, get().models[session.key]?.models ?? [])) {
          throw new Error(t('此目标没有预设中的模型或推理强度'))
        }
        if (!get().eventsConnected || streamEpoch !== desktopConnection.eventStreamEpoch) throw new Error(t('事件连接已断开'))
        const active = get().sessions[key]
        if (!active?.opened || active.transport !== session.transport || active.restartEpoch !== session.restartEpoch ||
          linkEpoch !== targetLinkEpochs.get(targetId)) {
          throw new Error(t('对话连接已断开，操作时会尝试重新连接'))
        }
        startSent = true
        const result = await startThread(session.rpc, cwd ? { cwd } : {})
        const current = get().sessions[session.key]
        if (!isCurrent() || current?.transport !== session.transport || current.restartEpoch !== session.restartEpoch) return false
        if (picked === 'codex') session.resumedCodexThreads.add(result.thread.id)
        // 尚未发送的会话可能不在服务端历史里，切回草稿时使用已打开的会话。
        session.loadedThreads.add(result.thread.id)
        const address = { desktopId: conn.id, targetId, agent: picked, threadId: result.thread.id }
        freshThreads.set(sendKey(address), cwd || result.thread.cwd || '')
        patchSession(session.key, (value) => ({ ...value, state: loadThread(value.state, result.thread) }), session)
        get().rememberThreadPrefs(targetId, picked, result.thread.id, preset ? prefs : modelPrefsOf(get(), targetId, picked, null))
        if (preset && picked !== 'pi') {
          const preferenceKey = accessPreferenceKey(address, conn.fp)
          const access = get().threadAccessModes
          const prefs = preset.accessMode === 'plan' ? selectAccess(access, preferenceKey, 'default') : access
          saveAccessPrefs(selectAccess(prefs, preferenceKey, preset.accessMode))
        }
        const movedProject = workspace &&
          (source.selectedTargetId !== targetId || source.selectedProjectId !== workspace.project.id)
        set({
          ...(movedProject ? workspaceSelection(conn.id, workspace) : {}),
          selectedThreadId: result.thread.id,
          selectedLocalDraftId: null,
          cachedConversation: null,
          selectedAgent: picked,
          page: 'chat',
          chatReturnPage: chatReturnPage(source),
          error: null,
        })
        showDraft()
        saveActiveChat()
        void get().refreshThreads({ skipFailed: true })
        if (workspace) void recordProjectVisit(conn, workspace.project)
        return true
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      let cancel: (() => void) | undefined
      try {
        // 关闭弹层或超时只结束本次导航，已经发出的请求仍由目标处理。
        const deadline = new Promise<false>((resolve, reject) => {
          cancel = () => resolve(false)
          signal?.addEventListener('abort', cancel, { once: true })
          timer = setTimeout(() => reject(new Error(startSent ? t('新建对话结果未确认，请检查电脑连接后重试')
            : t('新建对话超时，请检查电脑连接后重试'))), THREAD_NAVIGATION_TIMEOUT_MS)
        })
        return await Promise.race([create(), deadline])
      } catch (err) {
        if (isCurrent()) set({ error: startSent && isMessageDeliveryUnconfirmed(err)
          ? t('新建对话结果未确认，请检查电脑连接后重试') : friendlyError(err, t('新建对话失败')) })
        return false
      } finally {
        finished = true
        clearTimeout(timer)
        clearTimeout(retryTimer)
        finishRetry?.()
        if (cancel) signal?.removeEventListener('abort', cancel)
      }
    },

    restoreLocalConversation: async (chat) => {
      const source = get()
      const conn = activeConnection(source)
      if (!conn || source.page !== 'workspace' || source.needsRepair[conn.id]) return false
      const selected = source.localDrafts[offlineSelection[conn.id] ?? '']
      if (selected?.desktopId === conn.id && selected.fp === conn.fp) {
        showLocalDraft(selected, { project: selected.project, projects: [selected.project], threads: [] })
        return true
      }
      if (!chat || !mobileChatEnabled(source.agentSettings, chat.targetId, chat.agent)) return false
      const address = { desktopId: conn.id, targetId: chat.targetId, agent: chat.agent, threadId: chat.threadId }
      const navigation = navigationEpoch
      const valid = () => navigation === navigationEpoch && get().page === 'workspace' && activeConnection(get()) === conn &&
        !get().needsRepair[conn.id] && !isArchived(conn.id, chat.targetId, { id: chat.threadId, agent: chat.agent })
      const [cached, project] = await Promise.all([
        showCachedConversation(conn, address, valid),
        chat.projectId ? readCachedWorkspaceProject(conn, chat.targetId, chat.projectId).catch(() => undefined) : undefined,
      ])
      if (!cached || !valid()) return false
      set({ page: 'chat', selectedTargetId: chat.targetId, selectedProjectId: chat.projectId,
        ...(project ? { projects: [project] } : {}),
        selectedThreadId: chat.threadId, selectedAgent: chat.agent, selectedLocalDraftId: null, cachedConversation: cached,
        chatReturnPage: 'workspace', unanimatedNavigation: get().unanimatedNavigation + 1 })
      showDraft()
      void get().openThread(chat.threadId, chat.agent, undefined, { restoring: true, refreshing: true, targetId: chat.targetId })
      return true
    },

    openThread: async (id, agent, workspace, { restoring = false, targetId: requestedTarget, refreshing = false, attempt = 0 } = {}) => {
      const source = get()
      const conn = activeConnection(source)
      const targetId = workspace?.project.targetId ?? requestedTarget ?? source.selectedTargetId
      if (!conn || !targetId || source.needsRepair[conn.id]) return false
      const picked = agent ?? source.threads.find((item) => item.id === id)?.agent ?? DEFAULT_AGENT
      // 仅终端会话由工作台分流；恢复上次对话时静默跳过旧记录。
      if (!mobileChatEnabled(source.agentSettings, targetId, picked)) {
        if (!restoring) set({ error: chatUnavailableMessage() })
        return false
      }
      const key = sessionKey(targetId, picked)
      const archived = () => isArchived(conn.id, targetId, { id, agent: picked })
      if (archived()) return false
      const cached = source.sessions[key]
      // 当前对话已补读成功时，可以复用本次连接的历史。
      const hasFreshHistory = !refreshing && cached?.opened && cached.loadedThreads.has(id) && cached.state.threads[id]
        && source.eventsConnected && !cached.linkInterrupted && !cached.queueHistoryPending.has(id)
      const openingThread = { desktopId: conn.id, targetId, agent: picked, threadId: id }
      const refreshingCache = refreshing && isCachedAddress(source, openingThread)
      const needsHistory = () => !refreshingCache || isCachedAddress(get(), openingThread)
      const pending = !restoring && !refreshing && !attempt && workspace?.listed
        ? { ...openingThread, listed: { ...workspace.listed, agent: picked, id, targetId, projectId: workspace.project.id, from: source.page } }
        : openingThread
      const navigation = beginNavigation(hasFreshHistory ? null : pending)
      if (!restoring) desktopConnection.clearRestore()
      const isCurrent = () => navigation === navigationEpoch && needsHistory()
        && get().openingThread === pending && get().page === source.page
      const shouldLoad = () => isCurrent() && !get().needsRepair[conn.id] && !archived()
      const showConversation = () => {
        if (refreshing) {
          set({ cachedConversation: null, error: null })
          return
        }
        const movedProject = workspace &&
          (source.selectedTargetId !== targetId || source.selectedProjectId !== workspace.project.id)
        set({
          ...(movedProject ? workspaceSelection(conn.id, workspace) : {}),
          ...(!workspace && requestedTarget ? { selectedTargetId: targetId, selectedProjectId: null,
            projects: [], threads: [], threadsLoading: false, threadsError: null, agentErrors: {} } : {}),
          selectedThreadId: id,
          selectedLocalDraftId: null,
          cachedConversation: null,
          selectedAgent: picked,
          page: 'chat',
          ...(restoring ? { unanimatedNavigation: get().unanimatedNavigation + 1 } : {}),
          chatReturnPage: chatReturnPage(source),
          error: null,
        })
        showDraft()
        saveActiveChat()
        if (movedProject) void recordProjectVisit(conn, workspace.project)
      }
      if (hasFreshHistory) {
        showConversation()
        void sendQueue.flushQueue(openingThread)
        return true
      }
      if (!refreshing) {
        const local = await showCachedConversation(conn, openingThread, shouldLoad)
        if (!shouldLoad()) return false
        if (local) {
          showConversation()
          set({ cachedConversation: local })
          void get().openThread(id, picked, workspace, { restoring, refreshing: true, targetId })
          return true
        }
      }
      set({ error: null })
      type OpenedHistory = Awaited<ReturnType<typeof openThreadHistory>> & { resumed: boolean }
      const readFastHistory = () => agentSessions.readGatewayHistory(conn, targetId, picked, id, 'resume')
      // 等事件流超时说明电脑暂时连不上，交给外层提示并在恢复后重开。
      let eventsTimedOut = false
      const awaitEvents = async (alive: () => boolean = shouldLoad): Promise<boolean> => {
        if (await desktopConnection.waitForEvents(conn.id, alive)) return true
        const state = get()
        if (alive() && state.activeId === conn.id && !state.needsRepair[conn.id]) eventsTimedOut = true
        return false
      }
      const loadHistory = async (): Promise<boolean> => {
        if (!shouldLoad()) return false
        let session = get().sessions[key]
        let streamEpoch = desktopConnection.eventStreamEpoch
        let before = session?.state.threads[id]
        let result: OpenedHistory | undefined
        let tryFastHistory = true
        const hasRelayedSends = () => get().queuedSends[sendKey(openingThread)]?.some((item) => item.relayPending) ?? false
        if (session?.opened && get().agentSettings?.fastHistoryOpen && !hasRelayedSends() &&
            (!get().eventsConnected || agentSessions.isRecovering(key))) {
          // 解锁后 HTTP 可能已可用，会话历史可以在当前事件流和 Agent 回放就绪之前读取。
          result = await readFastHistory()
          tryFastHistory = false
        }
        if (!result || !session) {
          if (!(await awaitEvents())) return false
          // 旧网关可能正在收回队列，等回执完成再读历史。
          if (hasRelayedSends()) await sendQueue.takeBackTask(openingThread.desktopId)?.catch(() => undefined)
          if (!shouldLoad()) return false
          const ready = await get().ensureOpen(targetId, picked, { waitFor: 'agent' })
          if (!shouldLoad()) return false
          session = get().sessions[key]
          if (!ready || !session) {
            throw new NativeRequestError(session?.openError ?? t('{agent} 未就绪', { agent: agentLabel(picked) }), session?.openErrorCode)
          }
          if (!(await awaitEvents())) return false
          streamEpoch = desktopConnection.eventStreamEpoch
          before = get().sessions[key]?.state.threads[id]
          const preloaded = !restoring && !hasRelayedSends() ? takeHistory(get(), targetId, picked, id) : undefined
          if (preloaded) result = await preloaded
          if (!result && tryFastHistory && shouldLoad()) result = await readFastHistory()
        }
        if (!shouldLoad()) return false
        if (!result) {
          const readHistory = (mode: 'resume' | 'read') => desktopConnection.whileConnected(() =>
            openThreadHistory(session.rpc, id, mode, () => shouldLoad() && streamEpoch === desktopConnection.eventStreamEpoch, 'short'))
          try {
            result = { ...await readHistory('resume'), resumed: true }
          } catch (err) {
            if (!shouldLoad()) return false
            if (errorCode(err) === 'disconnected' || isTargetDisconnected(err) || picked !== 'codex' || isOversizeHistoryResponse(err)) throw err
            if (!(await awaitEvents())) return false
            streamEpoch = desktopConnection.eventStreamEpoch
            result = { ...await readHistory('read'), resumed: false }
          }
        }
        if (!shouldLoad()) return false
        if (result?.thread?.id !== id) throw new Error(t('电脑返回的对话与所选对话不一致，请重试'))
        const current = get().sessions[key]
        if (current?.transport !== session.transport || current.restartEpoch !== session.restartEpoch) return false
        if (picked === 'codex') {
          if (result.resumed) session.resumedCodexThreads.add(id)
          else session.resumedCodexThreads.delete(id)
        }
        const { thread, earlier } = result
        patchSession(session.key, (value) => ({
          ...value, state: loadRecentThreadHistory(value.state, thread, earlier, before, { preserveEarlier: refreshing }),
        }), session)
        if (get().eventsConnected && streamEpoch === desktopConnection.eventStreamEpoch && current.opened &&
            !current.linkInterrupted && !agentSessions.isRecovering(key)) {
          session.loadedThreads.add(id)
          session.queueHistoryPending.delete(id)
        }
        reconcilePlanExit(openingThread)
        sendQueue.scheduleSteerCheck(openingThread)
        showConversation()
        saveConversationCache(openingThread)
        void sendQueue.flushQueue(openingThread)
        // 清单只挂在发生变化的轮次上，首页没有时到更早的页里找。
        if (AGENT_CAPABILITIES[picked].historyPlan && earlier && !get().sessions[key]?.state.threads[id]?.plan) {
          const opened = session
          const isSameSession = () => get().sessions[key]?.transport === opened.transport
          void (async () => {
            if (!(await desktopConnection.waitForEvents(conn.id, isSameSession))) return
            const plan = await readEarlierPlan(opened.rpc, id, earlier, isSameSession)
            if (plan && isSameSession()) patchSession(key, (value) => ({ ...value, state: applyEarlierPlan(value.state, id, plan) }), opened)
          })()
        }
        return true
      }
      const openHistory = async (): Promise<boolean> => {
        try {
          return await loadHistory()
        } catch (err) {
          if (!isCurrent() || archived()) return false
          if (!isTargetDisconnected(err)) throw err
          // 用实际请求判断目标是否断开，连接正常时少一次往返。
          patchSession(key, (session) => {
            session.loadedThreads.clear()
            session.resumedCodexThreads.clear()
            return { ...session, opened: false }
          })
          await connectSavedTarget(conn, targetId, get().targets)
          return isCurrent() && !archived() ? loadHistory() : false
        }
      }
      const reopenWhenConnected = () => {
        // 等范围内的连接恢复。同一导航仍有效时，历史补读失败也继续退避。
        const page = get().page
        let unsubscribe = () => undefined as void
        let retry: ReturnType<typeof setTimeout> | undefined
        const stop = () => {
          clearTimeout(retry)
          unsubscribe()
          if (cancelHistoryRetry === stop) cancelHistoryRetry = undefined
        }
        const wake = (state: AppState) => {
          if (navigation !== navigationEpoch || !needsHistory() || state.page !== page || state.activeId !== conn.id || state.needsRepair[conn.id]) stop()
          else if (state.eventsConnected && retry === undefined) {
            retry = setTimeout(() => {
              retry = undefined
              if (!get().eventsConnected) return
              stop()
              void get().openThread(id, picked, workspace, { restoring, refreshing, targetId: requestedTarget, attempt: attempt + 1 })
            }, eventsTimedOut && attempt === 0 ? 0 : reconnectDelay(attempt))
          }
        }
        cancelHistoryRetry?.()
        unsubscribe = api.subscribe(wake)
        cancelHistoryRetry = stop
        wake(get())
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        // 目标连接、恢复会话和历史兜底共用一次等待，迟到的回包不能再切换页面。
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new NativeRequestError(t('打开对话超时，请检查电脑连接后重试'), 'timeout')), THREAD_NAVIGATION_TIMEOUT_MS)
        })
        const opened = await Promise.race([openHistory(), deadline])
        if (!opened && eventsTimedOut && isCurrent()) {
          set({ error: t('电脑连接尚未恢复，连上后会自动打开这条对话') })
          reopenWhenConnected()
        }
        return opened
      } catch (err) {
        if (isCurrent() && isThreadHistoryMissing(err)) {
          // 重试同一目标也打不开，提示常驻到用户处理，并直接给出归档。
          const title = source.threads.find((item) => item.id === id && item.agent === picked)?.title ?? null
          set({ missingThread: { desktopId: conn.id, targetId, agent: picked, threadId: id, title } })
        } else if (isCurrent()) {
          desktopConnection.markRepairError(conn, desktopConnection.desktopEpoch, err)
          if (isRetryableSessionRecovery(err) && !get().needsRepair[conn.id]) {
            if (!refreshing) set({ error: t('正在恢复对话，连接后将自动打开') })
            reopenWhenConnected()
          } else set({ error: isTargetDisconnected(err) ? disconnectedHostMessage(get(), targetId) : hostKeyMessage(err, t('打开对话失败')) })
        }
        return false
      } finally {
        clearTimeout(timer)
        if (get().openingThread === pending) set({ openingThread: null })
      }
    },

    loadEarlierHistory: async (beforeApply) => {
      const { selectedTargetId, selectedAgent, selectedThreadId, sessions, eventsConnected, cachedConversation } = get()
      if (!selectedTargetId || !selectedThreadId || !eventsConnected || cachedConversation?.threadId === selectedThreadId) return
      const key = sessionKey(selectedTargetId, selectedAgent)
      const session = sessions[key]
      const cursor = session?.state.threads[selectedThreadId]?.historyCursor
      if (!session || !cursor) return
      const navigation = navigationEpoch
      const isCurrent = () => {
        const state = get()
        const current = state.sessions[key]
        return navigation === navigationEpoch && state.page === 'chat' && state.selectedThreadId === selectedThreadId &&
          current?.transport === session.transport && current.state.threads[selectedThreadId]?.historyCursor === cursor
      }
      try {
        const page = await readThreadHistoryPage(session.rpc, selectedThreadId, cursor, isCurrent, 'short')
        if (!isCurrent()) return
        beforeApply()
        patchSession(key, (value) => ({ ...value, state: prependThreadHistory(value.state, selectedThreadId, page) }), session)
        const address = selectedSendAddress(get())
        if (address) saveConversationCache(address)
      } catch (error) {
        if (isCurrent()) throw error
      }
    },

    readStoragePath: async (targetId, thread) => {
      if (!AGENT_CAPABILITIES[thread.agent].sessionStoragePath) return null
      const epoch = desktopConnection.desktopEpoch
      const path = await desktopConnection.whileConnected(async () => {
        const session = await conversationSession(targetId, thread.agent, epoch)
        return readConversationStoragePath(session.rpc, thread.id, thread.agent)
      })
      if (epoch !== desktopConnection.desktopEpoch) throw new Error(t('电脑连接已切换'))
      return path
    },

    archiveConversation: async (targetId, thread) => {
      const conn = activeConnection(get())
      if (!conn) throw new Error(t('尚未选择电脑'))
      const key = archivedThreadKey(conn.id, targetId, thread)
      if (get().archivedThreads[key] || archiveFlights.has(key)) return
      const epoch = desktopConnection.desktopEpoch
      const stillPaired = () => get().connections.some((item) => item.id === conn.id && item.fp === conn.fp)
      archiveFlights.add(key)
      try {
        // 所有 Agent 都在目标机上归档（Claude/pi 由 server 记录），电脑端同步隐藏。
        const archived = await sendQueue.withLocalQueue({ desktopId: conn.id, targetId, agent: thread.agent, threadId: thread.id }, async () => {
          const session = await conversationSession(targetId, thread.agent, epoch)
          await archiveThread(session.rpc, thread.id)
          session.resumedCodexThreads.delete(thread.id)
          session.loadedThreads.delete(thread.id)
          if (stillPaired()) recordArchive(conn.id, targetId, thread)
          return true
        }, false)
        if (!archived) throw new Error(t('无法恢复队列'))
      } finally {
        archiveFlights.delete(key)
      }
    },

    archiveMissingThread: async (missing) => {
      const thread = { id: missing.threadId, agent: missing.agent }
      try {
        await get().archiveConversation(missing.targetId, thread)
      } catch {
        // Codex 归档同样要按 id 找 rollout，找不到会失败；改为只在手机上归档，之后加载列表时再补写到目标机。
        if (activeConnection(get())?.id !== missing.desktopId) return
        recordArchive(missing.desktopId, missing.targetId, thread)
        set({ notice: t('目标机上找不到这条对话，已在本机归档') })
      }
    },

    clearMissingThread: () => set({ missingThread: null }),

    listArchivedConversations: async ({ targetId, path }, { signal, onFirstPage } = {}) => {
      const conn = activeConnection(get())
      if (!conn) throw new Error(t('尚未选择电脑'))
      const epoch = desktopConnection.desktopEpoch
      // 已确认打开失败（如未安装 pi）的 Agent 不在归档页重复报错，与会话列表的 skipFailed 一致。
      const enabled = targetAgents(get(), targetId)
      const unavailable = unavailableAgents(get(), targetId, enabled)
      const agents = AGENTS.filter((agent) => enabled.includes(agent) && !unavailable.has(agent))
      const lists = new Map<AgentKind, ThreadSummary[]>()
      const errors = await Promise.all(agents.map(async (agent) => {
        try {
          signal?.throwIfAborted()
          const session = await conversationSession(targetId, agent, epoch)
          await listThreads(session.rpc, path, undefined, {
            archived: true,
            signal,
            // 旧版 Claude 和 pi 没有分页游标，给它们传 limit 会漏掉旧对话。
            ...(agent === 'codex' ? { pageSize: THREAD_LIST_PAGE_SIZE } : {}),
            onPage: (page) => {
              if (epoch !== desktopConnection.desktopEpoch) throw new Error(t('电脑连接已切换'))
              const threads = toThreadSummaries(page, agent)
              const previous = lists.get(agent)
              if (previous) {
                for (const thread of threads) previous.push(thread)
              } else {
                lists.set(agent, threads)
                onFirstPage?.(threads.slice(0, THREAD_LIST_PAGE_SIZE))
              }
            },
          })
          return null
        } catch (err) {
          const message = translateMessage(friendlyError(err, t('读取归档失败')))
          return t('{name}：{message}', { name: agentLabel(agent), message })
        }
      }))
      signal?.throwIfAborted()
      if (epoch !== desktopConnection.desktopEpoch) throw new Error(t('电脑连接已切换'))
      return { threads: mergeThreadSummaries([...lists.values()]), error: errors.filter(Boolean).join('\n') || null }
    },

    restoreConversation: async (targetId, thread) => {
      const conn = activeConnection(get())
      if (!conn) throw new Error(t('尚未选择电脑'))
      const key = archivedThreadKey(conn.id, targetId, thread)
      if (archiveFlights.has(key)) throw new Error(t('该对话正在处理归档，请稍后重试'))
      const epoch = desktopConnection.desktopEpoch
      const stillPaired = () => get().connections.some((item) => item.id === conn.id && item.fp === conn.fp)
      archiveFlights.add(key)
      try {
        const session = await conversationSession(targetId, thread.agent, epoch)
        await session.rpc.request('thread/unarchive', { threadId: thread.id })
        if (stillPaired() && get().archivedThreads[key]) {
          const archivedThreads = { ...get().archivedThreads }
          delete archivedThreads[key]
          set({ archivedThreads })
          persistArchives()
        }
        if (epoch === desktopConnection.desktopEpoch && get().selectedTargetId === targetId) await get().refreshThreads({ skipFailed: true })
      } finally {
        archiveFlights.delete(key)
      }
    },

    renameConversation: async (targetId, threadId, name, agent = 'codex') => {
      const epoch = desktopConnection.desktopEpoch
      const title = name.trim()
      if (!title) throw new Error(t('请输入对话名称'))
      const session = await conversationSession(targetId, agent, epoch)
      try {
        await setThreadName(session.rpc, threadId, title)
      } catch (err) {
        if (agent !== 'codex' && err instanceof CodexRpcError && err.code === -32601) return 'local'
        throw err
      }
      if (epoch === desktopConnection.desktopEpoch) renameLocalThread(targetId, agent, threadId, title)
      if (epoch === desktopConnection.desktopEpoch && get().selectedTargetId === targetId) {
        set(({ threads }) => ({ threads: threads.map((item) => item.agent === agent && item.id === threadId ? { ...item, title } : item) }))
      }
      return 'native'
    },

    setDraftText: (text, images) => {
      const state = get()
      const key = currentDraftKey(state)
      if (key) saveDraft(key, { text,
        images: retainDraftAttachments(state.draftText, text, images ?? state.draftImages),
        annotations: state.annotations }, true)
    },

    setDraftSkipTranslation: (skip) => {
      const state = get()
      const item = state.selectedLocalDraftId ? state.localDrafts[state.selectedLocalDraftId] : undefined
      if (!item || !localSelectionMatches(item) || item.pending) return
      void changeLocalDrafts((all) => {
        const current = all[item.id]
        return current && !current.pending ? { ...all, [item.id]: { ...current, skipTranslation: skip || undefined } } : all
      }).catch(() => { if (localSelectionMatches(item)) set({ error: t('无法保存离线草稿') }) })
    },

    setAccessMode: (mode) => {
      const state = get()
      const item = state.selectedLocalDraftId ? state.localDrafts[state.selectedLocalDraftId] : undefined
      if (item && localSelectionMatches(item) && !item.pending) {
        if (item.agent === 'pi' || (mode !== 'default' && mode !== 'inherit' && !selectedLocalDraftProjectTrusted(state))) return
        void changeLocalDrafts((all) => {
          const current = all[item.id]
          if (!current || current.pending) return all
          const { planReturn, ...rest } = current
          const previous = current.access ?? current.preset?.accessMode ?? 'inherit'
          // 与已有对话一致：进入计划模式时记下原档位，重复选择不覆盖。
          const back = mode === 'plan' ? previous === 'plan' ? planReturn : previous : undefined
          return { ...all, [item.id]: { ...rest, access: mode, ...(back ? { planReturn: back } : {}) } }
        })
          .catch(() => { if (localSelectionMatches(item)) set({ error: t('无法保存离线草稿') }) })
        return
      }
      const address = selectedSendAddress(state)
      const connection = activeConnection(state)
      if (!address || !connection || !state.eventsConnected || state.page !== 'chat' || state.sending || chatPathUntrusted(state, address)) return
      const { targetId, agent, threadId } = address
      const key = sessionKey(targetId, agent)
      const threadKey = sendKey(address)
      const session = state.sessions[key]
      const view = session?.state.threads[threadId]
      if (!session?.opened || agent === 'pi' || (mode !== 'default' && mode !== 'inherit' && !session.accessSupported) ||
          // 运行中允许修改，新档位从下一轮开始生效。
          !view || state.compactingThreads[threadKey] ||
          (mode !== 'inherit' && !sessionAccessOptions(agent).some((option) => option.mode === mode))) return
      const preferenceKey = accessPreferenceKey(address, connection.fp)
      void sendQueue.withLocalQueue(address, () => {
        saveAccessPrefs(selectAccess(get().threadAccessModes, preferenceKey, mode, latestPlanExit(view.items)))
      }, undefined)
    },

    refreshBackgroundTasks: async () => {
      const address = selectedSendAddress(get())
      if (!address) return
      const session = get().sessions[sessionKey(address.targetId, address.agent)]
      if (session?.opened && (session.backgroundTasksSupported ?? AGENT_CAPABILITIES[address.agent].backgroundTasks)) {
        await readBackgroundTasks(session, address.threadId)
      }
    },

    stopBackgroundTask: async (taskId) => {
      const state = get()
      const address = selectedSendAddress(state)
      if (!address) return false
      const session = state.sessions[sessionKey(address.targetId, address.agent)]
      if (!session?.opened || !state.eventsConnected ||
        !(session.backgroundTasksSupported ?? AGENT_CAPABILITIES[address.agent].backgroundTasks)) return false
      const epoch = desktopConnection.desktopEpoch
      try {
        await stopBackgroundTask(session.rpc, address.threadId, taskId)
        return true
      } catch (error) {
        if (epoch === desktopConnection.desktopEpoch) {
          set({ notice: friendlyError(error, t('停止后台任务失败')) })
          // 任务可能刚好结束，重新读一次列表。
          void readBackgroundTasks(session, address.threadId)
        }
        return false
      }
    },

    forkConversation: async (from, onOpened) => {
      const source = get()
      const row = typeof from === 'object' ? from : undefined
      const desktopId = source.activeId
      if (!desktopId || (row && (row.thread.targetId !== row.project.targetId || row.thread.projectId !== row.project.id))) return false
      const address = row
        ? { desktopId, targetId: row.thread.targetId, agent: row.thread.agent, threadId: row.thread.id }
        : selectedSendAddress(source)
      if (!address || !AGENT_CAPABILITIES[address.agent].fork
        || !mobileChatEnabled(source.agentSettings, address.targetId, address.agent)) throw new Error(t('当前对话不支持创建分支'))
      const navigation = row ? beginNavigation() : navigationEpoch
      const epoch = desktopConnection.desktopEpoch
      const isCurrent = () => navigation === navigationEpoch && epoch === desktopConnection.desktopEpoch
      const { targetId, agent, threadId } = address
      const session = await conversationSession(targetId, agent, epoch)
      if (!isCurrent()) return false
      let lastTurnId = typeof from === 'string' ? from : undefined
      // 列表里的对话可能从未打开过。运行中的 Claude SDK 和 pi 只继承到最近结束的一轮。
      const view = session.state.threads[threadId]
      if (row && agent !== 'codex' && isActiveThread(sessionStatus(view, row.thread.activity))) {
        lastTurnId = view?.turns?.findLast((turn) => turn.outcome)?.id ?? await readLatestEndedTurnId(session.rpc, threadId, isCurrent) ?? undefined
        if (!isCurrent()) return false
        if (!lastTurnId) throw new Error(t('请等待首轮对话结束后再创建分支'))
      }
      // 历史由 openThread 重新读取，分支回包不带轮次，避免长会话超出手机的回包上限。
      const prefs = modelPrefsOf(source, targetId, agent, threadId)
      const result = await forkThread(session.rpc, threadId, lastTurnId, { excludeTurns: true })
      if (!isCurrent()) return false
      if (!result.thread?.id || result.thread.id === threadId) throw new Error(t('创建分支失败'))
      notifyThreadForked(desktopId, targetId, agent, result.thread.id)
      const opened = await get().openThread(result.thread.id, agent, row ? workspaceProject(row.project, desktopId) : undefined)
      if (epoch === desktopConnection.desktopEpoch) {
        get().rememberThreadPrefs(targetId, agent, result.thread.id, { ...prefs, seen: undefined })
        // 读到分支历史后再记，继承来的批准记录不会被当成本次批准。
        rememberBranchAccess(address, result.thread.id, get().sessions[session.key]?.state.threads[result.thread.id]?.items)
      }
      if (epoch === desktopConnection.desktopEpoch && get().selectedTargetId === targetId) void get().refreshThreads({ skipFailed: true })
      if (opened && epoch === desktopConnection.desktopEpoch && get().selectedThreadId === result.thread.id) onOpened?.(result.thread.id)
      return opened
    },

    ...sendQueue.actions,

    send: async (...args) => {
      const initial = get()
      const id = initial.selectedLocalDraftId
      const item = id ? initial.localDrafts[id] : undefined
      if (!item || !localSelectionMatches(item)) return sendQueue.actions.send(...args)
      const [text, attachments = [], delegate = false] = args
      const key = currentDraftKey(initial)
      const conn = activeConnection(initial)
      if (!key || item.pending || draftSaves.has(item.id) || !conn || initial.needsRepair[item.desktopId]) return false
      if (attachments.some((item) => item.type === 'localImage')) {
        set({ error: t('当前模型不支持此图片附件，或附件类型无效') })
        return false
      }
      const prefs = item.prefs ?? (item.preset ? { model: item.preset.model, effort: item.preset.effort, serviceTier: null }
        : modelPrefsOf(initial, item.project.targetId, item.agent, null))
      const pending: PendingDraftSend = { createId: makeId(), sendId: makeId(), pairingId: conn.pairingId, sentAt: Date.now(),
        text, annotations: initial.annotations, attachments, delegate, prefs,
        ...(item.skipTranslation && { skipTranslation: true as const }),
        ...(initial.draftImages.length ? { images: initial.draftImages } : {}) }
      const input = queuedInput(item.agent, pending)
      if (!input.length) return false
      if (!mobileTurnFits(item.project.targetId, item.agent, null, input, {})) {
        set({ error: t('消息和附件合计超过 1 MiB，请移除部分内容后再发送') })
        return false
      }
      draftSaves.add(item.id)
      const draft = drafts[key] ?? { text: initial.draftText || text, images: initial.draftImages, annotations: initial.annotations }
      if (!drafts[key]) saveDraft(key, draft)
      hideSendingDraft(key, draft)
      const preview = userItemFromInput(pending.sendId, input)
      set((state) => ({ sendPreviews: { ...state.sendPreviews, [key]: preview }, error: null }))
      let accepted = false
      try {
        await setPendingDraft(item, pending)
        if (get().localDrafts[item.id]?.pending !== pending) return false
        accepted = true
        finishSendingDraft(key, draft, true)
        if (localSelectionMatches(item)) set({ error: null })
        resumeLocalDrafts()
        return true
      } catch {
        if (localSelectionMatches(item)) set({ error: t('无法保存离线消息') })
        return false
      } finally {
        if (!accepted) finishSendingDraft(key, draft, false)
        set((state) => {
          if (state.sendPreviews[key] !== preview) return state
          const sendPreviews = { ...state.sendPreviews }
          delete sendPreviews[key]
          return { sendPreviews }
        })
        draftSaves.delete(item.id)
      }
    },

    interrupt: async () => {
      const { selectedTargetId, selectedThreadId, selectedAgent, sessions } = get()
      if (!selectedTargetId || !selectedThreadId) return
      const session = sessions[sessionKey(selectedTargetId, selectedAgent)]
      const turnId = interruptTurnIdOf(session?.state.threads[selectedThreadId])
      if (session && turnId !== null) await interruptTurn(session.rpc, selectedThreadId, turnId)
    },

    respondApproval: (requestId, decision, guard) => replyServerRequest(
      requestId,
      (approval, agent) => availableApprovalDecisions(approval, agent).includes(decision) ? null : t('当前请求不支持该审批选项'),
      (approval) => mobileApprovalReply(approval, decision),
      guard,
    ),

    respondUserInput: (requestId, answers, guard) => replyServerRequest(
      requestId,
      (approval) => approval.questions?.length ? null : t('当前请求不支持该审批选项'),
      (approval) => userAnswerResponse(approval, answers),
      guard,
    ),

    loadModels: (targetId, agent, force = false) => {
      const key = sessionKey(targetId, agent)
      const current = get().models[key]
      const staleEmpty =
        current !== undefined &&
        current.models.length === 0 &&
        Date.now() - (current.loadedAt ?? 0) > EMPTY_MODELS_RETRY_MS
      // 强制刷新（如 Claude 真实模型表就绪）不与进行中的请求合并：旧请求可能还会返回别名表。
      if (current?.loading && !force) return modelLoads.get(key) ?? Promise.resolve()
      if (!force && current && !current.error && !staleEmpty) return Promise.resolve()
      const session = get().sessions[key]
      if (!session?.opened) return Promise.resolve()
      const pending = { models: current?.models ?? [], loading: true, error: null }
      // 只认最后一次发出的请求，较早返回的旧结果丢弃。
      const isCurrent = () => get().sessions[key]?.transport === session.transport && get().models[key] === pending
      set((state) => ({
        models: { ...state.models, [key]: pending },
      }))
      const task = (async () => {
        try {
          // 旧网关通过事件流返回模型。断线后结束本次读取，重连时不再复用旧请求。
          const raw = await listModels({
            request: (method, params) => desktopConnection.whileConnected(() => session.rpc.request(method, params)),
          })
          const models = toModelOptions(raw, agent)
          if (!isCurrent()) return
          set((state) => ({
            models: { ...state.models, [key]: { models, loading: false, error: null, loadedAt: Date.now() } },
          }))
        } catch (err) {
          if (!isCurrent()) return
          set((state) => ({
            models: {
              ...state.models,
              [key]: { models: current?.models ?? [], loading: false, error: friendlyError(err, t('加载模型列表失败')), loadedAt: Date.now() },
            },
          }))
        }
      })().finally(() => { if (modelLoads.get(key) === task) modelLoads.delete(key) })
      modelLoads.set(key, task)
      return task
    },

    setModelPrefs: (targetId, agent, prefs, threadId) => {
      const state = get()
      if (!state.activeId) return
      const item = state.selectedLocalDraftId ? state.localDrafts[state.selectedLocalDraftId] : undefined
      if (!threadId && item && item.project.targetId === targetId && item.agent === agent && !item.pending && localSelectionMatches(item)) {
        void changeLocalDrafts((all) => {
          const current = all[item.id]
          return current && !current.pending ? { ...all, [item.id]: { ...current, prefs } } : all
        })
          .catch(() => { if (localSelectionMatches(item)) set({ error: t('无法保存离线草稿') }) })
        return
      }
      if (threadId) get().rememberThreadPrefs(targetId, agent, threadId, prefs)
    },

    terminalLaunchModel: (desktopId, targetId) => {
      const state = get()
      const sessionId = sessionKey(targetId, 'claude')
      const active = state.activeId === desktopId
      const table = active ? state.modelPrefs : (desktopModelPrefs[desktopId] ?? {})
      return terminalLaunchModel(prefsFor(table, 'claude', sessionId, null), active ? state.models[sessionId]?.models ?? [] : [],
        active ? state.agentSettings?.hiddenModels?.claude : undefined)
    },

    rememberTerminalModel: (desktopId, targetId, patch) => {
      const state = get()
      const table = state.activeId === desktopId ? state.modelPrefs : (desktopModelPrefs[desktopId] ?? {})
      const base = prefsFor(table, 'claude', sessionKey(targetId, 'claude'), null)
      saveModelPrefs({ ...table, claude: { model: base.model, effort: base.effort, serviceTier: null, ...patch } }, desktopId)
    },

    rememberThreadPrefs: (targetId, agent, threadId, prefs) => {
      const sessionId = sessionKey(targetId, agent)
      // 记下改选时会话历史的配置；之后历史变了才说明是另一端换过模型。
      const view = get().sessions[sessionId]?.state.threads[threadId]
      const saved = view?.lastTurnConfig ?? view?.savedConfig
      const record = !prefs.seen && saved ? { ...prefs, seen: { ...saved } } : prefs
      saveModelPrefs(putThreadPrefs(get().modelPrefs, threadPrefsKey(sessionId, threadId), record))
    },

    ...quota.actions,
    ...fileViewer.actions,

    addAnnotation: (quote, comment = '', expectedDraftKey) => {
      const value = quote.trim()
      const key = currentDraftKey()
      if (!value || !key || (expectedDraftKey !== undefined && expectedDraftKey !== key)) return
      const { draftText, draftImages, annotations } = get()
      saveDraft(key, { text: draftText, images: draftImages, annotations: addDraftQuote(annotations, { id: makeId(), quote: value, comment }) })
    },

    updateAnnotation: (id, comment) => {
      const key = currentDraftKey()
      if (!key) return
      const { draftText, draftImages, annotations } = get()
      saveDraft(key, { text: draftText, images: draftImages, annotations: annotations.map((item) => (item.id === id ? { ...item, comment } : item)) })
    },

    removeAnnotation: (id) => {
      const key = currentDraftKey()
      if (!key) return
      const { draftText, draftImages, annotations } = get()
      saveDraft(key, { text: draftText, images: draftImages, annotations: annotations.filter((item) => item.id !== id) })
    },

    handleGatewayEvent: (event) => {
      if (isHeartbeat(event)) return
      switch (event.name) {
        case 'projects.changed': {
          const { activeId } = get()
          if (activeId) void useWorkspace.getState().loadProjects(activeId, { changed: true })
          return
        }
        case 'settings.defaultAgents':
          if (!get().agentSettings?.agentAuthRuntimeIds) {
            const conn = activeConnection(get())
            if (conn) clearAgentAuthCache(conn.id)
          }
          set({ agentAuth: {} })
          void get().loadAgentSettings('invalidate')
          return
        case 'account.ready':
          announceAccountReady()
          return
        case 'settings.access':
          void get().loadAgentSettings('invalidate')
          return
        case 'mobile.queue':
          sendQueue.applyRelayUpdate(event.payload)
          return
        case 'mobile.terminal': {
          const desktopId = get().activeId
          if (desktopId) {
            deliverTerminalEvent(desktopId, event.payload)
            const terminal = event.payload
            if (notificationsEnabled() && isRecord(terminal) && typeof terminal.targetId === 'string' && typeof terminal.projectId === 'string') {
              if (terminal.name === 'term.activity') mobileAlerts.terminal(desktopId, terminal.targetId, terminal.projectId, terminal.payload)
              if (terminal.name === 'term.exit' && isRecord(terminal.payload)) {
                mobileAlerts.terminal(desktopId, terminal.targetId, terminal.projectId, { ...terminal.payload, alive: false })
              }
            }
          }
          return
        }
        case 'target.removed': {
          const payload = event.payload
          if (!isRecord(payload) || typeof payload.id !== 'string' || !payload.id || payload.id === 'local') return
          const { id } = payload
          const needsRead = !!targetListRead?.pending || !get().targets.length
          targetListRead = undefined
          set((state) => {
            const targetStates = { ...state.targetStates }
            const targetErrors = { ...state.targetErrors }
            delete targetStates[id]
            delete targetErrors[id]
            return {
              targets: state.targets.filter((target) => target.id !== id),
              cachedQuotaTargets: state.cachedQuotaTargets.filter((target) => target.id !== id),
              targetStates, targetErrors,
              connectingId: state.connectingId === id ? null : state.connectingId,
              credential: state.credential?.targetId === id ? null : state.credential,
            }
          })
          if (needsRead) void get().loadTargets()
          return
        }
        case 'target.enabled': {
          const payload = event.payload
          if (!isRecord(payload) || typeof payload.id !== 'string' || typeof payload.enabled !== 'boolean') return
          const { id, enabled } = payload
          const needsRead = targetListRead?.pending || !get().targets.some((target) => target.id === id)
          targetListRead = undefined
          const update = (target: Target): Target => target.id === id ? { ...target, enabled } : target
          set((state) => {
            const errors = { ...state.targetErrors }
            delete errors[id]
            return {
              targets: state.targets.map(update),
              cachedQuotaTargets: state.cachedQuotaTargets.map(update),
              ...(!enabled ? {
                targetErrors: errors,
                targetStates: applyTargetState(state.targetStates, { id, state: 'idle' }),
                connectingId: state.connectingId === id ? null : state.connectingId,
                credential: state.credential?.targetId === id ? null : state.credential,
              } : {}),
            }
          })
          if (needsRead) void get().loadTargets()
          return
        }
        case 'target.state': {
          const payload = event.payload
          set((state) => ({ targetStates: applyTargetState(state.targetStates, payload) }))
          const record = isRecord(payload) ? payload : null
          const id = typeof record?.id === 'string' ? record.id : ''
          if (!id) return
          if (record?.state !== 'ready') {
            targetLinkEpochs.set(id, (targetLinkEpochs.get(id) ?? 0) + 1)
            if (get().agentAuth[id]) {
              const agentAuth = { ...get().agentAuth }
              delete agentAuth[id]
              set({ agentAuth })
            }
            for (const session of Object.values(get().sessions)) {
              if (session.targetId !== id) continue
              useSkills.getState().invalidate(session.rpc)
              quota.policy.detach(session.key)
              session.loadedThreads.clear()
              session.resumedCodexThreads.clear()
              session.transport.interruptReplay(session.opened)
              if (session.opened || session.linkInterrupted) {
                patchSession(session.key, (value) => ({
                  ...value, opened: value.opened && record?.state !== 'idle', linkInterrupted: true,
                }), session)
              }
            }
          }
          if (record?.state === 'error') {
            const detail = typeof record.detail === 'string' ? record.detail : t('连接失败')
            const message = hostKeyMessage({ message: detail }, t('连接失败'))
            set((state) => ({
              targetErrors: { ...state.targetErrors, [id]: message },
              notice: isHostKeyError({ message: detail }) ? HOST_KEY_HINT : state.notice,
            }))
          } else if (record?.state === 'ready') {
            set((state) => {
              const errors = { ...state.targetErrors }
              delete errors[id]
              return { targetErrors: errors }
            })
            const epoch = desktopConnection.desktopEpoch
            const desktopId = get().activeId
            void (async () => {
              if (epoch !== desktopConnection.desktopEpoch || !desktopId || !get().eventsConnected || get().targetStates[id]?.state !== 'ready') return
              if (Object.values(get().sessions).some((session) => session.targetId === id && session.linkInterrupted)) {
                await get().attachOpened(id)
                if (epoch !== desktopConnection.desktopEpoch) return
              }
              // 切回设备后，目标可能晚于事件流就绪，此时还没有可恢复的 Agent 通道。
              for (const address of sendQueue.pendingQueueAddresses(desktopId)) {
                if (address.targetId === id) void resumeConnectedQueue(address)
              }
              if (get().selectedTargetId === id && get().selectedProjectId) void get().refreshThreads()
            })()
          }
          return
        }
        case 'codex.recv': {
          const { payload } = event
          const key = recvSessionKey(payload)
          if (key) get().sessions[key]?.transport.handleRecv(payload)
          const desktopId = get().activeId
          if (desktopId && notificationsEnabled()) mobileAlerts.agentEvent(desktopId, payload)
          if (desktopId && isRecord(payload) && typeof payload.targetId === 'string' && typeof payload.seq === 'number'
            && payload.replay !== true && isRecord(payload.msg)
            && (payload.msg.method === 'thread/started' || payload.msg.method === 'turn/completed')) {
            // 工作台也需要知道没有在本机打开过的会话有新活动。
            for (const listener of workspaceActivityListeners) listener(desktopId, payload.targetId, recvAgent(payload))
          }
          return
        }
        case 'mobile.replay.complete': {
          const key = recvSessionKey(event.payload)
          const session = key ? get().sessions[key] : undefined
          const payload = isRecord(event.payload) ? event.payload : null
          const seq = typeof payload?.lastSeq === 'number' ? payload.lastSeq : undefined
          const ids: unknown = payload?.pendingInteractionIds
          if (session) session.transport.completeReplay(seq,
            Array.isArray(ids) && ids.every((id) => typeof id === 'string' || typeof id === 'number')
              ? () => reconcilePendingApprovals(session, new Set<RequestId>(ids))
              : undefined, payload ?? undefined)
          return
        }
        case 'server.evt': {
          const payload = isRecord(event.payload) ? event.payload : null
          if (payload?.name === 'ui.notify' && payload.replay === true) return
          const targetId = typeof payload?.targetId === 'string' ? payload.targetId : ''
          const eventDesktop = get().activeId
          if (eventDesktop && targetId && typeof payload?.name === 'string') {
            for (const listener of serverEvtListeners) listener(eventDesktop, targetId, payload.name, payload.payload)
          }
          if (payload?.name === QUOTA_ACTIVITY_EVENT && targetId) {
            const activity = readQuotaActivity(payload.payload)
            if (activity) {
              quota.policy.observe(sessionKey(targetId, activity.agent), activity)
              if (activity.agent === 'pi') void get().refreshPiQuota(targetId)
              else if (activity.agent === 'codex') void get().refreshRateLimits(targetId)
              else if (activity.agent === 'claude' && activity.attached) void get().refreshClaudeRateLimits(targetId)
            }
            return
          }
          if (payload?.name === 'server.restarted' && targetId) {
            const desktopId = get().activeId
            for (const agent of ['codex', 'claude', 'pi'] as const) quota.policy.reset(sessionKey(targetId, agent))
            quota.clearCodex(targetId)
            quota.clearClaude(targetId)
            for (const session of Object.values(get().sessions)) {
              if (session.targetId === targetId) {
                useSkills.getState().invalidate(session.rpc)
                if (desktopId) {
                  for (const thread of Object.values(session.state.threads)) {
                    if (thread.status !== 'running' && !thread.pendingApprovals.length) continue
                    const key = sendKey({ desktopId, targetId, agent: session.agent, threadId: thread.id })
                    // i18n-ignore: persisted queue messages are translated when displayed
                    sendQueue.pauseQueue(key, '上一轮未完成，队列已暂停')
                  }
                }
                patchSession(session.key, (value) => ({
                  ...value, accessSupported: undefined, threadRecovery: undefined, state: interruptOnServerRestart(value.state),
                }), session)
              }
            }
          }
          if (payload?.name === 'codex.exited' && targetId) {
            const agent = exitedAgent(payload)
            const restarting = isRecord(payload.payload) && payload.payload.restarting === true
            for (const kind of agent ? [agent] : ['codex', 'claude', 'pi'] as const) quota.policy.reset(sessionKey(targetId, kind))
            const desktopId = get().activeId
            if (desktopId) {
              // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
              sendQueue.pauseQueues(agent ? [desktopId, targetId, agent] : [desktopId, targetId], 'Agent 已退出，队列已暂停')
            }
            for (const session of Object.values(get().sessions)) {
              if (session.targetId !== targetId || (agent !== null && session.agent !== agent)) continue
              useSkills.getState().invalidate(session.rpc)
              session.loadedThreads.clear()
              session.resumedCodexThreads.clear()
              session.transport.interruptReplay(false)
              clearPendingApprovals(session)
              patchSession(session.key, (value) => ({
                ...value,
                state: failActiveThreads(value.state, restarting
                  ? t('{agent} 的运行任务因强制重启已中断', { agent: agentLabel(value.agent) })
                  : t('{agent} 进程已退出', { agent: agentLabel(value.agent) })),
                opened: false,
                openError: restarting ? null : t('{agent} 进程已退出，下次操作将重新启动', { agent: agentLabel(value.agent) }),
                restartEpoch: (value.restartEpoch ?? 0) + 1,
                ...(restarting ? { openErrorCode: undefined } : {}),
              }))
            }
            if (agent === null || agent === 'codex') quota.clearCodex(targetId, isRecord(payload.payload) && payload.payload.accountChanged === true)
            if (agent === null || agent === 'claude') quota.clearClaude(targetId)
          }
          return
        }
        case 'hostKey.prompt': {
          set({ notice: HOST_KEY_HINT })
          return
        }
        case 'mobile.notice': {
          // 网关把 hostKey.prompt 转成不含 promptId 的提示，手机端只能引导用户在电脑上确认。
          const payload = isRecord(event.payload) ? event.payload : null
          const message =
            (typeof payload?.message === 'string' ? payload.message : null) ??
            (payload?.kind === 'hostKey' ? HOST_KEY_HINT : null)
          if (message) set({ notice: message })
          return
        }
        case 'unauthorized': {
          const id = get().activeId
          if (id) desktopConnection.markRepair(id, 'unauthorized', t('设备已被撤销，请重新配对'))
          return
        }
        default:
          return
      }
    },

    goBack: () => {
      if (get().viewer) {
        get().closeViewer()
        return true
      }
      const page = get().page
      if (page === 'form') {
        get().closeForm()
        return true
      }
      if (page === 'chat') {
        leaveChat()
        return true
      }
      if (page === 'threads') {
        const page = get().threadsReturnPage
        beginNavigation()
        set({
          page,
          ...(page === 'workspace' ? { selectedTargetId: null } : {}),
          selectedProjectId: null,
          selectedThreadId: null,
        })
        return true
      }
      if (page === 'projects') {
        beginNavigation()
        set({ page: get().projectsReturnPage, selectedTargetId: null, directory: null })
        return true
      }
      if (page === 'targets') {
        beginNavigation()
        set({ page: get().targetsReturnPage })
        return true
      }
      if (page === 'workspace') {
        get().deactivate()
        return true
      }
      return false
    },

    clearError: () => set({ error: null }),
    clearNotice: () => set({ notice: null }),
  }
})
