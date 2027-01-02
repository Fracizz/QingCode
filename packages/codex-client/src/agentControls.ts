// qingcode/* 扩展请求：后台任务、原生斜杠命令与文件回滚。入口按 AGENT_CAPABILITIES 决定是否提供。

import { getLocale, t } from '../../protocol/src/i18n'
import type { AgentKind, BackgroundTask, McpControlAction } from '../../protocol/src/messages'
import type { CodexRpcLike } from './api'
import { chatCommandsForAgent } from './chatCommands'
import type { ListMcpServerStatusResponse } from './codex-types'
import type { ItemView } from './conversationState'
import { CodexRpcError } from './rpc'

export type BackgroundTaskView = BackgroundTask

export type SlashCommandView = { name: string; description: string; argumentHint?: string }

export type FileRewindResult = {
  canRewind: boolean
  filesChanged: string[]
  insertions: number
  deletions: number
  /** canRewind 为 true 时也可能带有（部分文件被跳过）。 */
  error?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown): string => typeof value === 'string' ? value : ''

const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

export type McpServerView = {
  name: string
  status: string
  toolCount?: number
  toolNames?: string[]
  toolsUnavailable?: boolean
  environmentId?: string
  pluginId?: string
  source?: string
  canReconnect?: boolean
  canToggle?: boolean
}

function mcpToolNames(names: readonly unknown[]): string[] {
  return [...new Set(names.filter((name): name is string => typeof name === 'string' && !!name))].sort()
}

export function supportsMcpStatus(openResult: unknown): boolean {
  return isRecord(openResult) && isRecord(openResult.capabilities) && openResult.capabilities.mcpStatus === true
}

/** null 表示没有可查询的会话进程，空列表表示已查到当前会话没有 MCP 服务。 */
export async function listMcpStatus(rpc: CodexRpcLike, agent: AgentKind, threadId: string): Promise<McpServerView[] | null> {
  if (agent === 'claude') {
    const result = await rpc.request('qingcode/mcp/status', { threadId })
    if (!result?.available) return null
    return Array.isArray(result.servers) ? result.servers.flatMap((value): McpServerView[] => {
      if (!isRecord(value) || !text(value.name)) return []
      const toolNames = Array.isArray(value.toolNames) ? mcpToolNames(value.toolNames) : undefined
      return [{ name: text(value.name), status: text(value.status),
        ...(text(value.source) ? { source: text(value.source) } : {}),
        ...(value.canReconnect === true ? { canReconnect: true } : {}),
        ...(value.canToggle === true ? { canToggle: true } : {}),
        ...(toolNames ? { toolNames, toolCount: toolNames.length }
          : typeof value.toolCount === 'number' ? { toolCount: count(value.toolCount) } : {}) }]
    }) : []
  }
  if (agent !== 'codex') return null
  const servers: McpServerView[] = []
  const cursors = new Set<string>()
  let cursor: string | null = null
  do {
    const result: ListMcpServerStatusResponse = await rpc.request('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly', cursor })
    for (const server of result?.data ?? []) {
      if (!server?.name) continue
      const toolNames = server.tools && !server.toolsError
        ? mcpToolNames(Object.entries(server.tools).map(([key, tool]) => tool?.name ?? key))
        : undefined
      servers.push({
        name: server.name,
        status: server.runtimeStatus ?? (server.authStatus === 'notLoggedIn' ? 'authenticationRequired' : ''),
        ...(toolNames ? { toolNames, toolCount: toolNames.length } : {}),
        // 上游错误可能含 URL 或凭据，仅保留失败状态供界面展示。
        ...(server.toolsError ? { toolsUnavailable: true } : {}),
        ...(server.environmentId ? { environmentId: server.environmentId } : {}),
        ...(server.pluginId ? { pluginId: server.pluginId } : {}),
      })
    }
    cursor = result?.nextCursor ?? null
    if (cursor && cursors.has(cursor)) throw new Error(t('无法读取 MCP 服务状态'))
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return servers
}

export async function controlMcpServer(rpc: CodexRpcLike, threadId: string, name: string, action: McpControlAction): Promise<void> {
  await rpc.request('qingcode/mcp/control', { threadId, name, action })
}

export function mcpStatusLabel(status: string): string {
  switch (status) {
    case 'connected': return t('已连接')
    case 'failed': return t('连接失败')
    case 'needs-auth':
    case 'authenticationRequired': return t('需要认证')
    case 'pending':
    case 'starting': return t('连接中')
    case 'notStarted': return t('未启动')
    case 'disconnected': return t('未连接')
    case 'disabled': return t('已禁用')
    case 'cancelled': return t('已取消')
    default: return t('状态未知')
  }
}

export function mcpStatusTone(status: string): 'ok' | 'warn' | 'danger' | 'muted' {
  switch (status) {
    case 'connected': return 'ok'
    case 'needs-auth':
    case 'authenticationRequired': return 'warn'
    case 'failed': return 'danger'
    default: return 'muted'
  }
}

export function mcpStatusError(error: unknown): string {
  return error instanceof CodexRpcError && error.code === -32601
    ? t('当前目标不支持读取 MCP 服务状态') : t('无法读取 MCP 服务状态')
}

export function mcpCliHint(agent: AgentKind, status: string): string | undefined {
  const tone = mcpStatusTone(status)
  if (agent === 'claude') {
    if (tone === 'warn') return t('在目标机的 Claude 终端中输入 /mcp 完成认证。')
    if (tone === 'danger') return t('在目标机的项目目录运行 claude mcp list 检查配置。')
  }
  if (agent === 'codex' && tone === 'warn') return t('在目标机上用 Codex CLI 完成此服务的认证。')
  return undefined
}

export function mcpSetupHint(agent: AgentKind): string | undefined {
  if (agent === 'claude') return t('在目标机的项目目录通过 claude mcp add 添加服务。')
  if (agent === 'codex') return t('在目标机上通过 codex mcp add 添加服务。')
  return undefined
}

export function parseBackgroundTasks(value: unknown, wakeup?: unknown): BackgroundTaskView[] {
  if (!Array.isArray(value)) return []
  const tasks: BackgroundTaskView[] = value.flatMap((entry) => {
    if (!isRecord(entry) || !text(entry.id)) return []
    const itemId = text(entry.itemId)
    const runId = text(entry.runId)
    const parentTaskId = text(entry.parentTaskId)
    const raw = isRecord(entry.progress) ? entry.progress : undefined
    const summary = text(raw?.summary)
    const lastTool = text(raw?.lastTool)
    const reported = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
    const toolCalls = reported(raw?.toolCalls)
    const tokens = reported(raw?.tokens)
    const durationMs = reported(raw?.durationMs)
    const startedAt = reported(entry.startedAt)
    return [{ id: text(entry.id), type: text(entry.type), description: text(entry.description),
      ...(itemId ? { itemId } : {}), ...(runId ? { runId } : {}), ...(parentTaskId ? { parentTaskId } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(summary || lastTool || toolCalls !== undefined ? { progress: { summary, lastTool, toolCalls,
        ...(tokens !== undefined ? { tokens } : {}), ...(durationMs !== undefined ? { durationMs } : {}) } } : {}) }]
  })
  if (isRecord(wakeup) && typeof wakeup.id === 'string' && wakeup.id.startsWith('wake-') &&
    typeof wakeup.nextAt === 'number' && wakeup.nextAt > 0 && wakeup.nextAt <= 8.64e15 &&
    typeof wakeup.count === 'number' && Number.isSafeInteger(wakeup.count) && wakeup.count > 0) {
    const time = new Date(wakeup.nextAt).toLocaleString(getLocale() === 'en' ? 'en-US' : 'zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
    })
    tasks.push({ id: wakeup.id, type: 'claude_wakeup', description: t('等待下次唤醒 · 预计 {time}', { time }),
      progress: { summary: t('此对话有 {count} 项唤醒计划', { count: wakeup.count }) } })
  }
  return tasks
}

export function backgroundTaskRows(tasks: readonly BackgroundTaskView[]) {
  const ids = new Set(tasks.map((task) => task.id))
  const children = new Map<string, BackgroundTaskView[]>()
  const rows: { task: BackgroundTaskView; depth: number }[] = []
  const visited = new Set<string>()
  for (const task of tasks) {
    if (!task.parentTaskId || !ids.has(task.parentTaskId)) continue
    const group = children.get(task.parentTaskId) ?? []
    group.push(task)
    children.set(task.parentTaskId, group)
  }
  function append(task: BackgroundTaskView, depth: number) {
    if (visited.has(task.id)) return
    visited.add(task.id)
    rows.push({ task, depth })
    for (const child of children.get(task.id) ?? []) append(child, depth + 1)
  }
  for (const task of tasks) if (!task.parentTaskId || !ids.has(task.parentTaskId)) append(task, 0)
  // 自指或成环的旧数据也要保留停止入口。
  for (const task of tasks) append(task, 0)
  return rows
}

export function backgroundTaskProgressLabel({ progress }: BackgroundTaskView): string | undefined {
  if (!progress) return undefined
  return progress.summary || [progress.lastTool, progress.toolCalls !== undefined
    ? t('{count} 次工具调用', { count: progress.toolCalls }) : undefined].filter(Boolean).join(' · ') || undefined
}

export const backgroundTaskKey = (task: BackgroundTaskView): string => JSON.stringify([task.id, task.runId ?? task.itemId])

/** waiting 表示本轮已结束、任务仍在运行，后台命令也算。侧栏的「等待中」另按 isBackgroundCommand 排除命令。 */
type BackgroundTaskActivity = { active: boolean; connected: boolean; stopping: boolean; waiting?: boolean }

export function backgroundTaskStatus({ active, connected, stopping, waiting }: BackgroundTaskActivity): string {
  if (!connected) return t('连接已断开')
  if (!active) return t('已结束')
  return stopping ? t('正在停止…') : waiting ? t('等待中') : t('运行中')
}

export function backgroundTaskDetails(task: BackgroundTaskView, items: readonly ItemView[] | undefined, agent: AgentKind, activity: BackgroundTaskActivity) {
  // 只按 Agent 给出的会话条目或任务运行标识查找输出，避免把同名命令或旧运行串进来。
  const command = agent === 'codex' && task.itemId ? items?.find((item): item is Extract<ItemView, { kind: 'command' }> =>
    item.kind === 'command' && item.id === task.itemId) : undefined
  const record = agent === 'claude' && task.runId ? items?.findLast((item): item is Extract<ItemView, { kind: 'backgroundTask' }> =>
    item.kind === 'backgroundTask' && item.taskId === task.id && item.runId === task.runId) : undefined
  if (record?.status === 'completed' || record?.status === 'failed' || record?.status === 'stopped') {
    const tone = record.status === 'completed' ? 'ok' : record.status === 'failed' ? 'danger' : 'muted'
    const label = record.status === 'completed' ? t('已完成') : record.status === 'failed' ? t('失败') : t('已停止')
    return { label, tone, progress: record.summary || backgroundTaskProgressLabel(task), output: record.result, finished: true } as const
  }
  const { active, connected } = activity
  return {
    label: backgroundTaskStatus(activity), tone: connected && active ? 'accent' : 'muted',
    progress: record?.summary || backgroundTaskProgressLabel(task), output: command?.output || record?.result, finished: connected && !active,
  } as const
}

export function backgroundTaskOutputPreview(output: string): string {
  const limit = 40_000
  return output.length > limit ? `${t('…（输出已截断）')}\n${output.slice(-limit)}` : output
}

/** type 取自 Agent 的任务类型，未收录的原样显示。 */
export function backgroundTaskTypeLabel(type: string): string {
  if (type === 'claude_wakeup') return t('定时唤醒')
  if (type === 'local_bash') return t('命令')
  if (type === 'local_agent' || type === 'remote_agent') return t('子代理')
  if (type === 'local_workflow') return t('工作流')
  return type || t('任务')
}

/** 只读目标服务记录的任务，不会启动 Agent。 */
export async function listBackgroundTasks(rpc: CodexRpcLike, threadId: string): Promise<BackgroundTaskView[]> {
  const result = await rpc.request('qingcode/backgroundTasks/list', { threadId })
  return parseBackgroundTasks(result?.tasks, result?.wakeup)
}

export async function stopBackgroundTask(rpc: CodexRpcLike, threadId: string, taskId: string): Promise<void> {
  await rpc.request('qingcode/backgroundTasks/stop', { threadId, taskId })
}

/** 会话进程未运行时服务端返回空列表。 */
export async function listSlashCommands(rpc: CodexRpcLike, threadId: string): Promise<SlashCommandView[]> {
  const result = await rpc.request('qingcode/commands/list', { threadId })
  const commands: unknown = result?.commands
  if (!Array.isArray(commands)) return []
  return commands.flatMap((entry): SlashCommandView[] => {
    if (!isRecord(entry)) return []
    const name = text(entry.name).replace(/^\//, '')
    if (!name) return []
    const argumentHint = text(entry.argumentHint)
    return [{ name, description: text(entry.description), ...(argumentHint ? { argumentHint } : {}) }]
  })
}

/**
 * 原生命令并入命令菜单：与内置命令重名时内置优先；技能已由 skills/list 列出的不再重复
 * （pi 的技能命令带 `skill:` 前缀）。
 */
export function mergeSlashCommands(
  agent: AgentKind,
  commands: readonly SlashCommandView[],
  skillNames: Iterable<string> = [],
): SlashCommandView[] {
  const taken = new Set<string>(chatCommandsForAgent(agent).map((command) => command.name))
  const skills = new Set(skillNames)
  return commands.filter(({ name }) => {
    if (taken.has(name) || skills.has(name) || skills.has(name.replace(/^skill:/, ''))) return false
    taken.add(name)
    return true
  })
}

/** dryRun 为 false 会改写目标机上的文件，只能在用户确认后调用。 */
export async function rewindFiles(
  rpc: CodexRpcLike,
  threadId: string,
  turnId: string,
  dryRun: boolean,
): Promise<FileRewindResult> {
  const result: unknown = await rpc.request('qingcode/files/rewind', { threadId, turnId, dryRun })
  const record = isRecord(result) ? result : {}
  const error = text(record.error)
  return {
    canRewind: record.canRewind === true,
    filesChanged: Array.isArray(record.filesChanged) ? record.filesChanged.map(text).filter(Boolean) : [],
    insertions: count(record.insertions),
    deletions: count(record.deletions),
    ...(error ? { error } : {}),
  }
}
