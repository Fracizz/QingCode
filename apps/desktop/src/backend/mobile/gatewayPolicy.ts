import { createHash } from 'node:crypto'
import { COMPACT_INSTRUCTIONS_LIMIT, legacyGlobalAccessMode, readGlobalAccessModes, resolveAccessMode, sanitizeAgentPresets, sanitizeHiddenModels, turnAccessOverride, type AgentPresets, type GlobalAccessMode, type GlobalAccessModes, type HiddenModels } from '@qn/codex-client'
import { AGENT_CAPABILITIES, CODEX_THREAD_ACTION_FIELDS, classifyJsonRpc, isAgentConversationMode, isAgentKind, isCodexThreadActionMethod, isMobileRpcMethod, isMobileServerMethod, isOpenCodeGoProvider, isRemoteAgentEvent, parseAgent, parseMobileProjectAdd, validCodexThreadActionParams, type AgentConversationMode, type AgentKind, type MobileRpcMethod } from '@qn/protocol'
import { configuredAgentOpen, configuredAgentRuntime } from '../../shared/agentOpenConfig'
import type { DefaultAgents } from '../../shared/backendApi'
import { sanitizeDefaultAgents } from '../../shared/defaultAgents'
import { terminalKeysForMobile, type MobileTerminalKey } from '../../shared/terminalShortcuts'
import { RouterError } from '../router'
import type { GatewayEvent } from './gatewayEvents'

export type JsonRecord = Record<string, unknown>

export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

const THREAD = ['threadId']
const PAGE = ['threadId', 'cursor', 'limit', 'sortDirection', 'itemsView']
const TURN_START = ['threadId', 'input', 'model', 'effort', 'serviceTier', 'clientUserMessageId', 'qingcodeSkipTranslation', 'qingcodeInsert']

// 只转发手机实际构造的字段。运行配置、Agent 权限和认证参数不可由原始 RPC 指定。
const MOBILE_AGENT_METHODS = new Map<string, readonly string[]>([
  ['thread/list', ['cwd', 'limit', 'archived', 'cursor', 'sortKey']],
  ['thread/start', ['cwd']],
  ['thread/read', ['threadId', 'includeTurns', 'qingcodeStoragePathOnly']],
  ['thread/resume', ['threadId', 'excludeTurns']],
  ['thread/turns/list', PAGE],
  ['thread/items/list', [...PAGE, 'turnId']],
  ['thread/name/set', ['threadId', 'name']],
  ...Object.entries(CODEX_THREAD_ACTION_FIELDS),
  ['thread/archive', THREAD],
  ['thread/unarchive', THREAD],
  ['thread/fork', ['threadId', 'lastTurnId', 'excludeTurns']],
  ['thread/revert', ['threadId', 'beforeTurnId']],
  ['thread/compact/start', [...THREAD, 'instructions']],
  ['turn/start', TURN_START],
  ['turn/steer', ['threadId', 'expectedTurnId', 'input', 'clientUserMessageId']],
  ['turn/interrupt', ['threadId', 'turnId']],
  ['model/list', ['cursor']],
  ['skills/list', ['cwds', 'forceReload']],
  ['account/read', []],
  ['account/rateLimits/read', []],
  ['qingcode/claude/quota/read', ['mode']],
  ['qingcode/pi/quota/read', ['provider']],
  ['account/usage/read', []],
  ['account/rateLimitResetCredit/consume', ['idempotencyKey', 'creditId']],
  ['mcpServerStatus/list', ['threadId', 'detail', 'cursor']],
  ['qingcode/backgroundTasks/list', THREAD],
  ['qingcode/backgroundTasks/stop', ['threadId', 'taskId']],
  ['qingcode/commands/list', THREAD],
  ['qingcode/mcp/status', THREAD],
  ['qingcode/contextUsage/read', THREAD],
])

const AGENT_ONLY_METHODS = new Map<string, readonly AgentKind[]>([
  ['account/read', ['codex']],
  ['account/rateLimits/read', ['codex', 'claude']],
  ['qingcode/claude/quota/read', ['claude']],
  ['qingcode/pi/quota/read', ['pi']],
  ['account/usage/read', ['codex']],
  ['account/rateLimitResetCredit/consume', ['codex']],
  ['mcpServerStatus/list', ['codex']],
  ['qingcode/backgroundTasks/list', ['claude', 'codex']],
  ['qingcode/backgroundTasks/stop', ['claude', 'codex']],
  ['qingcode/commands/list', ['claude', 'pi']],
  ['qingcode/mcp/status', ['claude']],
  ['qingcode/contextUsage/read', ['claude']],
])

function pickFields(value: JsonRecord, fields: readonly string[]): JsonRecord {
  return Object.fromEntries(fields.filter((key) => hasOwn(value, key)).map((key) => [key, value[key]]))
}

const FORWARDED_EVENTS = new Set(['target.state', 'target.enabled', 'target.removed', 'projects.changed', 'codex.recv', 'server.evt', 'settings.access', 'settings.defaultAgents', 'account.ready'])

export type RpcWhitelistResult =
  | { ok: true; method: MobileRpcMethod }
  | { ok: false; code: 'invalid_params' | 'forbidden'; message: string }

/** 白名单收紧在网关层，避免手机借 server.req 调用任意 backend 方法。 */
export function checkRpcWhitelist(method: unknown, params: unknown, agentOverride?: unknown): RpcWhitelistResult {
  if (typeof method !== 'string' || method === '') {
    return { ok: false, code: 'invalid_params', message: '缺少 RPC 方法名' }
  }
  if (!isMobileRpcMethod(method)) {
    return { ok: false, code: 'forbidden', message: '该方法不在手机网关白名单内' }
  }
  if ((method === 'plugins.installCcusage' || method === 'plugins.cancelInstall') && (!isRecord(params) || typeof params.targetId !== 'string' || !params.targetId)) {
    return { ok: false, code: 'invalid_params', message: '缺少目标' }
  }
  if (method === 'mobile.projects.add' && !parseMobileProjectAdd(params)) {
    return { ok: false, code: 'invalid_params', message: '项目路径或信任选择无效' }
  }
  if (method === 'mobile.projects.manage' && (!isRecord(params) ||
      ![params.targetId, params.id, params.path].every((value) => typeof value === 'string' && value.trim()) ||
      (params.action !== 'hide' && params.action !== 'remove' && params.action !== 'trust'))) {
    return { ok: false, code: 'invalid_params', message: '项目操作无效' }
  }
  if (method === 'server.req') {
    if (!isRecord(params) || typeof params.method !== 'string' || params.method === '') {
      return { ok: false, code: 'invalid_params', message: 'server.req 缺少目标方法' }
    }
    if (!isMobileServerMethod(params.method)) {
      return { ok: false, code: 'forbidden', message: '该 server.req 方法不在手机网关白名单内' }
    }
  }
  if (method === 'codex.send' || method === 'mobile.turn.start') {
    if (!isRecord(params) || typeof params.targetId !== 'string' || !params.targetId || !isRecord(params.msg)) {
      return { ok: false, code: 'invalid_params', message: '缺少目标或 Agent RPC 消息' }
    }
    const agent = parseAgent(hasOwn(params, 'agent') ? params.agent : agentOverride)
    const kind = classifyJsonRpc(params.msg)
    if (!agent || kind === 'invalid') return { ok: false, code: 'invalid_params', message: 'Agent RPC 消息无效' }
    const { method: inner, params: args } = params.msg
    if (method === 'mobile.turn.start' && (kind !== 'request' || inner !== 'turn/start')) {
      return { ok: false, code: 'invalid_params', message: '访问模式发送参数无效' }
    }
    if (kind === 'response') return { ok: true, method } // 按网关观察到的审批请求校验。
    if (typeof inner !== 'string' || !MOBILE_AGENT_METHODS.has(inner) ||
        AGENT_ONLY_METHODS.get(inner)?.includes(agent) === false || (isCodexThreadActionMethod(inner) && agent !== 'codex')) {
      return { ok: false, code: 'forbidden', message: '该 Agent RPC 方法不在手机网关白名单内' }
    }
    if (kind === 'notification') {
      return { ok: false, code: 'invalid_params', message: 'Agent RPC 请求需要 ID' }
    }
    if (args !== undefined && args !== null && !isRecord(args)) {
      return { ok: false, code: 'invalid_params', message: 'Agent RPC 参数无效' }
    }
    if (inner === 'turn/start' &&
        (!isRecord(args) || typeof args.threadId !== 'string' || !args.threadId || !Array.isArray(args.input))) {
      return { ok: false, code: 'invalid_params', message: '发送消息缺少对话或输入' }
    }
    if (inner === 'mcpServerStatus/list' &&
      (!isRecord(args) || typeof args.threadId !== 'string' || !args.threadId || args.detail !== 'toolsAndAuthOnly')) {
      return { ok: false, code: 'invalid_params', message: '只支持读取当前对话的 MCP 状态' }
    }
    if (inner === 'thread/compact/start' && isRecord(args) && hasOwn(args, 'instructions') &&
        (!AGENT_CAPABILITIES[agent].compactInstructions || typeof args.instructions !== 'string' || args.instructions.length > COMPACT_INSTRUCTIONS_LIMIT)) {
      return { ok: false, code: 'invalid_params', message: '压缩说明无效' }
    }
    if (isCodexThreadActionMethod(inner) && !validCodexThreadActionParams(inner, args)) {
      return { ok: false, code: 'invalid_params', message: '无效的对话目标参数' }
    }
    if (inner === 'qingcode/pi/quota/read') {
      if (!isRecord(args) || !isOpenCodeGoProvider(args.provider)) {
        return { ok: false, code: 'invalid_params', message: 'Agent RPC 参数无效' }
      }
    } else if (inner === 'qingcode/claude/quota/read') {
      if (!isRecord(args) || (args.mode !== 'cache' && args.mode !== 'detail')) {
        return { ok: false, code: 'invalid_params', message: 'Agent RPC 参数无效' }
      }
    } else if (inner.startsWith('qingcode/') && !isCodexThreadActionMethod(inner)) {
      const required = MOBILE_AGENT_METHODS.get(inner) ?? []
      if (!isRecord(args) || required.some((key) => typeof args[key] !== 'string' || !args[key])) {
        return { ok: false, code: 'invalid_params', message: '缺少对话或任务 ID' }
      }
    }
    if (inner === 'account/rateLimitResetCredit/consume' &&
        (!isRecord(args) || typeof args.idempotencyKey !== 'string' || !args.idempotencyKey.trim() ||
          (args.creditId != null && (typeof args.creditId !== 'string' || !args.creditId.trim())))) {
      return { ok: false, code: 'invalid_params', message: '额度兑换缺少有效的请求标识' }
    }
  }
  return { ok: true, method }
}

/** 手机用得到的 Agent 事件。累积 diff 每次改动都会重发整份，手机界面并不显示，不占用流量。 */
export function isMobileAgentEvent(msg: unknown): boolean {
  return isRemoteAgentEvent(msg) && !(isRecord(msg) && msg.method === 'turn/diff/updated')
}

/** 主机指纹确认只能发生在电脑端；手机只收到不含 promptId 的提示。 */
export function mobileEventFromRouter(name: string, payload: unknown): GatewayEvent | null {
  // 点对点回复由 router 匹配请求归属后直接投递，旁路只转发通知和审批。
  if (name === 'codex.recv' && isRecord(payload)) {
    if (payload.seq === null || payload.replay === true || !isMobileAgentEvent(payload.msg)) return null
  }
  // 桌面终端由网关另行按设备分发。手机接收实时提醒，不接收打开文件请求或定时任务管理事件。
  if (name === 'server.evt' && isRecord(payload) && typeof payload.name === 'string' &&
      (payload.name.startsWith('term.') || payload.name === 'schedule.changed' || payload.name === 'ui.open' || payload.name === 'node.projects.changed' ||
      (payload.name === 'ui.notify' && payload.replay === true))) return null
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

/** 手机可见的单个 Agent 偏好；conversationMode 只在电脑保存过时下发，缺省按 conversationDefaults。 */
export type MobileAgentPrefs = { enabled: boolean; runtimeId?: string; conversationMode?: AgentConversationMode; terminalView?: 'chat' | 'terminal' | 'sdk' }

export type MobileAgentsResult = {
  /** 旧版手机只读这个字段。 */
  defaultAgent: AgentKind
  defaultAgents?: DefaultAgents
  agentPresets?: AgentPresets
  globalAccessModes?: GlobalAccessModes
  globalAccessMode?: GlobalAccessMode
  /** 电脑端设置的隐藏模型名单，手机只读。 */
  hiddenModels?: HiddenModels
  /** 电脑终端快捷键栏的自定义键；只下发名称、单行文本与回车设置。 */
  terminalKeys?: MobileTerminalKey[]
  /** 未保存偏好的目标使用的 Claude 对话模式。旧网关不下发，手机按终端聊天处理。 */
  claudeDefaultView: 'sdk'
  agents: Record<string, Partial<Record<AgentKind, MobileAgentPrefs>>>
}

/** settings.get → 手机可见的 Agent 启用状态与只读快捷键栏；刻意丢弃路径、配置目录和终端内组合键。 */
export function mobileAgentsFromSettings(settings: unknown): MobileAgentsResult {
  const general = ownRecord(settings, 'general')
  const defaultAgent = isAgentKind(general?.defaultAgent) ? general.defaultAgent : 'codex'
  const defaultAgents = ownRecord(settings, 'defaultAgents')
  const agentPresets = sanitizeAgentPresets(ownRecord(settings, 'agentPresets'))
  const agents: MobileAgentsResult['agents'] = Object.create(null) as MobileAgentsResult['agents']
  const source = ownRecord(settings, 'agents') ?? {}
  for (const targetId of Object.keys(source)) {
    const prefs = ownRecord(source, targetId)
    if (!prefs) continue
    const picked: Partial<Record<AgentKind, MobileAgentPrefs>> = {}
    for (const agent of AGENT_NAMES) {
      const item = ownRecord(prefs, agent)
      if (!item) continue
      const runtime = configuredAgentRuntime(agent, {
        path: typeof item.path === 'string' ? item.path : undefined,
        configDir: typeof item.configDir === 'string' ? item.configDir : undefined,
      })
      const terminalView = item.terminalView === 'chat' || item.terminalView === 'terminal' ? item.terminalView : 'sdk'
      const sdk = agent === 'claude' && terminalView === 'sdk'
      const runtimeId = sdk ? createHash('sha256').update(JSON.stringify({ ...runtime, claudeSdk: true })).digest('hex')
        : Object.keys(runtime).length ? createHash('sha256').update(JSON.stringify(runtime)).digest('hex') : undefined
      picked[agent] = {
        enabled: item.enabled !== false, ...(runtimeId ? { runtimeId } : {}),
        // 终端对话模式按“目标 × Agent”保存在电脑上，手机新建对话时据此选入口。
        // Claude 缺省也写明为 sdk，旧版手机会把缺省当成终端聊天。
        ...(agent === 'claude' ? { terminalView } : {}),
        ...(isAgentConversationMode(item.conversationMode) ? { conversationMode: item.conversationMode } : {}),
      }
    }
    agents[targetId] = picked
  }
  const globalAccessModes = readGlobalAccessModes(general?.globalAccessModes, general?.globalAccessMode)
  const globalAccessMode = legacyGlobalAccessMode(globalAccessModes)
  const hiddenModels = sanitizeHiddenModels(general?.hiddenModels)
  const terminalKeys = terminalKeysForMobile(ownRecord(settings, 'terminalShortcuts'))
  return {
    defaultAgent,
    ...(defaultAgents ? { defaultAgents: sanitizeDefaultAgents(defaultAgents) } : {}),
    ...(agentPresets ? { agentPresets } : {}),
    claudeDefaultView: 'sdk',
    agents,
    ...(globalAccessModes ? { globalAccessModes } : {}),
    ...(globalAccessMode ? { globalAccessMode } : {}),
    ...(hiddenModels ? { hiddenModels } : {}),
    ...(terminalKeys.length ? { terminalKeys } : {}),
  }
}

/**
 * 手机开启 Agent 或查询认证时沿用电脑为该目标保存的 Agent 路径与配置目录。
 * 远端设备不能指定目标机上的程序或配置目录。
 */
export function injectAgentPath(serverReqParams: unknown, settings: unknown): unknown {
  if (!isRecord(serverReqParams) || (serverReqParams.method !== 'codex.open' && serverReqParams.method !== 'agent.authStatus')) return serverReqParams
  const raw = isRecord(serverReqParams.params) ? serverReqParams.params : {}
  const inner = serverReqParams.method === 'agent.authStatus' ? pickFields(raw, ['agent', 'provider']) : { ...raw }
  if (serverReqParams.method === 'agent.authStatus' && raw.details === true) inner.details = true
  if (serverReqParams.method === 'agent.authStatus' && raw.force === true) inner.force = true
  for (const key of ['codexPath', 'claudePath', 'piPath', 'codexHome', 'claudeConfigDir', 'codexPromptSuggestions', 'codexBackgroundTasks', 'claudeSdk']) delete inner[key]
  const agent: AgentKind = isAgentKind(inner.agent) ? inner.agent : 'codex'
  const targetId = typeof serverReqParams.targetId === 'string' ? serverReqParams.targetId : ''
  const prefs = targetId ? ownRecord(ownRecord(ownRecord(settings, 'agents'), targetId), agent) : null
  const path = typeof prefs?.path === 'string' ? prefs.path : undefined
  const configDir = typeof prefs?.configDir === 'string' ? prefs.configDir : undefined
  const runtime = configuredAgentRuntime(agent, { path, configDir })
  const preferences = configuredAgentOpen(agent, {
    terminalView: typeof prefs?.terminalView === 'string' ? prefs.terminalView : undefined,
    promptSuggestions: prefs?.promptSuggestions === true,
    backgroundTasks: prefs?.backgroundTasks !== false,
  })
  return { ...serverReqParams, params: {
    ...inner, ...runtime,
    ...(serverReqParams.method === 'codex.open' && preferences.claudeSdk ? { claudeSdk: true } : {}),
    ...(serverReqParams.method === 'codex.open' && preferences.codexPromptSuggestions ? { codexPromptSuggestions: true } : {}),
    ...(serverReqParams.method === 'codex.open' && preferences.codexBackgroundTasks ? { codexBackgroundTasks: true } : {}),
  } }
}

/** T14 的 agent 字段可能由原生桥放在 /rpc 顶层；补进目标方法的 params，不改 backend 类型。 */
export function forwardRpcParams(body: JsonRecord, method: string): unknown {
  const params = body.params
  const agent = isAgentKind(body.agent) ? body.agent : undefined
  if (method === 'mobile.projects.add') return parseMobileProjectAdd(params)
  if (method === 'usageReports.list') return isRecord(params) ? pickFields(params, ['targetId', 'preferLive', 'agent', 'refresh', 'timeZone']) : {}
  // 手机只能指定目标，工具与来源固定为应用清单中的 ccusage。
  if (method === 'plugins.installCcusage' || method === 'plugins.cancelInstall') return { id: isRecord(params) ? params.targetId : undefined }
  if (method === 'codex.send' || method === 'mobile.turn.start') {
    const next: JsonRecord = isRecord(params) ? { ...params } : {}
    if (agent && !hasOwn(next, 'agent')) next.agent = agent
    if (isRecord(next.msg) && typeof next.msg.method === 'string') {
      const fields = MOBILE_AGENT_METHODS.get(next.msg.method)
      const msg = pickFields(next.msg, ['jsonrpc', 'id', 'method'])
      if (fields && isRecord(next.msg.params)) msg.params = pickFields(next.msg.params, fields)
      if (next.msg.method === 'account/read' && isRecord(next.msg.params) && next.msg.params.refreshToken === false) {
        msg.params = { refreshToken: false }
      }
      next.msg = msg
    }
    return next
  }
  if (method === 'server.req') {
    const next: JsonRecord = isRecord(params) ? { ...params } : {}
    if (typeof next.method === 'string' && next.method.startsWith('schedule.continuation.')) {
      const inner = isRecord(next.params) ? next.params : {}
      return { targetId: next.targetId, method: next.method,
        params: { ...pickFields(inner, ['agent', 'threadId', 'turnId', 'cwd', 'resetsAt']),
          ...(!hasOwn(inner, 'agent') && agent ? { agent } : {}) } }
    }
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
    if (resolveAccessMode(params.agent, mobileGlobalAccessModes(settings)) !== params.accessMode) {
      throw new RouterError('access_mode_changed', '默认权限已更新，请检查当前访问模式后重试')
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
        ...(params.msg.params.qingcodeInsert === true ? { qingcodeInsert: true } : {}),
        ...(params.msg.params.qingcodeSkipTranslation === true ? { qingcodeSkipTranslation: true } : {}),
        ...(typeof clientUserMessageId === 'string' ? { clientUserMessageId } : {}),
        ...(typeof model === 'string' ? { model } : {}),
        ...(typeof effort === 'string' ? { effort } : {}),
        ...(typeof serviceTier === 'string' || serviceTier === null ? { serviceTier } : {}),
      },
    },
  }
}

export function mobileGlobalAccessModes(settings: unknown): GlobalAccessModes {
  const general = ownRecord(settings, 'general')
  const modes = readGlobalAccessModes(general?.globalAccessModes, general?.globalAccessMode)
  if (!modes) throw new RouterError('access_settings_unavailable', '暂时无法读取电脑的默认权限，请重试')
  return modes
}
