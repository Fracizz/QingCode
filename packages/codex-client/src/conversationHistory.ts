import type { Thread } from './codex-types'
import type { ThreadHistoryCursor, ThreadHistoryPage } from './api'
import { itemViewFromRaw, mergeItemView, mergeSubagentHistory } from './conversationItems'
import { arrayOf, asRecord, idValue, optionalNumber, parsePiExtensionUi, scalarText } from './conversationPayload'
import { emptyState, ownThread, statusFromActivity, turnMeta, withThread, type ConversationState, type ItemView, type LoadableThread, type ThreadView } from './conversationState'
import { parsePlan, type PlanView } from './plan'
import { isTimedItem, withStepTiming } from './stepTiming'
import { subagentThreadMetadata } from './subagents'
import { isThreadOutcome, threadActivityFromStatus, type ThreadOutcome } from './threadStatus'

/** 重新加载历史时，把本机插入的提示放回它所在的用户消息之前；找不到那条消息就丢弃。 */
function restoreNotices(previous: readonly ItemView[] | undefined, items: ItemView[]): ItemView[] {
  const notices = previous?.filter((item): item is Extract<ItemView, { kind: 'notice' }> => item.kind === 'notice' && !item.persistent)
  if (!notices?.length) return items
  const out: ItemView[] = []
  const placed = new Set<string>()
  for (const item of items) {
    if (item.kind === 'user') {
      for (const notice of notices) {
        if (!placed.has(notice.id) && (notice.anchor === item.id || notice.anchor === item.clientId)) {
          out.push(notice)
          placed.add(notice.id)
        }
      }
    }
    if (item.kind !== 'notice' || !placed.has(item.id)) out.push(item)
  }
  // Agent 实时通知不属于原生历史；重读时保留当前客户端已经收到的内容。
  for (const item of notices) if (item.tone && !placed.has(item.id)) out.push(item)
  return out
}

/** 历史里的改动按工具参数推算，覆盖写入也显示成新建。实时收到过真实补丁时，类型和内容都以它为准。 */
function withRecordedChanges(item: ItemView, seen: ItemView | undefined): ItemView {
  if (item.kind !== 'fileChange' || seen?.kind !== 'fileChange') return item
  const changes = new Map(seen.changes.flatMap((change) => change.authoritativeDiff ? [[change.path, change]] : []))
  return changes.size ? { ...item, changes: item.changes.map((change) => changes.get(change.path) ?? change) } : item
}

export function loadThread(s: ConversationState, thread: LoadableThread): ConversationState {
  const wrapper = asRecord(thread as unknown)
  const raw = (wrapper && asRecord(wrapper.thread)) ?? wrapper
  if (!raw) return s
  const id = idValue(raw.id)
  if (!id) return s

  const previous = ownThread(s, id)
  const reportedActivity = threadActivityFromStatus(raw.status)
  let status = statusFromActivity(reportedActivity)
  let activeTurnId: string | null = status === 'idle' ? null : previous?.activeTurnId ?? null
  // 历史一次性构建索引，避免每条条目都扫描并复制已加载的消息。
  const items = new Map<string, ItemView>()
  const replyTimes = new Map<string, number>()
  // Claude 和 pi 的历史不带步骤计时和真实补丁，沿用本次打开期间收到的。
  const recorded = new Map<string, ItemView>()
  for (const item of previous?.items ?? []) {
    if (item.kind === 'agent' && item.completedAtMs) replyTimes.set(item.id, item.completedAtMs)
    else if (isTimedItem(item) || item.kind === 'fileChange') recorded.set(item.id, item)
  }
  // 沿用实时记下的计时：历史里的时间戳可能缺失或只有秒级。
  const turns = new Map(previous?.turns?.map((turn) => [turn.id, turn]))
  const appendItems = (rawItems: unknown[], streaming: boolean, startedAt?: number | null) =>
    rawItems.map((rawItem, index) => {
      const timestamp = index === 0 && startedAt ? startedAt * 1000 : undefined
      // 历史里进行中的轮次只有最后一条可能还在输出，否则已完成的回复会一直挂着流式光标。
      const read = itemViewFromRaw(rawItem, index, streaming && index === rawItems.length - 1, timestamp)
      const seen = recorded.get(read.id)
      const candidate = withRecordedChanges(withStepTiming(read, seen), seen)
      if (candidate.kind === 'agent' && candidate.completedAtMs === undefined) {
        const recorded = replyTimes.get(candidate.id)
        if (recorded !== undefined) {
          candidate.completedAtMs = recorded
          candidate.streaming = false
        }
      }
      const existing = items.get(candidate.id)
      items.set(candidate.id, existing ? mergeItemView(existing, candidate) : candidate)
      return candidate.id
    })

  // 清单只挂在发生变化的轮次上，按轮次顺序取最后一份。
  let historyPlan: PlanView | undefined
  // 只看最后一轮：历史里早先失败、之后又成功的轮次不该让整个会话显示为失败。
  let lastTurnError: string | undefined
  let lastTurnOutcome: ThreadOutcome | undefined
  let lastTurnId = ''
  let lastTurnSuggestion = ''
  for (const turnValue of arrayOf(raw.turns)) {
    const turn = asRecord(turnValue)
    lastTurnOutcome = isThreadOutcome(turn?.status) ? turn.status : undefined
    lastTurnError = lastTurnOutcome === 'failed' ? 'Turn failed' : undefined
    lastTurnSuggestion = scalarText(turn?.promptSuggestion).trim()
    const turnStreaming = scalarText(turn?.status) === 'inProgress'
    if (turnStreaming) {
      status = 'running'
      activeTurnId = idValue(turn?.id) || activeTurnId
    }
    if (!turn) continue
    const turnId = idValue(turn.id)
    lastTurnId = turnId
    historyPlan = parsePlan(turn.plan, turnId) ?? historyPlan
    const itemIds = appendItems(arrayOf(turn.items), turnStreaming, optionalNumber(turn.startedAt))
    if (turnId) {
      const meta = turnMeta(turns.get(turnId), turnId, { record: turn, itemIds })
      turns.set(turnId, meta)
      if (lastTurnOutcome === 'failed') lastTurnError = meta.error ?? lastTurnError
    }
  }

  if (!items.size) appendItems(arrayOf(raw.items), false)

  const next: ThreadView = {
    id,
    status,
    activeTurnId,
    items: restoreNotices(previous?.items, [...items.values()]),
    pendingApprovals: previous?.pendingApprovals ?? [],
  }
  if (previous?.acknowledgedTurnId) next.acknowledgedTurnId = previous.acknowledgedTurnId
  const subagent = subagentThreadMetadata(raw) ?? previous?.subagent
  if (subagent) next.subagent = subagent
  // thread/read 不回报服务档位，沿用之前 thread/resume 记下的值。
  const serviceTier = 'serviceTier' in raw
    ? (typeof raw.serviceTier === 'string' && raw.serviceTier ? raw.serviceTier : null)
    : (previous?.lastTurnConfig ?? previous?.savedConfig)?.serviceTier
  const savedConfig = typeof raw.model === 'string' && raw.model
    ? {
        model: raw.model,
        effort: typeof raw.reasoningEffort === 'string' && raw.reasoningEffort ? raw.reasoningEffort : null,
        ...(serviceTier !== undefined ? { serviceTier } : {}),
      }
    : previous?.savedConfig
  if (savedConfig) next.savedConfig = savedConfig
  // 历史回报了模型时它就是最新配置（可能已被另一端改过），本机上一轮的记录不再作为比较基准。
  if (previous?.lastTurnConfig && !(typeof raw.model === 'string' && raw.model)) next.lastTurnConfig = previous.lastTurnConfig
  // daemon 在打开会话的响应里附上最近一次上报的用量（Codex 协议的 Thread 没有这个字段），它比本机旧读数新。
  const reportedUsage = raw.tokenUsage
  if (reportedUsage != null && typeof reportedUsage === 'object') next.tokenUsage = reportedUsage
  else if (previous?.tokenUsage !== undefined) next.tokenUsage = previous.tokenUsage
  // 历史响应也可能带有 daemon 保留的累计快照，后续单次用量更新不能把它丢掉。
  const sessionUsage = asRecord(asRecord(reportedUsage)?.sessionUsage) ?? previous?.sessionUsage
  if (sessionUsage) next.sessionUsage = sessionUsage
  if (raw.claudeFirstTurnReset === true) next.claudeFirstTurnReset = true
  if (raw.compactInstructions === true) next.compactInstructions = true
  next.piExtensionUi = 'piExtensionUi' in raw ? parsePiExtensionUi(raw.piExtensionUi) : previous?.piExtensionUi
  // Codex 历史不带清单、分页可能不含最新清单：没读到时沿用已知的。
  const plan = historyPlan ?? previous?.plan
  if (plan) next.plan = plan
  if (previous?.backgroundTasks) next.backgroundTasks = previous.backgroundTasks
  if (turns.size || previous?.turns) next.turns = [...turns.values()]
  if (status === 'running') {
    next.activity = reportedActivity === 'pending' || reportedActivity === 'input' ? reportedActivity : 'running'
    // 刚打开的运行中会话不知道此前多久没有进展，从现在算起，避免误报。
    next.lastProgressAtMs = (activeTurnId && previous?.activeTurnId === activeTurnId ? previous.lastProgressAtMs : undefined) ?? Date.now()
    if (activeTurnId && previous?.activeTurnId === activeTurnId) {
      next.error = previous.error
      next.retry = previous.retry
    }
  } else {
    next.activity = reportedActivity === 'failed' ? 'failed' : lastTurnOutcome ?? reportedActivity ?? 'idle'
  }
  if (status === 'idle' && lastTurnError) {
    next.status = 'error'
    next.error = lastTurnError
  } else if (status === 'error') next.error = lastTurnError ?? previous?.error ?? 'Thread error'
  const suggestion = previous?.promptSuggestion
  if (next.status === 'idle' && lastTurnId && lastTurnOutcome === 'completed') {
    if (lastTurnSuggestion) next.promptSuggestion = { turnId: lastTurnId, text: lastTurnSuggestion }
    else if (suggestion) {
      const latest = turns.get(lastTurnId)
      const lastItem = turns.get(suggestion.turnId)?.itemIds.at(-1)
      if (lastTurnId === suggestion.turnId || latest?.promptSuggestionTurnId === suggestion.turnId ||
        (lastItem && latest?.itemIds.includes(lastItem))) next.promptSuggestion = suggestion
    }
  }
  return { threads: { ...s.threads, [id]: next } }
}

function isUnfinished(item: ItemView): boolean {
  if (item.kind === 'agent' || item.kind === 'reasoning') return item.streaming
  return 'status' in item && item.status === 'inProgress'
}

export function loadRecentThreadHistory(
  s: ConversationState,
  thread: Thread,
  earlier: ThreadHistoryCursor | null,
  before: ThreadView | undefined,
  { preserveEarlier = false }: { preserveEarlier?: boolean } = {},
): ConversationState {
  const loaded = loadThread(s, thread)
  const live = ownThread(s, thread.id)
  const recent = loaded.threads[thread.id]!
  const next = { ...recent, historyCursor: earlier }
  // 近期页不完整时，找出它在已显示内容里的起点。完全对不上说明离开期间的新内容超过一页，两段之间有缺口。
  const shown = new Map(earlier ? before?.items.map((item, index) => [item.id, index]) : undefined)
  const overlap = recent.items.find((item) => shown.has(item.id))
  const gap = shown.size > 0 && recent.items.length > 0 && !overlap
  const leading = new Set(before?.items.slice(0, gap ? undefined : overlap ? shown.get(overlap.id) : 0).map(({ id }) => id))
  if (live) {
    const activeItems = live.activeTurnId && live.activeTurnId === recent.activeTurnId
      ? new Set(live.turns?.find((turn) => turn.id === live.activeTurnId)?.itemIds) : undefined
    const oldItems = new Map(before?.items.map((item) => [item.id, item]))
    const available = new Set(recent.items.map((item) => item.id))
    const changed = live.items.filter((item) => (item.kind === 'user' && item.pending) || oldItems.get(item.id) !== item ||
      (activeItems?.has(item.id) && !available.has(item.id)))
    // 早于近期页的条目不能接到末尾。相接时由下方的旧前缀或上翻补回，有缺口时只留仍在输出的条目。
    const older = changed.filter((item) => leading.has(item.id) && !available.has(item.id) && !(item.kind === 'user' && item.pending))
    const dropped = new Set(older)
    const latest = older.length ? changed.filter((item) => !dropped.has(item)) : changed
    if (latest.length) next.items = mergeSubagentHistory(recent.items, latest, before?.items ?? [])
    if (gap) {
      const unfinished = older.filter(isUnfinished)
      if (unfinished.length) next.items = [...unfinished, ...next.items]
      // 缺口两侧的轮次不连续，上翻时再按顺序接回更早的轮次。
      const known = new Set(before?.turns?.map(({ id }) => id))
      const included = new Set([...(thread.turns ?? []).map(({ id }) => id), next.activeTurnId])
      next.turns = next.turns?.filter(({ id }) => included.has(id) || !known.has(id))
    }
    // 读历史期间收到的清单比历史新。
    if (live.plan && live.plan !== before?.plan) next.plan = live.plan
    if (live.piExtensionUi !== before?.piExtensionUi) next.piExtensionUi = live.piExtensionUi
    if (live.promptSuggestion !== before?.promptSuggestion) {
      if (live.promptSuggestion) next.promptSuggestion = live.promptSuggestion
      else delete next.promptSuggestion
    } else if (next.promptSuggestion) {
      // 读历史期间可能已开始新一轮，旧快照不能恢复上一轮的建议。
      const liveTurnId = live.turns?.at(-1)?.id
      const suggestedTurn = next.turns?.find((turn) => turn.id === next.promptSuggestion?.turnId)
      if (liveTurnId && liveTurnId !== before?.turns?.at(-1)?.id &&
        liveTurnId !== suggestedTurn?.id && liveTurnId !== suggestedTurn?.promptSuggestionTurnId) delete next.promptSuggestion
    }
    if (live !== before && (live.status !== before?.status || live.activeTurnId !== before?.activeTurnId ||
        live.activity !== before?.activity || live.error !== before?.error || live.retry !== before?.retry)) {
      const { status, activeTurnId, activity, error, retry } = live
      Object.assign(next, { status, activeTurnId, activity, error, retry })
    }
    // 实时请求卡片也会显示等待，确认回答后 activity 可能仍是 running。旧历史不能恢复同轮的等待标记。
    if (live.activity === 'running' && recent.activeTurnId === live.activeTurnId
      && before?.pendingApprovals.length && live.pendingApprovals.length === 0
      && (next.activity === 'input' || next.activity === 'pending')) {
      next.activity = live.activity
    }
  }
  if (next.promptSuggestion && (next.status !== 'idle' || next.items.some((item) => item.kind === 'user' && item.pending && !item.sendError))) {
    delete next.promptSuggestion
  }
  if (preserveEarlier && earlier && live && before && recent.items.length) {
    // 近期快照覆盖最新页。只有最早条目与旧页相接时，才保留已读的连续前缀。
    const first = shown.get(recent.items[0]!.id) ?? -1
    if (first > 0) {
      const included = new Set(next.items.map(({ id }) => id))
      const current = new Map(live.items.map((item) => [item.id, item]))
      const older = before.items.slice(0, first).filter(({ id }) => !included.has(id)).map((item) => current.get(item.id) ?? item)
      if (older.length) {
        next.items = [...older, ...next.items]
        // null 表示已读到开头，不能换成短页的游标，导致反复读取已显示的轮次。
        if (before.historyCursor !== undefined) next.historyCursor = before.historyCursor
      }
    }
  }
  return { threads: { ...loaded.threads, [thread.id]: next } }
}

export function prependThreadHistory(s: ConversationState, id: string, page: ThreadHistoryPage): ConversationState {
  const current = ownThread(s, id)
  if (!current) return s
  const older = loadThread(emptyState(), { id, turns: page.turns }).threads[id]!
  const currentItems = new Set(current.items.map((item) => item.id))
  const turns = new Map(older.turns?.map((turn) => [turn.id, turn]))
  for (const turn of current.turns ?? []) {
    const previous = turns.get(turn.id)
    turns.set(turn.id, previous ? {
      ...turn,
      outcome: turn.outcome ?? previous.outcome,
      error: turn.error ?? previous.error,
      startedAtMs: turn.startedAtMs ?? previous.startedAtMs,
      durationMs: turn.durationMs ?? previous.durationMs,
      itemIds: [...new Set([...previous.itemIds, ...turn.itemIds])],
    } : turn)
  }
  const plan = current.plan ?? older.plan
  return withThread(s, id, () => ({
    ...current,
    ...(plan ? { plan } : {}),
    items: [...older.items.filter((item) => !currentItems.has(item.id)), ...current.items],
    turns: [...turns.values()],
    historyCursor: page.earlier,
  }))
}
