import { t } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import type { TerminalSubagent } from '../../protocol/src/terminalTranscript'
import type { TermAgentStatus } from '../../protocol/src/workspace'
import type { ThreadView } from './conversationState'
import type { SubagentItemView } from './subagents'
import { sessionStatusLabels, threadDisplayStatus, type ThreadActivity } from './threadStatus'
import { terminalStatusLabel } from './terminalThreads'

export function terminalTaskStatus(status: TerminalSubagent['status']): string {
  switch (status) {
    case 'working': return t('运行中')
    case 'completed': return t('已完成')
    case 'failed': return t('失败')
    case 'unknown': return t('状态未知')
  }
}

export type TerminalTaskNode = { task: TerminalSubagent; children: TerminalTaskNode[] }

/** 只展示可以从主会话抵达的行。子会话可能先于父会话出现，不能因此把它挂到根上。 */
export function terminalTaskTree(tasks: readonly TerminalSubagent[]): TerminalTaskNode[] {
  const nodes = new Map<string, TerminalTaskNode | null>()
  for (const task of tasks) {
    if (task.id) nodes.set(task.id, nodes.has(task.id) ? null : { task, children: [] })
  }
  const roots: TerminalTaskNode[] = []
  for (const node of nodes.values()) {
    if (!node) continue
    const parent = node.task.parentId
    if (parent === undefined) roots.push(node)
    else nodes.get(parent)?.children.push(node)
  }
  return roots
}

/** 聊天中的 Agent 卡片仅关联明确且唯一的直属任务，嵌套子任务在任务树中展开。 */
export function terminalTaskCards(tasks: readonly TerminalSubagent[]): Map<string, Omit<SubagentItemView, 'id'>> {
  const cards = new Map<string, Omit<SubagentItemView, 'id'>>()
  const seen = new Set<string>()
  for (const { task } of terminalTaskTree(tasks)) {
    if (!task.toolId) continue
    if (seen.has(task.toolId)) {
      cards.delete(task.toolId)
      continue
    }
    seen.add(task.toolId)
    cards.set(task.toolId, {
      kind: 'subagent', title: t('委派给子代理'), toolCall: true,
      name: task.description, role: task.name, detail: task.description,
      status: terminalTaskStatus(task.status), result: task.result,
      activity: task.activity.map((event) => ({
        id: event.id, title: event.tool, status: terminalTaskStatus(event.status), detail: event.summary,
      })),
    })
  }
  return cards
}

export type RelatedTask = {
  key: string
  title: string
  agent: AgentKind
  host: string
  project: string
  status: string
  updatedAt: number
  result?: string
  durationMs?: number
}

type RelatedThread = { id: string; title: string; agent: AgentKind; updatedAt: number; activity?: ThreadActivity }
type TaskSource = {
  project: { id: string; name: string; targetId: string }
  host: string
  thread: RelatedThread
  threads?: Readonly<Record<string, ThreadView>>
  terminal?: { status?: TermAgentStatus; busy?: boolean }
  connected: boolean
}

/** 只访问当前设备已加载的会话；终端正在接管时，不把之前的 SDK 回复当作本次执行结果。 */
export function relatedTask({ project, host, thread, threads, terminal, connected }: TaskSource): RelatedTask {
  const view = !terminal && threads && Object.hasOwn(threads, thread.id) ? threads[thread.id] : undefined
  const latest = view?.turns?.at(-1)
  const status = !connected ? t('项目主机未连接') : terminal
    ? terminalStatusLabel(terminal.status) ?? (terminal.busy ? t('运行中') : t('空闲'))
    : view || thread.activity ? sessionStatusLabels[threadDisplayStatus(threads, thread.id, thread.activity)] : t('状态未知')
  const reply = view?.items.findLast((item) => item.kind === 'agent' || item.kind === 'user')
  const result = latest?.error || (reply?.kind === 'agent' && !reply.streaming && (!latest || latest.itemIds.includes(reply.id))
    ? reply.text : undefined)
  return {
    key: JSON.stringify([project.targetId, project.id, thread.agent, thread.id]),
    title: thread.title, agent: thread.agent, updatedAt: thread.updatedAt, host, project: project.name, status,
    result, durationMs: latest?.durationMs ?? undefined,
  }
}

/** 只保存 ID，不把会话名称、正文、进度或授权信息复制到浏览器存储。 */
export function taskLinkScope(desktop: string, targetId: string, project: string, sessionId: string): string {
  return 'qn.task-links.' + JSON.stringify([desktop, targetId, project, sessionId])
}

export function readTaskLinks(value: string | null): string[] {
  if (!value) return []
  try {
    const ids: unknown = JSON.parse(value)
    if (Array.isArray(ids)) return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))]
  } catch { /* 损坏的本地关联不阻塞任务列表。 */ }
  return []
}
