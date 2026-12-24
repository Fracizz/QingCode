import type { AgentKind, ThreadAttentionEntry } from '@qn/protocol'
import type { Project, Target } from '../../../../shared/backendApi'
import type { ThreadSummary } from '../../lib/threads'
import type { ChatAddress, CodexState } from '../../store/codexState'
import { projectForPath } from '../resources/resourceModel'

export type AttentionRow = {
  key: string
  target: Target
  agent: AgentKind
  threadId: string
  status: 'pending' | 'input' | 'failed' | 'interrupted'
  at: number
  /** 对话列表还没加载时为空，打开前先补读。 */
  thread?: ThreadSummary
  project?: Project
}

type Sources = {
  snapshot: Readonly<Record<string, readonly ThreadAttentionEntry[]>>
  targets: readonly Target[]
  threadLists: CodexState['threadLists']
  projects: (targetId: string) => readonly Project[]
  /** 子代理的审批显示在主对话里，返回主对话的 ID。 */
  mainThread: (chat: ChatAddress) => string
}

/** 各连接里等用户处理的对话：等待答复的在前，其余按时间从新到旧。同一主对话只列一次。 */
export function attentionRows({ snapshot, targets, threadLists, projects, mainThread }: Sources): AttentionRow[] {
  const rows = new Map<string, AttentionRow>()
  const waiting = ({ status }: AttentionRow) => status === 'pending' || status === 'input'
  for (const target of targets) {
    for (const entry of snapshot[target.id] ?? []) {
      const { agent, at } = entry
      const threadId = mainThread({ targetId: target.id, agent, threadId: entry.threadId })
      const status = entry.approvals ? 'pending' : entry.questions ? 'input' : entry.interrupted ? 'interrupted' : 'failed'
      const key = JSON.stringify([target.id, agent, threadId])
      const row: AttentionRow = { key, target, agent, threadId, status, at, ...findThread(threadLists, projects(target.id), target.id, agent, threadId) }
      const known = rows.get(key)
      if (!known || Number(waiting(row)) - Number(waiting(known)) > 0 || (waiting(row) === waiting(known) && at > known.at)) rows.set(key, row)
    }
  }
  return [...rows.values()].sort((a, b) => Number(waiting(b)) - Number(waiting(a)) || b.at - a.at)
}

function findThread(
  lists: CodexState['threadLists'], projects: readonly Project[], targetId: string, agent: AgentKind, threadId: string,
): Pick<AttentionRow, 'thread' | 'project'> {
  let found: ThreadSummary | undefined
  for (const list of Object.values(lists)) {
    if (list.targetId !== targetId) continue
    const thread = list.threads.find((item) => item.agent === agent && item.id === threadId)
    if (!thread) continue
    // 会话目录可能是子目录或工作树，优先取列出它的项目。
    const project = projects.find((item) => item.path === list.cwd)
    if (project) return { thread, project }
    found ??= thread
  }
  if (!found) return {}
  const project = projectForPath(found.cwd, projects)
  return { thread: found, ...(project ? { project } : {}) }
}
