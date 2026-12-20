import type { TerminalTaskEnd, TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import type { BackgroundTaskView } from './agentControls'

/** startedAt 取自目标机的会话记录，用来排除上一个 CLI 进程留下的任务。command 用来在 CLI 的任务面板里核对是哪一项。 */
export type TerminalBackgroundTask = BackgroundTaskView & { startedAt?: number; command?: string }

/** 合并新收到的结束通知，同一任务以先收到的为准。没有新内容时返回原数组。 */
export function mergeTaskEnds(current: readonly TerminalTaskEnd[], incoming: readonly TerminalTaskEnd[] | undefined): readonly TerminalTaskEnd[] {
  if (!incoming?.length) return current
  const known = new Set(current.map(({ id }) => id))
  const added = incoming.filter(({ id }) => !known.has(id) && known.add(id))
  return added.length ? [...current, ...added] : current
}

/** 已加载记录里转入后台、尚未收到结束通知的命令。 */
export function terminalBackgroundTasks(
  entries: readonly TerminalTranscriptEntry[], ends: readonly TerminalTaskEnd[],
): TerminalBackgroundTask[] | undefined {
  const ended = new Set(ends.map(({ id }) => id))
  const tools = new Map<string, Extract<TerminalTranscriptEntry, { kind: 'tool' }>>()
  const tasks = new Map<string, TerminalBackgroundTask>()
  for (const entry of entries) {
    if (entry.kind === 'tool') tools.set(entry.toolId, entry)
    if (entry.kind !== 'toolResult' || !entry.backgroundTask || ended.has(entry.backgroundTask.id)) continue
    const { id, startedAt } = entry.backgroundTask
    const tool = tools.get(entry.toolId)
    tasks.set(id, {
      id, type: 'local_bash', description: tool?.description || tool?.command || '',
      ...(tool ? { itemId: tool.id } : {}), ...(tool?.command ? { command: tool.command } : {}), ...(startedAt !== undefined ? { startedAt } : {}),
    })
  }
  return tasks.size ? [...tasks.values()] : undefined
}
