/** canUseTool ↔ v2 审批 server request 的纯函数转换。 */
import path from 'node:path'
import type { PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import { fileChangesFromTool, isBashTool, isFileEditTool } from './toolItems'
import { asRecord, scalarText, summarizeInput, type Json } from '../agentV2'

export interface ApprovalRequestInput {
  requestId: string | number
  threadId: string
  turnId: string
  itemId: string
  toolName: string
  input: unknown
  reason?: string
  startedAtMs?: number
  /** Claude 要求这次不提供「本对话允许」。 */
  onceOnly?: boolean
  /** Write 的目标文件已存在。由调用方检查，这里不做 I/O。 */
  targetExists?: boolean
}

export interface ApprovalRequest {
  id: string | number
  method: string
  params: Json
}

export type ApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'

export function approvalMethod(toolName: string): string {
  return isFileEditTool(toolName) ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval'
}

/**
 * 审批前需要检查是否存在的写入目标，不需要检查时返回 undefined。
 * 路径由模型给出，用户还没同意：Windows 访问陌生的网络共享会自动发送登录凭据，只检查会话目录所在的共享。
 */
export function writeTarget(toolName: string, input: unknown, cwd: string, paths: Pick<typeof path, 'resolve' | 'parse'> = path): string | undefined {
  const file = asRecord(input)?.file_path
  if (toolName !== 'Write' || typeof file !== 'string' || !file) return
  const target = paths.resolve(cwd, file)
  const { root } = paths.parse(target)
  if (root.startsWith('\\\\') && root.toLowerCase() !== paths.parse(paths.resolve(cwd)).root.toLowerCase()) return
  return target
}

/** 审批卡片要展示的改动。覆盖已有文件时只标记 overwrite，不读旧内容：目标可能是凭据文件。 */
function approvalChange(toolName: string, input: unknown, overwrite: boolean): Json {
  if (toolName === 'Write') {
    const content = asRecord(input)?.content
    if (typeof content !== 'string') return { type: 'update' }
    return { type: 'add', content, ...(overwrite ? { overwrite: true } : {}) }
  }
  return { type: 'update', unified_diff: scalarText(fileChangesFromTool(toolName, input)[0]?.diff), move_path: null }
}

export function buildApprovalRequest(input: ApprovalRequestInput): ApprovalRequest {
  const method = approvalMethod(input.toolName)
  const record = asRecord(input.input) ?? {}
  const common: Json = {
    threadId: input.threadId,
    turnId: input.turnId,
    itemId: input.itemId,
    startedAtMs: input.startedAtMs ?? Date.now(),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.onceOnly ? { availableDecisions: ['accept', 'decline', 'cancel'] } : {}),
  }
  if (method === 'item/fileChange/requestApproval') {
    const file =
      typeof record.file_path === 'string'
        ? record.file_path
        : typeof record.notebook_path === 'string'
          ? record.notebook_path
          : ''
    const change = file ? approvalChange(input.toolName, record, input.targetExists === true) : { type: 'update' }
    return {
      id: input.requestId,
      method,
      params: { ...common, fileChanges: { [file || '(unknown)']: change }, grantRoot: input.reason ?? null },
    }
  }
  // 非 Bash 工具也走命令审批卡片，把工具名与参数摘要写成 command。
  const command = isBashTool(input.toolName)
    ? typeof record.command === 'string'
      ? record.command
      : `${input.toolName} ${summarizeInput(input.input)}`
    : `${input.toolName} ${summarizeInput(input.input)}`
  return {
    id: input.requestId,
    method,
    params: {
      ...common,
      kind: 'command',
      command,
      ...(typeof record.cwd === 'string' ? { cwd: record.cwd } : {}),
    },
  }
}

export function decisionFromResponse(response: unknown): ApprovalDecision {
  const envelope = asRecord(response)
  if (!envelope || 'error' in envelope) return 'decline'
  const decision = asRecord(envelope.result)?.decision ?? envelope.decision
  if (decision === 'accept' || decision === 'acceptForSession' || decision === 'cancel') {
    return decision
  }
  return 'decline'
}

/** SDK 的 suggestions 默认写入用户/项目设置；本会话允许统一改成 session。 */
export function sessionSuggestions(suggestions: unknown): PermissionUpdate[] {
  if (!Array.isArray(suggestions)) return []
  return suggestions
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Json => entry !== null)
    .map((entry) => ({ ...entry, destination: 'session' }) as unknown as PermissionUpdate)
}

export function permissionResult(response: unknown, suggestions?: unknown): PermissionResult {
  switch (decisionFromResponse(response)) {
    case 'accept':
      return { behavior: 'allow' }
    case 'acceptForSession':
      return { behavior: 'allow', updatedPermissions: sessionSuggestions(suggestions) }
    case 'cancel':
      return { behavior: 'deny', message: '用户拒绝', interrupt: true } // i18n-ignore: 回给模型的拒绝原因
    default:
      return { behavior: 'deny', message: '用户拒绝' } // i18n-ignore: 回给模型的拒绝原因
  }
}
