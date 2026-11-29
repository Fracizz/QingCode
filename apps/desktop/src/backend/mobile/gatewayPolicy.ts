import { isGlobalAccessMode, resolveAccessMode, sanitizeHiddenModels, turnAccessOverride, type GlobalAccessMode, type HiddenModels } from '@qn/codex-client'
import { isAgentKind, isMobileRpcMethod, isMobileServerMethod, type AgentKind, type MobileRpcMethod } from '@qn/protocol'
import { configuredAgentRuntime } from '../../shared/agentOpenConfig'
import type { DefaultAgents } from '../../shared/backendApi'
import { sanitizeDefaultAgents } from '../../shared/defaultAgents'
import { RouterError } from '../router'
import type { GatewayEvent } from './gatewayEvents'

export type JsonRecord = Record<string, unknown>

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

/**
 * codex.send 里手机可用的 qingcode/* 扩展方法及其必填参数；未列出的一律拒绝。
 * qingcode/files/rewind 会改写目标机文件，只在电脑上提供。
 */
const MOBILE_QINGCODE_METHODS = new Map<string, readonly string[]>([
  ['qingcode/backgroundTasks/list', ['threadId']],
  ['qingcode/backgroundTasks/stop', ['threadId', 'taskId']],
  ['qingcode/commands/list', ['threadId']],
  ['qingcode/mcp/status', ['threadId']],
])

const FORWARDED_EVENTS = new Set(['target.state', 'codex.recv', 'server.evt', 'settings.access', 'settings.defaultAgents'])

export type RpcWhitelistResult =
  | { ok: true; method: MobileRpcMethod }
  | { ok: false; code: 'invalid_params' | 'forbidden'; message: string }

/** 白名单收紧在网关层，避免手机借 server.req 调用任意 backend 方法。 */
export function checkRpcWhitelist(method: unknown, params: unknown): RpcWhitelistResult {
  if (typeof method !== 'string' || method === '') {
    return { ok: false, code: 'invalid_params', message: '缺少 RPC 方法名' }
  }
  if (!isMobileRpcMethod(method)) {
    return { ok: false, code: 'forbidden', message: '该方法不在手机网关白名单内' }
  }
  if (method === 'server.req') {
    if (!isRecord(params) || typeof params.method !== 'string' || params.method === '') {
      return { ok: false, code: 'invalid_params', message: 'server.req 缺少目标方法' }
    }
    if (!isMobileServerMethod(params.method)) {
      return { ok: false, code: 'forbidden', message: '该 server.req 方法不在手机网关白名单内' }
    }
  }
  if (method === 'codex.send' && isRecord(params) && isRecord(params.msg)) {
    const { method: inner, params: args } = params.msg
    if (inner === 'mcpServerStatus/list' &&
      (!isRecord(args) || typeof args.threadId !== 'string' || !args.threadId || args.detail !== 'toolsAndAuthOnly')) {
      return { ok: false, code: 'invalid_params', message: '只支持读取当前对话的 MCP 状态' }
    }
    if (typeof inner === 'string' && inner.startsWith('qingcode/')) {
      const required = MOBILE_QINGCODE_METHODS.get(inner)
      if (!required) return { ok: false, code: 'forbidden', message: '该方法不在手机网关白名单内' }
      if (!isRecord(args) || required.some((key) => typeof args[key] !== 'string' || !args[key])) {
        return { ok: false, code: 'invalid_params', message: '缺少对话或任务 ID' }
      }
    }
  }
  return { ok: true, method }
}

/** 主机指纹确认只能发生在电脑端；手机只收到不含 promptId 的提示。 */
export function mobileEventFromRouter(name: string, payload: unknown): GatewayEvent | null {
  // 点对点回复由 router 匹配请求归属后直接投递，旁路只转发通知和审批。
  if (name === 'codex.recv' && isRecord(payload) && payload.seq === null) return null
  // 桌面终端由网关另行按设备分发，定时任务管理事件只供电脑版使用。
  if (name === 'server.evt' && isRecord(payload) && typeof payload.name === 'string' &&
    (payload.name.startsWith('term.') || payload.name === 'schedule.changed')) return null
  if (FORWARDED_EVENTS.has(name)) return { name, payload }
  if (name === 'hostKey.prompt') {
    const source = isRecord(payload) ? payload : {}
    return {
      name: 'mobile.notice',
      payload: {
        kind: 'hostKey',
        message: '请在电脑上确认主机指纹',
        ...(typeof source.host === 'string' ? { host: source.host } : {}),
        ...(typeof source.port === 'number' ? { port: source.port } : {}),
      },
    }
  }
  return null
}

export function parseBearerToken(value: string | string[] | undefined): string | null {
  const header = Array.isArray(value) ? value[0] : value
  if (typeof header !== 'string') return null
  const matched = /^Bearer\s+([0-9a-f]{64})$/i.exec(header.trim())
  return matched?.[1]?.toLowerCase() ?? null
}

const AGENT_NAMES: readonly AgentKind[] = ['codex', 'claude', 'pi']

/** 只读自有属性，避免 targetId 为 __proto__ 等键时读到原型链。 */
function ownRecord(value: unknown, key: string): JsonRecord | null {
  if (!isRecord(value) || !hasOwn(value, key)) return null
  const item = value[key]
  return isRecord(item) ? item : null
}

export type MobileAgentsResult = {
  /** 旧版手机只读这个字段。 */
  defaultAgent: AgentKind
  defaultAgents?: DefaultAgents
  globalAccessMode?: GlobalAccessMode
  /** 电脑端设置的隐藏模型名单，手机只读。 */
  hiddenModels?: HiddenModels
  agents: Record<string, Partial<Record<AgentKind, { enabled: boolean }>>>
}

/** settings.get → 手机可见的 Agent 启用状态；刻意丢弃路径、配置目录等其余字段。 */
export function mobileAgentsFromSettings(settings: unknown): MobileAgentsResult {
  const general = ownRecord(settings, 'general')
  const defaultAgent = isAgentKind(general?.defaultAgent) ? general.defaultAgent : 'codex'
  const defaultAgents = ownRecord(settings, 'defaultAgents')
  const agents: MobileAgentsResult['agents'] = Object.create(null) as MobileAgentsResult['agents']
  const source = ownRecord(settings, 'agents') ?? {}
  for (const targetId of Object.keys(source)) {
    const prefs = ownRecord(source, targetId)
    if (!prefs) continue
    const picked: Partial<Record<AgentKind, { enabled: boolean }>> = {}
    for (const agent of AGENT_NAMES) {
      const item = ownRecord(prefs, agent)
      if (item) picked[agent] = { enabled: item.enabled !== false }
    }
    agents[targetId] = picked
  }
  const globalAccessMode = general?.globalAccessMode
  const hiddenModels = sanitizeHiddenModels(general?.hiddenModels)
  return {
    defaultAgent,
    ...(defaultAgents ? { defaultAgents: sanitizeDefaultAgents(defaultAgents) } : {}),
    agents,
    ...(isGlobalAccessMode(globalAccessMode) ? { globalAccessMode } : {}),
    ...(hiddenModels ? { hiddenModels } : {}),
  }
}

const AGENT_PATH_KEYS: Record<AgentKind, 'codexPath' | 'claudePath' | 'piPath'> = {
  codex: 'codexPath',
  claude: 'claudePath',
  pi: 'piPath',
}

/**
 * 手机经 server.req 调 codex.open 时沿用电脑为该目标保存的 Agent 路径与配置目录。
 * 远端设备不能指定目标机上的程序或配置目录。
 */
export function injectAgentPath(serverReqParams: unknown, settings: unknown): unknown {
  if (!isRecord(serverReqParams) || serverReqParams.method !== 'codex.open') return serverReqParams
  const inner: JsonRecord = isRecord(serverReqParams.params) ? { ...serverReqParams.params } : {}
  for (const key of ['codexPath', 'claudePath', 'piPath', 'codexHome', 'claudeConfigDir']) delete inner[key]
  const agent: AgentKind = isAgentKind(inner.agent) ? inner.agent : 'codex'
  const targetId = typeof serverReqParams.targetId === 'string' ? serverReqParams.targetId : ''
  const prefs = targetId ? ownRecord(ownRecord(ownRecord(settings, 'agents'), targetId), agent) : null
  const path = typeof prefs?.path === 'string' ? prefs.path : undefined
  const configDir = typeof prefs?.configDir === 'string' ? prefs.configDir : undefined
  const runtime = configuredAgentRuntime(agent, { path, configDir })
  return { ...serverReqParams, params: { ...inner, ...runtime } }
}

/** T14 的 agent 字段可能由原生桥放在 /rpc 顶层；补进目标方法的 params，不改 backend 类型。 */
export function forwardRpcParams(body: JsonRecord, method: string): unknown {
  const params = body.params
  const agent = isAgentKind(body.agent) ? body.agent : undefined
  if (method === 'codex.send') {
    const next: JsonRecord = isRecord(params) ? { ...params } : {}
    if (agent && !hasOwn(next, 'agent')) next.agent = agent
    if (isRecord(next.msg) && isRecord(next.msg.params)) {
      const { method: inner } = next.msg
      const turn = inner === 'turn/start'
      if (turn || inner === 'thread/start' || inner === 'thread/resume' || inner === 'thread/fork') {
        // 每轮权限由网关决定，会话创建和恢复也沿用 Agent 的默认配置。
        const input = { ...next.msg.params }
        for (const key of ['claudePermissionMode', 'qingcodeAccessOverride', 'approvalPolicy',
          'approvalsReviewer', 'sandboxPolicy', 'sandbox', 'config']) delete input[key]
        if (turn) delete input.cwd
        next.msg = { ...next.msg, params: input }
      }
    }
    return next
  }
  if (method === 'server.req') {
    const next: JsonRecord = isRecord(params) ? { ...params } : {}
    if (agent) {
      if (!hasOwn(next, 'agent')) next.agent = agent
      const inner: JsonRecord = isRecord(next.params) ? { ...next.params } : {}
      if (!hasOwn(inner, 'agent')) inner.agent = agent
      next.params = inner
    }
    return next
  }
  return params ?? {}
}

export function mobileTurnParams(params: unknown, settings?: unknown, forceDefault = false): JsonRecord {
  if (!isRecord(params) || typeof params.targetId !== 'string' || !isAgentKind(params.agent) ||
      !isRecord(params.msg) || params.msg.method !== 'turn/start' || typeof params.msg.id !== 'string' ||
      !isRecord(params.msg.params)) {
    throw new RouterError('invalid_params', '访问模式发送参数无效')
  }
  if (!forceDefault && params.inheritAccess === true) {
    if (resolveAccessMode(params.agent, mobileGlobalAccess(settings)) !== params.accessMode) {
      throw new RouterError('access_mode_changed', '权限总控已更新，请检查当前访问模式后重试')
    }
  }
  const access = turnAccessOverride(params.agent, params.accessMode)
  const { threadId, input, model, effort, serviceTier, clientUserMessageId } = params.msg.params
  const useDefault = params.agent !== 'pi' && params.accessMode === 'default' && typeof params.inheritAccess === 'boolean'
  if ((!access && !useDefault) ||
      typeof threadId !== 'string' || !threadId || !Array.isArray(input)) {
    throw new RouterError('invalid_params', '当前 Agent 不支持此访问模式，或轮次参数无效')
  }
  return {
    targetId: params.targetId,
    agent: params.agent,
    msg: {
      id: params.msg.id,
      method: 'turn/start',
      params: {
        threadId, input, ...(forceDefault ? null : access),
        ...(typeof clientUserMessageId === 'string' ? { clientUserMessageId } : {}),
        ...(typeof model === 'string' ? { model } : {}),
        ...(typeof effort === 'string' ? { effort } : {}),
        ...(typeof serviceTier === 'string' || serviceTier === null ? { serviceTier } : {}),
      },
    },
  }
}

export function mobileGlobalAccess(settings: unknown): GlobalAccessMode {
  const mode = ownRecord(settings, 'general')?.globalAccessMode
  if (!isGlobalAccessMode(mode)) throw new RouterError('access_settings_unavailable', '暂时无法读取电脑的权限总控，请重试')
  return mode
}
