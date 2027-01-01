/**
 * SDK 消息 → codex app-server v2 item/通知的纯函数映射。
 * 输入 state 不被修改，返回新的 state；bridge 按轮次持有 state，history 复用同一套映射。
 */
import {
  agentMessageItem,
  asRecord,
  deltaNotification,
  dynamicToolCallItem,
  finite,
  isRecord,
  itemCompleted,
  itemStarted,
  notification,
  compactionItem,
  reasoningItem,
  scalarText,
  userMessageContentItem,
  buildTurn,
  type Json,
  type MapContext,
  type V2Item,
  type V2Notification,
} from '../agentV2'
import { rateLimitSnapshot } from './rateLimits'
import { tokenBreakdown, tokenUsage } from './tokenUsage'
import { agentRunUsage } from './controls'
import { toolResultText, toolUseItem } from './toolItems'
import { toolResultChange } from './toolResultChange'
import { imageBlockToEcho } from './userInput'
import { peerMessage, unwrapPasted } from './injected'
import { applyPlanResult, emptyPlan, trackPlanCall, type PlanStep, type PlanTracker } from './plan'
import {
  applySidechainMessage,
  emptySidechains,
  isSubagentItem,
  settleActivity,
  trackCard,
  type SubagentCard,
  type Sidechains,
} from './sidechain'
import { sdkTaskNotification, userTaskNotification, type TaskNotification } from './taskNotification'
import { redact } from '../log'
import { toolContentItems, withoutResultImages } from '../toolImages'

interface PendingTaskNotification {
  item: V2Item
  turnId: string
  runId: string
  system: boolean
}

interface TaskNotificationState {
  pending: Map<string, PendingTaskNotification[]>
  deliveryIds: Map<string, string>
}

export interface MapState {
  nextItem: number
  messageId: string | null
  messageModel?: string
  blockIds: Record<string, string>
  blockText: Record<string, string>
  blockKinds: Record<string, string>
  historyBlockKeys?: Map<string, string[]>
  toolItems: Record<string, V2Item>
  items: Record<string, V2Item>
  order: string[]
  taskNotifications: TaskNotificationState
  /**
   * 文本/思考块已发出的通知阶段。流式 content_block_* 与完整 assistant 消息会描述同一个块，
   * 且二者先后不定（SDK 常先给完整消息再给 content_block_stop），据此保证 started/completed 各一次。
   */
  blockPhase?: Record<string, 'started' | 'done'>
  /** 模型上下文窗口（来自 result.modelUsage[].contextWindow），跨轮保留，供上下文占用环换算百分比。 */
  contextWindow?: number | null
  /** 本轮最近一次主代理 API 调用的 token 计数，即当前上下文占用。 */
  contextUsage?: Json | null
  /** 任务清单，跨轮保留。 */
  plan: PlanTracker
  /** 本轮内清单变化后的完整内容；没变化时缺省。 */
  turnPlan?: PlanStep[]
  /** 子代理卡片与内部调用归属，跨轮保留。 */
  sidechains: Sidechains
}

export interface MapResult {
  notifications: V2Notification[]
  state: MapState
}

export interface MapOptions {
  /** 历史回放需要把用户文本转 userMessage；实时流由 bridge 在 turn/start 时自行生成。 */
  includeUserText?: boolean
  taskDeliveryIds?: ReadonlyMap<string, string>
  interrupted?: boolean
}

export function emptyMapState(taskNotifications?: TaskNotificationState, contextWindow: number | null = null): MapState {
  return {
    contextWindow,
    nextItem: 0,
    messageId: null,
    blockIds: {},
    blockText: {},
    blockKinds: {},
    toolItems: {},
    items: {},
    order: [],
    taskNotifications: taskNotifications ?? { pending: new Map(), deliveryIds: new Map() },
    plan: emptyPlan(),
    sidechains: emptySidechains(),
  }
}

/** 新一轮的状态：条目清空，跨轮数据沿用。 */
export function nextTurnState(previous: MapState): MapState {
  return {
    ...emptyMapState(previous.taskNotifications, previous.contextWindow ?? null),
    plan: previous.plan,
    sidechains: previous.sidechains,
  }
}

function cloneState(state: MapState): MapState {
  return {
    nextItem: state.nextItem,
    messageId: state.messageId,
    messageModel: state.messageModel,
    blockIds: { ...state.blockIds },
    blockText: { ...state.blockText },
    blockKinds: { ...state.blockKinds },
    toolItems: { ...state.toolItems },
    items: { ...state.items },
    order: [...state.order],
    taskNotifications: state.taskNotifications,
    ...(state.blockPhase ? { blockPhase: { ...state.blockPhase } } : {}),
    contextWindow: state.contextWindow ?? null,
    contextUsage: state.contextUsage ?? null,
    plan: state.plan,
    ...(state.turnPlan ? { turnPlan: state.turnPlan } : {}),
    sidechains: state.sidechains,
  }
}

function blockKey(messageId: string | null, index: number): string {
  return `${messageId ?? 'stream'}:${index}`
}

function ensureBlockItem(
  ctx: MapContext,
  key: string,
  kind: string,
  state: MapState,
): string {
  const existing = state.blockIds[key]
  if (existing) {
    state.blockKinds[existing] = kind
    return existing
  }
  const id = `${ctx.turnId || 'turn'}-item-${++state.nextItem}`
  state.blockIds[key] = id
  state.blockKinds[id] = kind
  state.blockText[id] = ''
  const item = kind === 'thinking' ? reasoningItem(id, '') : agentMessageItem(id, '')
  state.items[id] = item
  state.order.push(id)
  return id
}

function newItemId(ctx: MapContext, state: MapState, kind: string): string {
  return `${ctx.turnId || 'turn'}-${kind}-${++state.nextItem}`
}

function recordItem(state: MapState, item: V2Item): void {
  const id = scalarText(item.id)
  if (!id) return
  if (!Object.hasOwn(state.items, id)) state.order.push(id)
  state.items[id] = item
}

function mapTaskNotification(
  note: TaskNotification, message: Json, ctx: MapContext, state: MapState, out: V2Notification[], options: MapOptions,
): void {
  const system = message.type === 'system'
  const uuid = scalarText(message.uuid)
  const key = JSON.stringify([note.taskId, note.status])
  const { pending, deliveryIds } = state.taskNotifications
  const waiting = pending.get(key) ?? []
  const paired = waiting.find((entry) => entry.system !== system && entry.runId === note.runId)
    ?? waiting.find((entry) => entry.system !== system && (!note.runId || !entry.runId))
  const identity = note.runId || uuid
  const id = scalarText(paired?.item.id) || options.taskDeliveryIds?.get(uuid) || deliveryIds.get(uuid)
    || (identity ? `claude-task:${JSON.stringify([note.taskId, identity])}` : newItemId(ctx, state, 'task'))
  const previous = state.items[id] ?? paired?.item
  const runId = note.runId || scalarText(previous?.runId)
  const item: V2Item = {
    type: 'backgroundTaskNotification', id, status: note.status, taskId: note.taskId,
    ...(runId ? { runId } : {}),
    summary: note.summary || previous?.summary || '',
    result: note.result || previous?.result || '',
  }
  const turnId = paired?.turnId ?? ctx.turnId
  if (!options.includeUserText) {
    // 同一次结束会先后收到 SDK 摘要和正文，两种投递可能跨轮次到达。
    state.taskNotifications = {
      pending: new Map(pending),
      deliveryIds: uuid && !system ? new Map(deliveryIds).set(uuid, id) : deliveryIds,
    }
    const next = paired ? waiting.filter((entry) => entry !== paired) : [
      ...waiting.filter((entry) => entry.item.id !== id), { item, turnId, runId: note.runId, system },
    ]
    if (next.length) state.taskNotifications.pending.set(key, next)
    else state.taskNotifications.pending.delete(key)
  }
  if (turnId === ctx.turnId || Object.hasOwn(state.items, id)) recordItem(state, item)
  out.push(itemCompleted({ ...ctx, turnId }, item))
}

function pendingCompaction(state: MapState): V2Item | undefined {
  return state.order.map((id) => state.items[id]).findLast((item) => item?.type === 'contextCompaction' && item.status === 'inProgress')
}

/** A long turn can compact more than once, and each compaction keeps its own row. */
function nextCompactionId(ctx: MapContext, state: MapState): string {
  const count = state.order.filter((id) => state.items[id]?.type === 'contextCompaction').length
  return `${ctx.turnId}-compact${count ? `-${count + 1}` : ''}`
}

/** 非用户输入的记录用现成的卡片和提示展示；沿用消息 UUID，实时与历史指向同一条目。 */
function mapInjected(message: Json, ctx: MapContext, state: MapState, out: V2Notification[]): boolean {
  const peer = peerMessage(message)
  if (!peer && message.isCompactSummary !== true) return false
  // The live boundary event already produced this row.
  if (!peer && state.order.some((id) => ctx.turnId && id.startsWith(`${ctx.turnId}-compact`))) return true
  const compacted = asRecord(message.compactMetadata)
  const id = scalarText(message.uuid) || newItemId(ctx, state, peer ? 'peer' : 'compact')
  const item: V2Item = peer
    ? { type: 'backgroundTaskNotification', id, status: 'message', summary: peer.sender, result: peer.body }
    : compactionItem(id, 'completed', compacted?.preTokens, compacted?.postTokens)
  recordItem(state, item)
  out.push(itemCompleted(ctx, item))
  return true
}

/** 进行中轮次的现有条目，id 与实时事件一致；还在输出的文本/思考块带上目前收到的内容。 */
export function liveItems(state: MapState): V2Item[] {
  return state.order.flatMap((id) => {
    const item = state.items[id]
    if (!isRecord(item)) return []
    const kind = state.blockKinds[id]
    if (!kind || state.blockPhase?.[id] === 'done') return [item]
    const text = state.blockText[id] ?? ''
    // 还没收到内容的块不下发，等事件流补齐。
    if (!text) return []
    return [kind === 'thinking' ? reasoningItem(id, text) : agentMessageItem(id, text)]
  })
}

/** 仍在 inProgress 的 item 在轮次结束时补 completed，避免界面一直显示运行中。 */
export type TurnResultStatus = 'completed' | 'failed' | 'interrupted'

export function finishPendingItems(ctx: MapContext, state: MapState, outcome: TurnResultStatus): V2Notification[] {
  const out: V2Notification[] = []
  const interrupted = outcome === 'interrupted'
  for (const id of state.order) {
    const item = state.items[id]
    if (!isRecord(item) || item.status !== 'inProgress') continue
    // 退出计划模式没收到结果不能算批准：客户端据 completed 切回原访问档位。
    const unapproved = item.type === 'dynamicToolCall' && item.tool === 'ExitPlanMode'
    const status = interrupted && item.type === 'contextCompaction' ? 'interrupted'
      : outcome === 'completed' && !unapproved ? 'completed' : 'failed'
    let completed: V2Item = { ...item, status }
    if (!interrupted && completed.type === 'commandExecution' && completed.exitCode === null) {
      completed.exitCode = status === 'failed' ? 1 : 0
    }
    if (isSubagentItem(completed)) completed = saveCard(state, settleActivity(completed, status === 'completed' ? 'completed' : 'failed'))
    state.items[id] = completed
    out.push(itemCompleted(ctx, completed))
  }
  return out
}

function saveCard(state: MapState, item: V2Item): V2Item {
  const saved = trackCard(state.sidechains, scalarText(item.toolUseId), '', item)
  state.sidechains = saved.chains
  return saved.item
}

/** 用户答复后工具才真正开始执行，以此为开始时间，步骤耗时不含等待审批。没有对应条目或条目已结束时原样返回。 */
export function markToolApproved(inputState: MapState, toolUseId: string, now: number): MapState {
  const existing = inputState.toolItems[toolUseId]
  if (existing?.status !== 'inProgress') return inputState
  const state = cloneState(inputState)
  let item: V2Item = { ...existing, startedAtMs: now }
  // 子代理卡片另存一份，后续活动会用那一份覆盖条目。
  if (isSubagentItem(item) && item.toolUseId) item = saveCard(state, item)
  state.toolItems[toolUseId] = item
  recordItem(state, item)
  return state
}

/** 卡片变化：仍在当前轮次时同步写入本轮条目，按卡片所属轮次发通知。 */
function emitCard(card: SubagentCard, ctx: MapContext, state: MapState, out: V2Notification[]): void {
  const id = scalarText(card.item.id)
  if (Object.hasOwn(state.items, id)) {
    state.items[id] = card.item
    state.toolItems[scalarText(card.item.toolUseId)] = card.item
  }
  const owner = { ...ctx, turnId: card.turnId }
  out.push(card.item.status === 'inProgress' ? itemStarted(owner, card.item) : itemCompleted(owner, card.item))
}

/** 后台子代理结束时收尾它卡片里还没有结果的活动。 */
function settleBackgroundCard(message: Json, ctx: MapContext, state: MapState, out: V2Notification[]): void {
  const toolUseId = scalarText(message.tool_use_id)
  const card = state.sidechains.cards.get(toolUseId)
  if (!card) return
  const usage = agentRunUsage(message.usage)
  const settled = settleActivity(card.item, message.status === 'completed' ? 'completed' : 'failed')
  const item = usage ? { ...settled, agentUsage: usage } : settled
  if (item === card.item) return
  emitCard({ turnId: card.turnId, item: saveCard(state, item) }, ctx, state, out)
}

function mapStreamEvent(message: Json, ctx: MapContext, state: MapState, out: V2Notification[]): void {
  const event = asRecord(message.event)
  if (!event) return
  switch (event.type) {
    case 'message_start': {
      state.messageId = scalarText(asRecord(event.message)?.id) || null
      state.messageModel = scalarText(asRecord(event.message)?.model) || undefined
      return
    }
    case 'content_block_start': {
      const index = finite(event.index) ?? 0
      const block = asRecord(event.content_block)
      const kind = scalarText(block?.type)
      if (kind !== 'text' && kind !== 'thinking') return
      const id = ensureBlockItem(ctx, blockKey(state.messageId, index), kind, state)
      if (state.blockPhase?.[id]) return
      state.blockPhase = { ...(state.blockPhase ?? {}), [id]: 'started' }
      // 增量通知会自行创建 item，但显式 started 让界面在首个 delta 前就能显示气泡。
      out.push(itemStarted(ctx, state.items[id] as V2Item))
      return
    }
    case 'content_block_delta': {
      const index = finite(event.index) ?? 0
      const delta = asRecord(event.delta)
      const kind = scalarText(delta?.type)
      if (kind !== 'text_delta' && kind !== 'thinking_delta') return
      const text = scalarText(kind === 'text_delta' ? delta?.text : delta?.thinking)
      if (!text) return
      const itemKind = kind === 'text_delta' ? 'text' : 'thinking'
      const id = ensureBlockItem(ctx, blockKey(state.messageId, index), itemKind, state)
      state.blockText[id] = (state.blockText[id] ?? '') + text
      if (kind === 'text_delta') {
        out.push(deltaNotification('item/agentMessage/delta', ctx, id, text))
      } else {
        out.push(
          deltaNotification('item/reasoning/summaryTextDelta', ctx, id, text, { summaryIndex: 0 }),
        )
      }
      return
    }
    case 'content_block_stop': {
      const index = finite(event.index) ?? 0
      const id = state.blockIds[blockKey(state.messageId, index)]
      if (!id || state.blockPhase?.[id] === 'done') return
      const text = state.blockText[id] ?? ''
      const item =
        state.blockKinds[id] === 'thinking' ? reasoningItem(id, text) : agentMessageItem(id, text, state.messageModel)
      recordItem(state, item)
      state.blockPhase = { ...(state.blockPhase ?? {}), [id]: 'done' }
      out.push(itemCompleted(ctx, item))
      return
    }
    default:
      return
  }
}

/** 完整消息里的块：未通知过 → started+completed；流式已 started → 只补 completed；已 done 且文本一致 → 不再通知。 */
function emitFinalBlock(
  ctx: MapContext,
  state: MapState,
  id: string,
  item: V2Item,
  text: string,
  out: V2Notification[],
): void {
  const phase = state.blockPhase?.[id]
  const unchanged = phase === 'done' && state.blockText[id] === text && (!item.model || item.model === state.items[id]?.model)
  state.blockText[id] = text
  recordItem(state, item)
  const phases = state.blockPhase ??= {}
  phases[id] = 'done'
  if (unchanged) return
  if (phase === undefined) out.push(itemStarted(ctx, item))
  out.push(itemCompleted(ctx, item))
}

/**
 * 完整 assistant 消息里的块对应哪个流式块。SDK 会把一条消息的每个内容块拆成单独的 assistant 消息，
 * 下标都从 0 开始，与流式 content_block 的 index 不一致；按下标对不上类型时，按类型 + 文本回找。
 */
function assistantBlockId(
  ctx: MapContext,
  state: MapState,
  messageId: string,
  index: number,
  kind: 'text' | 'thinking',
  text: string,
): string {
  const key = blockKey(messageId, index)
  const direct = state.blockIds[key]
  if (direct && state.blockKinds[direct] === kind) return direct
  const prefix = `${messageId}:`
  const historyKeys = state.historyBlockKeys?.get(messageId)
  const keys = state.historyBlockKeys ? historyKeys ?? [] : Object.keys(state.blockIds)
  let fallback: string | undefined
  for (const k of keys) {
    const id = state.blockIds[k]!
    if (!k.startsWith(prefix) || state.blockKinds[id] !== kind) continue
    if (state.blockText[id] === text) return id
    if (!fallback && state.blockPhase?.[id] !== 'done') fallback = id
  }
  if (fallback) return fallback
  const resolved = direct ? `${key}:${kind}` : key
  if (state.historyBlockKeys) {
    if (!historyKeys) state.historyBlockKeys.set(messageId, [resolved])
    else if (!historyKeys.includes(resolved)) historyKeys.push(resolved)
  }
  return ensureBlockItem(ctx, resolved, kind, state)
}

/**
 * 每次主代理 API 调用都带 message.usage，其输入 + 缓存 + 输出就是此刻的上下文占用。
 * 逐次上报，占用环在一轮进行中就能实时变化，而不是等 result 才更新。子代理的调用不计入主会话上下文。
 */
function mapContextUsage(message: Json, ctx: MapContext, state: MapState, out: V2Notification[]): void {
  if (message.parent_tool_use_id || !ctx.turnId) return
  const usage = asRecord(asRecord(message.message)?.usage)
  if (!usage) return
  const last = tokenBreakdown(usage)
  if (last.totalTokens <= 0 || state.contextUsage?.totalTokens === last.totalTokens) return
  state.contextUsage = last
  out.push(notification('thread/tokenUsage/updated', {
    threadId: ctx.threadId,
    turnId: ctx.turnId,
    tokenUsage: { total: last, last, modelContextWindow: state.contextWindow ?? null, estimated: true },
  }))
}

/** 多个模型（如子代理用了另一个模型）时取最大窗口：主会话模型的窗口通常最大，宁可低估占用比例。 */
function modelContextWindow(result: Json): number | null {
  const models = asRecord(result.modelUsage)
  if (!models) return null
  const windows = Object.values(models).map((model) => finite(asRecord(model)?.contextWindow))
    .filter((value): value is number => value !== null && value > 0)
  return windows.length ? Math.max(...windows) : null
}

function mapAssistant(message: Json, ctx: MapContext, state: MapState, out: V2Notification[]): void {
  const payload = asRecord(message.message)
  if (!payload) return
  const messageId = scalarText(payload.id) || state.messageId || 'assistant'
  const blocks = Array.isArray(payload.content) ? payload.content : []
  for (let index = 0; index < blocks.length; index++) {
    const block = asRecord(blocks[index])
    if (!block) continue
    const type = scalarText(block.type)
    if (type === 'text') {
      const id = assistantBlockId(ctx, state, messageId, index, 'text', scalarText(block.text))
      const item = agentMessageItem(id, scalarText(block.text), payload.model ?? (state.messageId === messageId ? state.messageModel : undefined))
      emitFinalBlock(ctx, state, id, item, scalarText(block.text), out)
    } else if (type === 'thinking') {
      const id = assistantBlockId(ctx, state, messageId, index, 'thinking', scalarText(block.thinking))
      const item = reasoningItem(id, scalarText(block.thinking))
      emitFinalBlock(ctx, state, id, item, scalarText(block.thinking), out)
    } else if (type === 'tool_use') {
      const name = scalarText(block.name)
      const toolId = scalarText(block.id) || `${messageId}:${index}`
      const existing = state.toolItems[toolId]
      const id = existing ? scalarText(existing.id) : newItemId(ctx, state, 'tool')
      let item = toolUseItem(id, name, block.input, ctx.cwd)
      if (isSubagentItem(item)) {
        const tracked = trackCard(state.sidechains, toolId, ctx.turnId, item)
        state.sidechains = tracked.chains
        item = tracked.item
      }
      state.plan = trackPlanCall(state.plan, toolId, name, block.input)
      state.toolItems[toolId] = item
      recordItem(state, item)
      out.push(itemStarted(ctx, item))
    }
  }
}

/** 用工具结果里的真实类型和补丁替换按参数推算的预览；没有补丁时保留预览。路径沿用原条目，客户端据此合并。 */
function resolvedChanges(changes: unknown, result: unknown): unknown {
  const resolved = toolResultChange(result)
  const change = Array.isArray(changes) && changes.length === 1 ? asRecord(changes[0]) : null
  if (!resolved || !change) return changes
  // 覆盖写入的预览是整份新内容。没有真实补丁时宁可不给，客户端会改看与 HEAD 的差异。
  const preview = asRecord(change.kind)?.type === resolved.kind ? change.diff : ''
  return [{
    ...change,
    kind: resolved.kind === 'add' ? { type: 'add' } : { type: 'update', move_path: null },
    ...(resolved.diff ? { diff: resolved.diff, authoritativeDiff: true } : { diff: preview }),
  }]
}

function mapUser(
  message: Json,
  ctx: MapContext,
  state: MapState,
  out: V2Notification[],
  options: MapOptions,
): void {
  const payload = asRecord(message.message)
  const content = payload?.content ?? message.content
  const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  // SDK 历史中的一条用户消息可能包含多个文本块和图片，沿用该消息的 UUID。
  if (options.includeUserText) {
    const echo: Json[] = []
    for (const raw of blocks) {
      const block = asRecord(raw)
      if (block?.type === 'image') {
        const image = imageBlockToEcho(block)
        if (image) echo.push(image)
      } else if (block?.type === 'text' && scalarText(block.text)) {
        echo.push({ type: 'text', text: unwrapPasted(scalarText(block.text)), text_elements: [] })
      }
    }
    if (echo.length > 0) {
      const item = userMessageContentItem(scalarText(message.uuid) || newItemId(ctx, state, 'user'), echo)
      recordItem(state, item)
      out.push(itemStarted(ctx, item), itemCompleted(ctx, item))
    }
  }
  // 结构化结果挂在整条消息上，只有唯一的 tool_result 时才能确定归属。
  const results = blocks.filter((raw) => asRecord(raw)?.type === 'tool_result').length
  for (const raw of blocks) {
    const block = asRecord(raw)
    if (!block) continue
    const type = scalarText(block.type)
    if (type !== 'tool_result') continue
    const toolId = scalarText(block.tool_use_id)
    const errored = block.is_error === true
    const output = toolResultText(block.content)
    const existing = state.toolItems[toolId]
    const id = existing ? scalarText(existing.id) : newItemId(ctx, state, 'tool')
    let item: V2Item = { ...(existing ?? dynamicToolCallItem(id, 'tool', {})), id }
    if (item.type === 'commandExecution') {
      item.aggregatedOutput = output
      item.exitCode = errored ? 1 : 0
    } else if (item.type === 'dynamicToolCall' || item.type === 'mcpToolCall') {
      item.contentItems = toolContentItems(item, output, block.content)
      item.success = !errored
    } else if (item.type === 'fileChange' && !errored && results === 1) {
      item.changes = resolvedChanges(item.changes, message.tool_use_result)
    }
    item.status = errored ? 'failed' : 'completed'
    // 转入后台的命令和子代理立即返回启动回执，这里的起止时间不是它们的运行时长。
    const details = results === 1 ? asRecord(message.tool_use_result) : null
    if (item.type === 'commandExecution' ? scalarText(details?.backgroundTaskId)
      : isSubagentItem(item) && details?.status === 'async_launched') item.background = true
    const usage = isSubagentItem(item) && details?.status === 'completed' ? agentRunUsage(details) : undefined
    if (usage) item.agentUsage = usage
    if (isSubagentItem(item) && item.toolUseId) item = saveCard(state, item)
    state.toolItems[toolId] = item
    recordItem(state, item)
    out.push(itemCompleted(ctx, item))
    const { tracker, plan } = applyPlanResult(state.plan, toolId, {
      failed: errored, text: output, structured: results === 1 ? message.tool_use_result : undefined,
    })
    state.plan = tracker
    if (!plan) continue
    state.turnPlan = plan
    if (ctx.turnId) {
      out.push(notification('turn/plan/updated', {
        threadId: ctx.threadId, turnId: ctx.turnId, explanation: null, plan,
      }))
    }
  }
}

function turnOutcome(message: Json, interrupted: boolean | undefined): { status: TurnResultStatus; error: string | null } {
  const subtype = scalarText(message.subtype)
  const errors = Array.isArray(message.errors) ? message.errors.map(scalarText).filter(Boolean) : []
  const detail = errors.join('\n') || scalarText(message.result)
  if (subtype === 'success' && message.is_error !== true) return { status: 'completed', error: null }
  if (subtype === 'error_during_execution' && (interrupted || !detail)) return { status: 'interrupted', error: null }
  return { status: 'failed', error: redact(detail || `Claude turn 失败 (${subtype || 'unknown'})`) }
}

export function mapSdkMessage(
  message: unknown,
  ctx: MapContext,
  inputState: MapState,
  options: MapOptions = {},
): MapResult {
  const state = cloneState(inputState)
  return { notifications: mapMessage(message, ctx, state, options), state }
}

/** 历史读取独占状态，逐条复用，避免每条历史消息都复制已经解析的前缀。 */
export function mapHistoryMessage(
  message: unknown, ctx: MapContext, state: MapState,
  taskDeliveryIds?: ReadonlyMap<string, string>,
): V2Notification[] {
  // 已持久化的完整消息没有实时分块索引，只需在相同消息 ID 的块间匹配。
  state.historyBlockKeys ??= new Map()
  return mapMessage(message, ctx, state, { includeUserText: true, taskDeliveryIds })
}

function mapMessage(
  message: unknown,
  ctx: MapContext,
  state: MapState,
  options: MapOptions,
): V2Notification[] {
  const out: V2Notification[] = []
  const msg = asRecord(message)
  if (!msg) return out
  // 子代理内部消息只进它的卡片，不平铺到主对话，也不参与主对话的流式分块与上下文占用。
  const parent = scalarText(msg.parent_tool_use_id)
  if (parent && (msg.type === 'assistant' || msg.type === 'user' || msg.type === 'stream_event')) {
    const applied = applySidechainMessage(state.sidechains, parent, msg)
    state.sidechains = applied.chains
    if (applied.card) emitCard(applied.card, ctx, state, out)
    return out
  }

  switch (msg.type) {
    case 'stream_event':
      mapStreamEvent(msg, ctx, state, out)
      break
    case 'assistant':
      mapAssistant(msg, ctx, state, out)
      mapContextUsage(msg, ctx, state, out)
      break
    case 'user': {
      const isOwnPrompt = state.items[scalarText(msg.uuid)]?.type === 'userMessage'
      const task = isOwnPrompt ? undefined : userTaskNotification(msg)
      if (task) mapTaskNotification(task, msg, ctx, state, out, options)
      else if (isOwnPrompt || !mapInjected(msg, ctx, state, out)) mapUser(msg, ctx, state, out, options)
      break
    }
    case 'system': {
      if (msg.subtype === 'task_notification') {
        settleBackgroundCard(msg, ctx, state, out)
        const task = sdkTaskNotification(msg)
        if (task) mapTaskNotification(task, msg, ctx, state, out, options)
        break
      }
      if (!ctx.turnId) break
      if (msg.subtype === 'api_retry') {
        const status = finite(msg.error_status)
        const kind = scalarText(msg.error)
        const message = [status, kind].filter(Boolean).join(': ')
        out.push(notification('error', {
          threadId: ctx.threadId, turnId: ctx.turnId, willRetry: true,
          retry: { attempt: finite(msg.attempt), maxAttempts: finite(msg.max_retries), delayMs: finite(msg.retry_delay_ms) },
          error: { message: redact(message), codexErrorInfo: null, additionalDetails: null, misalignment: null },
        }))
        break
      }
      if (msg.subtype === 'local_command_output') {
        // 新版 CLI 改用合成回复输出本地命令结果，旧版只发这条系统消息。
        const text = scalarText(msg.content).trim()
        if (!text) break
        const item = agentMessageItem(scalarText(msg.uuid) || newItemId(ctx, state, 'command'), text)
        recordItem(state, item)
        out.push(itemCompleted(ctx, item))
        break
      }
      const pending = pendingCompaction(state)
      if (msg.subtype === 'status' && msg.status === 'compacting' && !pending) {
        const item = compactionItem(nextCompactionId(ctx, state), 'inProgress')
        recordItem(state, item)
        out.push(itemStarted(ctx, item))
      } else if (msg.subtype === 'status' && msg.compact_result === 'failed' && pending) {
        const item = { ...pending, status: options.interrupted ? 'interrupted' : 'failed' }
        recordItem(state, item)
        out.push(itemCompleted(ctx, item))
      } else if (msg.subtype === 'compact_boundary') {
        const metadata = asRecord(msg.compact_metadata)
        const item = compactionItem(scalarText(pending?.id) || nextCompactionId(ctx, state), 'completed',
          metadata?.pre_tokens, metadata?.post_tokens)
        recordItem(state, item)
        out.push(itemCompleted(ctx, item))
      }
      break
    }
    case 'result': {
      const { status, error } = turnOutcome(msg, options.interrupted)
      const compaction = pendingCompaction(state)
      if (status === 'interrupted' && compaction) {
        const interrupted = { ...compaction, status }
        recordItem(state, interrupted)
        out.push(itemCompleted(ctx, interrupted))
      }
      out.push(...finishPendingItems(ctx, state, status === 'failed' ? 'failed' : 'completed'))
      const items = state.order.map((id) => state.items[id]).filter(isRecord)
      const turn = buildTurn(ctx.turnId, withoutResultImages(items), status, error)
      const durationMs = finite(msg.duration_ms)
      if (durationMs !== null && durationMs >= 0) turn.durationMs = durationMs
      out.push(notification('turn/completed', { threadId: ctx.threadId, turn }))
      state.contextWindow = modelContextWindow(msg) ?? state.contextWindow ?? null
      out.push(
        notification('thread/tokenUsage/updated', {
          threadId: ctx.threadId,
          turnId: ctx.turnId,
          tokenUsage: tokenUsage(msg, { last: state.contextUsage ?? null, window: state.contextWindow }),
        }),
      )
      break
    }
    case 'rate_limit_event':
      out.push(
        notification('account/rateLimits/updated', {
          rateLimits: rateLimitSnapshot(msg.rate_limit_info),
        }),
      )
      break
    default:
      break
  }
  return out
}
