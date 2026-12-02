import { isRecord } from './guards'
import { isJsonRpcRequest, isJsonRpcResponse } from './jsonrpc'

const INTERACTION_FIELDS = new Map<string, readonly string[]>([
  ['item/commandExecution/requestApproval', ['decision']],
  ['item/fileChange/requestApproval', ['decision']],
  ['item/permissions/requestApproval', ['permissions', 'scope']],
  ['execCommandApproval', ['decision']],
  ['applyPatchApproval', ['decision']],
  ['item/tool/requestUserInput', ['answers']],
  ['mcpServer/elicitation/request', ['action', 'content', '_meta']],
])

export function agentInteractionFields(method: string): readonly string[] | undefined {
  return INTERACTION_FIELDS.get(method)
}

/** 远程客户端可处理审批、提问和额度推送，认证仍留在目标程序。 */
export function isRemoteAgentEvent(msg: unknown): boolean {
  if (isJsonRpcRequest(msg)) return INTERACTION_FIELDS.has(msg.method)
  return !isRecord(msg) || typeof msg.method !== 'string' || !msg.method.startsWith('account/') ||
    msg.method === 'account/rateLimits/updated'
}

/** 账号读数只包含用量界面需要的展示信息。 */
export function remoteAgentReply(method: string | undefined, msg: unknown): unknown {
  if (method !== 'account/read' || !isJsonRpcResponse(msg)) return msg
  if ('error' in msg) return { id: msg.id, error: { code: msg.error.code, message: '读取 Agent 账户信息失败' } }
  const result = isRecord(msg.result) ? msg.result : {}
  const account = isRecord(result.account) ? result.account : null
  return {
    id: msg.id,
    result: {
      ...(typeof result.requiresOpenaiAuth === 'boolean' ? { requiresOpenaiAuth: result.requiresOpenaiAuth } : {}),
      account: account && Object.fromEntries(['type', 'email', 'planType', 'workspaceName'].flatMap((key) =>
        typeof account[key] === 'string' || account[key] === null ? [[key, account[key]]] : [])),
    },
  }
}
