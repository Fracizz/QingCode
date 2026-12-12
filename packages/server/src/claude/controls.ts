/** qingcode/* 请求与通知用到的 SDK 数据转换（纯函数）。 */
import type { BackgroundTask } from '@qn/protocol'
import { asRecord, finite, scalarText, type Json } from '../agentV2'

export interface SlashCommandInfo {
  name: string
  description: string
  argumentHint?: string
}

/** Claude 账号和提供方认证由用户在官方程序处理。 */
export function isClaudeAuthCommand(text: string): boolean {
  return /^\s*\/(?:login|logout|setup-token|setup-bedrock|setup-vertex)(?:\s|$)/i.test(text)
}

export interface RewindResponse {
  canRewind: boolean
  filesChanged: string[]
  insertions: number
  deletions: number
  error?: string
}

/** background_tasks_changed 是全量快照（替换语义），不含 ambient 监听任务；其他消息返回 null。 */
export function updateBackgroundTasks(message: Json, current: readonly BackgroundTask[]): BackgroundTask[] | null {
  if (message.type !== 'system') return null
  if (message.subtype === 'background_tasks_changed' && Array.isArray(message.tasks)) {
    const previous = new Map(current.map((task) => [task.id, task]))
    return message.tasks.flatMap((raw) => {
      const task = asRecord(raw)
      const id = scalarText(task?.task_id)
      if (!id || task?.ambient === true) return []
      const runId = scalarText(task?.run_id) || undefined
      const parentTaskId = scalarText(task?.parent_task_id)
      const old = previous.get(id)
      const progress = old?.runId === runId ? old?.progress : undefined
      return [{ id, type: scalarText(task?.task_type), description: scalarText(task?.description),
        ...(runId ? { runId } : {}), ...(parentTaskId ? { parentTaskId } : {}), ...(progress ? { progress } : {}) }]
    })
  }
  if (message.subtype !== 'task_progress') return null
  const id = scalarText(message.task_id)
  const runId = scalarText(message.run_id) || undefined
  const task = current.find((entry) => entry.id === id && entry.runId === runId)
  if (!task) return null
  // 只为当前快照里的同一次运行补充进度，旧运行迟到的通知不会覆盖下一次运行。
  const summary = scalarText(message.summary) || task.progress?.summary
  const lastTool = scalarText(message.last_tool_name) || task.progress?.lastTool
  const toolCalls = finite(asRecord(message.usage)?.tool_uses) ?? task.progress?.toolCalls
  if (summary === task.progress?.summary && lastTool === task.progress?.lastTool && toolCalls === task.progress?.toolCalls) return null
  return current.map((entry) => entry === task ? { ...entry, progress: { summary, lastTool, toolCalls } } : entry)
}

export function slashCommandList(raw: unknown[]): SlashCommandInfo[] {
  return raw.flatMap((entry) => {
    const command = asRecord(entry)
    const name = scalarText(command?.name).replace(/^\//, '')
    if (!name) return []
    const argumentHint = scalarText(command?.argumentHint)
    return [{ name, description: scalarText(command?.description), ...(argumentHint ? { argumentHint } : {}) }]
  })
}

export function rewindResponse(raw: unknown): RewindResponse {
  const result = asRecord(raw)
  const skipped = finite(result?.skippedLinks) ?? 0
  // 链接类文件被跳过时回滚不完整，接口没有单独字段，写进 error 让用户看到。
  const error = scalarText(result?.error) || (skipped > 0 ? `有 ${skipped} 个链接类文件未恢复` : '')
  return {
    canRewind: result?.canRewind === true,
    filesChanged: Array.isArray(result?.filesChanged) ? result.filesChanged.map(scalarText).filter(Boolean) : [],
    insertions: finite(result?.insertions) ?? 0,
    deletions: finite(result?.deletions) ?? 0,
    ...(error ? { error } : {}),
  }
}
