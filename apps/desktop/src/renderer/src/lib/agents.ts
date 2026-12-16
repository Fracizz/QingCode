import { agentChatEnabled } from '@qn/protocol'
import { agentLabel, t, translateMessage } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'

export { agentLabel, agentPlaceholder } from '@qn/codex-client'

export const AGENTS: readonly AgentKind[] = ['codex', 'claude', 'pi'] as const
export const DEFAULT_AGENT: AgentKind = 'codex'

export function isAgentKind(value: unknown): value is AgentKind {
  return value === 'codex' || value === 'claude' || value === 'pi'
}

/** 一个目标上的每个 agent 使用独立的 key；目标 id 本身允许包含冒号。 */
export function sessionKey(targetId: string, agent: AgentKind): string {
  return `${agent}:${targetId}`
}

export function parseSessionKey(key: string): { targetId: string; agent: AgentKind } {
  for (const agent of AGENTS) {
    const prefix = `${agent}:`
    if (key.startsWith(prefix)) return { agent, targetId: key.slice(prefix.length) }
  }
  // 兼容 T6 时代按目标存放的会话形状。
  return { agent: DEFAULT_AGENT, targetId: key }
}

export type AgentAvailabilityState = 'unknown' | 'checking' | 'ready' | 'unavailable' | 'error'

export type AgentAvailability = {
  state: AgentAvailabilityState
  detail?: string
  version?: string
}

export function emptyAgentStatus(): Record<AgentKind, AgentAvailability> {
  return {
    codex: { state: 'unknown' },
    claude: { state: 'unknown' },
    pi: { state: 'unknown' },
  }
}

function rawMessage(err: unknown): string {
  return err instanceof Error ? err.message : typeof err === 'string' ? err : ''
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : ''
}

/**
 * 只有"目标机上确实没有这个 agent"才置灰；连接未就绪属于暂时状态，不能把 Agent 永久隐藏。
 */
export function classifyAgentOpenError(agent: AgentKind, err: unknown): AgentAvailability {
  const raw = rawMessage(err)
  const code = errorCode(err)
  if (code === 'not_connected') return { state: 'unknown', detail: t('项目主机未连接') }
  const missing =
    code === 'agent_unavailable' ||
    /未找到|未安装|未登录|not found|ENOENT|spawn|login/i.test(raw)
  if (missing) {
    return {
      state: 'unavailable',
      detail: translateMessage(raw) || t('未找到 {agent}', { agent: agentLabel(agent) }),
    }
  }
  if (/未连接|连接中|deploying|connecting/i.test(raw)) {
    return { state: 'unknown', detail: translateMessage(raw) || t('目标尚未连接') }
  }
  return { state: 'error', detail: translateMessage(raw) || t('打开失败') }
}

/** `chosen` 是用户为该连接指定的默认 Agent：只要没有确认它不可用就用它。 */
export function preferredAgent(
  statuses: Partial<Record<AgentKind, AgentAvailability>> | undefined,
  chosen?: AgentKind,
  enabled: readonly AgentKind[] = AGENTS,
): AgentKind {
  if (chosen && enabled.includes(chosen) && statuses?.[chosen]?.state !== 'unavailable') return chosen
  if (statuses) {
    for (const agent of enabled) if (statuses[agent]?.state === 'ready') return agent
    for (const agent of enabled) if (statuses[agent]?.state !== 'unavailable') return agent
  }
  return enabled[0] ?? DEFAULT_AGENT
}

/** 按当前目标的选择判断草稿与侧聊是否可用。 */
type ChatPreferences = Partial<Record<AgentKind, { terminalView?: string }>>

export function chatAgents(agents: readonly AgentKind[] = AGENTS, preferences?: ChatPreferences): AgentKind[] {
  return agents.filter((agent) => agentChatEnabled(agent, preferences?.[agent]))
}

/** 草稿使用的 Agent：只在可对话的 Agent 中选；目标上没有启用可对话的 Agent 时退回全部可对话 Agent 的首选。 */
export function preferredChatAgent(
  statuses: Partial<Record<AgentKind, AgentAvailability>> | undefined,
  chosen?: AgentKind,
  enabled: readonly AgentKind[] = AGENTS,
  preferences?: ChatPreferences,
): AgentKind {
  const chat = chatAgents(enabled, preferences)
  return preferredAgent(statuses, chosen, chat.length ? chat : chatAgents())
}

export function availabilityReason(agent: AgentKind, status: AgentAvailability | undefined): string {
  const state = status?.state ?? 'unknown'
  if (state === 'ready') return status?.version ? t('已就绪 · {version}', { version: status.version }) : t('已就绪')
  if (state === 'checking') return t('检测中…')
  if (state === 'unavailable') return status?.detail ?? t('未找到 {agent}', { agent: agentLabel(agent) })
  if (state === 'error') return status?.detail ?? t('打开失败')
  return t('等待连接后检测')
}

/**
 * server.evt 里的 agent 退出事件对应哪个 agent；不是退出事件返回 null。
 * 新 server 统一发 codex.exited{agent}；旧 server 发 `<agent>.exited`，codex 的不带 agent 字段。
 */
export function exitedAgentOf(name: string, payload: unknown): AgentKind | null {
  if (!name.endsWith('.exited')) return null
  const prefix = name.slice(0, -'.exited'.length)
  if (!isAgentKind(prefix)) return null
  const inner = typeof payload === 'object' && payload !== null ? (payload as { agent?: unknown }).agent : undefined
  if (prefix === 'codex' && isAgentKind(inner)) return inner
  return prefix
}
