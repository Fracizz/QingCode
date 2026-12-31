/**
 * Codex app-server v2 形状的构造函数（纯逻辑）。
 * vendor/codex-protocol 是只读生成物，这里按它的字段名构造最小可用对象，
 * 额外的 itemId 等字段是给 @qn/codex-client reducer 定位用的，客户端会忽略未知字段。
 */
import { isTerminalModelId } from '@qn/protocol'

export type Json = Record<string, unknown>
export type V2Item = Json

export interface MapContext {
  threadId: string
  turnId: string
  cwd: string
  now?: number
}

export interface V2Notification {
  method: string
  params: Json
}

export interface SessionMeta {
  id: string
  cwd: string
  forkedFromId?: string
  preview?: string
  name?: string
  createdAt?: number
  updatedAt?: number
  ephemeral?: boolean
}

/** Thread 的 model / reasoningEffort 是「当前配置」，不是逐轮遥测。 */
export interface ThreadConfig {
  model?: string | null
  reasoningEffort?: string | null
}

export function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function asRecord(value: unknown): Json | null {
  return isRecord(value) ? value : null
}

export function scalarText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

export function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

export function notification(method: string, params: Json): V2Notification {
  return { method, params }
}

export function itemStarted(ctx: MapContext, item: V2Item): V2Notification {
  return notification('item/started', {
    threadId: ctx.threadId,
    turnId: ctx.turnId,
    itemId: scalarText(item.id),
    item,
    startedAtMs: ctx.now ?? Date.now(),
  })
}

export function itemCompleted(ctx: MapContext, item: V2Item): V2Notification {
  return notification('item/completed', {
    threadId: ctx.threadId,
    turnId: ctx.turnId,
    itemId: scalarText(item.id),
    item,
    completedAtMs: ctx.now ?? Date.now(),
  })
}

export function deltaNotification(
  method: string,
  ctx: MapContext,
  itemId: string,
  delta: string,
  extra: Json = {},
): V2Notification {
  return notification(method, {
    threadId: ctx.threadId,
    turnId: ctx.turnId,
    itemId,
    delta,
    ...extra,
  })
}

export function userMessageItem(id: string, value: string): V2Item {
  return {
    type: 'userMessage',
    id,
    clientId: null,
    content: [{ type: 'text', text: value, text_elements: [] }],
  }
}

/** 把一次提交的全部输入（含文本与图片）放在同一个条目中。 */
export function userMessageContentItem(id: string, content: Json[], clientId: string | null = null): V2Item {
  return { type: 'userMessage', id, clientId, content }
}

export function agentMessageItem(id: string, value: string, model?: unknown): V2Item {
  return {
    type: 'agentMessage',
    ...(typeof model === 'string' && isTerminalModelId(model) ? { model } : {}),
    id,
    text: value,
    phase: null,
    moderation: null,
    memoryCitation: null,
    delivery: null,
    questions: null,
  }
}

/** Token counts are attached only when the Agent reported both sides of the compaction. */
export function compactionItem(id: string, status: string, before?: unknown, after?: unknown): V2Item {
  const tokensBefore = finite(before)
  const tokensAfter = finite(after)
  return {
    type: 'contextCompaction', id, status,
    ...(tokensBefore !== null && tokensBefore > 0 && tokensAfter !== null && tokensAfter > 0 ? { tokensBefore, tokensAfter } : {}),
  }
}

export function reasoningItem(id: string, value: string): V2Item {
  return {
    type: 'reasoning',
    id,
    summary: value ? [value] : [],
    content: [],
  }
}

export function commandExecutionItem(
  id: string,
  options: { command: string; cwd: string; status?: string; output?: string; exitCode?: number | null },
): V2Item {
  return {
    type: 'commandExecution',
    id,
    pluginId: null,
    scriptPath: null,
    command: options.command,
    cwd: options.cwd,
    processId: null,
    source: 'agent',
    status: options.status ?? 'inProgress',
    commandActions: [],
    aggregatedOutput: options.output ?? '',
    exitCode: options.exitCode ?? null,
    durationMs: null,
  }
}

export function fileChangeItem(id: string, changes: Json[], status = 'inProgress'): V2Item {
  return { type: 'fileChange', id, changes, status }
}

export function dynamicToolCallItem(
  id: string,
  tool: string,
  input: unknown,
  status = 'inProgress',
): V2Item {
  return {
    type: 'dynamicToolCall',
    id,
    namespace: null,
    tool,
    arguments: input ?? {},
    status,
    contentItems: null,
    success: null,
    durationMs: null,
    // reducer 的 other 视图会优先展示 tool / summary 字段。
    summary: `${tool} ${summarizeInput(input)}`,
  }
}

export function mcpToolCallItem(
  id: string,
  tool: string,
  input: unknown,
  status = 'inProgress',
): V2Item {
  const parts = tool.split('__')
  return {
    type: 'mcpToolCall',
    id,
    server: parts[1] ?? 'mcp',
    environmentId: null,
    tool: parts.slice(2).join('__') || tool,
    arguments: input ?? {},
    status,
    appContext: null,
    mcpAppUi: null,
    pluginId: null,
    readOnlyHint: null,
    result: null,
    error: null,
    durationMs: null,
    summary: `${tool} ${summarizeInput(input)}`,
  }
}

/** 参数摘要只用于展示，截断避免审批卡片被大段文件内容撑爆。 */
export function summarizeInput(input: unknown): string {
  let text: string
  try {
    text = JSON.stringify(input ?? {}) ?? '{}'
  } catch {
    text = '{}'
  }
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

export function buildTurn(
  id: string,
  items: V2Item[],
  status: string,
  error?: string | null,
  source: 'live' | 'history' = 'live',
): Json {
  return {
    id,
    rootTurnId: null,
    items,
    itemsView: 'full',
    status,
    error: error
      ? { message: error, codexErrorInfo: null, additionalDetails: null, misalignment: null }
      : null,
    // 历史没有计时时不能用读取时间；实时结束对象也不能把结束时刻填为起点。
    startedAt: source === 'live' && status === 'inProgress' ? nowSeconds() : null,
    completedAt: source === 'live' && status !== 'inProgress' ? nowSeconds() : null,
    durationMs: null,
  }
}

export function buildThread(
  meta: SessionMeta,
  identity: { modelProvider: string; cliVersion: string },
  turns: Json[] = [],
  config: ThreadConfig = {},
): Json {
  // v2 要求数字。历史缺少创建时间时用 0，避免误把读取时间当成创建时间。
  const createdAt = meta.createdAt ?? 0
  const updatedAt = meta.updatedAt ?? createdAt
  return {
    id: meta.id,
    sessionId: meta.id,
    forkedFromId: meta.forkedFromId ?? null,
    parentThreadId: null,
    preview: meta.preview ?? '',
    ephemeral: meta.ephemeral ?? false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: 'legacy',
    modelProvider: identity.modelProvider,
    model: config.model ?? null,
    reasoningEffort: config.reasoningEffort ?? null,
    createdAt,
    updatedAt,
    recencyAt: null,
    status: { type: 'idle' },
    path: null,
    cwd: meta.cwd,
    cliVersion: identity.cliVersion,
    originator: 'qingcode-next',
    source: { custom: identity.cliVersion },
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: meta.name ?? null,
    turns,
  }
}
