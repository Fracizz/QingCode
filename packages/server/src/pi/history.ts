import { stat } from 'node:fs/promises'
import {
  agentMessageItem,
  asRecord,
  buildThread,
  buildTurn,
  commandExecutionItem,
  finite,
  isRecord,
  reasoningItem,
  scalarText,
  userMessageContentItem,
  type Json,
  type SessionMeta,
  type V2Item,
} from '../agentV2'
import { AgentRpcError } from '../agentRpcError'
import { historyReadMode, listHistoryItems, listHistoryTurns, type HistoryPageCache } from '../historyPages'
import { fileRevision, type HistoryMessageCache } from '../historyMessages'
import { isSteerPlacement, type SteerPlacement } from '../steerHistory'
import { interruptTurn } from '../unfinishedTurns'
import { piErrorText } from './extensionUi'
import { addUsage, emptyMapState, piCustomMessage, piToolItem, piToolResult, recordItem, type MapState } from './items'
import type { PiRpcProcess } from './rpc'
import { readPiSessionConfig, type PiSessionConfig } from './sessions'
import { userEcho } from './userText'
import type { PiExtensionUi } from '@qn/protocol'

export type PiSessionMeta = SessionMeta & { sessionFile?: string }

export interface PiHistorySession {
  meta: PiSessionMeta
  turnId: string | null
  userItemIds: Map<string, UserMessageIdentity | null>
  state: MapState
  extensionUi?: PiExtensionUi
  promptSuggestion?: { turnId: string; userItemId?: string; text?: string }
  /** 当前进程已切到的模型（provider/id）与推理档位；进程重启后清空。 */
  model?: string
  thinkingLevel?: string
}

interface HistoryContext {
  ensureRpc(): Promise<PiRpcProcess>
  pages: HistoryPageCache
  messages: HistoryMessageCache
  reportContextUsage(turnId: string): void
  /** 最近一轮因进程意外退出而没有完成。 */
  lost?(): boolean
  touch(): void
}

export async function readPiThread(
  method: string,
  params: Json,
  threadId: string,
  meta: PiSessionMeta,
  session: PiHistorySession,
  { ensureRpc, pages, messages: messageCache, reportContextUsage, lost, touch }: HistoryContext,
): Promise<Json> {
  const view = historyReadMode(method, params)
  const config = view === 'page' ? undefined : sessionConfig(session)
  if (view === 'metadata') {
    const status = session.turnId ? { type: 'active', activeFlags: [] } : { type: 'idle' }
    return { thread: { ...piThread(meta, [], config), status, historyMode: 'paginated', piExtensionUi: session.extensionUi ?? null } }
  }
  const load = async () => {
    // 先保证 pi 进程已切到这条会话（发送要用），再按会话文件版本决定是否复用上次读到的消息。
    const rpc = await ensureRpc()
    const messages = await messageCache.read(
      threadId,
      () => fileRevision(meta.ephemeral ? undefined : meta.sessionFile, stat),
      () => readPiMessages(rpc),
    )
    const turns = messagesToThread(meta, messages, session.userItemIds).turns
    // 用量只在轮次结束时推送，打开历史会话时向 pi 读一次当前上下文占用补上读数。
    const lastTurnId = scalarText(asRecord(turns.at(-1))?.id)
    if (!session.turnId && lastTurnId) reportContextUsage(lastTurnId)
    const latest = turns.at(-1)
    // 重启后历史条目的 ID 与实时的对不上，只看最后一轮是否停在半途；之后在 pi 里跑完过就不再标记。
    if (latest?.status === 'completed' && !session.turnId && lost?.() && stoppedMidway(messages)) {
      return [...turns.slice(0, -1), interruptTurn(latest)]
    }
    return turns
  }
  const saved = await (view === 'page'
    ? pages.read(threadId, params.cursor != null || method === 'thread/items/list', load)
    : load())
  touch()
  const turnId = session.turnId
  const activeIndex = activeHistoryTurnIndex(session, saved)
  // pi 会在轮次结束前将消息写入历史，当前轮只由实时轮次表示，避免把它作为已结束轮次分叉。
  const history = activeIndex < 0 ? saved : saved.slice(0, activeIndex)
  const latest = history.at(-1)
  const suggestion = session.promptSuggestion
  const turns = turnId ? [...history, buildTurn(turnId,
    session.state.order.map((id) => session.state.items[id]).filter(isRecord), 'inProgress')]
    : latest?.status === 'completed' && suggestion?.userItemId && historyTurnHasUserItem(latest, suggestion.userItemId)
      ? [...history.slice(0, -1), { ...latest, promptSuggestionTurnId: suggestion.turnId, promptSuggestion: suggestion.text }]
      : history
  if (method === 'thread/turns/list') return listHistoryTurns(threadId, turns, params)
  if (method === 'thread/items/list') return listHistoryItems(threadId, turns, params)
  const thread = { ...piThread(meta, turns, config), piExtensionUi: session.extensionUi ?? null }
  return { thread: turnId ? { ...thread, status: { type: 'active', activeFlags: [] } } : thread }
}

export async function readPiMessages(rpc: PiRpcProcess): Promise<unknown[]> {
  const response = await rpc.command('get_messages')
  const messages = asRecord(response.data)?.messages
  if (response.success !== true || !Array.isArray(messages)) {
    throw new AgentRpcError(-32603, '读取 pi 对话消息失败')
  }
  return messages
}

/** 最后一条是用户消息、工具结果或仍要调用工具的回复，说明这一轮没有跑完。 */
export function stoppedMidway(messages: readonly unknown[]): boolean {
  const last = asRecord(messages.at(-1))
  return last?.role === 'user' || last?.role === 'toolResult' || (last?.role === 'assistant' && last.stopReason === 'toolUse')
}

export function historyTurnHasUserItem(turn: Json, itemId: string): boolean {
  return Array.isArray(turn.items) && turn.items.some((item) => asRecord(item)?.id === itemId)
}

export function activeHistoryTurnIndex(session: PiHistorySession, turns: readonly Json[]): number {
  if (!session.turnId) return -1
  const openingUser = openingUserItemId(session.state)
  return openingUser ? turns.findIndex((turn) => historyTurnHasUserItem(turn, openingUser)) : -1
}

export function openingUserItemId(state: MapState): string | undefined {
  return state.order.find((id) => {
    const item = state.items[id]
    return item?.type === 'userMessage' && item.steering !== 'currentTurn'
  })
}

function sessionConfig(session: PiHistorySession): PiSessionConfig {
  const saved = session.meta.sessionFile && !session.meta.ephemeral
    ? readPiSessionConfig(session.meta.sessionFile)
    : { model: null, thinkingLevel: null }
  return { model: session.model ?? saved.model, thinkingLevel: session.thinkingLevel ?? saved.thinkingLevel }
}

/** pi 会话线程：字段名补齐为 v2，但归属标为 pi，不冒充 codex/claude。 */
/** config 为会话最近一次的模型（provider/id）与思考档位，供客户端恢复该会话的选择。 */
export function piThread(
  meta: SessionMeta & { sessionFile?: string },
  turns: Json[] = [],
  config: { model: string | null; thinkingLevel: string | null } = { model: null, thinkingLevel: null },
): Json {
  return {
    ...buildThread(meta, { modelProvider: 'pi', cliVersion: 'pi-rpc' }, turns, {
      model: config.model,
      reasoningEffort: config.thinkingLevel,
    }),
    path: meta.ephemeral ? null : meta.sessionFile ?? null,
    compactInstructions: true,
  }
}

export interface HistoryResult {
  thread: Json
  turns: Json[]
  items: V2Item[]
}

export type UserMessageIdentity = { id: string; clientId: string | null; steering?: SteerPlacement; checkpoint?: true; translated?: true; inserted?: true }

export function parsePiSteer(value: unknown): UserMessageIdentity | undefined {
  const entry = asRecord(value)
  // pi 重载后按下标重建轮次。只有原生时间戳和用户消息一一对应时，才复用开场消息 ID。
  if ((entry?.checkpoint === true || entry?.translated === true || entry?.inserted === true) && typeof entry.id === 'string' && entry.id.endsWith('-user')) {
    return { id: entry.id, clientId: scalarText(entry.clientId) || null,
      ...(entry.inserted === true ? { inserted: true } : {}), ...(entry.checkpoint === true ? { checkpoint: true } : {}), ...(entry.translated === true ? { translated: true } : {}) }
  }
  if (isSteerPlacement(entry?.steering) && typeof entry.id === 'string') {
    return { id: entry.id, clientId: scalarText(entry.clientId) || null, steering: entry.steering }
  }
}

/** get_messages 的完整历史 → v2 thread；按带文本或图片的用户消息切分 turns。 */
export function messagesToThread(
  meta: SessionMeta,
  messages: unknown[],
  userItemIds?: ReadonlyMap<string, UserMessageIdentity | null>,
): HistoryResult {
  const state = emptyMapState()
  type OpenTurn = { id: string; itemIds: string[]; error?: string; interrupted?: boolean }
  const open: OpenTurn[] = []
  let current: OpenTurn | null = null
  const uniqueUserIds = new Map<string, UserMessageIdentity | null>()
  if (userItemIds?.size) {
    for (const raw of messages) {
      const message = asRecord(raw)
      if (message?.role !== 'user') continue
      const timestamp = finite(message.timestamp)
      if (timestamp === null) continue
      const key = String(timestamp)
      const identity = userItemIds.get(key)
      // 时间戳相同的原生消息会各自保留，避免把两次发送合成一条。
      if (identity) uniqueUserIds.set(key, uniqueUserIds.has(key) ? null : identity)
    }
  }

  for (let index = 0; index < messages.length; index++) {
    const message = asRecord(messages[index])
    if (!message) continue
    const role = scalarText(message.role)
    const custom = role === 'custom' ? piCustomMessage(message) : undefined
    // 系统消息和未标为可见的扩展消息只用于模型上下文。
    const standalone = role === 'compactionSummary' || role === 'bashExecution'
    if (role !== 'user' && role !== 'assistant' && role !== 'toolResult' && !standalone && !custom) continue
    const echo = role === 'user' ? userEcho(message.content) : []
    if (role === 'user' && echo.length === 0) continue
    const timestamp = role === 'user' ? finite(message.timestamp) : null
    const identity = timestamp === null ? null : uniqueUserIds.get(String(timestamp))
    if (!current || (role === 'user' && identity?.steering !== 'currentTurn')) {
      current = { id: `turn-${meta.id}-${index}`, itemIds: [] }
      open.push(current)
    }
    const before = state.order.length
    if (custom) {
      recordItem(state, custom)
      current.itemIds.push(scalarText(custom.id))
      continue
    }
    if (role === 'user') {
      const item = userMessageContentItem(identity?.id ?? `${current.id}-user`, echo, identity?.clientId)
      if (identity?.inserted) item.sendMode = 'insert'
      if (identity?.steering) item.steering = identity.steering
      recordItem(state, item)
      current.itemIds.push(scalarText(item.id))
      continue
    }
    // 压缩与直接执行的命令归入当前轮：分叉按"除首轮外每轮以用户消息开头"定位边界。
    if (standalone) {
      const id = `${current.id}-item-${++state.nextItem}`
      let item: V2Item = { type: 'contextCompaction', id, status: 'completed' }
      if (role === 'bashExecution') {
        const exitCode = finite(message.exitCode) ?? (message.cancelled === true ? 1 : 0)
        item = commandExecutionItem(id, {
          command: scalarText(message.command),
          cwd: meta.cwd,
          status: exitCode === 0 && message.cancelled !== true ? 'completed' : 'failed',
          output: scalarText(message.output),
          exitCode,
        })
      }
      recordItem(state, item)
      current.itemIds.push(id)
      continue
    }
    if (role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : []
      for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
        const block = asRecord(blocks[blockIndex])
        if (!block) continue
        const type = scalarText(block.type)
        const id = `${current.id}-item-${++state.nextItem}`
        let item: V2Item | null = null
        if (type === 'text') item = agentMessageItem(id, scalarText(block.text), message.model)
        else if (type === 'thinking') item = reasoningItem(id, scalarText(block.thinking))
        else if (type === 'toolCall') {
          const toolCallId = scalarText(block.id) || `${current.id}-tool-${blockIndex}`
          item = piToolItem(id, scalarText(block.name) || 'tool', block.arguments ?? {}, meta.cwd)
          state.toolItems[toolCallId] = item
        }
        if (item) {
          recordItem(state, item)
          current.itemIds.push(id)
        }
      }
      state.totalUsage = addUsage(state.totalUsage, message.usage)
      // 出错的回复（如上游 429）没有内容块；不记下原因的话历史里只剩用户消息，看不出发生了什么。
      // pi 自动重试成功后以最后一条为准。用户中断的回复可能带 errorMessage，不算失败。
      current.interrupted = message.stopReason === 'aborted'
      if (!current.interrupted && (message.stopReason === 'error' || message.errorMessage)) {
        current.error = piErrorText(message.errorMessage) || 'pi assistant 消息出错'
      } else {
        delete current.error
      }
      continue
    }
    // toolResult：把对应 tool item 标为完成，不再额外产生 item。
    const toolCallId = scalarText(message.toolCallId)
    const existing = state.toolItems[toolCallId]
    if (existing) {
      const completed = piToolResult(existing, message, message.isError === true)
      state.toolItems[toolCallId] = completed
      recordItem(state, completed)
    }
    for (const id of state.order.slice(before)) current.itemIds.push(id)
  }

  const turns: Json[] = open.map((turn) => {
    // 中断时没拿到结果的工具不会再有结果，避免一直显示运行中。
    if (turn.interrupted) {
      for (const id of turn.itemIds) {
        const item = state.items[id]
        if (item?.status === 'inProgress') state.items[id] = { ...item, status: 'failed' }
      }
    }
    return buildTurn(
      turn.id,
      turn.itemIds.map((id) => state.items[id]).filter(isRecord),
      turn.interrupted ? 'interrupted' : turn.error ? 'failed' : 'completed',
      turn.error ?? null,
      'history',
    )
  })
  const items = state.order.map((id) => state.items[id]).filter(isRecord)
  return { thread: piThread(meta, turns), turns, items }
}
