import type { ServerMethod, ServerParams } from './messages'
import type { JsonRpcResponse } from './jsonrpc'

const targetStates = ['idle', 'connecting', 'deploying', 'ready', 'error'] as const
export type TargetState = typeof targetStates[number]
export type DispatchTransport = 'local' | 'direct' | 'ssh' | 'on-dispatch'
export type TargetStateEvent = {
  id: string
  state: TargetState
  detail?: string
  serverUpToDate?: boolean
  /** 派发复用的通道。TLS 直连的授权缺派发权限（旧版开启）时，要到派发时才建立 SSH 管理通道。 */
  dispatchTransport?: DispatchTransport
  /** 自动重连仍在后台进行时，记录本次断线的时间。 */
  reconnectStartedAt?: number
}
export type TargetListState = { id: string; connectionState?: TargetState; serverUpToDate?: boolean; dispatchTransport?: DispatchTransport }

export function isTargetState(value: unknown): value is TargetState {
  return targetStates.some((state) => state === value)
}

export function mergeTargetListStates(
  current: Record<string, TargetStateEvent>,
  beforeRequest: Record<string, TargetStateEvent>,
  targets: readonly TargetListState[],
): Record<string, TargetStateEvent> {
  const updates: Array<[string, TargetStateEvent]> = []
  for (const { id, connectionState, serverUpToDate, dispatchTransport } of targets) {
    // 列表读取期间实时事件可能已经更新了状态，优先使用实时事件。
    const previous = current[id]
    if (!connectionState || previous !== beforeRequest[id]) continue
    if (previous?.state === connectionState && previous.serverUpToDate === serverUpToDate && previous.dispatchTransport === dispatchTransport) continue
    const detail = previous?.state === connectionState ? previous.detail : undefined
    updates.push([id, { id, state: connectionState,
      ...(detail !== undefined ? { detail } : {}),
      ...(serverUpToDate !== undefined ? { serverUpToDate } : {}),
      ...(dispatchTransport !== undefined ? { dispatchTransport } : {}),
    }])
  }
  return updates.length ? { ...current, ...Object.fromEntries(updates) } : current
}

export const MOBILE_TERMINAL_METHODS = [
  'mobile.term.list', 'mobile.term.open', 'mobile.term.attach', 'mobile.term.detach',
  'mobile.term.chatRead', 'mobile.term.chatInput',
  'mobile.term.write', 'mobile.term.resize', 'mobile.term.close',
  'mobile.term.delegationGuide',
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
  'targets.list', 'target.connect', 'target.disconnect', 'projects.list', 'projects.save',
  'usageReports.list', 'plugins.installCcusage', 'plugins.cancelInstall',
  'server.req', 'codex.send', 'mobile.turn.start', 'mobile.agents', 'mobile.agentAuth', 'mobile.history.open', 'mobile.history.read',
  'mobile.queue.put', 'mobile.queue.status', 'mobile.queue.take', 'mobile.queue.ack', 'mobile.operation.get',
  'mobile.image.preview', ...MOBILE_FILE_METHODS, ...MOBILE_TERMINAL_METHODS,
  // 派发：读任务列表，并答复终端执行方（Claude）的待审批项。
  'delegation.list', 'delegation.decide',
] as const

export type MobileOperationReceipt =
  | { state: 'missing' | 'pending' | 'unknown' }
  | { state: 'confirmed'; reply: JsonRpcResponse }

/** 手机 server.req 白名单。fs.read 是兼容入口，由网关转成受限的项目预览。 */
export const MOBILE_SERVER_METHODS = [
  'ping', 'fs.home', 'fs.list', 'codex.open', 'codex.attach', 'codex.status', 'agent.authStatus',
  'thread.unread.list', 'thread.unread.set', 'thread.attention.list', 'fs.read',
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
