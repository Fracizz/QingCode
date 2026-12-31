import type { OpenCodeGoProvider, OpenCodeGoQuota } from '../../protocol/src/openCodeGo'
import type { McpControlAction } from '../../protocol/src/messages'
import { createProgressTimeout, type ProgressTimeout } from '../../protocol/src/progressTimeout'
import type {
  ConsumeAccountRateLimitResetCreditParams,
  ConsumeAccountRateLimitResetCreditResponse,
  GetAccountParams,
  GetAccountRateLimitsParams,
  GetAccountRateLimitsResponse,
  GetAccountTokenUsageParams,
  GetAccountTokenUsageResponse,
  GetAccountResponse,
  ListMcpServerStatusParams,
  ListMcpServerStatusResponse,
  ModelListParams,
  ModelListResponse,
  RequestId,
  SkillsListParams,
  SkillsListResponse,
  ServerNotification,
  ServerRequest,
  ThreadArchiveParams,
  ThreadArchiveResponse,
  ThreadUnarchiveParams,
  ThreadUnarchiveResponse,
  ThreadCompactStartParams,
  ThreadCompactStartResponse,
  ThreadDeleteParams,
  ThreadDeleteResponse,
  ThreadForkParams,
  ThreadForkResponse,
  ThreadGoalClearParams,
  ThreadGoalClearResponse,
  ThreadGoalGetParams,
  ThreadGoalGetResponse,
  ThreadGoalSetParams,
  ThreadGoalSetResponse,
  ThreadListParams,
  ThreadListResponse,
  ThreadItemsListParams,
  ThreadItemsListResponse,
  ThreadReadParams,
  ThreadReadResponse,
  ThreadResumeParams,
  ThreadResumeResponse,
  ThreadRevertParams,
  ThreadRevertResponse,
  ThreadSetNameParams,
  ThreadSetNameResponse,
  ThreadStartParams,
  ThreadStartResponse,
  ThreadUnsubscribeParams,
  ThreadUnsubscribeResponse,
  ThreadTurnsListParams,
  ThreadTurnsListResponse,
  TurnInterruptParams,
  TurnInterruptResponse,
  TurnStartParams,
  TurnStartResponse,
  TurnSteerParams,
  TurnSteerResponse,
} from './codex-types'

/** 桌面 backend 将首页大小移到 QingCode 帧上，官方请求参数保持原样。 */
type HistoryOptions = { qingcodeHistoryPageSize?: number }
type IncludedHistory = {
  qingcodeHistoryPage?: { result: ThreadTurnsListResponse } | { error: { message: string; code: number; data?: unknown } }
}

export type ClientRequestMap = {
  'thread/list': { params: ThreadListParams; result: ThreadListResponse }
  'thread/start': { params: ThreadStartParams; result: ThreadStartResponse }
  'thread/resume': { params: ThreadResumeParams & HistoryOptions; result: ThreadResumeResponse & IncludedHistory }
  'thread/read': { params: ThreadReadParams & HistoryOptions & { qingcodeStoragePathOnly?: true }; result: ThreadReadResponse & IncludedHistory }
  'thread/turns/list': { params: ThreadTurnsListParams; result: ThreadTurnsListResponse }
  'qingcode/history/preview': { params: { threadId: string }; result: Pick<ThreadTurnsListResponse, 'data'> }
  'thread/items/list': { params: ThreadItemsListParams; result: ThreadItemsListResponse }
  'thread/name/set': { params: ThreadSetNameParams; result: ThreadSetNameResponse }
  'thread/goal/get': { params: ThreadGoalGetParams; result: ThreadGoalGetResponse }
  'thread/goal/set': { params: ThreadGoalSetParams; result: ThreadGoalSetResponse }
  'thread/goal/clear': { params: ThreadGoalClearParams; result: ThreadGoalClearResponse }
  'qingcode/thread/recover': {
    params: { threadId: string; mode: 'switch' | 'retry' | 'fork'; model?: string; turnId?: string }
    result: { threadId: string; reconnected: boolean }
  }
  'thread/unsubscribe': { params: ThreadUnsubscribeParams; result: ThreadUnsubscribeResponse }
  'thread/archive': { params: ThreadArchiveParams; result: ThreadArchiveResponse }
  'thread/unarchive': { params: ThreadUnarchiveParams; result: ThreadUnarchiveResponse }
  'thread/compact/start': { params: ThreadCompactStartParams; result: ThreadCompactStartResponse }
  'thread/delete': { params: ThreadDeleteParams; result: ThreadDeleteResponse }
  'thread/fork': { params: ThreadForkParams; result: ThreadForkResponse }
  'thread/revert': { params: ThreadRevertParams; result: ThreadRevertResponse }
  'turn/start': { params: TurnStartParams; result: TurnStartResponse }
  'turn/interrupt': { params: TurnInterruptParams; result: TurnInterruptResponse }
  'turn/steer': { params: TurnSteerParams; result: TurnSteerResponse }
  'model/list': { params: ModelListParams; result: ModelListResponse }
  'mcpServerStatus/list': { params: ListMcpServerStatusParams; result: ListMcpServerStatusResponse }
  'skills/list': { params: SkillsListParams; result: SkillsListResponse }
  'account/read': { params: GetAccountParams; result: GetAccountResponse }
  'account/rateLimits/read': {
    params: GetAccountRateLimitsParams
    result: GetAccountRateLimitsResponse
  }
  'qingcode/pi/quota/read': { params: { provider: OpenCodeGoProvider }; result: OpenCodeGoQuota }
  'qingcode/claude/quota/read': {
    params: { mode: 'cache' | 'detail' }
    result: GetAccountRateLimitsResponse
  }
  'account/rateLimitResetCredit/consume': {
    params: ConsumeAccountRateLimitResetCreditParams
    result: ConsumeAccountRateLimitResetCreditResponse
  }
  'account/usage/read': { params: GetAccountTokenUsageParams; result: GetAccountTokenUsageResponse }
  // QingCode 桥接扩展（docs/tasks/T40-paseo-alignment.md）；回包字段由 agentControls.ts 校验。
  'qingcode/backgroundTasks/list': { params: { threadId: string }; result: { tasks?: unknown; wakeup?: unknown } }
  'qingcode/backgroundTasks/stop': { params: { threadId: string; taskId: string }; result: unknown }
  'qingcode/commands/list': { params: { threadId: string }; result: { commands?: unknown } }
  'qingcode/mcp/status': { params: { threadId: string }; result: {
    available: boolean; servers?: unknown; statusText?: string; reason?: 'no-session' | 'busy' | 'unsupported'
  } }
  'qingcode/contextUsage/read': { params: { threadId: string }; result: unknown }
  'qingcode/mcp/control': { params: { threadId: string; name: string; action: McpControlAction }; result: unknown }
  'qingcode/files/rewind': { params: { threadId: string; turnId: string; dryRun: boolean }; result: unknown }
}

export interface CodexTransport {
  send(msg: unknown): void
  onMessage(cb: (msg: unknown, seq: number | null) => void): () => void
}

export class CodexRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(message: string, code: number, data?: unknown) {
    super(message)
    this.name = 'CodexRpcError'
    this.code = code
    this.data = data
  }
}

/** 提交后通道断开或超时，Agent 可能已经收到请求。 */
export function isMessageDeliveryUnconfirmed(error: unknown): boolean {
  if (!(error instanceof CodexRpcError)) return false
  const code = isRecord(error.data) ? error.data.code : undefined
  return code === 'network' || code === 'timeout' || code === 'port_replaced' || code === 'closed' ||
    code === 'disconnected' || code === 'delivery_unconfirmed' ||
    error.message.startsWith('Codex request timed out:')
}

type JsonRecord = Record<string, unknown>

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer?: ProgressTimeout
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseMessage(value: unknown): JsonRecord | null {
  if (isRecord(value)) return value
  if (typeof value !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function asRequestId(value: unknown): RequestId | null {
  return typeof value === 'string' || typeof value === 'number' ? value : null
}

export class CodexRpc {
  private readonly transport: CodexTransport
  private readonly timeoutMs: number
  private readonly pending = new Map<RequestId, PendingRequest>()
  private readonly notificationListeners = new Set<(n: ServerNotification) => void>()
  private readonly serverRequestListeners = new Set<(r: ServerRequest) => void>()
  private unsubscribe: (() => void) | null = null
  private nextId = 1
  private disposed = false

  constructor(t: CodexTransport, opts: { timeoutMs?: number } = {}) {
    this.transport = t
    this.timeoutMs = opts.timeoutMs ?? 0
    const unsubscribe = t.onMessage((msg) => this.handleMessage(msg))
    this.unsubscribe = typeof unsubscribe === 'function' ? unsubscribe : null
  }

  request<M extends keyof ClientRequestMap>(
    method: M,
    params: ClientRequestMap[M]['params'],
  ): Promise<ClientRequestMap[M]['result']> {
    if (this.disposed) return Promise.reject(new Error('CodexRpc disposed'))

    const id = `c${this.nextId++}`
    return new Promise<ClientRequestMap[M]['result']>((resolve, reject) => {
      const pending: PendingRequest = {
        resolve: resolve as unknown as (value: unknown) => void,
        reject,
      }
      if (this.timeoutMs > 0) {
        pending.timer = createProgressTimeout(this.timeoutMs, () => {
          if (this.pending.delete(id)) {
            reject(new CodexRpcError(`Codex request timed out: ${method}`, -32000))
          }
        })
      }
      this.pending.set(id, pending)

      const message: JsonRecord = { id, method }
      if (params !== undefined) message.params = params
      try {
        this.transport.send(message)
      } catch (error) {
        this.clearPending(id)
        reject(error)
      }
    })
  }

  /** 目标正在传来大回包：同一连接按顺序送达，等待中的请求都重新计时。 */
  extendPending(): void {
    for (const pending of this.pending.values()) pending.timer?.extend()
  }

  onNotification(cb: (n: ServerNotification) => void): () => void {
    this.notificationListeners.add(cb)
    return () => {
      this.notificationListeners.delete(cb)
    }
  }

  onServerRequest(cb: (r: ServerRequest) => void): () => void {
    this.serverRequestListeners.add(cb)
    return () => {
      this.serverRequestListeners.delete(cb)
    }
  }

  respond(id: RequestId, result: unknown): void {
    if (this.disposed) return
    this.transport.send({ id, result })
  }

  respondError(id: RequestId, code: number, message: string): void {
    if (this.disposed) return
    this.transport.send({ id, error: { code, message } })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unsubscribe?.()
    this.unsubscribe = null
    for (const pending of this.pending.values()) {
      pending.timer?.clear()
      pending.reject(new Error('CodexRpc disposed'))
    }
    this.pending.clear()
    this.notificationListeners.clear()
    this.serverRequestListeners.clear()
  }

  private handleMessage(raw: unknown): void {
    const msg = parseMessage(raw)
    if (!msg) return
    const id = asRequestId(msg.id)

    if (id !== null && ('result' in msg || 'error' in msg)) {
      const pending = this.pending.get(id)
      if (!pending) return
      this.clearPending(id)
      if ('error' in msg) {
        const error = isRecord(msg.error) ? msg.error : {}
        const code = typeof error.code === 'number' ? error.code : -32000
        const message = typeof error.message === 'string' ? error.message : 'Codex request failed'
        pending.reject(new CodexRpcError(message, code, error.data))
        return
      }
      pending.resolve(msg.result)
      return
    }

    if (typeof msg.method !== 'string') return
    if (id !== null) {
      for (const cb of [...this.serverRequestListeners]) cb(msg as unknown as ServerRequest)
      return
    }
    for (const cb of [...this.notificationListeners]) cb(msg as unknown as ServerNotification)
  }

  private clearPending(id: RequestId): void {
    const pending = this.pending.get(id)
    if (!pending) return
    pending.timer?.clear()
    this.pending.delete(id)
  }
}
