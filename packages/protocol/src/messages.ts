import type { TranslationRequest } from './translation'
import type { PreviewMethods } from './preview'
import type { AgentCapabilities } from './agents'
import type { WorkspaceMethods } from './workspace'
import type { ScheduleMethods } from './schedule'
import type { PluginMethods } from './plugins'
import type { AccountNodeMethods } from './account'
import type { AgentInstallParams, AgentInstallResult } from './agentInstall'
import type { AgentUpdateParams, AgentUpdateResult, AgentUpdatesParams, AgentUpdatesResult } from './agentUpdates'
import type { SystemProcessesResult } from './systemProcesses'
import { isProtocolNumber } from './protocolCompat'
import { hasOwn, isErrorMessage, isNumber, isRecord, isString } from './guards'
import type { JsonRpcId } from './jsonrpc'

/** builtAt：客户端携带的 Server 构建时间（毫秒），供目标机判断替换请求的先后；旧客户端不带。 */
export type ClientInfo = { name: string; version: string; builtAt?: number }
export type WireError = { code: string | number; message: string }

/** §11.2：缺省 agent 等同 codex，旧客户端不带该字段仍按 codex 处理。 */
export type AgentKind = 'codex' | 'claude' | 'pi'

/** 只在手机核对通知时查询，序号来自 codex.recv，不含任何请求或消息正文。 */
export type NotificationSnapshot = {
  instance: string
  through: number
  running: string[]
  completed: number[]
  requests: number[]
  questionPending?: boolean
}

/** Display fields only, never raw CLI output or credentials. */
export type AgentAccountDetails = {
  status: AgentAuthStatus
  method?: string
  email?: string
  plan?: string
  organization?: string
  outOfSync?: boolean
}

export type AgentAuthStatus = 'loggedIn' | 'apiKey' | 'configured' | 'required' | 'notRequired' | 'providerRequired' | 'unknown'
export const AGENT_AUTH_STATUS_MAX_AGE_MS = 60_000

export function isAgentKind(x: unknown): x is AgentKind {
  return x === 'codex' || x === 'claude' || x === 'pi'
}

/** 解析可选 agent：缺省为 codex，显式但非法的值返回 null 让调用方报参数错误。 */
export function parseAgent(x: unknown): AgentKind | null {
  if (x === undefined) return 'codex'
  return isAgentKind(x) ? x : null
}

export type Hello = {
  t: 'hello'
  /** 客户端支持的最高协议号 */
  protocol: number
  token: string
  client: ClientInfo
  /** 客户端能接收的压缩方式。旧 Server 忽略，继续发明文。 */
  compression?: string[]
}

export type Welcome = {
  t: 'welcome'
  /** 本连接协商后的协议号 */
  protocol: number
  serverVersion: string
  /** Server 构建时间（毫秒）；旧 Server 不带 */
  builtAt?: number
  pid: number
  /** 选用的压缩方式，welcome 之后 Server 发出的内容都按它压缩；缺省为明文。 */
  compression?: string
}

export type Req = { t: 'req'; id: number; method: string; params?: unknown }

export type ResOk = { t: 'res'; id: number; ok: true; result: unknown }
export type ResErr = { t: 'res'; id: number; ok: false; error: WireError }
export type Res = ResOk | ResErr

export type Evt = { t: 'evt'; name: string; payload: unknown }
export type CodexSend = {
  t: 'codex.send'
  msg: unknown
  agent?: AgentKind
  /** 请求目标机按恢复结果的游标一并读取历史首页。旧服务忽略，Agent 不接收此字段。 */
  historyPageSize?: number
}

export function isHistoryPageSize(size: unknown): size is number {
  return isNumber(size) && Number.isInteger(size) && size >= 1 && size <= 32
}

export type CodexRecv = { t: 'codex.recv'; seq: number | null; msg: unknown; agent?: AgentKind; replay?: true }
export type McpControlAction = 'reconnect' | 'enable' | 'disable'
export type BackgroundTask = {
  id: string
  type: string
  description: string
  itemId?: string
  runId?: string
  parentTaskId?: string
  /** 目标机首次收到这项任务的时间，旧版 Server 没有此字段。 */
  startedAt?: number
  progress?: { summary?: string; lastTool?: string; toolCalls?: number; tokens?: number; durationMs?: number }
}

const COMMAND_TASK_TYPES: ReadonlySet<string> = new Set(['local_bash', 'shell', 'monitor', 'monitor_mcp', 'monitor_ws'])

/**
 * 后台命令和监视常是开发服务器或日志跟踪，可能一直不结束，因此不算本轮还在等的任务。
 * 同时收录 SDK 的任务类型和 Stop Hook 的类型名，未收录的类型按仍在等处理。
 */
export function isBackgroundCommand(type: string): boolean {
  return COMMAND_TASK_TYPES.has(type)
}

/** 仅下发进程内计划的摘要。id 绑定当前这一批计划，防止旧页面停止后来的循环。 */
export type WakeupSummary = { id: string; count: number; nextAt: number }
export type BackgroundTaskSnapshot = {
  method: 'qingcode/backgroundTasks/snapshot'
  params: { threads: { threadId: string; tasks: BackgroundTask[]; wakeup?: WakeupSummary }[] }
}
export type AgentReplayCursor = { sinceSeq: number; throughSeq?: number; approvalsAfter?: number }
export type AgentReplayPage = {
  /** 同一事件缓冲区的标识，避免重启后把相同序号误当成连续回放。 */
  instance?: string
  events: { seq: number; msg: unknown }[]
  lastSeq: number
  truncated: boolean
  next: AgentReplayCursor | null
  accessModes: boolean
  /** 首页的快照覆盖到本次回放的 lastSeq。 */
  backgroundTaskSnapshot?: BackgroundTaskSnapshot
  /** 首页提供该游标处仍待处理的远程交互请求编号。 */
  pendingInteractionIds?: JsonRpcId[]
}
export type ErrorMsg = { t: 'error'; code: string | number; message: string }

export type ClientMessage = Hello | Req | CodexSend
export type ServerMessage = Welcome | Res | Evt | CodexRecv | ErrorMsg
export type WireMessage = ClientMessage | ServerMessage

export type FsEntry = { name: string; kind: 'dir' | 'file' | 'symlink' }

/** 目标机盘符或挂载点。容量按字节计，total 为已用加用户可用空间。 */
export type DiskUsage = { path: string; used: number; total: number }

export interface ServerMethods extends TranslationRequest, PreviewMethods, WorkspaceMethods, ScheduleMethods, PluginMethods, AccountNodeMethods {
  ping: { params: void; result: {
    serverVersion: string
    protocol: number
    builtAt?: number
    sessionAbi?: number
    sessionVersion?: string
    sessionAgents?: AgentKind[]
    previousTurns?: number
    previousTerminals?: number
  } }
  'system.metrics': {
    params: void
    result: {
      cpuThreads: number
      cpuUsage: number | null
      memoryUsed: number
      memoryTotal: number
      /** 旧服务或不支持采样的平台缺省。 */
      disks?: DiskUsage[]
    }
  }
  /** 全机进程树的 CPU/内存按终端、对话 Agent、服务自身归集；不含进程名与命令行。 */
  'system.processes': { params: Record<string, never> | undefined; result: SystemProcessesResult }
  /** drives 仅 Windows 目标返回，形如 `D:\\`，按盘符排序；旧版 server 没有该字段。 */
  'fs.home': { params: void; result: { path: string; drives?: string[] } }
  'fs.list': {
    params: { path: string; dirsOnly?: boolean }
    result: { path: string; entries: FsEntry[] }
  }
  'codex.probe': {
    params: { codexPath?: string }
    result: { available: boolean }
  }
  'codex.open': {
    params: {
      codexPath?: string
      claudePath?: string
      piPath?: string
      codexHome?: string
      codexPromptSuggestions?: boolean
      codexBackgroundTasks?: boolean
      claudeConfigDir?: string
      claudeSdk?: boolean
      agent?: AgentKind
    }
    result: {
      initialize: unknown
      lastSeq: number
      codexVersion?: string
      agentVersion?: string
      /** 旧版 server 只带其中一部分字段。 */
      capabilities?: Partial<AgentCapabilities> & Pick<AgentCapabilities, 'approvals' | 'rateLimits'>
    }
  }
  'codex.attach': {
    params: { sinceSeq: number; agent?: AgentKind }
    result: { lastSeq: number; truncated: boolean; accessModes?: boolean }
  }
  /** 网关内部的定向回放。逐页返回，不向 daemon 连接广播历史帧。 */
  'codex.replay': {
    params: AgentReplayCursor & { agent?: AgentKind }
    result: AgentReplayPage
  }
  'codex.status': {
    /** 关系图一次查询整台机器。手机网关按终端授权选择范围。 */
    params: {
      agent?: AgentKind; chatActivity?: 'structured' | 'all'; notifications?: true
      notificationQuestion?: { threadId: string; id: string }
    }
    result: { running: boolean; pid?: number; activeTurns: number; backgroundTasks?: boolean; threadRecovery?: true; chatActive?: boolean; notifications?: NotificationSnapshot }
  }
  'codex.mcpReload': {
    params: { codexHome?: string }
    result: Record<string, never>
  }
  /** 仅 IPC。检查时不返回账号，确认时必须携带同一进程、同一账号变化对应的标识。 */
  'codex.accountSync': {
    params: { confirm?: string }
    result: { state: 'unchanged' | 'unknown' | 'restarted' } | { state: 'changed'; confirmation: string }
  }
  'agent.restart': {
    params: ServerMethods['codex.open']['params'] & { agent: AgentKind }
    /** stoppedPids 为已确认退出的 Agent 进程，原本未运行时为空。Claude 和 pi 在下次使用时才启动，没有 pid。旧服务返回空对象。 */
    result: { stoppedPids?: number[]; pid?: number }
  }
  'agent.authStatus': {
    params: ServerMethods['codex.open']['params'] & { agent: AgentKind; provider?: string; force?: true; details?: true }
    /** 复用目标机缓存时附带剩余毫秒数，避免客户端重新计算完整有效期。 */
    result: AgentAccountDetails & { cacheForMs?: number }
  }
  /** 用户在设置里点击后，用目标机 npm 安装官方 Agent CLI；仅本机 IPC（含 SSH 转发）可用。 */
  'agent.install': { params: AgentInstallParams; result: AgentInstallResult }
  /** Agent CLI 新版本提示：本地 --version 加 registry 查询（每天最多联网一次），不启动会话、不自动升级。 */
  'agent.updates': { params: AgentUpdatesParams; result: AgentUpdatesResult }
  /** 用户确认后在目标机执行官方升级命令（白名单），以升级后的版本判定成败；仅本机 IPC（含 SSH 转发）可用。 */
  'agent.update': { params: AgentUpdateParams; result: AgentUpdateResult }
  /** 直连只提交官方签名的更新。目标机无法下载时，电脑经同一连接中转 Brotli 包。 */
  'server.update': {
    params: { manifest: string; archive?: string; runtime?: { offset: number; data: string; last: boolean; gzip: boolean } }
    result: { status: 'current' | 'queued' | 'relay' | 'busy' | 'disabled' | 'cooldown' | 'incompatible' }
      | { status: 'runtime'; platform: string; sha256: string; offset: number }
  }
  'server.awaitIdle': { params: void; result: Record<string, never> }
  'server.shutdown': { params: { whenIdle: true } | void; result: Record<string, never> }
  /** Agent 经 `qn notify` 请求提醒用户；daemon 广播 evt `ui.notify`。 */
  'ui.notify': {
    params: UiNotifyParams
    /** delivered 仅统计界面连接。forwarded 是另行转发的节点网关数，无法确认网关后的手机是否在线。 */
    result: { delivered: number; forwarded?: number }
  }
  /** Agent 经 `qn open` 请求在编辑器中打开文件；daemon 广播 evt `ui.open`。 */
  'ui.open': { params: UiOpenParams; result: { delivered: number } }
  /** Whether a chat may start other chats, and the chats it started. Changes broadcast evt `collaboration.changed`. */
  'collaboration.get': { params: { agent: AgentKind; threadId: string }; result: import('./collaboration').CollaborationState }
  'collaboration.set': { params: import('./collaboration').CollaborationSetParams; result: import('./collaboration').CollaborationState }
  /** 目标机记录的会话未读状态，电脑和手机共用；变化时广播 evt `thread.unread`。 */
  'thread.unread.list': { params: void; result: { threads: ThreadUnreadEntry[]; tools?: import('./threadTools').ThreadTools } }
  'thread.later.set': { params: { agent: AgentKind; threadId: string; at: number | null }; result: import('./threadTools').ThreadTools }
  'thread.search': { params: import('./threadTools').ContentQuery; result: import('./threadTools').ContentPage }
  'thread.search.cancel': { params: { searchId: string }; result: Record<string, never> }
  'thread.unread.set': {
    params: { agent?: AgentKind; threadId: string; unread: boolean; failedAt?: number }
    result: { changed: boolean }
  }
  'thread.attention.list': { params: void; result: { threads: ThreadAttentionEntry[]; dismissed?: DismissedQuestions[] } }
  /** 关闭异步提问，不通知 Agent。变化随 evt `thread.attention.changed` 广播。 */
  'thread.attention.dismiss': { params: { agent?: AgentKind; threadId: string; questionIds: string[] }; result: Record<string, never> }
}

export type ThreadUnreadEntry = { agent: AgentKind; threadId: string; at: number }
/** evt `thread.unread` 的负载：turn 完成时 daemon 自动标记未读，客户端查看后回写已读。 */
export type ThreadUnreadEvent = { agent: AgentKind; threadId: string; unread: boolean; failedAt?: number }
export type ThreadAttentionEntry = {
  agent: AgentKind
  threadId: string
  at: number
  approvals: number
  questions: number
  failed: boolean
  failedAt?: number
  /** failed 是因为 daemon 或 Agent 意外退出，这一轮没有完成。 */
  interrupted?: true
}

/** 历史中因进程意外退出而中断的轮次以此作为错误说明，客户端据此显示标题。 */
export const UNFINISHED_TURN_MESSAGE = '目标机 Server 或 Agent 意外退出，这一轮没有完成。部分操作可能已经执行，确认后可点「继续」。'
export type DismissedQuestions = Pick<ThreadAttentionEntry, 'agent' | 'threadId'> & { dismissed: string[] }
export type ThreadAttentionEvent = Pick<ThreadAttentionEntry, 'agent' | 'threadId'> & {
  entry: ThreadAttentionEntry | null
  /** 该对话中已关闭的异步题标识，没有时省略。 */
  dismissed?: string[]
}

export type UiNotifyParams = { title?: string; body: string }
export type UiOpenParams = { path: string; line?: number; column?: number }
/** evt `ui.notify` / `ui.open` 的载荷与请求参数相同。 */
export type UiNotifyEvt = UiNotifyParams
export type UiOpenEvt = UiOpenParams

export type ServerMethod = keyof ServerMethods
export type ServerParams<M extends ServerMethod> = ServerMethods[M]['params']
export type ServerResult<M extends ServerMethod> = ServerMethods[M]['result']

export function parseClientMessage(x: unknown): ClientMessage | null {
  if (!isRecord(x)) return null
  switch (x.t) {
    case 'hello':
      // 是否兼容由协商决定，这里只校验形状。
      if (!isProtocolNumber(x.protocol)) return null
      if (!isString(x.token)) return null
      if (!isRecord(x.client) || !isString(x.client.name) || !isString(x.client.version)) {
        return null
      }
      return x as unknown as ClientMessage
    case 'req':
      if (!isNumber(x.id) || !isString(x.method)) return null
      return x as unknown as ClientMessage
    case 'codex.send':
      // msg 是 codex 的原始 JSON-RPC，形状由 codex 决定，这里只保证它是可转发的对象。
      if (!hasOwn(x, 'msg') || !isRecord(x.msg)) return null
      if (hasOwn(x, 'agent') && !isAgentKind(x.agent)) return null
      if (hasOwn(x, 'historyPageSize') && !isHistoryPageSize(x.historyPageSize)) return null
      return x as unknown as ClientMessage
    default:
      return null
  }
}

export function parseServerMessage(x: unknown): ServerMessage | null {
  if (!isRecord(x)) return null
  switch (x.t) {
    case 'welcome':
      if (!isProtocolNumber(x.protocol)) return null
      if (!isString(x.serverVersion) || !isNumber(x.pid)) return null
      return x as unknown as ServerMessage
    case 'res':
      if (!isNumber(x.id)) return null
      if (x.ok === true) return hasOwn(x, 'result') ? (x as unknown as ServerMessage) : null
      if (x.ok === false) return isErrorMessage(x.error) ? (x as unknown as ServerMessage) : null
      return null
    case 'evt':
      if (!isString(x.name) || !hasOwn(x, 'payload')) return null
      return x as unknown as ServerMessage
    case 'codex.recv':
      if (x.seq !== null && !isNumber(x.seq)) return null
      if (!hasOwn(x, 'seq') || !hasOwn(x, 'msg') || !isRecord(x.msg)) return null
      if (hasOwn(x, 'agent') && !isAgentKind(x.agent)) return null
      if (hasOwn(x, 'replay') && (x.seq === null || x.replay !== true)) return null
      return x as unknown as ServerMessage
    case 'error':
      if (!isErrorMessage(x)) return null
      return x as unknown as ServerMessage
    default:
      return null
  }
}
