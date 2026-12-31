import type { ServerNotification } from './codex-types'
import { PI_SESSION_NOTICE_METHOD, PROMPT_SUGGESTION_METHOD } from '../../protocol/src/agents'
import { t } from '../../protocol/src/i18n'
import { OUTGOING_TRANSLATION_METHOD, parseQuestionTranslation, QUESTION_TRANSLATION_METHOD, REPLY_TRANSLATION_METHOD } from '../../protocol/src/translation'
import { TOKEN_SPEED_METHOD } from '../../protocol/src/tokenSpeed'
import { parseBackgroundTasks } from './agentControls'
import { displayOutgoingTranslation } from './asyncQuestions'
import { contextTokens, isCompactionItem, trackCompactionUsage } from './compaction'
import { resolveServerRequest } from './conversationApprovals'
import {
  addSummaryPart, appendFileChangeOutput, appendSummaryText, fileChanges, finalizeItems,
  itemViewFromRaw, mergeItemView, replaceItem, PATCH_OUTPUT_KIND, PATCH_OUTPUT_PATH, SUMMARY_SEPARATOR,
} from './conversationItems'
import {
  arrayOf, asRecord, asRequestId, errorText, idValue, indexValue, itemIdFrom,
  optionalNumber, parsePiExtensionUi, positive, scalarText, threadIdFrom, turnIdFrom, type JsonRecord,
} from './conversationPayload'
import {
  applyBackgroundTaskSnapshot, clearError, finishedTurn, ownThread, statusFromActivity, upsertTurnMeta, withProgress, withStatus, withThread,
  type ConversationState, type ItemView, type ThreadView, type TurnRetry,
} from './conversationState'
import { parsePlan } from './plan'
import { withStepTiming } from './stepTiming'
import { subagentThreadMetadata } from './subagents'
import { isThreadOutcome, threadActivityFromStatus } from './threadStatus'
import { turnRetryLabel } from './turnDiagnostics'

export { REPLY_TRANSLATION_METHOD }
export { applyServerRequest, approvalResponse, resolveServerRequest, userAnswerResponse } from './conversationApprovals'
export { loadThread, loadRecentThreadHistory, prependThreadHistory } from './conversationHistory'
export { mergeSubagentHistory, userItemFromInput } from './conversationItems'
export {
  acceptOptimisticUser, addOptimisticUser, applyBackgroundTaskList, applyEarlierPlan, availablePromptSuggestion, backgroundTaskLabel,
  clearDraftThread, DRAFT_THREAD_ID, dropOptimisticUsers, emptyState, failActiveThreads, finalReplyTurns, interruptOnServerRestart, interruptTurnIdOf, linkOptimisticUserToTurn,
  markOptimisticUserFailed, moveOptimisticUsers, noteTurnConfig, turnStartMs,
  type ApprovalDecision, type ApprovalView, type ConversationState, type ItemView, type LoadableThread,
  type ThreadView, type TurnMeta, type TurnRetry,
} from './conversationState'

function withItem(
  s: ConversationState,
  params: JsonRecord,
  create: (id: string) => ItemView,
  update: (item: ItemView) => ItemView,
  markRunning: boolean,
  backgroundTask = false,
): ConversationState {
  const threadId = threadIdFrom(params)
  const itemId = itemIdFrom(params)
  if (!threadId || !itemId) return s
  const turnId = turnIdFrom(params)

  return withThread(s, threadId, (thread) => {
    const otherTurn = thread.status === 'running' && thread.activeTurnId && turnId && thread.activeTurnId !== turnId
    // 已结束轮次的迟到帧（重连回放晚于实时帧等）只合并内容，不能把会话拉回运行中，
    // 否则不会再有 turn/completed，界面会一直显示思考中。
    const finished = finishedTurn(thread, turnId, itemId)
    const isRunning = markRunning && !otherTurn && !finished
    // 新条目出现说明之前的文本/推理已经输出完：有的 Agent 不会为每条消息发 item/completed，
    // 不收尾的话上一条消息的流式光标会一直挂着。
    const base = backgroundTask || otherTurn || thread.items.at(-1)?.id === itemId ||
      thread.items.some((item) => item.id === itemId) ? thread : finalizeItems(thread)
    let next: ThreadView = {
      ...thread,
      items: replaceItem(base.items, itemId, () => create(itemId), update),
      status: isRunning ? 'running' : thread.status,
      activeTurnId: !otherTurn && !finished && (isRunning || thread.status === 'running') && turnId ? turnId : thread.activeTurnId,
    }
    if (isRunning) {
      if (next.activity !== 'pending' && next.activity !== 'input') next.activity = 'running'
      if (asRecord(params.item)?.type !== 'userMessage') {
        delete next.error
        delete next.retry
      }
    }
    const owner = turnId || (!backgroundTask && thread.activeTurnId)
    if (owner) next = upsertTurnMeta(next, owner, { itemIds: [itemId] })
    return next
  })
}

function mergeTurnItems(thread: ThreadView, turn: unknown, streaming: boolean, startObserved = false): ThreadView {
  const record = asRecord(turn)
  if (!record) return thread
  const ids: string[] = []
  let items = thread.items
  const rawItems = arrayOf(record.items)
  const startedAt = optionalNumber(record.startedAt)
  for (let index = 0; index < rawItems.length; index++) {
    const timestamp = index === 0 && startedAt ? startedAt * 1000 : undefined
    // 进行中的轮次只有最后一条可能还在输出，前面的条目都已完成。
    const candidate = itemViewFromRaw(rawItems[index], index, streaming && index === rawItems.length - 1, timestamp)
    ids.push(candidate.id)
    items = replaceItem(items, candidate.id, () => candidate, (existing) => mergeItemView(existing, candidate))
  }
  const updated = items === thread.items ? thread : { ...thread, items }
  const plan = parsePlan(record.plan, idValue(record.id))
  return upsertTurnMeta(plan ? { ...updated, plan } : updated, idValue(record.id), { record, itemIds: ids, startObserved })
}

/** 清掉回退边界之后的条目，避免等待历史重读时还显示旧回复。 */
export function truncateThreadHistory(s: ConversationState, threadId: string, beforeTurnId: string, beforeItemId?: string): ConversationState {
  if (!ownThread(s, threadId)) return s
  return withThread(s, threadId, (thread) => {
    const turns = thread.turns ?? []
    // 实时轮次和重读的历史可能都包含这条消息。优先按消息本身截断，避免误取较早轮次的开头。
    let index = beforeItemId ? thread.items.findIndex((item) => item.id === beforeItemId) : -1
    if (index < 0) {
      const turn = turns.find((value) => value.id === beforeTurnId)
      if (!turn) return thread
      const ids = new Set(turn.itemIds)
      index = thread.items.findIndex((item) => ids.has(item.id))
    }
    if (index < 0) return thread
    const items = thread.items.slice(0, index)
    const kept = new Set(items.map((item) => item.id))
    return {
      ...clearError(thread),
      items,
      turns: turns.flatMap((turn) => {
        const itemIds = turn.itemIds.filter((id) => kept.has(id))
        if (!itemIds.length) return []
        return itemIds.length === turn.itemIds.length ? turn : { ...turn, itemIds }
      }),
      status: 'idle', activeTurnId: null, activity: undefined, pendingApprovals: [],
      plan: undefined, tokenUsage: undefined, sessionUsage: undefined, promptSuggestion: undefined,
    }
  })
}

function applyTurnError(s: ConversationState, params: JsonRecord, message: string | undefined, willRetry: boolean, retry?: TurnRetry): ConversationState {
  const id = threadIdFrom(params)
  if (!id) return s
  const turnId = turnIdFrom(params)
  return withThread(s, id, (thread) => {
    if (turnId && finishedTurn(thread, turnId, '')) {
      const settled = thread.turns?.findLast((turn) => turn.id === turnId)
      if (willRetry || !message || settled?.error) return thread
      const recorded = upsertTurnMeta(thread, turnId, { error: message })
      return settled?.outcome === 'failed' && settled === thread.turns?.at(-1) && thread.activity === 'failed'
        ? { ...recorded, error: message } : recorded
    }
    const owner = turnId || thread.activeTurnId
    const recorded = !willRetry && owner && message ? upsertTurnMeta(thread, owner, { error: message }) : thread
    if (thread.status === 'running' && thread.activeTurnId && turnId && turnId !== thread.activeTurnId) return recorded
    return {
      ...recorded,
      status: willRetry ? 'running' : 'error',
      activity: willRetry ? 'running' : 'failed',
      error: message ?? (willRetry ? undefined : 'Codex error'),
      retry: willRetry ? retry ?? {} : undefined,
      activeTurnId: willRetry ? turnId || thread.activeTurnId : null,
      pendingApprovals: willRetry ? thread.pendingApprovals : [],
    }
  })
}

function turnRetry(value: unknown): TurnRetry {
  const retry = asRecord(value)
  return {
    attempt: positive(retry?.attempt) ?? undefined,
    maxAttempts: positive(retry?.maxAttempts) ?? undefined,
    delayMs: positive(retry?.delayMs) ?? undefined,
  }
}

export function applyNotification(s: ConversationState, n: ServerNotification): ConversationState {
  const next = reduceNotification(s, n)
  // 后台任务快照、扩展界面等通知不代表本轮有进展。
  if (!/^(?:item|turn|thread)\//.test(scalarText(n?.method))) return next
  const id = threadIdFrom(asRecord(n.params) ?? {})
  return ownThread(next, id) ? withThread(next, id, withProgress) : next
}

function reduceNotification(s: ConversationState, n: ServerNotification): ConversationState {
  const envelope = asRecord(n as unknown)
  if (!envelope) return s
  const method = scalarText(envelope.method)
  const params = asRecord(envelope.params) ?? {}

  switch (method) {
    case 'thread/started': {
      const thread = asRecord(params.thread)
      const id = idValue(thread?.id)
      if (!id) return s
      const activity = threadActivityFromStatus(thread?.status)
      const status = statusFromActivity(activity)
      return withThread(s, id, (current) => {
        let next: ThreadView = {
          ...current,
          status,
          activity,
          activeTurnId: status === 'idle' ? null : current.activeTurnId,
        }
        if (thread?.claudeFirstTurnReset === true) next.claudeFirstTurnReset = true
        const subagent = thread && subagentThreadMetadata(thread)
        if (subagent) next.subagent = subagent
        if (status !== 'error' && (status !== 'running' || current.status !== 'running')) next = clearError(next)
        if (thread && Array.isArray(thread.turns)) {
          for (const turn of thread.turns) next = mergeTurnItems(next, turn, false)
        }
        return next
      })
    }
    case 'thread/status/changed': {
      const id = threadIdFrom(params)
      if (!id) return s
      return withStatus(s, id, params.status)
    }
    case 'turn/plan/updated': {
      const id = threadIdFrom(params)
      const plan = parsePlan(params, turnIdFrom(params))
      if (!id || !plan) return s
      return withThread(s, id, (thread) => ({ ...thread, plan }))
    }
    case 'qingcode/backgroundTasks/updated': {
      const id = threadIdFrom(params)
      if (!id || !Array.isArray(params.tasks)) return s
      const tasks = parseBackgroundTasks(params.tasks, params.wakeup)
      // 没打开过的会话收到空列表时不必为它建视图。
      if (!tasks.length && !ownThread(s, id)) return s
      return withThread(s, id, (thread) => ({ ...thread, backgroundTasks: tasks }))
    }
    case 'qingcode/backgroundTasks/snapshot': {
      if (!Array.isArray(params.threads)) return s
      const tasksByThread = new Map<string, ReturnType<typeof parseBackgroundTasks>>()
      for (const raw of params.threads) {
        const entry = asRecord(raw)
        const id = idValue(entry?.threadId)
        const tasks = parseBackgroundTasks(entry?.tasks, entry?.wakeup)
        if (id && tasks.length) tasksByThread.set(id, tasks)
      }
      return applyBackgroundTaskSnapshot(s, tasksByThread)
    }
    case PROMPT_SUGGESTION_METHOD: {
      const id = threadIdFrom(params)
      const turnId = turnIdFrom(params)
      const text = scalarText(params.suggestion).trim()
      if (!turnId || !text) return s
      return withThread(s, id, (thread) => {
        const latest = thread.turns?.at(-1)
        const lastItem = thread.items.at(-1)
        if (thread.status !== 'idle' || latest?.outcome !== 'completed' ||
          (latest.id !== turnId && latest.promptSuggestionTurnId !== turnId) ||
          (lastItem?.kind === 'user' && lastItem.pending && !lastItem.sendError)) return thread
        return { ...thread, promptSuggestion: { turnId: latest.id, text } }
      })
    }
    case 'thread/closed':
    case 'thread/deleted': {
      const id = threadIdFrom(params)
      const current = ownThread(s, id)
      if (!current) return s
      const closed = current.subagent ? withStatus(s, id, 'idle') : s
      if (!current.backgroundTasks && !current.promptSuggestion) return closed
      return withThread(closed, id, (thread) => {
        const next = { ...thread }
        delete next.backgroundTasks
        delete next.promptSuggestion
        return next
      })
    }
    case 'thread/reverted': {
      const threadId = threadIdFrom(params)
      const beforeTurnId = idValue(params.beforeTurnId)
      return beforeTurnId ? truncateThreadHistory(s, threadId, beforeTurnId, idValue(params.beforeItemId)) : s
    }
    case OUTGOING_TRANSLATION_METHOD: {
      const id = threadIdFrom(params)
      const clientId = idValue(params.clientUserMessageId)
      const startedAt = positive(params.startedAt)
      if (!id || !clientId || (startedAt === null && params.startedAt !== null)) return s
      const translatingSince = startedAt ?? undefined
      const result = startedAt === null ? asRecord(params.translation) : null
      const translation = typeof result?.text === 'string' && result.text.trim() &&
        typeof result.language === 'string' && typeof result.model === 'string'
        ? displayOutgoingTranslation({ text: result.text, language: result.language, model: result.model }) : undefined
      return withThread(s, id, thread => {
        const index = thread.items.findIndex(item => item.kind === 'user' && (item.id === clientId || item.clientId === clientId))
        const item = thread.items[index]
        if (item?.kind !== 'user' || !item.pending || item.sendError) return thread
        if (translatingSince !== undefined && (item.accepted || item.translation)) return thread
        if (!translation && item.translatingSince === translatingSince) return thread
        const items = thread.items.slice()
        items[index] = { ...item, translatingSince, ...(translation && { translation }) }
        return { ...thread, items }
      })
    }
    case REPLY_TRANSLATION_METHOD: {
      const id = threadIdFrom(params)
      const itemId = itemIdFrom(params)
      const turnId = turnIdFrom(params)
      if (!id || !itemId || !turnId) return s
      const translation = scalarText(params.translation)
      const status = params.status
      return withThread(s, id, thread => {
        const index = thread.items.findIndex(item => item.id === itemId)
        const item = thread.items[index]
        if (item?.kind !== 'agent' || item.streaming || item.replyTranslation ||
          !thread.turns?.some(turn => turn.id === turnId && turn.itemIds.includes(itemId))) return thread
        const items = thread.items.slice()
        items[index] = { ...item, translationStatus: status === 'pending' || status === 'failed' ? status : undefined,
          replyTranslation: status === 'ready' && translation ? translation : undefined }
        return { ...thread, items }
      })
    }
    case QUESTION_TRANSLATION_METHOD: {
      const threadId = threadIdFrom(params)
      const itemId = itemIdFrom(params)
      const requestId = asRequestId(params.requestId)
      const questionTranslation = parseQuestionTranslation(params.translation)
      if (!threadId || !questionTranslation || !ownThread(s, threadId)) return s
      return withThread(s, threadId, thread => {
        if (requestId !== null) {
          const index = thread.pendingApprovals.findIndex(approval => approval.requestId === requestId && (approval.itemId ?? '') === itemId)
          const approval = thread.pendingApprovals[index]
          if (!approval?.questions?.length) return thread
          const pendingApprovals = thread.pendingApprovals.slice()
          pendingApprovals[index] = { ...approval, questionTranslation }
          return { ...thread, pendingApprovals }
        }
        const index = thread.items.findIndex(item => item.id === itemId)
        const item = thread.items[index]
        if (item?.kind !== 'agent' || !item.asyncQuestions?.length) return thread
        const items = thread.items.slice()
        items[index] = { ...item, questionTranslation }
        return { ...thread, items }
      })
    }
    case TOKEN_SPEED_METHOD: {
      const id = threadIdFrom(params)
      const turnId = turnIdFrom(params)
      if (!id || !turnId || ownThread(s, id)?.activeTurnId !== turnId) return s
      return withThread(s, id, (thread) => upsertTurnMeta(thread, turnId, { record: { tokenSpeed: params.tokenSpeed } }))
    }
    case 'turn/started': {
      const id = threadIdFrom(params)
      if (!id) return s
      const turnId = turnIdFrom(params)
      return withThread(s, id, (current) => {
        // 乱序回放的 turn/started 晚于 turn/completed 到达时，只补条目。
        if (turnId && current.turns?.some((turn) => turn.id === turnId && turn.outcome !== undefined)) {
          return mergeTurnItems(current, params.turn, false)
        }
        let next: ThreadView = {
          ...(turnId && current.activeTurnId === turnId ? current : clearError(current)),
          status: 'running',
          activity: current.activity === 'pending' || current.activity === 'input' ? current.activity : 'running',
          activeTurnId: turnId || current.activeTurnId,
        }
        delete next.promptSuggestion
        return mergeTurnItems(next, params.turn, true, true)
      })
    }
    case 'turn/completed': {
      const id = threadIdFrom(params)
      if (!id) return s
      const turn = asRecord(params.turn)
      const turnStatus = scalarText(turn?.status) || 'completed'
      const failed = turnStatus === 'failed' || turnStatus === 'interrupted'
      const reportedError = errorText(turn?.error)
      return withThread(s, id, (current) => {
        let next = mergeTurnItems(current, params.turn, false)
        const completedId = idValue(turn?.id) || idValue(params.turnId) || current.activeTurnId || ''
        if (completedId && !turn) next = upsertTurnMeta(next, completedId, { record: { status: turnStatus } })
        // 旧轮次的中断结果可能迟到，此时只合并历史，保留当前轮的运行状态和审批。
        if (current.status === 'running' && current.activeTurnId && completedId !== current.activeTurnId) return next
        const currentTurnError = completedId === (current.activeTurnId ?? current.turns?.at(-1)?.id) ? current.error : undefined
        const terminalError = failed ? reportedError ?? next.turns?.findLast((entry) => entry.id === completedId)?.error ??
          (currentTurnError === 'Turn interrupted' ? undefined : currentTurnError) : undefined
        if (terminalError) next = upsertTurnMeta(next, completedId, { error: terminalError })
        next = clearError(finalizeItems(next))
        next = {
          ...next,
          status: failed ? 'error' : 'idle',
          activity: isThreadOutcome(turnStatus) ? turnStatus : 'completed',
          activeTurnId: null,
          pendingApprovals: [],
        }
        if (failed || next.promptSuggestion?.turnId !== next.turns?.at(-1)?.id) delete next.promptSuggestion
        if (turnStatus === 'failed') next.error = terminalError ?? 'Turn failed'
        else if (turnStatus === 'interrupted') next.error = 'Turn interrupted'
        return next
      })
    }
    case 'item/started': {
      const rawItem = params.item
      const streaming = scalarText(asRecord(rawItem)?.status) !== 'completed'
      const started = itemViewFromRaw(rawItem, 0, streaming, optionalNumber(params.startedAtMs))
      if (isCompactionItem(started) && !started.compaction) {
        const before = contextTokens(ownThread(s, threadIdFrom(params))?.tokenUsage)
        if (before) started.compaction = { before }
      }
      return withItem(
        s,
        params,
        () => withStepTiming(started, { startedAtMs: params.startedAtMs }),
        (existing) => {
          if (started.kind === 'user') return mergeItemView(existing, started)
          // Claude、pi 更新进度时会重发开始通知，只认第一次的时间。中途打开的对话没收到第一次，重发的时刻不是开始时间。
          return withStepTiming(started, 'startedAtMs' in existing ? { startedAtMs: existing.startedAtMs } : undefined)
        },
        true,
      )
    }
    case 'item/completed': {
      const rawItem = params.item
      const completedAtMs = positive(params.completedAtMs)
      const completed = withStepTiming(itemViewFromRaw(rawItem, 0, false, completedAtMs, completedAtMs), { completedAtMs })
      return withItem(
        s,
        params,
        () => completed,
        (existing) => mergeItemView(existing, completed),
        false,
        completed.kind === 'backgroundTask',
      )
    }
    case 'item/agentMessage/delta': {
      const delta = scalarText(params.delta)
      return withItem(
        s,
        params,
        (id) => ({ kind: 'agent', id, text: delta, streaming: true }),
        (item) =>
          item.kind === 'agent'
            ? { ...item, text: item.text + delta, streaming: true }
            : { kind: 'agent', id: item.id, text: delta, streaming: true },
        true,
      )
    }
    case 'item/reasoning/summaryTextDelta': {
      const delta = scalarText(params.delta)
      const index = indexValue(params.summaryIndex)
      return withItem(
        s,
        params,
        (id) => ({ kind: 'reasoning', id, summary: appendSummaryText('', index, delta), streaming: true }),
        (item) => {
          const summary = item.kind === 'reasoning' ? item.summary : ''
          return {
            kind: 'reasoning',
            id: item.id,
            summary: appendSummaryText(summary, index, delta),
            streaming: true,
          }
        },
        true,
      )
    }
    case 'item/reasoning/summaryPartAdded': {
      const index = indexValue(params.summaryIndex)
      return withItem(
        s,
        params,
        (id) => ({ kind: 'reasoning', id, summary: addSummaryPart('', index), streaming: true }),
        (item) => {
          const summary = item.kind === 'reasoning' ? item.summary : ''
          return { kind: 'reasoning', id: item.id, summary: addSummaryPart(summary, index), streaming: true }
        },
        true,
      )
    }
    case 'item/reasoning/textDelta': {
      const delta = scalarText(params.delta)
      return withItem(
        s,
        params,
        (id) => ({ kind: 'reasoning', id, summary: delta, streaming: true }),
        (item) => {
          const summary = item.kind === 'reasoning' ? item.summary : ''
          return {
            kind: 'reasoning',
            id: item.id,
            summary: summary ? `${summary}${SUMMARY_SEPARATOR}${delta}` : delta,
            streaming: true,
          }
        },
        true,
      )
    }
    case 'item/commandExecution/outputDelta': {
      const delta = scalarText(params.delta)
      return withItem(
        s,
        params,
        (id) => ({ kind: 'command', id, command: '', output: delta, exitCode: null, status: 'inProgress' }),
        (item) =>
          item.kind === 'command'
            ? { ...item, output: item.output + delta, status: item.status || 'inProgress' }
            : { kind: 'command', id: item.id, command: '', output: delta, exitCode: null, status: 'inProgress' },
        true,
      )
    }
    case 'item/fileChange/outputDelta': {
      const delta = scalarText(params.delta)
      return withItem(
        s,
        params,
        (id) => ({
          kind: 'fileChange',
          id,
          changes: [{ path: PATCH_OUTPUT_PATH, kind: PATCH_OUTPUT_KIND, diff: delta }],
          status: 'inProgress',
        }),
        (item) => appendFileChangeOutput(item, delta),
        true,
      )
    }
    case 'item/fileChange/patchUpdated': {
      const changes = fileChanges(params.changes)
      return withItem(
        s,
        params,
        (id) => ({ kind: 'fileChange', id, changes, status: 'inProgress' }),
        (item) =>
          item.kind === 'fileChange'
            ? mergeItemView(item, { ...item, changes })
            : { kind: 'fileChange', id: item.id, changes, status: 'inProgress' },
        false,
      )
    }
    case 'serverRequest/resolved': {
      const requestId = asRequestId(params.requestId)
      return requestId === null ? s : resolveServerRequest(s, requestId)
    }
    case 'thread/tokenUsage/updated': {
      const id = threadIdFrom(params)
      if (!id) return s
      const stats = asRecord(params.tokenUsage)
      const sessionUsage = asRecord(stats?.sessionUsage)
      return withThread(s, id, (thread) => ({
        ...thread,
        items: trackCompactionUsage(thread.items, params.tokenUsage),
        tokenUsage: sessionUsage && !stats?.last ? thread.tokenUsage : params.tokenUsage ?? thread.tokenUsage,
        ...(sessionUsage ? { sessionUsage } : {}),
      }))
    }
    case PI_SESSION_NOTICE_METHOD: {
      const threadId = threadIdFrom(params)
      if (params.kind === 'extensionUi') {
        const snapshot = parsePiExtensionUi(params.snapshot)
        return withThread(s, threadId, (thread) => ({ ...thread, piExtensionUi: snapshot }))
      }
      const turnId = turnIdFrom(params)
      if (threadId && turnId && params.kind === 'retryRecovered') {
        return withThread(s, threadId, (thread) => thread.activeTurnId === turnId && (thread.error || thread.retry) ? clearError(thread) : thread)
      }
      const id = itemIdFrom(params)
      const text = scalarText(params.text)
      const tone = params.tone === 'warning' || params.tone === 'error' ? params.tone : 'info'
      if (turnId && params.kind === 'retry') return applyTurnError(s, params, errorText(text), true, turnRetry(params))
      const retry = params.kind === 'retry' ? [turnRetryLabel(turnRetry(params)), text].filter(Boolean).join('\n') : undefined
      const message = retry ?? (params.kind === 'fastModeUnavailable' ? fastModeUnavailableText(params.reason) : params.kind === 'retryRecovered' ? t('Pi 重试后已恢复') : text)
      if (!threadId || !id || !message) return s
      return withThread(s, threadId, (thread) => thread.items.some((item) => item.id === id) ? thread
        : { ...thread, items: [...thread.items, { kind: 'notice', id, text: message, tone }] })
    }
    case 'error': {
      return applyTurnError(s, params, errorText(params.error), params.willRetry === true, turnRetry(params.retry))
    }
    default:
      return s
  }
}

function fastModeUnavailableText(reason: unknown): string {
  if (reason === 'extra_usage_disabled') return t('快速模式未生效：账户未开启或已用完 usage credits。本轮按标准速度运行。')
  if (reason === 'model_not_allowed') return t('快速模式未生效：当前模型不可用快速模式。本轮按标准速度运行。')
  return t('快速模式未生效，本轮按标准速度运行。')
}
