import { CODEX_THREAD_ACTION_FIELDS, isCodexThreadActionMethod, isOpenCodeGoProvider, validCodexThreadActionParams } from '@qn/protocol'
import { isRecord } from '../agentV2'

// 直连授权只开放 QingCode 的对话功能。新增 Agent 能力时一并审核此列表。
const METHODS = new Set([
  'qingcode/history/preview', 'thread/list', 'thread/start', 'thread/read', 'thread/resume', 'thread/turns/list', 'thread/items/list',
  'thread/name/set', 'thread/archive', 'thread/unarchive', 'thread/delete', 'thread/fork', 'thread/revert',
  'thread/unsubscribe', 'thread/compact/start',
  'turn/start', 'turn/steer', 'turn/interrupt',
  'model/list', 'skills/list', 'mcpServerStatus/list',
  'qingcode/backgroundTasks/list', 'qingcode/backgroundTasks/stop', 'qingcode/commands/list',
  'qingcode/mcp/status', 'qingcode/contextUsage/read', 'qingcode/files/rewind',
  'account/read', 'account/rateLimits/read', 'account/usage/read', 'account/rateLimitResetCredit/consume',
  'qingcode/claude/quota/read', 'qingcode/pi/quota/read',
])

export const DIRECT_AGENT_FORBIDDEN = { code: -32000, message: '直连授权不允许此 Agent RPC 方法', data: 'forbidden' }

export function directAgentRequest(agent: string, method: string, msg: Record<string, unknown>): Record<string, unknown> | null {
  if (isCodexThreadActionMethod(method)) {
    const params = msg.params
    if (agent !== 'codex' || !validCodexThreadActionParams(method, params)) return null
    return { ...msg, params: Object.fromEntries(CODEX_THREAD_ACTION_FIELDS[method].flatMap((key) =>
      Object.hasOwn(params, key) ? [[key, params[key]]] : [])) }
  }
  if (!METHODS.has(method)) return null
  if (method === 'qingcode/pi/quota/read') {
    const params = msg.params
    if (agent !== 'pi' || !isRecord(params) || !isOpenCodeGoProvider(params.provider)) return null
    return { ...msg, params: { provider: params.provider } }
  }
  if (method === 'qingcode/claude/quota/read') {
    const params = msg.params
    if (agent !== 'claude' || !isRecord(params) || (params.mode !== 'cache' && params.mode !== 'detail')) return null
    return { ...msg, params: { mode: params.mode } }
  }
  // 账号信息查询只读展示数据。明确关闭刷新并沿用官方用量接口。
  if (method === 'account/read') return { ...msg, params: { refreshToken: false } }
  if (method === 'account/rateLimits/read' || method === 'account/usage/read') return { ...msg, params: {} }
  return msg
}
