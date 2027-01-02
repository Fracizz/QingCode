/** qingcode/* 请求与通知用到的 SDK 数据转换（纯函数）。 */
import type { BackgroundTask } from '@qn/protocol'
import { asRecord, finite, scalarText, type Json } from '../agentV2'
import { redact } from '../log'

export interface SlashCommandInfo {
  name: string
  description: string
  argumentHint?: string
}

/** Claude 账号和提供方认证由用户在官方程序处理。 */
export function isClaudeAuthCommand(text: string): boolean {
  return /^\s*\/(?:login|logout|setup-token|setup-bedrock|setup-vertex)(?:\s|$)/i.test(text)
}

/** 这些命令会让 CLI 换用新的会话 ID，QingCode 的对话仍指向原会话，之后的消息会丢失。 */
export function isClaudeResetCommand(text: string): boolean {
  return /^\s*\/(?:clear|reset|new)(?:\s|$)/i.test(text)
}

/** SDK 只以系统消息说明、不会出现在回复里的情况，与 pi 的会话提示同样展示。 */
export function sessionNotice(message: Json): { itemId: string; text: string; tone: 'info' | 'warning' } | null {
  if (message.type !== 'system') return null
  const refusal = message.subtype === 'model_refusal_fallback' || message.subtype === 'model_refusal_no_fallback'
  // info 级只在 CLI 的完整记录模式里显示，不打扰用户。
  if (!refusal && (message.subtype !== 'informational' || message.level === 'info')) return null
  const text = redact(scalarText(message.content).trim())
  const id = scalarText(message.tool_use_id) || scalarText(message.uuid)
  if (!text || !id) return null
  return { itemId: `claude-notice-${id}`, text, tone: refusal || message.level === 'warning' ? 'warning' : 'info' }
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
      const last = previous.get(id)
      const old = last?.runId === runId ? last : undefined
      const progress = old?.progress
      return [{ id, type: scalarText(task?.task_type), description: scalarText(task?.description), startedAt: old?.startedAt ?? Date.now(),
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
  const usage = agentRunUsage(message.usage)
  const toolCalls = usage?.toolCalls ?? task.progress?.toolCalls
  const tokens = usage?.tokens ?? task.progress?.tokens
  // 用时每次都会变，只随其他进展一起更新。
  if (summary === task.progress?.summary && lastTool === task.progress?.lastTool && toolCalls === task.progress?.toolCalls &&
    tokens === task.progress?.tokens) return null
  const durationMs = usage?.durationMs ?? task.progress?.durationMs
  return current.map((entry) => entry === task ? { ...entry, progress: { summary, lastTool, toolCalls,
    ...(tokens !== undefined ? { tokens } : {}), ...(durationMs !== undefined ? { durationMs } : {}) } } : entry)
}

const MAX_CONTEXT_DETAILS = 5

/** 同名的合计后取占用最多的几项。 */
function largestParts(entries: { name: string; tokens: number }[]): { name: string; tokens: number }[] {
  const totals = new Map<string, number>()
  for (const { name, tokens } of entries) if (name && tokens > 0) totals.set(name, (totals.get(name) ?? 0) + tokens)
  return [...totals].map(([name, tokens]) => ({ name, tokens })).sort((a, b) => b.tokens - a.tokens).slice(0, MAX_CONTEXT_DETAILS)
}

/** SDK getContextUsage 的分类占用。只保留名称和数量，不转发各项的内容。 */
export function contextBreakdown(raw: unknown): Json | null {
  const usage = asRecord(raw)
  if (!usage) return null
  const window = finite(usage.rawMaxTokens) ?? finite(usage.maxTokens)
  const threshold = usage.isAutoCompactEnabled === true ? finite(usage.autoCompactThreshold) : null
  // 手动压缩也有预留空间，不能据此推断自动压缩已启用或反算阈值。
  const autoCompactThreshold = window && threshold && Number.isSafeInteger(threshold) && threshold > 0 && threshold < window
    ? threshold : undefined
  const list = (value: unknown, name: string) => (Array.isArray(value) ? value : []).flatMap((entry) => {
    const part = asRecord(entry)
    // 按需加载、还没有载入的工具不占窗口。
    return part && part.isLoaded !== false ? [{ name: scalarText(part[name]).slice(0, 300), tokens: finite(part.tokens) ?? 0 }] : []
  })
  const details: Record<string, { name: string; tokens: number }[]> = {
    mcp_tools: largestParts(list(usage.mcpTools, 'serverName')),
    mcp_instructions: largestParts(list(usage.mcpInstructions, 'serverName')),
    memory_files: largestParts(list(usage.memoryFiles, 'path')),
    custom_agents: largestParts(list(usage.agents, 'agentType')),
  }
  const categories = (Array.isArray(usage.categories) ? usage.categories : []).flatMap((value) => {
    const entry = asRecord(value)
    const tokens = finite(entry?.tokens)
    if (!entry || tokens === null || tokens <= 0) return []
    const id = scalarText(entry.id)
    const parts = Object.hasOwn(details, id) ? details[id]! : []
    return [{ id, name: scalarText(entry.name), kind: scalarText(entry.kind), tokens, ...(parts.length ? { details: parts } : {}) }]
  })
  if (!categories.length && !autoCompactThreshold) return null
  return { window, categories, ...(autoCompactThreshold ? { autoCompactThreshold } : {}) }
}

/** 子代理一次运行的消耗。工具结果和任务通知的字段名不同。 */
export function agentRunUsage(raw: unknown): { tokens?: number; toolCalls?: number; durationMs?: number } | undefined {
  const usage = asRecord(raw)
  if (!usage) return undefined
  const read = (...keys: string[]) => keys.map((key) => finite(usage[key])).find((value) => value !== null && value >= 0) ?? undefined
  const tokens = read('totalTokens', 'total_tokens')
  const toolCalls = read('totalToolUseCount', 'tool_uses')
  const durationMs = read('totalDurationMs', 'duration_ms')
  if (tokens === undefined && toolCalls === undefined && durationMs === undefined) return undefined
  return { ...(tokens !== undefined ? { tokens } : {}), ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}) }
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
