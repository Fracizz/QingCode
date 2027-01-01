/**
 * pi RPC 会话事件 → codex app-server v2 通知的纯函数映射。
 * 不修改传入的 state；bridge 每轮持有一份 state。
 */
import { createHash } from 'node:crypto'
import {
  agentMessageItem,
  asRecord,
  buildTurn,
  commandExecutionItem,
  compactionItem,
  deltaNotification,
  dynamicToolCallItem,
  fileChangeItem,
  finite,
  isRecord,
  itemCompleted,
  itemStarted,
  notification,
  reasoningItem,
  scalarText,
  summarizeInput,
  userMessageContentItem,
  type Json,
  type MapContext,
  type V2Item,
  type V2Notification,
} from '../agentV2'
import { unifiedDiff } from '../agentToolDiff'
import { toolContentItems, withoutResultImages } from '../toolImages'
import { piErrorText, piNoticeText } from './extensionUi'

export type JsonRecord = Json

export interface PiUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost: number
  reasoning: number
}

interface BlockState {
  itemId: string
  kind: 'text' | 'thinking'
  text: string
  started: boolean
  done: boolean
}

export interface MapState {
  nextItem: number
  messageIndex: number
  blocks: Record<string, BlockState>
  toolItems: Record<string, V2Item>
  items: Record<string, V2Item>
  order: string[]
  error: string | null
  assistantError: string | null
  assistantAborted: boolean
  totalUsage: PiUsage | null
}

export interface MapResult {
  notifications: V2Notification[]
  state: MapState
  /** agent_settled 到达时给出本轮结果，bridge 据此清空 turnId。 */
  turnEnd?: { status: string; error: string | null }
}

const BASH_TOOLS = new Set(['bash', 'powershell'])
const FILE_EDIT_TOOLS = new Set(['edit', 'write'])

export function emptyMapState(): MapState {
  return {
    nextItem: 0,
    messageIndex: 0,
    blocks: {},
    toolItems: {},
    items: {},
    order: [],
    error: null,
    assistantError: null,
    assistantAborted: false,
    totalUsage: null,
  }
}

function cloneState(state: MapState): MapState {
  const blocks: Record<string, BlockState> = {}
  for (const [key, block] of Object.entries(state.blocks)) blocks[key] = { ...block }
  return {
    nextItem: state.nextItem,
    messageIndex: state.messageIndex,
    blocks,
    toolItems: { ...state.toolItems },
    items: { ...state.items },
    order: [...state.order],
    error: state.error,
    assistantError: state.assistantError,
    assistantAborted: state.assistantAborted,
    totalUsage: state.totalUsage ? { ...state.totalUsage } : null,
  }
}

export function recordItem(state: MapState, item: V2Item): void {
  const id = scalarText(item.id)
  if (!id) return
  if (!Object.hasOwn(state.items, id)) state.order.push(id)
  state.items[id] = item
}

function blockKey(state: MapState, contentIndex: number): string {
  return `${state.messageIndex}:${contentIndex}`
}

function ensureBlock(
  ctx: MapContext,
  state: MapState,
  key: string,
  kind: 'text' | 'thinking',
): string {
  const existing = state.blocks[key]
  if (existing) return existing.itemId
  const id = `${ctx.turnId || 'turn'}-item-${++state.nextItem}`
  state.blocks[key] = { itemId: id, kind, text: '', started: false, done: false }
  state.items[id] = kind === 'thinking' ? reasoningItem(id, '') : agentMessageItem(id, '')
  state.order.push(id)
  return id
}

function startBlock(
  ctx: MapContext,
  state: MapState,
  key: string,
  kind: 'text' | 'thinking',
  out: V2Notification[],
): string {
  const id = ensureBlock(ctx, state, key, kind)
  const block = state.blocks[key]
  if (block && !block.started) {
    block.started = true
    const item = state.items[id]
    if (item) out.push(itemStarted(ctx, item))
  }
  return id
}

function completeBlock(
  ctx: MapContext,
  state: MapState,
  key: string,
  kind: 'text' | 'thinking',
  text: string,
  out: V2Notification[],
  model?: unknown,
): void {
  const id = startBlock(ctx, state, key, kind, out)
  const block = state.blocks[key]
  if (!block) return
  const item: V2Item = kind === 'thinking' ? reasoningItem(id, text) : agentMessageItem(id, text, model)
  if (block.done && block.text === text && (!item.model || item.model === state.items[id]?.model)) return
  block.text = text
  block.done = true
  recordItem(state, item)
  out.push(itemCompleted(ctx, item))
}

/** pi 的编辑工具参数形状与 Claude SDK 不同，这里按官方文档的字段名生成统一 diff。 */
export function piFileChanges(tool: string, input: unknown): Json[] {
  const args = asRecord(input) ?? {}
  const filePath = scalarText(args.path) || scalarText(args.file_path) || '(unknown)'
  const content = scalarText(args.content)
  const edits = Array.isArray(args.edits) ? args.edits : []
  const one = (before: string, after: string, kind: string): Json => ({
    path: filePath,
    kind: { type: kind, move_path: null },
    diff: unifiedDiff(filePath, before, after),
  })
  if (tool === 'write') return [one('', content, 'add')]
  if (edits.length > 0) {
    return [
      {
        path: filePath,
        kind: { type: 'update', move_path: null },
        diff: edits
          .map((entry) => {
            const edit = asRecord(entry) ?? {}
            return unifiedDiff(
              filePath,
              scalarText(edit.oldText) || scalarText(edit.old_string),
              scalarText(edit.newText) || scalarText(edit.new_string),
            )
          })
          .join('\n'),
      },
    ]
  }
  return [
    one(
      scalarText(args.oldText) || scalarText(args.old_string),
      scalarText(args.newText) || scalarText(args.new_string) || content,
      'update',
    ),
  ]
}

export function piToolItem(id: string, tool: string, input: unknown, cwd: string): V2Item {
  const args = asRecord(input) ?? {}
  if (BASH_TOOLS.has(tool)) {
    return commandExecutionItem(id, {
      command: scalarText(args.command) || `${tool} ${summarizeInput(input)}`,
      cwd: cwd,
    })
  }
  if (FILE_EDIT_TOOLS.has(tool)) return fileChangeItem(id, piFileChanges(tool, input))
  return dynamicToolCallItem(id, tool, input)
}

function ensureToolItem(
  ctx: MapContext,
  state: MapState,
  toolCallId: string,
  tool: string,
  input: unknown,
  out: V2Notification[],
): void {
  if (state.toolItems[toolCallId]) return
  const id = `${ctx.turnId || 'turn'}-tool-${++state.nextItem}`
  const item = piToolItem(id, tool, input, ctx.cwd)
  state.toolItems[toolCallId] = item
  recordItem(state, item)
  out.push(itemStarted(ctx, item))
}

function completeToolItem(
  ctx: MapContext,
  state: MapState,
  toolCallId: string,
  result: unknown,
  isError: boolean,
  durationMs: unknown,
  out: V2Notification[],
): void {
  const existing = state.toolItems[toolCallId]
  if (!existing) return
  if (existing.status === 'completed' || existing.status === 'failed') return
  const item = piToolResult(existing, result, isError, durationMs)
  state.toolItems[toolCallId] = item
  recordItem(state, item)
  out.push(itemCompleted(ctx, item))
}

/** 实时和历史共用工具结果，旧版缺字段时保留已知内容。 */
export function piToolResult(existing: V2Item, result: unknown, isError: boolean, durationMs?: unknown): V2Item {
  const data = asRecord(result)
  const output = contentText(data?.content)
  const duration = finite(durationMs ?? data?.durationMs)
  const item: V2Item = { ...existing, status: isError ? 'failed' : 'completed' }
  if (duration !== null && duration >= 0) item.durationMs = duration
  if (item.type === 'commandExecution') {
    if (output) {
      item.aggregatedOutput = output
      item.outputSnapshot = true
    }
    const exitCode = finite(asRecord(data?.structuredContent)?.exit_code)
    // 历史工具消息只保存正文与 details。内置 shell 将真实失败退出码附在末行。
    const recordedExit = isError ? output.trimEnd().match(/(?:^|\n)Command exited with code (\d+)$/)?.[1] : undefined
    item.exitCode = exitCode !== null && Number.isInteger(exitCode) ? exitCode
      : recordedExit && Number.isSafeInteger(Number(recordedExit)) ? Number(recordedExit) : isError ? null : 0
  } else if (item.type === 'fileChange' && !isError) {
    const patch = asRecord(data?.details)?.patch
    if (typeof patch === 'string' && patch.startsWith('--- ') && Array.isArray(item.changes) && item.changes.length === 1) {
      item.changes = [{ ...asRecord(item.changes[0]), diff: patch, authoritativeDiff: true }]
    }
  } else if (item.type === 'dynamicToolCall' || item.type === 'mcpToolCall') {
    item.contentItems = toolContentItems(item, output, data?.content)
    item.success = !isError
  }
  return item
}

function streamCommandOutput(ctx: MapContext, state: MapState, msg: Json, out: V2Notification[]): void {
  const toolCallId = scalarText(msg.toolCallId)
  const existing = state.toolItems[toolCallId]
  if (existing?.type !== 'commandExecution' || existing.status !== 'inProgress') return
  const output = contentText(asRecord(msg.partialResult)?.content)
  const previous = scalarText(existing.aggregatedOutput)
  if (!output || output === previous) return
  const item: V2Item = { ...existing, aggregatedOutput: output }
  state.toolItems[toolCallId] = item
  recordItem(state, item)
  // 内置 shell 上报累积快照。滚动截断后快照不再包含旧前缀，替换整段输出。
  out.push(output.startsWith(previous)
    ? deltaNotification('item/commandExecution/outputDelta', ctx, scalarText(item.id), output.slice(previous.length))
    : itemStarted(ctx, item))
}

/** tool_execution_end.result / toolResult 消息的 content → 纯文本。 */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((entry) => {
      const record = asRecord(entry)
      return record?.type === 'text' ? scalarText(record.text) : ''
    })
    .filter(Boolean)
    .join('\n')
}

export function addUsage(total: PiUsage | null, raw: unknown): PiUsage | null {
  const usage = asRecord(raw)
  if (!usage) return total
  const cost = asRecord(usage.cost)
  const part: PiUsage = {
    input: finite(usage.input) ?? 0,
    output: finite(usage.output) ?? 0,
    cacheRead: finite(usage.cacheRead) ?? 0,
    cacheWrite: finite(usage.cacheWrite) ?? 0,
    totalTokens: finite(usage.totalTokens) ?? 0,
    cost: finite(cost?.total) ?? 0,
    reasoning: finite(usage.reasoning) ?? 0,
  }
  if (!total) return part
  return {
    input: total.input + part.input,
    output: total.output + part.output,
    cacheRead: total.cacheRead + part.cacheRead,
    cacheWrite: total.cacheWrite + part.cacheWrite,
    totalTokens: total.totalTokens + part.totalTokens,
    cost: total.cost + part.cost,
    reasoning: total.reasoning + part.reasoning,
  }
}

export function piTokenUsage(usage: PiUsage): Json {
  const breakdown = {
    totalTokens: usage.totalTokens,
    inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
    cachedInputTokens: usage.cacheRead,
    cacheWriteInputTokens: usage.cacheWrite,
    outputTokens: usage.output,
    reasoningOutputTokens: usage.reasoning,
  }
  return {
    total: breakdown,
    last: breakdown,
    modelContextWindow: null,
    estimatedCostUsd: usage.cost,
    estimated: true,
  }
}

/** 仍在 inProgress 的 item 在轮次结束时补 completed，避免界面一直显示运行中。 */
export function finishPendingItems(ctx: MapContext, state: MapState, failed = false): V2Notification[] {
  const out: V2Notification[] = []
  for (const id of state.order) {
    const item = state.items[id]
    if (!isRecord(item) || item.status !== 'inProgress') continue
    const completed: V2Item = { ...item, status: failed ? 'failed' : 'completed' }
    if (completed.type === 'commandExecution' && completed.exitCode === null) {
      completed.exitCode = failed ? 1 : 0
    }
    state.items[id] = completed
    out.push(itemCompleted(ctx, completed))
  }
  return out
}

/**
 * get_session_stats 的 contextUsage → tokenUsage。压缩刚结束时 pi 给 null，此时返回 null 不覆盖现有读数。
 * 与 Claude 一致：last 表示当前上下文占用，客户端据此与窗口相除。
 */
export function piContextTokenUsage(context: unknown, total: PiUsage | null): Json | null {
  const data = asRecord(context)
  const tokens = finite(data?.tokens)
  const window = finite(data?.contextWindow)
  if (tokens === null || tokens < 0 || window === null || window <= 0) return null
  const base: Json = total ? piTokenUsage(total) : { estimated: true }
  const last = { ...(asRecord(base.last) ?? {}), totalTokens: tokens }
  return { ...base, total: base.total ?? last, last, modelContextWindow: window }
}

/** pi 官方 get_session_stats 的整段会话统计，独立于本轮上下文占用。 */
export function piSessionTokenUsage(value: unknown): Json | null {
  const data = asRecord(value)
  const tokens = asRecord(data?.tokens)
  const totalTokens = finite(tokens?.total)
  if (totalTokens === null || totalTokens < 0) return null
  const input = finite(tokens?.input)
  const cacheRead = finite(tokens?.cacheRead)
  const cacheWrite = finite(tokens?.cacheWrite)
  const output = finite(tokens?.output)
  const estimatedCostUsd = finite(data?.cost)
  return {
    totalTokens,
    ...(input !== null && input >= 0 ? { inputTokens: input + Math.max(0, cacheRead ?? 0) + Math.max(0, cacheWrite ?? 0) } : {}),
    ...(cacheRead !== null && cacheRead >= 0 ? { cachedInputTokens: cacheRead } : {}),
    ...(cacheWrite !== null && cacheWrite >= 0 ? { cacheWriteInputTokens: cacheWrite } : {}),
    ...(output !== null && output >= 0 ? { outputTokens: output } : {}),
    ...(estimatedCostUsd !== null && estimatedCostUsd >= 0 ? { estimatedCostUsd } : {}),
  }
}

/** turn 结束通知（turn/completed + tokenUsage）由纯函数生成，实时流与异常兜底共用。 */
export function finishTurnNotifications(
  ctx: MapContext,
  state: MapState,
  status: string,
  error: string | null,
): V2Notification[] {
  const out = finishPendingItems(ctx, state, status === 'failed')
  const items = state.order.map((id) => state.items[id]).filter(isRecord)
  out.push(
    notification('turn/completed', {
      threadId: ctx.threadId,
      turn: buildTurn(ctx.turnId, withoutResultImages(items), status, error),
    }),
  )
  if (state.totalUsage && state.totalUsage.totalTokens > 0) {
    out.push(
      notification('thread/tokenUsage/updated', {
        threadId: ctx.threadId,
        turnId: ctx.turnId,
        tokenUsage: piTokenUsage(state.totalUsage),
      }),
    )
  }
  return out
}

function mapMessageUpdate(
  msg: Json,
  ctx: MapContext,
  state: MapState,
  out: V2Notification[],
): void {
  const event = asRecord(msg.assistantMessageEvent)
  if (!event) return
  const index = finite(event.contentIndex) ?? 0
  const key = blockKey(state, index)
  switch (event.type) {
    case 'text_start':
      startBlock(ctx, state, key, 'text', out)
      return
    case 'text_delta': {
      const id = startBlock(ctx, state, key, 'text', out)
      const delta = scalarText(event.delta)
      if (!delta) return
      const block = state.blocks[key]
      if (block) block.text += delta
      out.push(deltaNotification('item/agentMessage/delta', ctx, id, delta))
      return
    }
    case 'text_end':
      completeBlock(ctx, state, key, 'text', scalarText(event.content), out, asRecord(msg.message)?.model)
      return
    case 'thinking_start':
      startBlock(ctx, state, key, 'thinking', out)
      return
    case 'thinking_delta': {
      const id = startBlock(ctx, state, key, 'thinking', out)
      const delta = scalarText(event.delta)
      if (!delta) return
      const block = state.blocks[key]
      if (block) block.text += delta
      out.push(
        deltaNotification('item/reasoning/summaryTextDelta', ctx, id, delta, { summaryIndex: 0 }),
      )
      return
    }
    case 'thinking_end':
      completeBlock(ctx, state, key, 'thinking', scalarText(event.content), out)
      return
    case 'toolcall_start':
      // 参数还没收齐；toolcall_end / tool_execution_start 才建 item。
      return
    case 'toolcall_end': {
      const call = asRecord(event.toolCall)
      const toolCallId = scalarText(call?.id) || scalarText(event.id) || `${key}-tool`
      const tool = scalarText(call?.name) || scalarText(event.toolName) || 'tool'
      ensureToolItem(ctx, state, toolCallId, tool, call?.arguments ?? {}, out)
      return
    }
    case 'error': {
      const info = asRecord(event.error)
      state.assistantError = piErrorText(info?.errorMessage) || piErrorText(event.reason) || 'pi provider 流错误'
      return
    }
    default:
      return
  }
}

/** 只显示扩展明确标为可见的内容，隐藏的上下文不进入界面。 */
export function piCustomMessage(message: Json | null): V2Item | undefined {
  if (message?.role !== 'custom' || message.display !== true) return
  const text = piNoticeText(contentText(message.content))
  const images: string[] = []
  let remaining = 4 * 1024 * 1024
  if (Array.isArray(message.content)) for (const value of message.content) {
    const image = asRecord(value)
    const data = image?.data
    const mime = scalarText(image?.mimeType)
    if (image?.type !== 'image' || typeof data !== 'string' || !data || data.length > remaining
      || !/^image\/(?:png|jpeg|webp|gif)$/i.test(mime) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) continue
    images.push(`data:${mime};base64,${data}`)
    remaining -= data.length
  }
  if (!text && !images.length) return
  const digest = createHash('sha256').update(JSON.stringify([message.timestamp, message.customType, text, images])).digest('hex').slice(0, 24)
  return { type: 'piCustomMessage', id: `pi-custom-${digest}`, text, images }
}

function mapMessageEnd(msg: Json, ctx: MapContext, state: MapState, out: V2Notification[]): void {
  const message = asRecord(msg.message)
  if (!message) return
  const role = scalarText(message.role)
  if (role === 'custom') {
    const item = piCustomMessage(message)
    if (item && !Object.hasOwn(state.items, scalarText(item.id))) {
      recordItem(state, item)
      out.push(itemCompleted(ctx, item))
    }
    return
  }
  if (role === 'assistant') {
    const blocks = Array.isArray(message.content) ? message.content : []
    for (let index = 0; index < blocks.length; index++) {
      const block = asRecord(blocks[index])
      if (!block) continue
      const key = blockKey(state, index)
      const type = scalarText(block.type)
      if (type === 'text' || type === 'thinking') {
        const kind = type === 'thinking' ? 'thinking' : 'text'
        completeBlock(ctx, state, key, kind, scalarText(block[type]), out, message.model)
      } else if (type === 'toolCall') {
        const toolCallId = scalarText(block.id) || `${key}-tool`
        ensureToolItem(ctx, state, toolCallId, scalarText(block.name) || 'tool', block.arguments ?? {}, out)
      }
    }
    state.totalUsage = addUsage(state.totalUsage, message.usage)
    state.assistantAborted = message.stopReason === 'aborted'
    state.assistantError = !state.assistantAborted && (message.stopReason === 'error' || message.errorMessage)
      ? piErrorText(message.errorMessage) || 'pi assistant 消息出错' : null
    return
  }
  if (role === 'toolResult') {
    completeToolItem(
      ctx,
      state,
      scalarText(message.toolCallId),
      message,
      message.isError === true,
      message.durationMs,
      out,
    )
  }
}

/** compaction_end carries no result when the compaction failed or was aborted. */
export function piCompactionItem(id: string, event: Json): V2Item {
  const result = asRecord(event.result)
  const status = event.aborted === true ? 'interrupted' : result ? 'completed' : 'failed'
  return compactionItem(id, status, result?.tokensBefore, result?.estimatedTokensAfter)
}

/** 一条真实 pi 事件 → v2 通知；未知事件类型忽略，不猜测语义。 */
export function mapPiEvent(event: unknown, ctx: MapContext, inputState: MapState): MapResult {
  const state = cloneState(inputState)
  const out: V2Notification[] = []
  const msg = asRecord(event)
  if (!msg) return { notifications: out, state }
  switch (msg.type) {
    case 'message_start':
      state.messageIndex += 1
      return { notifications: out, state }
    case 'message_update':
      mapMessageUpdate(msg, ctx, state, out)
      break
    case 'message_end':
      mapMessageEnd(msg, ctx, state, out)
      break
    case 'tool_execution_start': {
      const args = msg.args ?? {}
      ensureToolItem(ctx, state, scalarText(msg.toolCallId), scalarText(msg.toolName), args, out)
      break
    }
    case 'tool_execution_update':
      streamCommandOutput(ctx, state, msg, out)
      break
    case 'tool_execution_end': {
      completeToolItem(
        ctx,
        state,
        scalarText(msg.toolCallId),
        msg.result,
        msg.isError === true,
        msg.durationMs,
        out,
      )
      break
    }
    case 'turn_end': {
      // tool_execution_end 缺失时用 turn_end 的 toolResults 兜底完成 tool item。
      const results = Array.isArray(msg.toolResults) ? msg.toolResults : []
      for (const raw of results) {
        const toolResult = asRecord(raw)
        if (!toolResult) continue
        completeToolItem(
          ctx,
          state,
          scalarText(toolResult.toolCallId),
          toolResult,
          toolResult.isError === true,
          toolResult.durationMs,
          out,
        )
      }
      break
    }
    case 'agent_settled': {
      const aborted = msg.aborted === true || state.assistantAborted
      const error = aborted ? null : state.error ?? state.assistantError
      const status = aborted ? 'interrupted' : error ? 'failed' : 'completed'
      out.push(...finishTurnNotifications(ctx, state, status, error))
      return { notifications: out, state, turnEnd: { status, error } }
    }
    case 'compaction_start': {
      const item = compactionItem(`${ctx.turnId}-compact-${++state.nextItem}`, 'inProgress')
      recordItem(state, item)
      out.push(itemStarted(ctx, item))
      break
    }
    case 'compaction_end': {
      const pending = state.order.map((id) => state.items[id])
        .findLast((item) => item?.type === 'contextCompaction' && item.status === 'inProgress')
      const item = piCompactionItem(scalarText(pending?.id) || `${ctx.turnId}-compact-${++state.nextItem}`, msg)
      recordItem(state, item)
      out.push(itemCompleted(ctx, item))
      break
    }
    case 'auto_retry_end':
      if (msg.success === true) state.assistantError = null
      if (msg.success === false) state.assistantError = piErrorText(msg.finalError) || 'pi 重试失败'
      break
    case 'extension_error':
      state.error = scalarText(msg.error) || 'pi 扩展异常'
      break
    default:
      break
  }
  return { notifications: out, state }
}
