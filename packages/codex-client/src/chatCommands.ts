import { AGENT_CAPABILITIES } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'

const COMPACT_COMMAND_NAME = 'compact'
export const COMPACT_COMMAND = `/${COMPACT_COMMAND_NAME}`

export const chatCommands = [
  { id: 'help', name: 'help', description: t('查看可用命令') },
  { id: 'new', name: 'new', description: t('开始新对话') },
  { id: 'new', name: 'clear', description: t('开始新对话，保留原对话历史') },
  { id: 'resume', name: 'resume', description: t('切换已有对话') },
  { id: 'stop', name: 'stop', description: t('停止当前运行') },
  { id: 'refresh', name: 'refresh', description: t('刷新对话列表') },
  { id: 'compact', name: COMPACT_COMMAND_NAME, description: t('压缩当前对话的上下文') },
  { id: 'status', name: 'status', description: t('查看账号额度与重置时间') },
  { id: 'status', name: 'usage', description: t('查看账号额度与重置时间') },
  { id: 'status', name: 'quota', description: t('查看账号额度与重置时间') },
  { id: 'context', name: 'context', description: t('查看上下文或最近一轮用量') },
  { id: 'model', name: 'model', description: t('选择模型和推理强度') },
  { id: 'permissions', name: 'permissions', description: t('查看对话访问权限') },
  { id: 'plan', name: 'plan', description: t('进入计划模式') },
  { id: 'goal', name: 'goal', description: t('设置或管理对话目标') },
  { id: 'review', name: 'review', description: t('运行 Codex 代码评审') },
  { id: 'copy', name: 'copy', description: t('复制最近一条回复') },
  { id: 'diff', name: 'diff', description: t('查看项目的 Git 差异') },
  { id: 'rename', name: 'rename', description: t('重命名当前对话') },
  { id: 'fork', name: 'fork', description: t('从当前对话创建分支') },
  { id: 'archive', name: 'archive', description: t('归档当前对话') },
] as const

export type ChatCommand = (typeof chatCommands)[number]
export type ChatCommandId = ChatCommand['id']

export function skillBadgeLabel(scope?: string): string {
  switch (scope) {
    case 'user': return t('用户')
    case 'repo': return t('项目')
    case 'system': return t('Agent内置')
    case 'admin': return t('全局')
    default: return t('技能')
  }
}

export function chatCommandsForAgent(agent: AgentKind): readonly ChatCommand[] {
  const capabilities = AGENT_CAPABILITIES[agent]
  // 有原生命令列表的 Agent 可以自行提供 /plan，例如 pi 的扩展。
  return chatCommands.filter(({ id }) => {
    if (id === 'plan') return capabilities.planMode || !capabilities.commandList
    if (id === 'goal') return capabilities.threadGoals
    if (id === 'review') return capabilities.nativeReview
    return true
  })
}

/** 原生命令名可含 `: . _`（如 `skill:名称`、`插件:命令`）；带第二个 `/` 的路径仍不算。 */
export function chatCommandQuery(text: string): string | undefined {
  return /^\s*\/([\p{L}\p{N}_.:-]*)$/u.exec(text)?.[1]?.toLowerCase()
}

export function planCommandTask(text: string): string | undefined {
  const match = /^\/plan(?:\s+([\s\S]*))?$/i.exec(text.trim())
  return match ? match[1] ?? '' : undefined
}

export function exactChatCommand(text: string, agent: AgentKind): ChatCommand | undefined {
  const name = chatCommandQuery(text.trim())
  return chatCommandsForAgent(agent).find((command) => command.name === (name === '' ? 'help' : name) ||
    (command.id === 'plan' && planCommandTask(text) !== undefined))
}

export function matchingChatCommands(query: string, agent: AgentKind): ChatCommand[] {
  const matches = chatCommandsForAgent(agent).filter(({ name, description }) => name.includes(query) || description.toLowerCase().includes(query))
  return query ? matches.sort((a, b) => Number(b.name.startsWith(query)) - Number(a.name.startsWith(query))) : matches
}

export function chatCommandUnavailable(id: ChatCommandId, state: {
  agent: AgentKind
  thread: boolean
  running: boolean
  busy: boolean
  compactBlocked: string | null
  hasReply: boolean
  planBlocked?: string | null
  threadActionBlocked?: string | null
  reviewBlocked?: string | null
}): string | null {
  if (id === 'stop') {
    return state.running ? null : t('当前没有运行中的轮次')
  }
  if (id === 'status' && state.agent === 'pi') return t('pi 暂无账号额度数据')
  if (id === 'fork' && !AGENT_CAPABILITIES[state.agent].fork) return t('当前对话不支持创建分支')
  if (id === 'compact') return state.compactBlocked
  if (id === 'plan') return AGENT_CAPABILITIES[state.agent].planMode ? state.planBlocked ?? null : t('当前 Agent 不支持计划模式')
  if (id === 'goal' || id === 'review') {
    if (!state.thread) return t('请先打开对话')
    if (state.threadActionBlocked) return state.threadActionBlocked
    if (id === 'review' && state.reviewBlocked) return state.reviewBlocked
    if (id === 'review' && (state.busy || state.running)) return t('请先等待当前操作结束')
  }
  if (id === 'copy' && !state.hasReply) return t('当前没有可复制的回复')
  if (id === 'archive' || id === 'rename' || id === 'fork') {
    if (!state.thread) return t('请先打开对话')
    if (state.busy || state.running) return t('请先等待当前操作结束')
  }
  return null
}
