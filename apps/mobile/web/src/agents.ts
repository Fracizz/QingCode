// 多 Agent 纯逻辑：会话键、事件路由、启用状态、会话列表合并。思路移植自桌面 lib/agents.ts，不跨包 import。
import { agentChatEnabled, AGENT_CAPABILITIES, readGlobalAccessModes, sanitizeAgentPresets, sanitizeHiddenModels, t, type AgentPresets, type GlobalAccessModes, type HiddenModels } from '@qn/codex-client'
import { byUpdatedAt, type ThreadSummary } from './state'
import type { AgentKind } from './types'

export { agentLabel, agentPlaceholder } from '@qn/codex-client'

type JsonRecord = Record<string, unknown>
const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const AGENTS: readonly AgentKind[] = ['codex', 'claude', 'pi'] as const
export const DEFAULT_AGENT: AgentKind = 'codex'

export function isAgentKind(value: unknown): value is AgentKind {
  return value === 'codex' || value === 'claude' || value === 'pi'
}

/** 与桌面一致：agent 在前，目标 id 本身允许包含冒号。 */
export function sessionKey(targetId: string, agent: AgentKind): string {
  return `${agent}:${targetId}`
}

/** 旧 server / 旧桌面的 codex.recv 不带 agent，按 Codex 处理。 */
export function recvAgent(payload: unknown): AgentKind {
  const value = isRecord(payload) ? payload.agent : undefined
  return isAgentKind(value) ? value : DEFAULT_AGENT
}

/** codex.recv 事件应投递到的会话键；缺 targetId 的帧丢弃。 */
export function recvSessionKey(payload: unknown): string | null {
  if (!isRecord(payload) || typeof payload.targetId !== 'string' || !payload.targetId) return null
  return sessionKey(payload.targetId, recvAgent(payload))
}

/** server.evt codex.exited 影响的 agent；缺省表示该目标的全部 agent（旧 server）。 */
export function exitedAgent(payload: unknown): AgentKind | null {
  const inner = isRecord(payload) && isRecord(payload.payload) ? payload.payload : null
  return isAgentKind(inner?.agent) ? inner.agent : null
}

/** 网关 mobile.agents 的裁剪结果，包含启用状态与默认选项。 */
export type MobileAgentSettings = {
  defaultAgent: AgentKind
  defaultAgents?: Partial<Record<string, AgentKind>>
  agentPresets?: AgentPresets
  agentAuthRuntimeIds?: true
  fastHistoryOpen?: true
  fastHistoryRead?: true
  historyPreload?: true
  operationReceipts?: true
  /** 电脑网关支持锁屏后代发排队消息（mobile.queue.put / take）。 */
  backgroundQueue?: true
  /** 当前网关支持查询队列状态，查询时继续代发。 */
  queueStatus?: true
  /** 新网关分配、收回后轮换的代发会话标识。 */
  queueSession?: string
  globalAccessModes?: GlobalAccessModes
  /** 电脑端设置的隐藏模型名单（只读）。 */
  hiddenModels?: HiddenModels
  /** 网关支持终端对话模式：带 Agent 启动终端、接管同项目 Agent 终端、上传附件。 */
  agentTerminals?: true
  webPreview?: true
  projectTrustOnAdd?: true
  projectTrustOnEdit?: true
  /** 按目标查询尚无对话分组的项目中正在运行的终端聊天，不触发预热。 */
  terminalChatDiscovery?: true
  /** 电脑网关会转发 `agent.forkAt`；旧网关会丢弃它，分支将继承全部历史。 */
  terminalForkFromReply?: true
  /** 各 Agent 未设置时的默认入口；旧网关不下发，一律视为对话。 */
  conversationDefaults?: Partial<Record<AgentKind, ConversationMode>>
  /** 未保存偏好的目标使用的 Claude 对话模式。旧网关不下发也不会启用 SDK，按终端聊天处理。 */
  claudeDefaultView?: 'sdk'
  /** 电脑已开启手机终端。 */
  terminalEnabled?: boolean
  /** 电脑终端快捷键栏的自定义键（只读）；手机终端在快捷键行末尾显示。 */
  terminalKeys?: MobileTerminalKey[]
  agents: Record<string, Partial<Record<AgentKind, MobileAgentPrefs>>>
}

/** 电脑按“目标 × Agent”保存的偏好；conversationMode 缺省时按网关下发的各 Agent 默认入口。 */
export type MobileTerminalKey = { name: string; text: string; enter: boolean }

/** 只接受单行、无控制字符的文本，与电脑端校验一致；电脑端已经过滤，这里再防一次旧版或异常数据。 */
export function parseTerminalKeys(value: unknown): MobileTerminalKey[] {
  if (!Array.isArray(value)) return []
  const keys: MobileTerminalKey[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.text !== 'string') continue
    const { text } = item
    if (!text.trim() || text.length > 200 || /[\x00-\x1f\x7f]/.test(text)) continue
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 24) : ''
    keys.push({ name, text, enter: item.enter !== false })
    if (keys.length >= 30) break
  }
  return keys
}

export type TerminalView = 'terminal' | 'chat'
export type MobileAgentPrefs = { enabled: boolean; runtimeId?: string; conversationMode?: ConversationMode; terminalView?: TerminalView | 'sdk' }
type ConversationMode = 'chat' | 'terminal'

export function parseMobileAgents(value: unknown): MobileAgentSettings | null {
  if (!isRecord(value)) return null
  const agents: MobileAgentSettings['agents'] = {}
  const raw = isRecord(value.agents) ? value.agents : {}
  for (const [targetId, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) continue
    const prefs: Partial<Record<AgentKind, MobileAgentPrefs>> = {}
    for (const agent of AGENTS) {
      const item = entry[agent]
      if (isRecord(item) && typeof item.enabled === 'boolean') {
        prefs[agent] = {
          enabled: item.enabled, ...(typeof item.runtimeId === 'string' ? { runtimeId: item.runtimeId } : {}),
          ...(item.conversationMode === 'terminal' || item.conversationMode === 'chat' ? { conversationMode: item.conversationMode } : {}),
          ...(item.terminalView === 'sdk' || item.terminalView === 'terminal' || item.terminalView === 'chat' ? { terminalView: item.terminalView } : {}),
        }
      }
    }
    agents[targetId] = prefs
  }
  const defaultAgents: NonNullable<MobileAgentSettings['defaultAgents']> = Object.create(null)
  if (isRecord(value.defaultAgents)) {
    for (const [targetId, agent] of Object.entries(value.defaultAgents)) {
      if (isAgentKind(agent)) defaultAgents[targetId] = agent
    }
  }
  const hiddenModels = sanitizeHiddenModels(value.hiddenModels)
  const agentPresets = sanitizeAgentPresets(value.agentPresets)
  const globalAccessModes = readGlobalAccessModes(value.globalAccessModes, value.globalAccessMode)
  const terminalKeys = parseTerminalKeys(value.terminalKeys)
  const conversationDefaults = parseConversationDefaults(value.conversationDefaults)
  return {
    defaultAgent: isAgentKind(value.defaultAgent) ? value.defaultAgent : DEFAULT_AGENT,
    ...(isRecord(value.defaultAgents) ? { defaultAgents } : {}),
    ...(agentPresets ? { agentPresets } : {}),
    ...(value.agentAuthRuntimeIds === true ? { agentAuthRuntimeIds: true } : {}),
    ...(value.fastHistoryOpen === true ? { fastHistoryOpen: true } : {}),
    ...(value.historyPreload === true ? { historyPreload: true } : {}),
    ...(value.fastHistoryRead === true ? { fastHistoryRead: true } : {}),
    ...(value.operationReceipts === true ? { operationReceipts: true } : {}),
    ...(value.backgroundQueue === true ? { backgroundQueue: true } : {}),
    ...(value.queueStatus === true ? { queueStatus: true } : {}),
    ...(typeof value.queueSession === 'string' ? { queueSession: value.queueSession } : {}),
    ...(value.webPreview === true ? { webPreview: true } : {}),
    ...(value.projectTrustOnAdd === true ? { projectTrustOnAdd: true } : {}),
    ...(value.projectTrustOnEdit === true ? { projectTrustOnEdit: true } : {}),
    ...(value.agentTerminals === true ? { agentTerminals: true } : {}),
    ...(value.terminalChatDiscovery === true ? { terminalChatDiscovery: true } : {}),
    ...(value.terminalForkFromReply === true ? { terminalForkFromReply: true } : {}),
    ...(conversationDefaults ? { conversationDefaults } : {}),
    ...(value.claudeDefaultView === 'sdk' ? { claudeDefaultView: 'sdk' as const } : {}),
    ...(typeof value.terminalEnabled === 'boolean' ? { terminalEnabled: value.terminalEnabled } : {}),
    ...(terminalKeys.length ? { terminalKeys } : {}),
    ...(globalAccessModes ? { globalAccessModes } : {}),
    ...(hiddenModels ? { hiddenModels } : {}),
    agents,
  }
}

/**
 * 某目标上启用的 Agent。拿不到设置（旧桌面版本）时只给 Codex；
 * 设置里没写过的 Agent 视为启用（与桌面 agentPrefs 默认一致）。
 */
export function enabledAgents(settings: MobileAgentSettings | null, targetId: string): AgentKind[] {
  if (!settings) return [DEFAULT_AGENT]
  const prefs = settings.agents[targetId] ?? {}
  return AGENTS.filter((agent) => prefs[agent]?.enabled !== false)
}

/** 该目标的 Claude 对话模式。默认值以电脑下发的为准，否则旧电脑不会按 SDK 打开会话。 */
export function mobileTerminalView(settings: MobileAgentSettings | null, targetId: string, agent: AgentKind): TerminalView | 'sdk' | undefined {
  return settings?.agents[targetId]?.[agent]?.terminalView ?? (agent === 'claude' ? settings?.claudeDefaultView ?? 'chat' : undefined)
}

/** 只有运行环境和 Claude SDK 选择影响会话查询，普通终端与终端聊天共用列表。 */
export function sessionListConfig(settings: MobileAgentSettings | null, targetId: string, agent: AgentKind): string | undefined {
  if (!enabledAgents(settings, targetId).includes(agent)) return undefined
  const prefs = settings?.agents[targetId]?.[agent]
  return JSON.stringify([prefs?.runtimeId, mobileTerminalView(settings, targetId, agent) === 'sdk'])
}

/** 优先使用该目标的默认 Agent，不可用时退回第一个可用的。 */
export function pickDefaultAgent(
  preferred: AgentKind | null | undefined,
  candidates: readonly AgentKind[],
  unavailable: ReadonlySet<AgentKind> = new Set(),
): AgentKind {
  const usable = candidates.filter((agent) => !unavailable.has(agent))
  if (preferred && usable.includes(preferred)) return preferred
  return usable[0] ?? candidates[0] ?? DEFAULT_AGENT
}

/** 各 Agent 会话按更新时间降序合并（与电脑侧栏一致）；同时间按 Agent 名排序保证稳定。 */
export function mergeThreadSummaries(lists: readonly ThreadSummary[][]): ThreadSummary[] {
  return lists
    .flat()
    .slice()
    .sort((a, b) => byUpdatedAt(a, b) || a.agent.localeCompare(b.agent))
}

/** 服务端列表里有名称或摘要；刚建好、摘要还没写入的会话只有「未命名对话」占位。 */
export function hasListedTitle(thread: Pick<ThreadSummary, 'title' | 'preview'>): boolean {
  return thread.preview.trim() !== '' || thread.title !== t('未命名对话')
}

/** 用本地首条消息补上空白行的标题和摘要，其余字段以服务端为准。 */
export function withLocalTitle<T extends ThreadSummary>(row: T, local: Pick<ThreadSummary, 'title' | 'preview'>): T {
  return { ...row, title: local.title, preview: local.preview }
}

/** 不同 Agent 的会话 id 各自独立，列表 key 必须带 agent。 */
export function threadKey(agent: AgentKind, id: string): string {
  return `${agent}:${id}`
}

export function archivedThreadKey(desktopId: string, targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>): string {
  return JSON.stringify([desktopId, targetId, thread.agent, thread.id])
}

/** 手机只读取已配对电脑为该目标选择的驱动。 */
export function mobileChatEnabled(settings: MobileAgentSettings | null, targetId: string, agent: AgentKind): boolean {
  return agentChatEnabled(agent, { terminalView: mobileTerminalView(settings, targetId, agent) })
}

export function agentConversationMode(settings: MobileAgentSettings | null, targetId: string, agent: AgentKind): 'chat' | 'terminal' {
  if (!settings?.agentTerminals || !AGENT_CAPABILITIES[agent].terminalMode) return 'chat'
  // Claude 旧的「对话」设置没有选择 SDK，保持终端入口。
  if (AGENT_CAPABILITIES[agent].sdkChat) return mobileChatEnabled(settings, targetId, agent) ? 'chat' : 'terminal'
  if (!AGENT_CAPABILITIES[agent].chat) return 'terminal'
  const mode = settings.agents[targetId]?.[agent]?.conversationMode ?? settings.conversationDefaults?.[agent]
  return mode === 'terminal' ? 'terminal' : 'chat'
}

function parseConversationDefaults(value: unknown): MobileAgentSettings['conversationDefaults'] | undefined {
  if (!isRecord(value)) return undefined
  const defaults: NonNullable<MobileAgentSettings['conversationDefaults']> = {}
  for (const agent of AGENTS) {
    const mode = value[agent]
    if (mode === 'chat' || mode === 'terminal') defaults[agent] = mode
  }
  return Object.keys(defaults).length ? defaults : undefined
}
