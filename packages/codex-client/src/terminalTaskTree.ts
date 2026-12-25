import { t } from '../../protocol/src/i18n'
import type { TerminalSubagent } from '../../protocol/src/terminalTranscript'
import type { SubagentEntry, SubagentItemView } from './subagents'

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

const terminalEntryKey = (task: TerminalSubagent) => `terminal:${task.id}`

/** 聊天中的 Agent 卡片仅关联明确且唯一的直属任务，嵌套子任务只在子代理面板中列出。 */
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
      kind: 'subagent', entryKey: terminalEntryKey(task), title: t('委派给子代理'), toolCall: true,
      name: task.description, role: task.name, detail: task.description,
      status: terminalTaskStatus(task.status), result: task.result,
      activity: task.activity.map((event) => ({
        id: event.id, title: event.tool, status: terminalTaskStatus(event.status), detail: event.summary,
      })),
      ...(task.startedAt !== undefined ? { startedAtMs: task.startedAt } : {}),
      ...(task.status !== 'working' && task.updatedAt !== undefined ? { completedAtMs: task.updatedAt } : {}),
    })
  }
  return cards
}

/** 子代理面板与普通聊天共用条目结构。按树的先序展开，嵌套子任务紧跟父任务。 */
export function terminalSubagentEntries(tasks: readonly TerminalSubagent[]): SubagentEntry[] {
  const entries: SubagentEntry[] = []
  const visit = (nodes: TerminalTaskNode[]) => {
    for (const { task, children } of nodes) {
      const name = task.description || task.name
      entries.push({
        key: terminalEntryKey(task), name, role: task.name !== name ? task.name : '', model: '',
        status: terminalTaskStatus(task.status), task: task.description, result: task.result ?? '',
        activity: task.activity.map((event) => ({
          id: event.id, title: event.tool, status: terminalTaskStatus(event.status),
          ...(event.summary ? { detail: event.summary } : {}),
        })),
      })
      visit(children)
    }
  }
  visit(terminalTaskTree(tasks))
  return entries
}
