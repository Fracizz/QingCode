import { t, translateMessage } from '../../protocol/src/i18n'
import type { AgentKind } from '../../protocol/src/messages'
import { agentLabel } from './agentLabels'
import type {
  Model,
  ModelListParams,
  ModelListResponse,
  SkillMetadata,
  SkillsListResponse,
  Thread,
  ThreadForkResponse,
  ThreadListResponse,
  ThreadReadResponse,
  ThreadResumeResponse,
  ThreadStartParams,
  ThreadStartResponse,
  ThreadItemsListResponse,
  ThreadTurnsListResponse,
  Turn,
  TurnInterruptResponse,
  TurnStartResponse,
  TurnSteerResponse,
  UserInput,
} from './codex-types'
import { CodexRpcError, type ClientRequestMap, type CodexRpc } from './rpc'
import { emptyState, loadRecentThreadHistory, loadThread } from './conversation'
import { isThreadOutcome } from './threadStatus'

export type CodexRpcLike = Pick<CodexRpc, 'request'>
export const THREAD_LIST_PAGE_SIZE = 40

// Claude 桥可额外指出已核对的空会话，供增量合并列表的客户端清理旧缓存。
type ListedThreads = ThreadListResponse & { emptySessionIds?: string[] }

export async function listThreads(
  rpc: CodexRpcLike,
  cwd?: string | string[] | null,
  limit?: number,
  options?: { archived?: boolean; signal?: AbortSignal; onPage?: (threads: Thread[]) => void; pageSize?: number },
): Promise<ListedThreads> {
  if (limit !== undefined && limit <= 0) return { data: [], nextCursor: null, backwardsCursor: null }
  const threads = new Map<string, Thread>()
  const empty = new Set<string>()
  const seenCursors = new Set<string>()
  let nextCursor: string | null = null
  let backwardsCursor: string | null = null
  do {
    options?.signal?.throwIfAborted()
    const size = Math.min(limit === undefined ? Infinity : limit - threads.size, options?.pageSize ?? Infinity)
    const page: ListedThreads = await rpc.request('thread/list', {
      ...(cwd === undefined ? {} : { cwd }),
      ...(Number.isFinite(size) ? { limit: size } : {}),
      ...(options?.archived === undefined ? {} : { archived: options.archived }),
      ...(nextCursor ? { cursor: nextCursor } : {}),
      sortKey: 'updated_at',
    })
    options?.signal?.throwIfAborted()
    if (!nextCursor) backwardsCursor = page?.backwardsCursor ?? null
    if (Array.isArray(page.emptySessionIds)) {
      for (const id of page.emptySessionIds) if (typeof id === 'string' && id) empty.add(id)
    }
    const added: Thread[] = []
    for (const thread of Array.isArray(page?.data) ? page.data : []) {
      if (thread?.id && !threads.has(thread.id)) {
        threads.set(thread.id, thread)
        if (options?.onPage) added.push(thread)
      }
      if (limit !== undefined && threads.size >= limit) break
    }
    if (added.length) options?.onPage?.(added)
    nextCursor = page?.nextCursor ?? null
    if (!nextCursor || seenCursors.has(nextCursor) || (limit !== undefined && threads.size >= limit)) break
    seenCursors.add(nextCursor)
  } while (nextCursor)
  for (const id of empty) if (threads.has(id)) empty.delete(id)
  return { data: [...threads.values()], nextCursor, backwardsCursor, ...(empty.size ? { emptySessionIds: [...empty] } : {}) }
}

export function startThread(
  rpc: CodexRpcLike,
  options: ThreadStartParams,
): Promise<ThreadStartResponse> {
  return rpc.request('thread/start', options)
}

export function isOversizeHistoryResponse(error: unknown): boolean {
  return error instanceof CodexRpcError && error.data === 'response_too_large'
}

const missingCodexHistoryPattern = /^(?:no rollout found for thread id |thread not loaded: )\S+$/
// i18n-ignore: 与 Claude、pi 桥返回的错误原文比较
const missingBridgeHistory: Readonly<Record<string, AgentKind>> = { '未找到 Claude 对话': 'claude', '未找到 pi 对话': 'pi' }
const archivedThreadPattern = /^session (\S+) is archived\.(?: Run `codex unarchive \1` to unarchive it first\.)?$/

// i18n-ignore: 随手机发送队列持久化，展示时翻译。
export const ARCHIVED_THREAD_ERROR = '对话已归档，请先恢复。'

/** 目标机的当前配置目录里找不到这条对话的历史，重试同一目标也无法恢复。返回报错的 Agent。 */
function missingHistoryAgent(error: unknown): AgentKind | undefined {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
  if (missingCodexHistoryPattern.test(message)) return 'codex'
  return Object.hasOwn(missingBridgeHistory, message) ? missingBridgeHistory[message] : undefined
}

export function isThreadHistoryMissing(error: unknown): boolean {
  return missingHistoryAgent(error) !== undefined
}

export function isArchivedThreadError(error: unknown): boolean {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
  return message === ARCHIVED_THREAD_ERROR || archivedThreadPattern.test(message.trim())
}

export function isActiveWriterError(error: unknown): boolean {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
  return /\bthread \S+ already has an active writer\b/i.test(message)
}

export function isThreadListTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error
  return message === 'Codex request timed out: thread/list'
}

/** daemon 拒绝只在终端运行的 Agent（Claude）的对话请求时返回的错误码。 */
export const CHAT_UNAVAILABLE_CODE = 'chat_unavailable'

const chatUnavailableText = (message: string) => /\bchat_unavailable\b/.test(message)
  || message.trim() === 'Claude 只能在终端中使用。' // i18n-ignore: 兼容只保留 daemon 原始文案的旧网关。

/** 错误码可能在顶层、JSON-RPC 的 data 里，或只出现在报错文本中。 */
export function isChatUnavailableError(err: unknown): boolean {
  if (typeof err === 'string') return chatUnavailableText(err)
  if (!err || typeof err !== 'object') return false
  const record = err as { code?: unknown; message?: unknown; data?: unknown }
  if (record.code === CHAT_UNAVAILABLE_CODE || record.data === CHAT_UNAVAILABLE_CODE) return true
  if (record.data && typeof record.data === 'object' && (record.data as { code?: unknown }).code === CHAT_UNAVAILABLE_CODE) return true
  return typeof record.message === 'string' && chatUnavailableText(record.message)
}

export function chatUnavailableMessage(): string {
  return t('当前模式仅支持终端。请在终端中新建或续接对话，或在电脑的终端设置中选择 SDK。')
}

export function describeThreadError(message: string): string {
  if (isChatUnavailableError(message)) return chatUnavailableMessage()
  if (isThreadListTimeout(message)) return t('加载对话列表超时')
  if (isArchivedThreadError(message)) return translateMessage(ARCHIVED_THREAD_ERROR)
  const missing = missingHistoryAgent(message)
  if (missing) {
    return t('当前 {agent} 找不到这条对话的历史。请确认目标主机和 {agent} 配置目录，或新建对话继续。', { agent: agentLabel(missing) })
  }
  return message
}

/** 打开失败横幅的文案，带上对话标题，方便确认是哪一条。 */
export function describeMissingThread(agent: AgentKind, title: string | null | undefined): string {
  const name = title?.trim()
  const label = agentLabel(agent)
  return name
    ? t('当前 {agent} 找不到「{title}」的历史。请确认目标主机和 {agent} 配置目录，或归档这条对话。', { agent: label, title: name })
    : t('当前 {agent} 找不到这条对话的历史。请确认目标主机和 {agent} 配置目录，或归档这条对话。', { agent: label })
}

function isUnmaterializedThread(error: unknown, thread: Thread): boolean {
  return (thread.status?.type === 'idle' || thread.status?.type === 'active') &&
    error instanceof CodexRpcError && error.code === -32600 &&
    error.message === `thread ${thread.id} is not materialized yet; thread/turns/list is unavailable before first user message`
}

/** 先监听再请求，避免快于 RPC 回执的通知丢失。 */
export async function startThreadCompaction(rpc: CodexRpc, threadId: string, instructions?: string): Promise<void> {
  let unsubscribe = () => {}
  let timer: ReturnType<typeof setTimeout> | undefined
  const started = new Promise<boolean>((resolve) => {
    unsubscribe = rpc.onNotification((note) => {
      if ((note.method === 'turn/started' || note.method === 'turn/completed' ||
        (note.method === 'item/started' && note.params.item.type === 'contextCompaction')) &&
        note.params.threadId === threadId) resolve(true)
    })
    timer = setTimeout(() => resolve(false), 30_000)
  })
  try {
    const params = instructions ? { threadId, instructions } : { threadId }
    await rpc.request('thread/compact/start', params)
    if (!(await started)) throw new Error(t('尚未收到压缩进度，请检查当前对话'))
  } finally {
    unsubscribe()
    clearTimeout(timer)
  }
}

async function withHistory<T extends { thread: Thread }>(
  rpc: CodexRpcLike,
  threadId: string,
  request: (metadataOnly: boolean) => Promise<T>,
  isCurrent?: () => boolean,
): Promise<T> {
  const checkCurrent = () => {
    if (isCurrent && !isCurrent()) throw new Error(t('已取消打开对话'))
  }
  try {
    return await request(false)
  } catch (error) {
    if (!isOversizeHistoryResponse(error)) throw error
    checkCurrent()
    const result = await request(true)
    if (result.thread?.id !== threadId) throw new Error(t('返回的对话与所选对话不一致，请重试'))
    if (result.thread.turns?.length) return result

    // 单页超限时缩小页长，保留命令输出、文件改动和其他完整条目。
    const turns = new Map<string, Turn>()
    const seenCursors = new Set<string>()
    let cursor: string | null = null
    let limit = 20
    for (;;) {
      checkCurrent()
      if (cursor) seenCursors.add(cursor)
      let page
      try {
        page = await rpc.request('thread/turns/list', {
          // 最后读取正在变化的最新轮次，缩短历史与实时事件重叠的时间。
          threadId, cursor, limit, sortDirection: 'asc', itemsView: 'full',
        })
      } catch (pageError) {
        if (pageError instanceof CodexRpcError && pageError.code === -32601) throw error
        if (!isOversizeHistoryResponse(pageError) || limit === 1) throw pageError
        limit = Math.max(1, Math.floor(limit / 2))
        continue
      }
      for (const turn of page.data) {
        if (!turns.has(turn.id)) turns.set(turn.id, turn)
      }
      cursor = page.nextCursor
      if (!cursor) break
      if (seenCursors.has(cursor)) throw new Error(t('对话历史分页未前进，请重试'))
    }
    checkCurrent()
    const history = [...turns.values()]
    let status = result.thread.status
    if (status?.type === 'active' && history.at(-1)?.status !== 'inProgress') {
      const latest = await rpc.request('thread/read', { threadId, includeTurns: false })
      if (latest.thread?.id === threadId) status = latest.thread.status
    }
    return { ...result, thread: { ...result.thread, turns: history, status } }
  }
}

export function resumeThread(
  rpc: CodexRpcLike,
  threadId: string,
  isCurrent?: () => boolean,
): Promise<ThreadResumeResponse> {
  return withHistory(rpc, threadId, (metadataOnly) => rpc.request(
    'thread/resume', metadataOnly ? { threadId, excludeTurns: true } : { threadId },
  ), isCurrent)
}

export function readThread(
  rpc: CodexRpcLike,
  threadId: string,
  isCurrent?: () => boolean,
): Promise<ThreadReadResponse> {
  return withHistory(rpc, threadId, (metadataOnly) => rpc.request(
    'thread/read', { threadId, includeTurns: !metadataOnly },
  ), isCurrent)
}

export type ThreadHistoryCursor =
  | { turns: string }
  | { turn: Turn; items: string; nextTurn: string | null }

/** short 减少首屏流量和渲染量；recent 用于补齐最近几轮。 */
export type HistoryPageMode = 'normal' | 'short' | 'recent'
const HISTORY_PAGE_TURNS: Record<HistoryPageMode, number> = { normal: 32, short: 8, recent: 4 }

export type ThreadHistoryPage = { turns: Turn[]; earlier: ThreadHistoryCursor | null }

function assertHistoryCurrent(isCurrent?: () => boolean): void {
  if (isCurrent && !isCurrent()) throw new Error(t('已取消加载对话历史'))
}

export async function readLatestEndedTurnId(
  rpc: CodexRpcLike,
  threadId: string,
  isCurrent?: () => boolean,
): Promise<string | null> {
  const seenCursors = new Set<string>()
  let cursor: string | null = null
  do {
    assertHistoryCurrent(isCurrent)
    let page: ThreadTurnsListResponse
    try {
      // 分叉只需要轮次 ID；大段命令输出和附件不应影响分叉点查找。
      page = await rpc.request('thread/turns/list', {
        threadId, cursor, limit: 8, sortDirection: 'desc', itemsView: 'notLoaded',
      })
    } catch (error) {
      if (cursor || !(error instanceof CodexRpcError) || error.code !== -32601) throw error
      assertHistoryCurrent(isCurrent)
      const { thread } = await readThread(rpc, threadId, isCurrent)
      assertHistoryCurrent(isCurrent)
      if (thread?.id !== threadId) throw new Error(t('返回的对话与所选对话不一致，请重试'))
      return thread.turns?.findLast((turn) => isThreadOutcome(turn.status))?.id ?? null
    }
    assertHistoryCurrent(isCurrent)
    const turn = page.data.find((turn) => isThreadOutcome(turn.status))
    if (turn) return turn.id
    cursor = page.nextCursor
    if (cursor && seenCursors.has(cursor)) throw new Error(t('对话历史分页未前进，请重试'))
    if (cursor) seenCursors.add(cursor)
  } while (cursor)
  return null
}

async function fitHistoryPage<T>(limit: number, request: (limit: number) => Promise<T>, isCurrent?: () => boolean): Promise<T> {
  for (;;) {
    assertHistoryCurrent(isCurrent)
    try {
      const page = await request(limit)
      assertHistoryCurrent(isCurrent)
      return page
    } catch (error) {
      if (!isOversizeHistoryResponse(error) || limit === 1) throw error
      limit = Math.floor(limit / 2)
    }
  }
}

async function readTurnItemsPage(
  rpc: CodexRpcLike,
  threadId: string,
  turn: Turn,
  cursor: string | null,
  nextTurn: string | null,
  isCurrent?: () => boolean,
): Promise<ThreadHistoryPage> {
  const page = await fitHistoryPage<ThreadItemsListResponse>(24, (limit) => rpc.request('thread/items/list', {
    threadId, turnId: turn.id, cursor, limit, sortDirection: 'desc',
  }), isCurrent)
  if (page.nextCursor && page.nextCursor === cursor) throw new Error(t('对话条目分页未前进，请重试'))
  return {
    turns: [{ ...turn, itemsView: 'full', items: page.data.map(({ item, completedAtMs }) =>
      item.completedAtMs == null && completedAtMs != null ? { ...item, completedAtMs } : item,
    ).reverse() }],
    earlier: page.nextCursor ? { turn, items: page.nextCursor, nextTurn } : nextTurn ? { turns: nextTurn } : null,
  }
}

export async function readThreadHistoryPage(
  rpc: CodexRpcLike,
  threadId: string,
  earlier: ThreadHistoryCursor | null,
  isCurrent?: () => boolean,
  pageMode: HistoryPageMode = 'normal',
  included?: ClientRequestMap['thread/resume']['result']['qingcodeHistoryPage'],
): Promise<ThreadHistoryPage> {
  if (earlier && 'items' in earlier) {
    return readTurnItemsPage(rpc, threadId, earlier.turn, earlier.items, earlier.nextTurn, isCurrent)
  }
  const cursor = earlier?.turns ?? null
  let page: ThreadTurnsListResponse
  try {
    const size = HISTORY_PAGE_TURNS[pageMode]
    page = await fitHistoryPage<ThreadTurnsListResponse>(size, async (limit) => {
      // 合并返回的首页也走同一套缩页、条目分页和旧版本降级。缩页后才再次发出请求。
      if (included && limit === size) {
        if ('error' in included) {
          const { message, code, data } = included.error
          throw new CodexRpcError(message, code, data)
        }
        return included.result
      }
      return rpc.request('thread/turns/list', { threadId, cursor, limit, sortDirection: 'desc', itemsView: 'full' })
    }, isCurrent)
  } catch (error) {
    if (!isOversizeHistoryResponse(error)) throw error
    // 超长轮次按条目向前读取，避免丢掉轮内的命令、改动或早期消息。
    assertHistoryCurrent(isCurrent)
    page = await rpc.request('thread/turns/list', { threadId, cursor, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' })
    assertHistoryCurrent(isCurrent)
    if (page.nextCursor && page.nextCursor === cursor) throw new Error(t('对话历史分页未前进，请重试'))
    const turn = page.data[0]
    if (!turn) throw error
    try {
      return await readTurnItemsPage(rpc, threadId, { ...turn, items: [] }, null, page.nextCursor, isCurrent)
    } catch (itemError) {
      if (itemError instanceof CodexRpcError && itemError.code === -32601) throw error
      throw itemError
    }
  }
  if (page.nextCursor && page.nextCursor === cursor) throw new Error(t('对话历史分页未前进，请重试'))
  return { turns: [...page.data].reverse(), earlier: page.nextCursor ? { turns: page.nextCursor } : null }
}

/** A disposable preview only. Never use it as a live snapshot or a paging boundary. */
export async function readHistoryPreview(rpc: CodexRpcLike, threadId: string) {
  const page = await rpc.request('qingcode/history/preview', { threadId })
  const turn = page.data[0]
  if (!turn || !isThreadOutcome(turn.status)) return
  const items = turn.items.filter(item => item.type === 'userMessage' || item.type === 'agentMessage')
  if (!items.length) return
  return loadThread(emptyState(), { id: threadId, turns: [{ ...turn, items }] }).threads[threadId]
}

export async function openThreadHistory(
  rpc: CodexRpcLike,
  threadId: string,
  mode: 'resume' | 'read',
  isCurrent?: () => boolean,
  pageMode: HistoryPageMode = 'normal',
  options: { includeFirstPage?: boolean; allowReadOnly?: boolean } = {},
): Promise<{ thread: Thread; earlier: ThreadHistoryCursor | null; readOnly?: true }> {
  assertHistoryCurrent(isCurrent)
  const hint = options.includeFirstPage ? { qingcodeHistoryPageSize: HISTORY_PAGE_TURNS[pageMode] } : {}
  const readMetadata = () => rpc.request('thread/read', { threadId, includeTurns: false, ...hint })
  let result: ClientRequestMap['thread/resume' | 'thread/read']['result']
  let missingRollout: CodexRpcError | undefined
  try {
    result = mode === 'resume'
      ? await rpc.request('thread/resume', { threadId, excludeTurns: true, ...hint })
      : await readMetadata()
  } catch (error) {
    if (mode !== 'resume' || !(error instanceof CodexRpcError) || error.code !== -32600 ||
        error.message !== `no rollout found for thread id ${threadId}`) throw error
    assertHistoryCurrent(isCurrent)
    // 首条消息落盘前，Codex 仍可读取已加载的对话并接受发送，但还无法按 ID 恢复历史。
    missingRollout = error
    result = await readMetadata()
  }
  assertHistoryCurrent(isCurrent)
  const raw = result?.thread
  if (raw?.id !== threadId) throw new Error(t('返回的对话与所选对话不一致，请重试'))
  // thread/resume 在外层回报会话的模型、强度与服务档位（快速）；Thread 没带时（如较早的 Codex）补进去，
  // 客户端据此恢复该会话的选择。serviceTier 不在 Thread 协议里，只作为客户端附加字段。
  const outer = 'model' in result ? (result as ThreadResumeResponse) : null
  const thread: Thread & { serviceTier?: string | null } = {
    ...raw,
    ...(!raw.model && outer?.model
      ? { model: outer.model, reasoningEffort: raw.reasoningEffort ?? outer.reasoningEffort ?? null }
      : {}),
    ...(outer && 'serviceTier' in outer ? { serviceTier: outer.serviceTier ?? null } : {}),
  }
  // 仅能展示只读历史的调用方可以复用这次验证读到的旧记录，不能据此认定已接回写入权。
  const access = () => {
    if (!missingRollout) return {}
    if (!options.allowReadOnly) throw missingRollout
    return { readOnly: true as const }
  }
  if (thread.turns?.length) return { thread, earlier: null, ...access() }
  const cursor = 'turnsBackwardsCursor' in result && typeof result.turnsBackwardsCursor === 'string'
    ? { turns: result.turnsBackwardsCursor } : null
  try {
    const page = await readThreadHistoryPage(rpc, threadId, cursor, isCurrent, pageMode,
      options.includeFirstPage ? result.qingcodeHistoryPage : undefined)
    const flags = access()
    let status = thread.status
    if (status?.type === 'active' && !page.turns.some((turn) => turn.status === 'inProgress')) {
      const latest = await rpc.request('thread/read', { threadId, includeTurns: false })
      assertHistoryCurrent(isCurrent)
      if (latest.thread?.id === threadId) status = latest.thread.status
    }
    return { thread: { ...thread, turns: page.turns, status }, earlier: page.earlier, ...flags }
  } catch (error) {
    assertHistoryCurrent(isCurrent)
    if (!cursor && isUnmaterializedThread(error, thread)) return { thread, earlier: null }
    // 只有 Codex 确认首条消息尚未保存，才把已加载的对话视为可继续发送。
    if (missingRollout && !options.allowReadOnly && error instanceof CodexRpcError && error.code === -32601) throw missingRollout
    // 老版本没有历史分页时，恢复已完成，仍可通过原本的读历史接口获取内容。
    if (!(error instanceof CodexRpcError) || error.code !== -32601) throw error
    const legacy = await readThread(rpc, threadId, isCurrent)
    assertHistoryCurrent(isCurrent)
    if (legacy.thread?.id !== threadId) throw new Error(t('返回的对话与所选对话不一致，请重试'))
    return { thread: legacy.thread, earlier: null, ...access() }
  }
}

export async function readSubagentThread(rpc: CodexRpcLike, threadId: string, isCurrent?: () => boolean) {
  const { thread, earlier } = await openThreadHistory(rpc, threadId, 'read', isCurrent)
  return {
    name: thread.agentNickname || thread.name || thread.agentRole,
    role: thread.agentRole,
    model: thread.model,
    task: thread.preview,
    view: loadRecentThreadHistory(emptyState(), thread, earlier, undefined).threads[threadId],
  }
}

export function setThreadName(rpc: CodexRpcLike, threadId: string, name: string): Promise<unknown> {
  return rpc.request('thread/name/set', { threadId, name })
}

export function archiveThread(rpc: CodexRpcLike, threadId: string): Promise<unknown> {
  return rpc.request('thread/archive', { threadId })
}

export function deleteThread(rpc: CodexRpcLike, threadId: string): Promise<unknown> {
  return rpc.request('thread/delete', { threadId })
}

/** 从会话历史分叉出一个新会话（Codex 的 thread/fork）；给出 lastTurnId 时只保留到该轮（含）。 */
export function forkThread(
  rpc: CodexRpcLike, threadId: string, lastTurnId?: string, options?: { ephemeral?: true; excludeTurns?: true; developerInstructions?: string },
): Promise<ThreadForkResponse> {
  return rpc.request('thread/fork', {
    threadId, ...(lastTurnId ? { lastTurnId } : {}),
    // Codex 的分页会话要求临时分支省略回包里的轮次，分支仍会继承模型上下文。
    ...(options?.ephemeral ? { ephemeral: true } : {}),
    ...(options?.ephemeral || options?.excludeTurns ? { excludeTurns: true } : {}),
    ...(options?.developerInstructions ? { developerInstructions: options.developerInstructions } : {}),
  })
}

/** Codex 拒绝用没有结束记录的轮次作分叉点。 */
export function isUnfinishedForkPoint(message: string): boolean {
  return /\blastTurnId '[^']*' identifies an in-progress turn\b/.test(message)
}

/** 错误在状态里保留原文，展示时换成说明，复制时仍能拿到原始错误。 */
export function errorDisplayText(message: string): string {
  if (isActiveWriterError(message)) {
    return t('对话被另一个 Codex 进程占用。请关闭原客户端中的对话，或退出原客户端后重试')
  }
  return isUnfinishedForkPoint(message)
    ? t('Codex 没有找到这一轮的结束记录，暂时不能从这里创建分支。请等这一轮结束后重试，或从更早的回复创建分支。')
    : translateMessage(message)
}

/**
 * 从最近结束的轮次继续已有历史。进程中途退出或由另一个 Codex 进程运行时，历史里显示已中断的轮次可能没有结束记录，
 * Codex 会拒绝用它作分叉点。此时省略分叉点再试一次，复制全部已保存的历史。lastTurnId 返回实际使用的分叉点。
 */
export async function forkLatestHistory(
  rpc: CodexRpcLike, threadId: string, lastTurnId?: string, options?: Parameters<typeof forkThread>[3],
): Promise<{ thread: ThreadForkResponse['thread']; lastTurnId?: string }> {
  try {
    const { thread } = await forkThread(rpc, threadId, lastTurnId, options)
    return { thread, lastTurnId }
  } catch (error) {
    if (!lastTurnId || !(error instanceof Error) || !isUnfinishedForkPoint(error.message)) throw error
    const { thread } = await forkThread(rpc, threadId, undefined, options)
    return { thread }
  }
}

/** turn/start 的覆盖项：对本次及之后的 turn 生效；未设置的字段不发送，沿用会话当前配置。 */
export type TurnOverrides = {
  model?: string | null
  effort?: string | null
  serviceTier?: string | null
}

// Persisted queues retain the localized message, including entries from older daemons.
export function isQueuedTranslationFailure(message?: string): boolean {
  return !!message && /^(?:翻译失败，未发送。|Translation failed\. Message not sent\.)/.test(message)
}

export function sendText(
  rpc: CodexRpcLike,
  threadId: string,
  text: string,
  overrides: TurnOverrides = {},
): Promise<TurnStartResponse> {
  return sendInput(rpc, threadId, [{ type: 'text', text, text_elements: [] }], overrides)
}

/** 发送任意组合的用户输入（文本、图片、附件文件、技能）。 */
export function sendInput(
  rpc: CodexRpcLike,
  threadId: string,
  input: UserInput[],
  overrides: TurnOverrides = {},
  clientUserMessageId?: string,
  skipTranslation = false,
  insert = false,
): Promise<TurnStartResponse> {
  const extra: TurnOverrides = {}
  if (overrides.model) extra.model = overrides.model
  if (overrides.effort) extra.effort = overrides.effort
  if (overrides.serviceTier !== undefined) extra.serviceTier = overrides.serviceTier
  return rpc.request('turn/start', { threadId, input, ...extra, ...(insert && { qingcodeInsert: true }), ...(skipTranslation && { qingcodeSkipTranslation: true }), ...(clientUserMessageId ? { clientUserMessageId } : {}) })
}

export function steerTurn(
  rpc: CodexRpcLike,
  threadId: string,
  expectedTurnId: string,
  input: UserInput[],
  clientUserMessageId?: string,
): Promise<TurnSteerResponse> {
  return rpc.request('turn/steer', { threadId, expectedTurnId, input, ...(clientUserMessageId ? { clientUserMessageId } : {}) })
}

/**
 * 拉取全部可见模型（自动翻页，最多 10 页防止服务端游标异常导致死循环）。
 * refresh 是 QingCode 扩展参数，只发给 pi 桥接层：让它换新进程重读目标机上的模型配置。
 */
export async function listModels(rpc: CodexRpcLike, options: { refresh?: boolean } = {}): Promise<Model[]> {
  const models: Model[] = []
  let cursor: string | null = null
  for (let page = 0; page < 10; page++) {
    const params = cursor ? { cursor } : options.refresh && page === 0 ? { refresh: true } as ModelListParams : {}
    const result: ModelListResponse = await rpc.request('model/list', params)
    models.push(...(Array.isArray(result?.data) ? result.data : []))
    cursor = result?.nextCursor ?? null
    if (!cursor) break
  }
  return models
}

export function interruptTurn(
  rpc: CodexRpcLike,
  threadId: string,
  turnId: string,
): Promise<TurnInterruptResponse> {
  return rpc.request('turn/interrupt', { threadId, turnId })
}

/**
 * 列出 cwd 下可用的技能（用户级 + 项目级）；服务端不支持时由调用方兜底为空。
 * Codex 和 Claude SDK 桥都按 cwd 缓存首次结果，forceReload 才会重新扫描，否则看不到之后加入的技能。
 */
export async function listSkills(rpc: CodexRpcLike, cwd?: string | null, forceReload = false): Promise<SkillMetadata[]> {
  const result: SkillsListResponse = await rpc.request('skills/list', { ...(cwd ? { cwds: [cwd] } : {}), ...(forceReload ? { forceReload } : {}) })
  const seen = new Set<string>()
  const skills: SkillMetadata[] = []
  for (const entry of Array.isArray(result?.data) ? result.data : []) {
    for (const skill of Array.isArray(entry?.skills) ? entry.skills : []) {
      if (!skill?.name || skill.enabled === false || seen.has(skill.name)) continue
      seen.add(skill.name)
      skills.push(skill)
    }
  }
  return skills
}
