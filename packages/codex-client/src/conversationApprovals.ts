import type {
  AdditionalFileSystemPermissions,
  AdditionalNetworkPermissions,
  ApplyPatchApprovalResponse,
  CommandExecutionRequestApprovalResponse,
  ExecCommandApprovalResponse,
  FileChangeRequestApprovalResponse,
  GrantedPermissionProfile,
  PermissionsRequestApprovalResponse,
  RequestId,
  ReviewDecision,
  ServerRequest,
} from './codex-types'
import { t, translateMessage } from '../../protocol/src/i18n'
import { parseQuestionTranslation } from '../../protocol/src/translation'
import {
  asRecord, asRequestId, commandText, itemIdFrom, safeStringify, scalarText, threadIdFrom, turnIdFrom, type JsonRecord,
} from './conversationPayload'
import { clearError, withProgress, withThread, type ApprovalDecision, type ApprovalView, type ConversationState, type ThreadView } from './conversationState'
import { ELICITATION_METHOD, elicitationAnswer, elicitationDecision, elicitationDetail, elicitationView } from './elicitation'
import { USER_INPUT_METHOD, parseUserInputQuestions, userInputResponse } from './userInput'

function commandDetail(params: JsonRecord): string {
  const command = commandText(params.command)
  const cwd = scalarText(params.cwd)
  const reason = translateMessage(scalarText(params.reason))
  return [
    command ? `$ ${command}` : '',
    cwd ? `cwd: ${cwd}` : '',
    reason ? t('原因: {reason}', { reason }) : '',
  ]
    .filter(Boolean)
    .join('\n') || t('命令需要确认')
}

function fileChangeDetail(params: JsonRecord): string {
  const fileChanges = asRecord(params.fileChanges)
  const paths = fileChanges ? Object.keys(fileChanges) : []
  const reason = translateMessage(scalarText(params.reason))
  const grantRoot = scalarText(params.grantRoot)
  return [reason, ...paths, grantRoot].filter(Boolean).join('\n') || t('文件改动需要确认')
}

function permissionsDetail(params: JsonRecord): string {
  const reason = translateMessage(scalarText(params.reason))
  const permissions = asRecord(params.permissions)
  return [reason, permissions ? safeStringify(permissions) : ''].filter(Boolean).join('\n') || t('权限需要确认')
}

function otherDetail(method: string, params: JsonRecord): string {
  const reason = translateMessage(scalarText(params.reason) || scalarText(params.message))
  return [method, reason].filter(Boolean).join('\n') || t('需要用户处理')
}

export function applyServerRequest(s: ConversationState, r: ServerRequest): ConversationState {
  const envelope = asRecord(r as unknown)
  if (!envelope) return s
  const requestId = asRequestId(envelope.id)
  const method = scalarText(envelope.method)
  if (requestId === null) return s
  const params = asRecord(envelope.params) ?? {}
  const threadId = threadIdFrom(params)
  if (!threadId) return s

  let kind: ApprovalView['kind']
  let title: string
  let detail: string
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'execCommandApproval':
      kind = 'command'
      title = t('命令执行审批')
      detail = commandDetail(params)
      break
    case 'item/fileChange/requestApproval':
    case 'applyPatchApproval':
      kind = 'fileChange'
      title = t('文件改动审批')
      detail = fileChangeDetail(params)
      break
    case 'item/permissions/requestApproval':
      kind = 'permissions'
      title = t('权限申请')
      detail = permissionsDetail(params)
      break
    case USER_INPUT_METHOD:
      kind = 'other'
      title = t('Agent 需要你的回答')
      detail = parseUserInputQuestions(params).map((question) => question.question).join('\n') || t('需要用户处理')
      break
    case ELICITATION_METHOD:
      kind = 'other'
      title = t('MCP 服务请求')
      detail = elicitationDetail(params)
      break
    default:
      kind = 'other'
      title = t('其他请求')
      detail = otherDetail(method, params)
      break
  }

  const itemId = itemIdFrom(params)
  // 请求限定了可选答复时照办，例如 Claude 不允许对这次操作选「本对话允许」。
  const decisions = (kind === 'command' || kind === 'fileChange') && Array.isArray(params.availableDecisions)
    ? (['accept', 'acceptForSession', 'decline'] as const).filter((decision) => (params.availableDecisions as unknown[]).includes(decision))
    : undefined
  const approval: ApprovalView = {
    requestId,
    threadId,
    ...(itemId ? { itemId } : {}),
    kind,
    title,
    detail,
    method,
    raw: r,
    ...(decisions ? { decisions } : {}),
    ...(method === USER_INPUT_METHOD ? {
      questions: parseUserInputQuestions(params),
      questionTranslation: parseQuestionTranslation(params.qingcodeQuestionTranslation),
    } : {}),
    ...(method === ELICITATION_METHOD ? elicitationView(params, detail) : {}),
  }

  return withThread(s, threadId, (thread) => {
    const previous = thread.pendingApprovals.find(existing => existing.requestId === requestId)
    const translated = previous?.itemId === itemId && previous?.method === method ? previous.questionTranslation : undefined
    const pendingApprovals = [
      ...thread.pendingApprovals.filter((existing) => existing.requestId !== requestId),
      translated && !approval.questionTranslation ? { ...approval, questionTranslation: translated } : approval,
    ]
    // turnId 明确为 null 的请求（pi 扩展、MCP）可能发生在轮次之外，不能把会话改成运行中。
    if (params.turnId === null) return { ...thread, pendingApprovals }
    const next: ThreadView = {
      ...clearError(thread),
      status: 'running',
      activity: thread.activity === 'pending' || thread.activity === 'input' ? thread.activity : 'running',
      activeTurnId: turnIdFrom(params) || thread.activeTurnId,
      pendingApprovals,
    }
    return next
  })
}

export function resolveServerRequest(s: ConversationState, requestId: RequestId): ConversationState {
  const threads = { ...s.threads }
  let changed = false
  for (const [id, thread] of Object.entries(s.threads)) {
    const pendingApprovals = thread.pendingApprovals.filter((approval) => approval.requestId !== requestId)
    if (pendingApprovals.length !== thread.pendingApprovals.length) {
      const waiting = thread.activity === 'pending' || thread.activity === 'input'
      const activity = waiting && pendingApprovals.length === 0 ? 'running' : thread.activity
      // 等用户处理的时间不算 Agent 没有进展。
      threads[id] = withProgress({ ...thread, activity, pendingApprovals })
      changed = true
    }
  }
  return changed ? { threads } : s
}

function approvalParams(approval: ApprovalView): JsonRecord {
  const raw = asRecord(approval.raw)
  if (!raw) return {}
  return asRecord(raw.params) ?? raw
}

function grantedPermissions(value: unknown): GrantedPermissionProfile {
  const requested = asRecord(value)
  const granted: GrantedPermissionProfile = {}
  if (!requested) return granted
  const network = asRecord(requested.network)
  const fileSystem = asRecord(requested.fileSystem)
  if (network) granted.network = network as unknown as AdditionalNetworkPermissions
  if (fileSystem) granted.fileSystem = fileSystem as unknown as AdditionalFileSystemPermissions
  return granted
}

function legacyDecision(decision: ApprovalDecision): ReviewDecision {
  if (decision === 'accept') return 'approved'
  if (decision === 'acceptForSession') return 'approved_for_session'
  // i18n-ignore: 回给 Agent 的拒绝理由，进入模型上下文
  return { denied: { rejection: '用户拒绝该操作' } }
}

/** 问答卡片的提交结果；空对象表示用户点了跳过或拒绝。 */
export function userAnswerResponse(a: ApprovalView, answers: Readonly<Record<string, readonly string[]>>): unknown {
  return a.method === ELICITATION_METHOD ? elicitationAnswer(approvalParams(a), answers) : userInputResponse(answers)
}

export function approvalResponse(a: ApprovalView, decision: ApprovalDecision): unknown {
  const params = approvalParams(a)
  switch (a.method) {
    case 'item/commandExecution/requestApproval': {
      const response: CommandExecutionRequestApprovalResponse = { decision }
      return response
    }
    case 'item/fileChange/requestApproval': {
      const response: FileChangeRequestApprovalResponse = { decision }
      return response
    }
    case 'item/permissions/requestApproval': {
      const response: PermissionsRequestApprovalResponse =
        decision === 'decline'
          ? { permissions: {}, scope: 'turn' }
          : {
              permissions: grantedPermissions(params.permissions),
              scope: decision === 'acceptForSession' ? 'session' : 'turn',
            }
      return response
    }
    case 'execCommandApproval': {
      const response: ExecCommandApprovalResponse = { decision: legacyDecision(decision) }
      return response
    }
    case 'applyPatchApproval': {
      const response: ApplyPatchApprovalResponse = { decision: legacyDecision(decision) }
      return response
    }
    case ELICITATION_METHOD:
      // 只有可直接确认的请求接受 accept，其余一律按拒绝回复。
      return elicitationDecision(decision === 'accept' && a.decisions?.includes('accept') === true)
    default: {
      // 未知请求没有可推导的响应体，交由调用方按具体 method 处理
      return {}
    }
  }
}
