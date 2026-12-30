import type { ServerMethod, ServerParams } from './messages'
import type { JsonRpcResponse } from './jsonrpc'

const targetStates = ['idle', 'connecting', 'deploying', 'ready', 'error'] as const
export type TargetState = typeof targetStates[number]
export type TargetStateEvent = {
  id: string
  state: TargetState
  detail?: string
  serverUpToDate?: boolean
  /** 自动重连仍在后台进行时，记录本次断线的时间。 */
  reconnectStartedAt?: number
}
export type TargetListState = { id: string; connectionState?: TargetState; serverUpToDate?: boolean }

export function isTargetState(value: unknown): value is TargetState {
  return targetStates.some((state) => state === value)
}

export function mergeTargetListStates(
  current: Record<string, TargetStateEvent>,
  beforeRequest: Record<string, TargetStateEvent>,
  targets: readonly TargetListState[],
): Record<string, TargetStateEvent> {
  const updates: Array<[string, TargetStateEvent]> = []
  for (const { id, connectionState, serverUpToDate } of targets) {
    // 列表读取期间实时事件可能已经更新了状态，优先使用实时事件。
    const previous = current[id]
    if (!connectionState || previous !== beforeRequest[id]) continue
    if (previous?.state === connectionState && previous.serverUpToDate === serverUpToDate) continue
    const detail = previous?.state === connectionState ? previous.detail : undefined
    updates.push([id, { id, state: connectionState,
      ...(detail !== undefined ? { detail } : {}),
      ...(serverUpToDate !== undefined ? { serverUpToDate } : {}),
    }])
  }
  return updates.length ? { ...current, ...Object.fromEntries(updates) } : current
}

export const MOBILE_TERMINAL_METHODS = [
  'mobile.term.list', 'mobile.term.open', 'mobile.term.attach', 'mobile.term.detach',
  'mobile.term.chatQueue', 'mobile.term.chatRead', 'mobile.term.chatInput', 'mobile.term.chatRestart',
  'mobile.term.write', 'mobile.term.resize', 'mobile.term.close',
  // 把手机选的图片或文件写到项目 .qingcode/terminal-paste 下，返回路径供粘贴进终端。
  'mobile.term.upload',
] as const

export const MOBILE_FILE_METHODS = ['mobile.files.list', 'mobile.files.search', 'mobile.files.searchCancel', 'mobile.files.read'] as const

// 对话控制可能已在目标机生效，回包跟随原 HTTP 请求，避免事件流重连丢失结果。
const agentHttpReplyMethods = new Set([
  'thread/start', 'thread/compact/start', 'turn/start', 'turn/steer', 'turn/interrupt', 'qingcode/backgroundTasks/stop',
])

export const usesMobileAgentHttpReply = (method: string): boolean => agentHttpReplyMethods.has(method)

/** 手机网关公开的入口，项目文件和终端在网关内核对归属后再调用服务端。 */
export const MOBILE_RPC_METHODS = [
  'targets.list', 'target.connect', 'target.disconnect', 'projects.list', 'projects.save', 'mobile.projects.add', 'mobile.projects.manage',
  'usageReports.list', 'plugins.installCcusage', 'plugins.cancelInstall',
  'server.req', 'codex.send', 'mobile.turn.start', 'mobile.agents', 'mobile.agentAuth', 'mobile.history.open', 'mobile.history.read', 'mobile.history.cancel',
  'mobile.queue.put', 'mobile.queue.status', 'mobile.queue.take', 'mobile.queue.ack', 'mobile.operation.get',
  'mobile.account.enroll', 'mobile.preview', 'mobile.image.preview', 'mobile.linkDrop', 'mobile.traffic', ...MOBILE_FILE_METHODS, ...MOBILE_TERMINAL_METHODS,
] as const

export type MobileTrafficRow = {
  route: 'hub' | 'lan'
  method: MobileRpcMethod | 'events' | 'mobile.image.thumbnail'
  requests: number
  up: number
  down: number
}

export type MobileProjectAdd = { targetId: string; path: string; trusted: boolean }
export type MobileProjectAction = 'hide' | 'remove' | 'trust'

export function parseMobileProjectAdd(value: unknown): MobileProjectAdd | null {
  if (typeof value !== 'object' || value === null) return null
  const { targetId, path, trusted } = value as Partial<MobileProjectAdd>
  if (typeof targetId !== 'string' || !targetId.trim() || typeof path !== 'string' || path.length > 4096 ||
      path.includes('\0') || !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path.trim()) || typeof trusted !== 'boolean') return null
  return { targetId: targetId.trim(), path: path.trim(), trusted }
}

export const MOBILE_LINK_DROP_REASONS = [
  'peer_closed', 'interrupted', 'network_changed', 'heartbeat_timeout', 'background', 'unauthorized', 'switched',
] as const
export type MobileLinkDropReason = typeof MOBILE_LINK_DROP_REASONS[number]
export type MobileLinkRoute = 'lan' | 'hub'
export type MobileLinkDrop = { at: number; route: MobileLinkRoute; elapsedMs: number; reason: MobileLinkDropReason }

export function parseMobileLinkDrop(value: unknown): MobileLinkDrop | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { at, route, elapsedMs, reason } = value as Partial<MobileLinkDrop>
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at > 8_640_000_000_000_000 ||
      typeof elapsedMs !== 'number' || !Number.isSafeInteger(elapsedMs) || elapsedMs < 0 ||
      (route !== 'lan' && route !== 'hub') || !reason || !MOBILE_LINK_DROP_REASONS.includes(reason)) return undefined
  return { at, route, elapsedMs, reason }
}

export type MobileOperationReceipt =
  | { state: 'missing' | 'pending' | 'unknown' }
  | { state: 'confirmed'; reply: JsonRpcResponse }

/** 手机 server.req 白名单。fs.read 是兼容入口，由网关转成受限的项目预览。 */
export const MOBILE_SERVER_METHODS = [
  'ping', 'fs.home', 'fs.list', 'codex.open', 'codex.attach', 'codex.status', 'agent.authStatus',
  'translation.read', 'translation.toggle', 'translation.skip', 'translation.cancel', 'translation.reply',
  'thread.later.set', 'thread.search', 'thread.search.cancel', 'git.workspaceInfo', 'git.pr.status',
  'thread.unread.list', 'thread.unread.set', 'thread.attention.list', 'thread.attention.dismiss', 'fs.read',
  'schedule.continuation.get', 'schedule.continuation.enable', 'schedule.continuation.cancel',
] as const satisfies readonly ServerMethod[]

export type MobileFileMethod = typeof MOBILE_FILE_METHODS[number]
export type MobileTerminalMethod = typeof MOBILE_TERMINAL_METHODS[number]
export type MobileRpcMethod = typeof MOBILE_RPC_METHODS[number]
export type MobileServerMethod = typeof MOBILE_SERVER_METHODS[number]
export type MobileServerCall<M extends MobileServerMethod = MobileServerMethod> = {
  [K in M]: { method: K } & (ServerParams<K> extends void
    ? { params?: Record<string, never> }
    : { params: ServerParams<K> })
}[M]
export type MobileServerRequest = { targetId: string } & MobileServerCall

const rpcMethods: ReadonlySet<string> = new Set(MOBILE_RPC_METHODS)
const serverMethods: ReadonlySet<string> = new Set(MOBILE_SERVER_METHODS)
const fileMethods: ReadonlySet<string> = new Set(MOBILE_FILE_METHODS)
const terminalMethods: ReadonlySet<string> = new Set(MOBILE_TERMINAL_METHODS)

export const isMobileRpcMethod = (value: string): value is MobileRpcMethod => rpcMethods.has(value)
export const isMobileServerMethod = (value: string): value is MobileServerMethod => serverMethods.has(value)
export const isMobileFileMethod = (value: string): value is MobileFileMethod => fileMethods.has(value)
export const isMobileTerminalMethod = (value: string): value is MobileTerminalMethod => terminalMethods.has(value)
