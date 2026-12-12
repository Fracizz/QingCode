import type { ElicitationRequest, ElicitationResult, PermissionResult } from '@anthropic-ai/claude-agent-sdk'
import type { JsonRpcId } from '@qn/protocol'
import { scalarText, type Json, type V2Notification } from '../agentV2'
import { buildApprovalRequest, permissionResult } from './approval'
import { ASK_USER_TOOL, askUserResult, buildUserInputRequest } from './askUser'
import { buildElicitationRequest, elicitationResult } from './elicitation'
import type { MapState } from './items'
import { sidechainItemId } from './sidechain'

interface RequestSession {
  meta: { id: string }
  turnId: string | null
  state: MapState
}

interface PendingApproval {
  session: RequestSession
  resolve(result: PermissionResult): void
  suggestions: unknown
  /** 提问类请求（AskUserQuestion）把回答转换成 canUseTool 结果；普通审批为空。 */
  toResult?: (response: unknown) => PermissionResult
}

type ActiveFlag = 'waitingOnApproval' | 'waitingOnUserInput'

/** SDK 请求的生命周期与轮次分开管理，响应仍经共用 Agent 通道校验。 */
export class ClaudeServerRequests {
  private readonly approvals = new Map<JsonRpcId, PendingApproval>()
  private readonly elicitations = new Map<JsonRpcId, { session: RequestSession; resolve(result: ElicitationResult): void }>()
  private requestCounter = 0

  constructor(
    private readonly emit: (message: Json) => void,
    private readonly notify: (notification: V2Notification) => void,
  ) {}

  close(): void {
    for (const pending of this.approvals.values()) {
      pending.resolve({ behavior: 'deny', message: 'server 正在退出' }) // i18n-ignore: 回给模型的拒绝原因
    }
    this.approvals.clear()
    for (const pending of this.elicitations.values()) pending.resolve({ action: 'cancel' })
    this.elicitations.clear()
  }

  activeFlags(session: RequestSession): ActiveFlag[] {
    const pending = [...this.approvals.values()].filter((item) => item.session === session)
    const flags: ActiveFlag[] = []
    if (pending.some((item) => !item.toResult)) flags.push('waitingOnApproval')
    if (pending.some((item) => item.toResult) || [...this.elicitations.values()].some((item) => item.session === session)) {
      flags.push('waitingOnUserInput')
    }
    return flags
  }

  canUseTool(
    session: RequestSession,
    toolName: string,
    input: Record<string, unknown>,
    extra: {
      suggestions?: unknown
      toolUseID?: string
      signal?: AbortSignal
      decisionReason?: string
    },
  ): Promise<PermissionResult> {
    const requestId = `qn-claude-approval-${++this.requestCounter}`
    const toolItem = extra.toolUseID ? session.state.toolItems[extra.toolUseID] : undefined
    const itemId = scalarText(toolItem?.id)
      || (extra.toolUseID ? sidechainItemId(session.state.sidechains, extra.toolUseID) : '')
      || `${session.turnId ?? 'turn'}-tool`
    // AskUserQuestion 是向用户要答案，不是权限审批：完全访问模式下也必须问，并按问答回填。
    const asking = toolName === ASK_USER_TOOL
    const request = asking
      ? buildUserInputRequest({ requestId, threadId: session.meta.id, turnId: session.turnId ?? '', itemId, input })
      : buildApprovalRequest({
          requestId,
          threadId: session.meta.id,
          turnId: session.turnId ?? '',
          itemId,
          toolName,
          input,
          ...(extra.decisionReason ? { reason: extra.decisionReason } : {}),
        })
    return new Promise<PermissionResult>((resolve) => {
      this.approvals.set(requestId, {
        session,
        resolve,
        suggestions: extra.suggestions,
        ...(asking ? { toResult: (response: unknown) => askUserResult(response, input) } : {}),
      })
      if (extra.signal) {
        extra.signal.addEventListener(
          'abort',
          () => this.settleApproval(requestId, { behavior: 'deny', message: '请求已取消' }), // i18n-ignore: 回给模型的拒绝原因
          { once: true },
        )
      }
      this.emit({ id: requestId, method: request.method, params: request.params })
    })
  }

  elicit(session: RequestSession, request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResult> {
    const requestId = `qn-claude-elicitation-${++this.requestCounter}`
    return new Promise<ElicitationResult>((resolve) => {
      this.elicitations.set(requestId, { session, resolve })
      signal.addEventListener('abort', () => {
        if (!this.elicitations.delete(requestId)) return
        resolve({ action: 'cancel' })
        this.notify({ method: 'serverRequest/resolved', params: { threadId: session.meta.id, requestId } })
      }, { once: true })
      this.emit(buildElicitationRequest(requestId, session.meta.id, session.turnId, request))
    })
  }

  resolve(msg: Json): void {
    const id = msg.id as JsonRpcId
    const elicitation = this.elicitations.get(id)
    if (elicitation) {
      this.elicitations.delete(id)
      elicitation.resolve(elicitationResult(msg))
      this.notify({ method: 'serverRequest/resolved', params: { requestId: id } })
      return
    }
    const pending = this.approvals.get(id)
    if (!pending) return
    this.approvals.delete(id)
    pending.resolve(pending.toResult ? pending.toResult(msg) : permissionResult(msg, pending.suggestions))
    this.notify({
      method: 'serverRequest/resolved',
      params: { requestId: id },
    })
  }

  private settleApproval(id: JsonRpcId, result: PermissionResult): void {
    const pending = this.approvals.get(id)
    if (!pending) return
    this.approvals.delete(id)
    pending.resolve(result)
  }
}
