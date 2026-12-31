import type { ThreadStatus } from '../../../../vendor/codex-protocol/ts/v2/ThreadStatus'
import { isImageOnlyTitle } from '@qn/protocol'
import { asRecord, buildTurn, scalarText, type Json, type SessionMeta, type V2Item, type V2Notification } from '../agentV2'
import type { ArchiveStore } from '../archiveStore'
import { historyReadMode, listHistoryItems, listHistoryTurns, type HistoryPageCache } from '../historyPages'
import { nativeAgentCwd } from '../workspace/paths'
import type { ContextWindowStore } from './contextWindows'
import { claudeHistoryPreview, claudeImageTitleText, lastContextUsage, lastReplyModel, sessionInfoToMeta, sessionMessagesToThread, threadListResponse, type ClaudeSteerHistory } from './history'
import { liveItems, type MapState } from './items'
import { threadModelConfig, type ClaudeSettings } from './models'
import type { ClaudeSessionBindings } from './sessionBindings'
import type { ClaudeSessionReader } from './sessionReader'
import { withActivity } from './sidechain'
import { buildClaudeThread } from './thread'

export interface ClaudeHistorySession {
  nativeId: string
  meta: SessionMeta
  turnId: string | null
  /** 当前轮次写进 SDK 历史的消息 UUID，读历史时据此认出本轮内容。 */
  liveMessageIds: Set<string>
  /** SDK 的建议没有 turnId，按同一流中紧邻的成功结果补上。 */
  promptSuggestion?: { turnId: string; text?: string }
  /** 轮次 → 开启它的用户消息 UUID，即该轮开始前的文件检查点。 */
  turnStartIds: Map<string, string>
  pendingSteers: Map<string, { item: V2Item; turnId: string }>
  steerHistory: Map<string, ClaudeSteerHistory>
  state: MapState
  /** 当前 query 已生效的模型/推理强度；null 表示沿用 Claude 自身配置。 */
  settings: ClaudeSettings
  /** 历史里最近一次回复的模型；读过历史后才有，用于没有显式覆盖时回报会话模型。 */
  historyModel?: string | null
}

// 跟随当前配置目录的元数据缓存。只复用文件大小和毫秒修改时间都未变的检查结果。
type ListedMeta = SessionMeta & { historyCheck?: { size: number; modified: number; preview: string | null }
  /** 代替图片空标题的正文。首条正文不会再变，找到后一直沿用。 */
  imageTitle?: { size: unknown; modified: unknown; text: string }
}

async function readListPreview(
  reader: ClaudeSessionReader, info: unknown, meta: ListedMeta, nativeId: string, previous?: ListedMeta,
): Promise<string | null> {
  const record = asRecord(info)
  const size = record?.fileSize
  const modified = record?.lastModified
  const cached = previous?.historyCheck
  if (cached && previous.cwd === meta.cwd && cached.size === size && cached.modified === modified) {
    meta.historyCheck = cached
    return cached.preview
  }
  try {
    const preview = claudeHistoryPreview(await reader.getSessionMessages(nativeId, { dir: meta.cwd }))
    if (typeof size === 'number' && typeof modified === 'number') meta.historyCheck = { size, modified, preview }
    return preview
  } catch {
    // 读不到时保留入口，下次刷新再核对。
    return ''
  }
}

/** Claude 给图片消息生成的标题常常只有 `Image`，彼此重名又说明不了内容，改用图片后面的正文。 */
async function replaceImageTitle(
  reader: ClaudeSessionReader, info: unknown, meta: ListedMeta, nativeId: string, previous?: ListedMeta,
): Promise<void> {
  if (!isImageOnlyTitle(meta.name?.trim() || meta.preview || '')) return
  const { fileSize: size, lastModified: modified } = asRecord(info) ?? {}
  const cached = previous?.cwd === meta.cwd ? previous.imageTitle : undefined
  if (cached && (cached.text || (cached.size === size && cached.modified === modified))) meta.imageTitle = cached
  else {
    try {
      meta.imageTitle = { size, modified, text: claudeImageTitleText(await reader.getSessionMessages(nativeId, { dir: meta.cwd })) }
    } catch {
      // 读不到时沿用原标题，下次刷新再试。
      return
    }
  }
  if (!meta.imageTitle.text) return
  delete meta.name
  meta.preview = meta.imageTitle.text
}

export async function listClaudeThreads(
  params: Json,
  cwd: string | undefined,
  reader: ClaudeSessionReader,
  known: Map<string, ListedMeta>,
  archives: ArchiveStore,
  statusOf: (id: string) => ThreadStatus,
  bindings: ClaudeSessionBindings,
): Promise<Json> {
  const limit = typeof params.limit === 'number' && Number.isSafeInteger(params.limit) && params.limit > 0
    ? params.limit : undefined
  const dirs = Array.isArray(params.cwd)
    ? [...new Set(params.cwd.filter((dir): dir is string => typeof dir === 'string' && dir.length > 0)
      .map((dir) => nativeAgentCwd(dir)))]
    : [cwd || undefined]
  // 与 Codex 的 thread/list 一致：archived=true 只列归档，否则排除归档。
  const archived = params.archived === true
  const listDir = async (dir: string | undefined) => {
    const listed: ListedMeta[] = []
    const empty = new Set<string>()
    const seen = new Set<string>()
    const pending = new Map<string, SessionMeta>()
    let offset = 0
    for (;;) {
      const infos = await reader.listSessions({
        dir, limit, ...(offset ? { offset } : {}), ...(Array.isArray(params.cwd) ? { includeWorktrees: false } : {}),
      })
      const before = seen.size
      for (const info of infos) {
        const meta: ListedMeta = sessionInfoToMeta(info, dir ?? process.cwd())
        if (!meta.id || seen.has(meta.id)) continue
        seen.add(meta.id)
        const id = bindings.listedId(meta.id)
        if (!id) {
          // SDK 在新提问落盘前尚未列出新会话。保留对话入口，不复用旧正文。
          const original = bindings.get(meta.id)
          if (original?.nativeId && !seen.has(original.nativeId) && archives.has(meta.id) === archived) {
            pending.set(meta.id, { id: meta.id, cwd: original.cwd, name: original.name, createdAt: original.createdAt,
              updatedAt: meta.updatedAt, preview: '' })
          }
          continue
        }
        const nativeId = meta.id
        const binding = bindings.get(id)
        if (binding) {
          meta.id = id
          meta.createdAt = binding.createdAt ?? meta.createdAt
          meta.name ??= binding.name
          pending.delete(id)
        }
        const previous = known.get(meta.id)
        known.set(meta.id, meta)
        if (archives.has(meta.id) !== archived) continue
        if (!archived && !meta.name?.trim() && !meta.preview && statusOf(meta.id).type !== 'active') {
          const preview = await readListPreview(reader, info, meta, nativeId, previous)
          if (preview === null && statusOf(meta.id).type !== 'active') {
            empty.add(meta.id)
            continue
          }
          meta.preview = preview ?? ''
        }
        await replaceImageTitle(reader, info, meta, nativeId, previous)
        listed.push(meta)
      }
      // 工作台只取最近一批，不能让过滤掉的空记录挤走更早的对话。
      if (!limit || archived || listed.length >= limit || infos.length < limit || seen.size === before) break
      offset += infos.length
    }
    listed.push(...pending.values())
    return { listed, empty }
  }
  // 手机工作台一次查多个项目目录，各目录互不依赖，并行读取。
  const results = await Promise.all(dirs.map(listDir))
  const metas = new Map<string, SessionMeta>()
  const emptySessionIds = new Set<string>()
  for (const { listed, empty } of results) {
    for (const meta of listed) if (!metas.has(meta.id)) metas.set(meta.id, meta)
    for (const id of empty) emptySessionIds.add(id)
  }
  for (const id of metas.keys()) emptySessionIds.delete(id)
  const response = threadListResponse([...metas.values()], limit, statusOf)
  // 手机工作台合并增量结果，只能清理明确核对过的旧占位。
  if (emptySessionIds.size) response.emptySessionIds = [...emptySessionIds]
  return response
}

interface HistoryContext {
  readMessages(): ReturnType<ClaudeSessionReader['getSessionMessages']>
  pages: HistoryPageCache
  status(): ThreadStatus
  contextWindows: ContextWindowStore
  notify(notification: V2Notification): void
}

export async function readClaudeThread(
  method: string,
  params: Json,
  threadId: string,
  session: ClaudeHistorySession,
  { readMessages, pages, status, contextWindows, notify }: HistoryContext,
): Promise<Json> {
  const view = historyReadMode(method, params)
  const load = async () => {
    const messages = await readMessages()
    session.historyModel = lastReplyModel(messages)
    // 进行中的轮次由实时条目提供：历史按另一套 ID 解析同样的内容，混在一起客户端会显示两遍。
    const liveStart = session.turnId
      ? messages.findIndex((message) => session.liveMessageIds.has(scalarText(asRecord(message)?.uuid))) : -1
    // After a compaction inside the running turn, the saved summary repeats the live row.
    const liveCompacted = !!session.turnId && Object.values(session.state.items).some((item) =>
      item.type === 'contextCompaction' && item.status === 'completed')
    const history = sessionMessagesToThread({ ...session.meta, nativeId: session.nativeId },
      (liveStart < 0 ? messages : messages.slice(0, liveStart))
        .filter((message) => !session.pendingSteers.has(scalarText(asRecord(message)?.uuid)) &&
          !(liveCompacted && asRecord(message)?.isCompactSummary === true)),
      {}, session.state.taskNotifications.deliveryIds, session.steerHistory)
    // 续用的会话从历史认回已有任务，之后只带 ID 的 TaskUpdate 才能对上。
    if (!session.turnId && session.state.plan.tasks.size === 0) session.state = { ...session.state, plan: history.plan }
    // 历史轮次 ID 按下标生成，压缩后会错位；记下发给客户端时对应的消息，回滚按它定位。
    for (const point of history.forkPoints) {
      if (point.promptMessageId) session.turnStartIds.set(point.turnId, point.promptMessageId)
    }
    // 用量只在轮次进行中推送，打开历史会话时用最近一次回复的 usage 补上占用读数。
    const last = session.turnId ? null : lastContextUsage(messages)
    const lastTurnId = scalarText(asRecord(history.turns.at(-1))?.id)
    if (last && lastTurnId) {
      notify({ method: 'thread/tokenUsage/updated', params: {
        threadId,
        turnId: lastTurnId,
        tokenUsage: { total: last, last, estimated: true,
          modelContextWindow: session.state.contextWindow ?? contextWindows.lookup(threadId, session.historyModel, last.totalTokens) },
      } })
    }
    const latest = history.turns.at(-1)
    const latestMessageId = history.forkPoints.at(-1)?.lastMessageId
    // 历史和实时的轮次 ID 不同。用 SDK 消息 UUID 对齐，也让刚打开的客户端能接收稍后发出的建议。
    if (latest?.status === 'completed' && latestMessageId && session.liveMessageIds.has(latestMessageId) &&
      session.promptSuggestion) latest.promptSuggestionTurnId = session.promptSuggestion.turnId
    return withActivity(history.turns, session.state.sidechains)
  }
  // 没有本进程的显式覆盖时，回报历史里最近一次回复的模型，客户端据此恢复该会话的选择。
  const configOf = () => {
    const config = threadModelConfig(session.settings)
    return config.model ? config : { ...config, model: session.historyModel ?? null }
  }
  if (view === 'metadata') {
    if (!session.settings.model && session.historyModel == null && !session.meta.ephemeral) {
      await pages.read(threadId, false, load, true).catch(() => undefined)
    }
    return { thread: { ...buildClaudeThread(session.meta, [], configOf()), status: status(), historyMode: 'paginated' } }
  }
  const saved = await (view === 'page'
    ? pages.read(threadId, params.cursor != null || method === 'thread/items/list', load)
    : load())
  const active = session.turnId
  const plan = session.state.turnPlan
  const suggestion = session.promptSuggestion
  const latest = saved.at(-1)
  const turns = active ? [...saved, {
    ...buildTurn(active, liveItems(session.state), 'inProgress'),
    ...(plan ? { plan: { explanation: null, plan } } : {}),
  }] : suggestion?.text && latest?.promptSuggestionTurnId === suggestion.turnId
    ? [...saved.slice(0, -1), { ...latest, promptSuggestion: suggestion.text }] : saved
  if (method === 'thread/turns/list') return listHistoryTurns(threadId, turns, params)
  if (method === 'thread/items/list') return listHistoryItems(threadId, turns, params)
  return { thread: { ...buildClaudeThread(session.meta, turns, configOf()), status: status() } }
}
