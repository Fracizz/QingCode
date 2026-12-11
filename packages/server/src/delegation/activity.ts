import {
  DELEGATION_ACTIVITY_MAX, DELEGATION_APPROVAL_SUMMARY_MAX,
  type DelegationApprovalKind, type DelegationApproveDecision,
} from '@qn/protocol'
import { asRecord } from '../agentV2'

type Json = Record<string, unknown>

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** 折叠空白并截断到上限；摘要只给界面看，不写日志。 */
export function clipActivity(value: string, max = DELEGATION_ACTIVITY_MAX): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : flat
}

/** Agent 最近一条消息或工具调用的摘要；不认识的条目不更新动态。 */
export function itemActivity(item: unknown): string | undefined {
  const record = asRecord(item)
  if (!record) return
  let summary = ''
  switch (record.type) {
    case 'agentMessage': {
      // 消息常以空行分段，取最后一段更接近当前进展。
      const paragraphs = text(record.text).split(/\n\s*\n/).filter((part) => part.trim())
      summary = paragraphs.at(-1) ?? ''
      break
    }
    case 'commandExecution':
      summary = '$ ' + text(record.command)
      break
    case 'fileChange': {
      const changes = Array.isArray(record.changes) ? record.changes : []
      const paths = changes.flatMap((change) => {
        const path = asRecord(change)?.path
        return typeof path === 'string' ? [path] : []
      })
      summary = paths.join(', ')
      break
    }
    case 'mcpToolCall':
      summary = [text(record.server), text(record.tool)].filter(Boolean).join('/') || text(record.summary)
      break
    case 'dynamicToolCall':
      summary = text(record.summary) || text(record.tool)
      break
    case 'webSearch':
      summary = text(record.query)
      break
    default:
      return
  }
  const clipped = clipActivity(summary)
  return clipped === '$' || clipped === '' ? undefined : clipped
}

/** 待用户处理的请求（审批、提问）摘要，取自请求参数。文案不含固定中文，界面按请求类型自行标注。 */
export function requestActivity(msg: Json): string {
  const approval = approvalRequest(msg)
  if (approval) return clipActivity(approval.summary)
  const params = asRecord(msg.params) ?? {}
  const questions = Array.isArray(params.questions) ? params.questions : []
  const asked = questions.flatMap((question) => {
    const value = asRecord(question)?.question
    return typeof value === 'string' ? [value] : []
  })
  return clipActivity(asked.join(' / ') || text(params.reason) || text(params.message) || text(msg.method))
}

type Approvable = { kind: DelegationApprovalKind; summary: string }

const permissionText = (value: unknown): string => {
  try {
    return JSON.stringify(value ?? {}) ?? ''
  } catch {
    return ''
  }
}

/**
 * 可由主控代批的工具审批：Codex 的命令与补丁、权限请求，Claude 的权限请求（经 v2 审批方法转换）。
 * 提问和 MCP elicitation 不在其中，只能由用户回答。
 */
export function approvalRequest(msg: Json): Approvable | undefined {
  const params = asRecord(msg.params) ?? {}
  const reason = text(params.reason)
  const clip = (value: string) => clipActivity(value, DELEGATION_APPROVAL_SUMMARY_MAX)
  switch (msg.method) {
    case 'item/commandExecution/requestApproval':
    case 'execCommandApproval': {
      const command = Array.isArray(params.command) ? params.command.filter((part) => typeof part === 'string').join(' ') : text(params.command)
      const cwd = text(params.cwd)
      return { kind: 'command', summary: clip([command && '$ ' + command, cwd && 'cwd: ' + cwd, reason && 'reason: ' + reason].filter(Boolean).join(' | ') || 'Command needs approval') }
    }
    case 'item/fileChange/requestApproval':
    case 'applyPatchApproval': {
      const paths = Object.keys(asRecord(params.fileChanges) ?? {})
      return { kind: 'patch', summary: clip([paths.join(', '), reason && 'reason: ' + reason].filter(Boolean).join(' | ') || 'File changes need approval') }
    }
    case 'item/permissions/requestApproval':
      return { kind: 'permission', summary: clip([reason, permissionText(params.permissions)].filter(Boolean).join(' | ') || 'Permissions need approval') }
  }
}

/** 回给 Agent 的单次批准或拒绝；绝不带「本会话一直允许」，权限请求也只授予本轮。 */
export function approvalResult(method: string, params: Json, decision: DelegationApproveDecision): unknown {
  switch (method) {
    case 'item/permissions/requestApproval': {
      if (decision === 'decline') return { permissions: {}, scope: 'turn' }
      const requested = asRecord(params.permissions) ?? {}
      const granted: Json = {}
      if (asRecord(requested.network)) granted.network = requested.network
      if (asRecord(requested.fileSystem)) granted.fileSystem = requested.fileSystem
      return { permissions: granted, scope: 'turn' }
    }
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: decision === 'accept' ? 'approved' : 'denied' }
    default:
      return { decision }
  }
}

/** 动态推送的最小间隔。 */
export const ACTIVITY_INTERVAL_MS = 2000
