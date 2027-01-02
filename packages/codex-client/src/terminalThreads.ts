// 终端里 Agent 的状态与「对话列表 ↔ Agent 终端」的关联：电脑侧栏与手机对话列表共用的纯逻辑。
// 在终端里运行的会话照常出现在对话列表中，但打开时应转到终端，不在对话里续用同一会话，避免与 CLI 同写。
import { t } from '../../protocol/src/i18n'
import { AGENT_CAPABILITIES, agentSdkSelected } from '../../protocol/src/agents'
import { isAgentSessionId, normalizeTerminalForkName, TERMINAL_FORK_NAME_LIMIT, type TermAgentInfo, type TermAgentLaunch } from '../../protocol/src/agentTerminal'
import type { AgentKind } from '../../protocol/src/messages'
import { isWorkingStatus } from './threadStatus'
import type { TermAgentStatus, TermInfo, TerminalThreadInfo } from '../../protocol/src/workspace'

// 未设置时，支持 SDK 的 Agent 默认使用 SDK 对话。目标是否支持仍由 TermInfo 决定。
export function preferredTerminalView(kind: AgentKind, stored?: string): 'chat' | 'terminal' | 'sdk' {
  if (agentSdkSelected(kind, { terminalView: stored })) return 'sdk'
  return AGENT_CAPABILITIES[kind].terminalChat && stored !== 'terminal' ? 'chat' : 'terminal'
}

/** 只从「新对话」调用。手动启动的终端即使支持聊天，也不提前占用对话行。 */
export function newTerminalConversation(kind: AgentKind, terminalView?: string): Omit<TermAgentLaunch, 'runtime'> {
  return preferredTerminalView(kind, terminalView) === 'chat' ? { kind, newChat: true } : { kind }
}

export function terminalForkTitle(source: string | undefined): string | undefined {
  const title = normalizeTerminalForkName(source)
  if (!title) return undefined
  const suffixLength = t('{title}（分支）', { title: '' }).length
  return t('{title}（分支）', { title: Array.from(title).slice(0, TERMINAL_FORK_NAME_LIMIT - suffixLength).join('').trimEnd() })
}

/** 本轮已停下，但仍在等后台任务。此时仍可发送消息，出错和等待用户的状态优先显示。只剩后台命令时不算。 */
function awaitsBackgroundWork(status: TermAgentStatus | undefined): boolean {
  return (status?.backgroundTasks ?? 0) > (status?.backgroundCommands ?? 0) && (status?.state === 'done' || status?.state === 'idle')
}

/** 状态的说明文字；CLI 自报的一行说明放在后面。 */
export function terminalStatusLabel(status: TermAgentStatus | undefined): string | null {
  if (!status) return null
  if (awaitsBackgroundWork(status)) return t('后台任务仍在运行…')
  const base = status.state === 'working' ? t('运行中')
    : status.state === 'blocked'
      ? status.kind === 'permission' ? t('等待审批') : status.kind === 'auth' ? t('需要登录') : t('等待回答')
      : status.state === 'done' ? t('已完成')
        : status.state === 'error' ? t('出错')
          : null
  if (!base) return null
  const msg = status.msg?.trim()
  return msg ? t('{label}：{message}', { label: base, message: msg }) : base
}

/**
 * 对话行首状态：审批与提问沿用对话里的待处理图标，登录提示按需要回答处理；
 * 一轮完成后、终端被看到之前与对话一样显示「有新结果」。仍在等后台任务时与普通对话一样显示「等待中」，只剩后台命令时照常提示结果。
 */
export function terminalThreadStatus(status: TermAgentStatus | undefined, seen = false): 'running' | 'waiting' | 'pending' | 'input' | 'failed' | 'unread' | null {
  if (awaitsBackgroundWork(status)) return 'waiting'
  switch (status?.state) {
    case 'working': return 'running'
    case 'blocked': return status.kind === 'permission' ? 'pending' : 'input'
    case 'done': return seen ? null : 'unread'
    case 'error': return 'failed'
    default: return null
  }
}

/**
 * 终端里的 Agent 是否在运行，等待后台任务也算：没有待处理或未读结果时，按输出节奏的忙闲兜底。
 */
export function isTerminalRunning(status: TermAgentStatus | undefined, busy: boolean | undefined): boolean {
  const mark = terminalThreadStatus(status, true)
  return isWorkingStatus(mark) || (mark === null && busy === true)
}

/** 关闭终端前是否要确认：Agent 在工作或等用户回应，或仍有会随终端结束的后台任务（含后台命令）。 */
export function isTerminalEngaged(status: TermAgentStatus | undefined, busy: boolean | undefined): boolean {
  return isTerminalRunning(status, busy) || status?.state === 'blocked' || !!status?.backgroundTasks
}

/** 对话列表里会话的键，与终端关联共用。 */
export const terminalThreadKey = (agent: AgentKind, threadId: string) => `${agent}:${threadId}`

/** 会话所在的 Agent 终端。 */
export type TerminalThreadLink = { termId: string; busy: boolean; status?: TermAgentStatus }

/**
 * 终端里会话的 id：Claude、pi 启动时已指定；直接续接时就是 from；
 * Codex 新建或分支时官方 CLI 不能预先指定，这里无法得知（电脑侧另按创建时间认领）。
 */
export function terminalSessionId(info: Pick<TermInfo, 'agent'>): string | undefined {
  const agent = info.agent
  if (!agent) return undefined
  return agent.sessionId ?? (agent.from && !agent.fork ? agent.from : undefined)
}

/** 只从当前会话分支。新分支尚未上报自己的 ID 时，不能再次分支它的父会话。 */
export function terminalForkRequest(
  agent: TermAgentInfo | undefined, launchable: readonly AgentKind[], title?: string,
): Omit<TermAgentLaunch, 'runtime'> | undefined {
  if (!agent || !launchable.includes(agent.kind)) return undefined
  const { kind } = agent
  const capabilities = AGENT_CAPABILITIES[kind]
  const from = terminalSessionId({ agent })
  if (!capabilities.terminalMode || !capabilities.fork || !isAgentSessionId(from)) return undefined
  const forkName = capabilities.terminalForkNameSince && terminalForkTitle(title)
  return { kind, from, fork: true, ...(forkName ? { forkName } : {}) }
}

/**
 * 按终端列表算出哪些会话正在终端里运行、哪些因空闲休眠结束。
 * 同一会话若有多个终端，取最近启动的那个。
 */
export function terminalThreadLinks(terminals: readonly TerminalThreadInfo[]): {
  running: Record<string, TerminalThreadLink>
  hibernated: Record<string, true>
} {
  const running: Record<string, TerminalThreadLink & { startedAt: number }> = {}
  const hibernated: Record<string, true> = {}
  for (const info of terminals) {
    const id = terminalSessionId(info)
    if (!info.agent || !id) continue
    const key = terminalThreadKey(info.agent.kind, id)
    if (info.alive) {
      if ((running[key]?.startedAt ?? -Infinity) > info.startedAt) continue
      running[key] = { termId: info.termId, busy: info.busy === true, startedAt: info.startedAt, ...(info.status ? { status: info.status } : {}) }
    } else if (info.exit?.reason === 'hibernated') hibernated[key] = true
  }
  // 仍在运行的会话不算休眠（休眠后又在终端里续接）。
  for (const key of Object.keys(running)) delete hibernated[key]
  return {
    running: Object.fromEntries(Object.entries(running).map(([key, { startedAt: _startedAt, ...link }]) => [key, link])),
    hibernated,
  }
}
