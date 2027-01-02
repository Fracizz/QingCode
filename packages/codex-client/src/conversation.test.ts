import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PI_SESSION_NOTICE_METHOD, PROMPT_SUGGESTION_METHOD } from '../../protocol/src/agents'
import { OUTGOING_TRANSLATION_METHOD, REPLY_TRANSLATION_METHOD } from '../../protocol/src/translation'
import type { RequestId, ServerNotification, ServerRequest, Thread, Turn, UserInput } from './codex-types'
import {
  DRAFT_THREAD_ID,
  acceptOptimisticUser,
  addOptimisticUser,
  applyNotification,
  applyServerRequest,
  availablePromptSuggestion,
  approvalResponse,
  clearDraftThread,
  dropOptimisticUsers,
  emptyState,
  failActiveThreads, interruptOnServerRestart,
  interruptTurnIdOf,
  linkOptimisticUserToTurn,
  loadRecentThreadHistory,
  loadThread,
  markOptimisticUserFailed,
  noteTurnConfig,
  moveOptimisticUsers,
  prependThreadHistory,
  resolveServerRequest,
  turnStartMs,
  userItemFromInput,
} from './conversation'
import type { ConversationState, ItemView, LoadableThread } from './conversation'
import { pendingSteerItem, steerOutcome } from './steerDelivery'
import { subagentProgressLabel, sessionStatus, threadDisplayStatus } from './threadStatus'
import { quietTurnDeadline, quietTurnLabel, subscribeToQuietTurn, subscribeToTurnStall, turnStall, turnStallLabel } from './turnDiagnostics'
import { currentTurnErrorEntryKey, groupTurns, streamingReplyId } from './turnGroups'
import { canSendAfterInterruption } from './runningSend'

type Params = Record<string, unknown>

function note(method: string, params: Params): ServerNotification {
  return { method, params } as unknown as ServerNotification
}

function request(method: string, id: RequestId, params: Params): ServerRequest {
  return { method, id, params } as unknown as ServerRequest
}

function item(type: string, id: string, fields: Params = {}): Params {
  return { type, id, ...fields }
}

function reduce(s: ConversationState, notifications: ServerNotification[]): ConversationState {
  for (const n of notifications) s = applyNotification(s, n)
  return s
}

it('shows outgoing translation progress only on the matching pending message until the phase ends', () => {
  const input: UserInput[] = [{ type: 'text', text: '待翻译', text_elements: [] }]
  const initial = addOptimisticUser(emptyState(), 't1', userItemFromInput('local-id', input))
  const update = (clientUserMessageId: string, startedAt: number | null) =>
    note(OUTGOING_TRANSLATION_METHOD, { threadId: 't1', clientUserMessageId, startedAt })
  expect(applyNotification(initial, update('other-id', 1000))).toBe(initial)
  const state = applyNotification(initial, update('local-id', 1000))
  expect(state.threads.t1).toMatchObject({ status: 'idle', items: [{ text: '待翻译', translatingSince: 1000 }] })
  expect(applyNotification(state, update('local-id', null)).threads.t1?.items[0]).toMatchObject({ translatingSince: undefined })
  expect(interruptOnServerRestart(state).threads.t1?.items[0]).toMatchObject({ translatingSince: undefined })
  const failed = markOptimisticUserFailed(state, 't1', 'local-id')
  expect(failed.threads.t1?.items[0]).toMatchObject({ sendError: 'failed', translatingSince: undefined })
  expect(applyNotification(failed, update('local-id', 2000))).toBe(failed)
})

it('ends a pending reply translation when the node restarts', () => {
  const item = { type: 'agentMessage', id: 'answer', text: 'Done' }
  let state = applyNotification(emptyState(), note('turn/completed', { threadId: 't1', turn: { id: 'turn', status: 'completed', items: [item] } }))
  state = applyNotification(state, note(REPLY_TRANSLATION_METHOD, { threadId: 't1', turnId: 'turn', itemId: item.id, status: 'pending' }))
  expect(state.threads.t1?.items[0]).toMatchObject({ translationStatus: 'pending' })
  expect(interruptOnServerRestart(state).threads.t1).toMatchObject({ status: 'idle', items: [{ text: 'Done', translationStatus: undefined }] })
})

it('shows the translated submission on its pending bubble before the agent echo', () => {
  const clientUserMessageId = 'local-id'
  const original = '查看图片 [image.png]'
  const image = { type: 'image', url: 'data:image/png;base64,cA==' } as const
  const input: UserInput[] = [{ type: 'text', text: original, text_elements: [] }, image]
  const translation = { text: 'Review image [image.png]', language: 'English', model: 'test' }
  const initial = addOptimisticUser(emptyState(), 't1', userItemFromInput(clientUserMessageId, input))
  const progress = (startedAt: number | null, result?: typeof translation) => note(OUTGOING_TRANSLATION_METHOD, {
    threadId: 't1', clientUserMessageId, startedAt, translation: result,
  })
  const translating = applyNotification(initial, progress(1000))
  const done = progress(null, translation)
  const ready = applyNotification(translating, done)
  expect(ready.threads.t1).toMatchObject({ status: 'idle', activeTurnId: null, items: [{
    pending: true, text: original, images: [image.url], translation, translatingSince: undefined,
  }] })
  expect(applyNotification(ready, progress(1000))).toBe(ready)
  expect(applyNotification(acceptOptimisticUser(translating, 't1', clientUserMessageId), done).threads.t1?.items[0])
    .toMatchObject({ pending: true, accepted: true, translation })
  const failed = markOptimisticUserFailed(ready, 't1', clientUserMessageId)
  expect(failed.threads.t1?.items[0]).toMatchObject({ text: original, translation: undefined, sendError: 'failed' })
  expect(applyNotification(failed, done)).toBe(failed)

  const echo = note('item/completed', { threadId: 't1', turnId: 'turn', item: item('userMessage', 'native-id', {
    clientId: clientUserMessageId, content: [{ type: 'text', text: translation.text }, image],
    qingcodeTranslation: { original, sent: translation.text, language: translation.language, model: translation.model },
  }) })
  const confirmed = applyNotification(ready, echo)
  expect(confirmed.threads.t1?.items).toMatchObject([{ id: clientUserMessageId, text: original, images: [image.url], translation }])
  expect(confirmed.threads.t1?.items[0]).not.toHaveProperty('pending')
  expect(applyNotification(confirmed, done)).toBe(confirmed)
})

it('回退通知按指定消息截断，较早的实时轮次也包含该消息时保留前文', () => {
  const state = loadThread(emptyState(), { id: 't1', turns: [
    { id: 'live', items: [item('userMessage', 'first'), item('agentMessage', 'reply'), item('userMessage', 'edit')] },
    { id: 'saved', items: [item('userMessage', 'edit'), item('agentMessage', 'removed')] },
  ] } as unknown as LoadableThread)
  const reverted = note('thread/reverted', { threadId: 't1', beforeTurnId: 'saved', beforeItemId: 'edit' })
  const next = reduce(state, [reverted, reverted])
  expect(next.threads.t1?.items.map(({ id }) => id)).toEqual(['first', 'reply'])
  expect(next.threads.t1?.turns).toMatchObject([{ id: 'live', itemIds: ['first', 'reply'] }])
})

it('重新打开对话时恢复历史累计用量，后续单次读数保留累计值', () => {
  const sessionUsage = { totalTokens: 80, estimatedCostUsd: 0.2 }
  const history = { id: 't1', tokenUsage: { sessionUsage }, turns: [] } as unknown as LoadableThread
  const opened = loadThread(emptyState(), history)
  const next = applyNotification(opened, note('thread/tokenUsage/updated', {
    threadId: 't1', tokenUsage: { last: { totalTokens: 10 } },
  }))
  expect(next.threads.t1?.sessionUsage).toEqual(sessionUsage)
})

it('Codex 评审结果作为可见最终正文，过程仍能折叠', () => {
  const threadId = 'review-thread'
  const turn = { id: 'review-turn', status: 'completed', items: [
    item('userMessage', 'prompt', { content: [{ type: 'text', text: '评审未提交改动' }] }),
    item('enteredReviewMode', 'entered', { review: '未提交改动' }),
    item('commandExecution', 'git', { command: 'git diff' }),
    item('exitedReviewMode', 'exited', { review: '## 问题\n\n检查诊断数据。' }),
  ] }
  const view = applyNotification(emptyState(), note('turn/completed', { threadId, turn })).threads[threadId]!
  expect(groupTurns(view.items, view.turns, false).at(-1)).toMatchObject({
    kind: 'item', key: 'exited', item: { kind: 'agent', streaming: false, text: '## 问题\n\n检查诊断数据。', review: true },
  })
})

it('请求限定可选答复时，审批只保留这些选项', () => {
  const ask = (params: object) => applyServerRequest(emptyState(), {
    id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'i', command: 'ls', ...params },
  } as unknown as Parameters<typeof applyServerRequest>[1]).threads.t!.pendingApprovals[0]!
  expect(ask({ availableDecisions: ['accept', 'decline', 'cancel'] }).decisions).toEqual(['accept', 'decline'])
  expect(ask({})).not.toHaveProperty('decisions')
})

it('Claude 首轮重发能力随新建和重读对话同步，旧服务不启用', () => {
  const thread = { id: 'sdk', status: { type: 'idle' }, turns: [], claudeFirstTurnReset: true }
  const started = applyNotification(emptyState(), note('thread/started', { thread }))
  expect(started.threads.sdk?.claudeFirstTurnReset).toBe(true)
  const loaded = loadThread(emptyState(), thread as unknown as LoadableThread)
  expect(loaded.threads.sdk?.claudeFirstTurnReset).toBe(true)
  expect(loadThread(loaded, { ...thread, claudeFirstTurnReset: undefined } as unknown as LoadableThread)
    .threads.sdk?.claudeFirstTurnReset).toBeUndefined()
})

it('pi 会话通知不改变空闲状态，重读和新一轮用量保留会话统计', () => {
  const thread = { id: 'pi-thread', status: { type: 'idle' }, turns: [], compactInstructions: true } as unknown as LoadableThread
  const threadId = 'pi-thread'
  let state = loadThread(emptyState(), thread)
  const notice = note(PI_SESSION_NOTICE_METHOD, { threadId, itemId: 'notice', text: 'MCP 仍在连接', tone: 'warning' })
  state = applyNotification(applyNotification(state, notice), notice)
  const sessionUsage = { totalTokens: 25, estimatedCostUsd: 0.01 }
  state = applyNotification(state, note('thread/tokenUsage/updated', { threadId, tokenUsage: { sessionUsage } }))
  const tokenUsage = { last: { totalTokens: 12 }, modelContextWindow: 100 }
  state = applyNotification(state, note('thread/tokenUsage/updated', { threadId, tokenUsage }))
  state = loadThread(state, thread)
  expect(state.threads[threadId]).toMatchObject({ status: 'idle', activeTurnId: null, sessionUsage, tokenUsage, compactInstructions: true,
    items: [{ kind: 'notice', id: 'notice', text: 'MCP 仍在连接', tone: 'warning' }],
  })
})

it('pi 重试占用当前轮错误提示，恢复后清除，旧轮事件不会影响新一轮', () => {
  const threadId = 'pi-thread'
  const turn = { id: 'retry-turn', status: 'inProgress', items: [] }
  const retry = note(PI_SESSION_NOTICE_METHOD, {
    threadId, turnId: turn.id, kind: 'retry', attempt: 1, maxAttempts: 2, delayMs: 1000, text: '529 overloaded',
  })
  const recovery = note(PI_SESSION_NOTICE_METHOD, { threadId, turnId: turn.id, kind: 'retryRecovered' })
  const running = reduce(emptyState(), [note('turn/started', { threadId, turn }), retry])
  expect(running.threads[threadId]).toMatchObject({ error: '529 overloaded', retry: { attempt: 1, maxAttempts: 2, delayMs: 1000 } })
  expect(running.threads[threadId]?.items).toHaveLength(0)
  const recovered = applyNotification(running, recovery)
  expect(recovered.threads[threadId]?.error).toBeUndefined()
  expect(recovered.threads[threadId]?.retry).toBeUndefined()
  const next = reduce(recovered, [
    note('turn/completed', { threadId, turn: { ...turn, status: 'completed' } }),
    note('turn/started', { threadId, turn: { ...turn, id: 'next' } }),
    note('error', { threadId, turnId: 'next', willRetry: true, error: { message: '新错误' } }),
    retry, recovery,
  ])
  expect(next.threads[threadId]).toMatchObject({ activeTurnId: 'next', error: '新错误' })
})

describe('轮次停滞提示', () => {
  const threadId = 'stalled-thread'
  const turn = { id: 'stalled-turn', status: 'inProgress', items: [] }
  const params = { threadId, turnId: turn.id }
  const minutes = (count: number) => vi.advanceTimersByTime(count * 60_000)
  const started = () => applyNotification(emptyState(), note('turn/started', { threadId, turn }))
  const label = (state: ConversationState, ready = true) => turnStallLabel(turnStall(state.threads[threadId], ready))
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('五分钟没有进展后提示，有新输出即收起，分钟数逐分钟更新', () => {
    let state = applyNotification(started(), note('item/agentMessage/delta', { ...params, itemId: 'answer', delta: '开始' }))
    const changed = vi.fn()
    const unsubscribe = subscribeToTurnStall(turnStall(state.threads[threadId], true)!.deadline, changed)
    vi.advanceTimersByTime(5 * 60_000 - 1)
    expect(label(state)).toBeNull()
    expect(changed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(label(state)).toBe('已 5 分钟没有新进展，可继续等待或停止本轮')
    expect(label(state, false)).toBeNull()
    expect(changed).toHaveBeenCalledTimes(1)
    minutes(2)
    expect(changed).toHaveBeenCalledTimes(3)
    expect(label(state)).toContain('7 分钟')
    unsubscribe()
    minutes(5)
    expect(changed).toHaveBeenCalledTimes(3)

    state = applyNotification(state, note('item/agentMessage/delta', { ...params, itemId: 'answer', delta: '继续' }))
    expect(label(state)).toBeNull()
    minutes(6)
    expect(label(applyNotification(state, note('turn/completed', { threadId, turn: { ...turn, status: 'completed' } })))).toBeNull()
  })

  it('命令运行中放宽到十五分钟，后台任务通知不算进展', () => {
    let state = applyNotification(started(), note('item/started', { ...params, item: { ...item('commandExecution', 'command'), status: 'inProgress' } }))
    minutes(14)
    state = applyNotification(state, note('qingcode/backgroundTasks/updated', { threadId, tasks: [] }))
    expect(label(state)).toBeNull()
    minutes(1)
    expect(label(state)).toContain('15 分钟')
  })

  it('等待审批期间不提示，处理后重新计时', () => {
    let state = applyServerRequest(started(), {
      id: 'approval', method: 'item/commandExecution/requestApproval', params: { ...params, itemId: 'command', command: 'ls' },
    } as unknown as ServerRequest)
    minutes(30)
    expect(label(state)).toBeNull()
    state = resolveServerRequest(state, 'approval')
    expect(state.threads[threadId]?.pendingApprovals).toHaveLength(0)
    expect(label(state)).toBeNull()
    minutes(5)
    expect(label(state)).toContain('5 分钟')
  })

  it('子代理运行期间不提示', () => {
    const state = applyNotification(started(), note('item/started', { ...params, item: {
      id: 'spawn', type: 'collabAgentToolCall', tool: 'wait', status: 'inProgress', senderThreadId: threadId,
      receiverThreadIds: ['child'], prompt: null, agentsStates: { child: { status: 'running', message: null } },
    } }))
    expect(state.threads[threadId]?.items[0]?.kind).toBe('subagent')
    minutes(30)
    expect(label(state)).toBeNull()
  })

  it('打开已在运行的会话从当时起算，重新载入同一轮不清零', () => {
    const raw = { id: threadId, status: { type: 'active', activeFlags: [] }, turns: [turn] } as unknown as LoadableThread
    let state = loadThread(emptyState(), raw)
    expect(label(state)).toBeNull()
    minutes(4)
    state = loadThread(state, raw)
    minutes(1)
    expect(label(state)).toContain('5 分钟')
  })
})

it('仅在线且已确认开轮的 Codex 会在无输出时显示等待说明', () => {
  vi.useFakeTimers()
  try {
    const threadId = 'silent-thread'
    const turn = { id: 'silent-turn', status: 'inProgress', items: [] }
    const state = applyNotification(emptyState(), note('turn/started', { threadId, turn }))
    const sent = applyNotification(state, note('item/completed', { threadId, turnId: turn.id, item: userItem }))
    const view = sent.threads[threadId]
    const deadline = quietTurnDeadline('codex', view, true)
    expect(deadline).toBe(Date.now() + 60_000)
    expect(quietTurnDeadline('claude', view, true)).toBeUndefined()
    expect(quietTurnDeadline('codex', view, false)).toBeUndefined()
    expect(quietTurnDeadline('codex', { ...view!, activity: 'pending' }, true)).toBeUndefined()
    const elapsed = vi.fn()
    const unsubscribe = subscribeToQuietTurn(deadline, elapsed)
    vi.advanceTimersByTime(59_999)
    expect(quietTurnLabel(deadline)).toBeNull()
    expect(elapsed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(quietTurnLabel(deadline)).toBe('正在等待 Codex 首次响应')
    expect(elapsed).toHaveBeenCalledOnce()
    unsubscribe()

    const reloaded = loadThread(sent, { id: threadId, turns: [turn] } as unknown as LoadableThread)
    expect(quietTurnDeadline('codex', reloaded.threads[threadId], true)).toBe(deadline)
    for (const event of [
      note('error', { threadId, turnId: turn.id, willRetry: true, error: { message: 'capacity' } }),
      note('item/agentMessage/delta', { threadId, turnId: turn.id, itemId: 'answer', delta: '开始回复' }),
      note('item/started', { threadId, turnId: turn.id, item: item('commandExecution', 'command') }),
      note('turn/completed', { threadId, turn: { ...turn, status: 'interrupted' } }),
    ]) {
      const next = applyNotification(sent, event)
      expect(quietTurnDeadline('codex', next.threads[threadId], true)).toBeUndefined()
    }
  } finally {
    vi.useRealTimers()
  }
})

it('轮次结束后在原处保留已收到的错误，下一轮成功不覆盖，也不重复写入', () => {
  const threadId = 'turn-errors'
  const turn = { id: 'first', status: 'inProgress', items: [userItem] }
  const completed = { id: 'second', status: 'completed', items: [] }
  const error = '429 Too Many Requests\nrequest_id=req-123'
  const state = reduce(emptyState(), [
    note('turn/started', { threadId, turn }),
    note('error', { threadId, turnId: turn.id, willRetry: true, error: { message: error } }),
    note('thread/status/changed', { threadId, status: { type: 'idle' } }),
    note('turn/completed', { threadId, turn: { ...turn, status: 'interrupted' } }),
    note('turn/completed', { threadId, turn: completed }),
  ])
  const loaded = loadThread(state, { id: threadId, turns: [{ ...turn, status: 'interrupted' }, completed] } as unknown as LoadableThread)
  const view = loaded.threads[threadId]!
  expect(view.error).toBeUndefined()
  expect(groupTurns(view.items, view.turns, false).map((entry) => entry.kind)).toEqual(['item', 'stopped', 'turnError'])
  expect(groupTurns(view.items, view.turns, false).at(-1)).toMatchObject({ error, interrupted: true })
  const history = loadThread(emptyState(), {
    id: threadId, turns: [{ ...turn, status: 'failed', error: { message: error } }, completed],
  } as unknown as LoadableThread).threads[threadId]!
  expect(history.status).toBe('idle')
  expect(groupTurns(history.items, history.turns, false).at(-1)).toMatchObject({ error, interrupted: false })

  const lateError = reduce(emptyState(), [
    note('turn/started', { threadId, turn }),
    note('turn/completed', { threadId, turn: { ...turn, status: 'failed' } }),
    note('error', { threadId, turnId: turn.id, willRetry: false, error: { message: error } }),
  ]).threads[threadId]!
  expect(lateError.error).toBe(error)
  expect(groupTurns(lateError.items, lateError.turns, false).at(-1)).toMatchObject({ error })
})

it('pi 的最终输出和原生补丁替换较长预览', () => {
  const params = { threadId: 't', turnId: 'turn' }
  const a = item('commandExecution', 'cmd', { status: 'inProgress', aggregatedOutput: '长的预览输出' })
  const b = item('fileChange', 'edit', { status: 'inProgress', changes: [{ path: 'a', kind: 'update', diff: '长的合成补丁' }] })
  const state = reduce(emptyState(), [
    note('item/started', { ...params, item: a }),
    note('item/started', { ...params, item: b }),
    note('item/completed', { ...params, item: { ...a, status: 'completed', aggregatedOutput: '完成', outputSnapshot: true } }),
    note('item/completed', { ...params, item: { ...b, status: 'completed',
      changes: [{ path: 'a', kind: 'update', diff: '真补丁', authoritativeDiff: true }] } }),
  ])
  expect(state.threads.t?.items).toMatchObject([{ output: '完成' }, { changes: [{ diff: '真补丁' }] }])
})

it('提示词建议只跟随最近成功的轮次，新消息和旧轮次重放不会恢复它', () => {
  const threadId = 't'
  const turn = { id: 'last', status: 'completed', items: [item('agentMessage', 'reply', { text: '已检查' })] }
  const suggestion = note(PROMPT_SUGGESTION_METHOD, { threadId, turnId: turn.id, suggestion: ' 继续跑测试 ' })
  const ended = applyNotification(emptyState(), note('turn/completed', { threadId, turn }))
  const ready = applyNotification(ended, suggestion)
  expect(ready.threads[threadId]?.promptSuggestion).toEqual({ turnId: turn.id, text: '继续跑测试' })
  expect(availablePromptSuggestion(ready.threads[threadId], true, false, false)).toBe('继续跑测试')
  expect(availablePromptSuggestion(ready.threads[threadId], true, true, false)).toBeUndefined()
  expect(availablePromptSuggestion(ready.threads[threadId], true, false, true)).toBeUndefined()
  expect(availablePromptSuggestion(ready.threads[threadId], false, false, false)).toBeUndefined()
  const history = loadThread(ready, { id: threadId, turns: [{ ...turn, id: 'history-id' }] } as unknown as Thread)
  expect(history.threads[threadId]?.promptSuggestion).toEqual(ready.threads[threadId]?.promptSuggestion)

  const pending = addOptimisticUser(ready, threadId, { kind: 'user', id: 'u', text: '新消息', pending: true })
  expect(pending.threads[threadId]?.promptSuggestion).toBeUndefined()
  expect(applyNotification(pending, suggestion)).toBe(pending)
  const next = reduce(ready, [
    note('turn/started', { threadId, turn: { id: 'next', status: 'inProgress' } }),
    note('turn/completed', { threadId, turn: { id: 'next', status: 'completed' } }),
    suggestion,
  ])
  expect(next.threads[threadId]?.promptSuggestion).toBeUndefined()
  expect(failActiveThreads(ready, '进程已退出').threads[threadId]?.promptSuggestion).toBeUndefined()
})

it('首开历史可恢复最新一轮的建议，也可接收迟到的实时建议', () => {
  const threadId = 't'
  const savedTurn = { id: 'history-id', status: 'completed', items: [], promptSuggestionTurnId: 'live-id' }
  const withSuggestion = { ...savedTurn, promptSuggestion: '继续跑测试' }
  const snapshot = { id: threadId, turns: [withSuggestion] } as unknown as Thread
  const ready = loadRecentThreadHistory(emptyState(), snapshot, null, undefined)
  expect(availablePromptSuggestion(ready.threads[threadId], true, false, false)).toBe('继续跑测试')

  const before = loadThread(emptyState(), { id: threadId, turns: [savedTurn] } as unknown as Thread)
  const arrived = applyNotification(before, note(PROMPT_SUGGESTION_METHOD, {
    threadId, turnId: 'live-id', suggestion: '继续跑测试',
  }))
  expect(arrived.threads[threadId]?.promptSuggestion).toEqual({ turnId: savedTurn.id, text: '继续跑测试' })

  const pending = addOptimisticUser(ready, threadId, { kind: 'user', id: 'next-user', text: '新消息', pending: true })
  const refreshed = loadRecentThreadHistory(pending, snapshot, null, ready.threads[threadId])
  expect(refreshed.threads[threadId]?.promptSuggestion).toBeUndefined()

  const advanced = reduce(before, [
    note('turn/started', { threadId, turn: { id: 'next', status: 'inProgress' } }),
    note('turn/completed', { threadId, turn: { id: 'next', status: 'completed' } }),
  ])
  expect(loadRecentThreadHistory(advanced, snapshot, null, before.threads[threadId]).threads[threadId]?.promptSuggestion).toBeUndefined()
})

it('工具详情保留实时和历史中的状态与文本，并在最终回复后的工具仍可展开', () => {
  const threadId = 't'
  const turnId = 'turn'
  const tool = item('mcpToolCall', 'tool', { tool: 'search', server: 'catalog', status: 'inProgress' })
  const reply = item('agentMessage', 'reply', { text: '已检查' })
  const running = reduce(emptyState(), [
    note('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } }),
    note('item/completed', { threadId, turnId, item: reply }),
    note('item/started', { threadId, turnId, item: tool }),
  ])
  expect(itemOf(running, 'tool', threadId)).toMatchObject({ status: 'inProgress', toolDetails: { name: 'catalog · search', result: '' } })
  const finished = { ...tool, status: 'completed', result: { content: [
    { type: 'text', text: '查询结果' }, { type: 'image', data: 'image-payload' },
  ] } }
  const turn = { id: turnId, status: 'completed', items: [reply, finished] }
  const live = reduce(running, [
    note('item/completed', { threadId, turnId, item: finished }),
    note('turn/completed', { threadId, turn }),
  ])
  const historical = loadThread(emptyState(), { id: threadId, turns: [turn] } as unknown as Thread)
  const view = live.threads[threadId]!
  expect(itemOf(live, 'tool', threadId)).toMatchObject({ status: 'completed', toolDetails: { result: '查询结果' } })
  expect(itemOf(live, 'tool', threadId)).toEqual(itemOf(historical, 'tool', threadId))
  expect(groupTurns(view.items, view.turns, false)).toMatchObject([{ key: 'reply' }, { key: 'tool' }])
})

it('Codex 只在查阅的命令标出读取和搜索，工具步骤带上操作对象', () => {
  const threadId = 't'
  const command = (id: string, commandActions: unknown[]) => item('commandExecution', id, { command: id, status: 'completed', commandActions })
  const state = reduce(emptyState(), [
    note('turn/started', { threadId, turn: { id: 'turn', status: 'inProgress', items: [] } }),
    note('item/completed', { threadId, turnId: 'turn', item: command('look', [
      { type: 'read', name: 'a.ts', path: '/repo/a.ts' }, { type: 'search', query: 'foo', path: null }, { type: 'listFiles', path: 'src' },
    ]) }),
    note('item/completed', { threadId, turnId: 'turn', item: command('mixed', [{ type: 'read', name: 'a.ts', path: '/repo/a.ts' }, { type: 'unknown' }]) }),
    note('item/started', { threadId, turnId: 'turn', item: item('dynamicToolCall', 'read', { tool: 'Read', arguments: { file_path: '/repo/b.ts' }, status: 'inProgress' }) }),
    // 结束通知没有重复参数时保留已知的操作对象。
    note('item/completed', { threadId, turnId: 'turn', item: item('dynamicToolCall', 'read', { tool: 'Read', status: 'completed' }) }),
  ])
  expect(itemOf(state, 'look', threadId)).toMatchObject({ explore: { reads: ['/repo/a.ts'], searches: 2 } })
  expect(itemOf(state, 'mixed', threadId)).not.toHaveProperty('explore')
  expect(itemOf(state, 'read', threadId)).toMatchObject({ status: 'completed', toolDetails: { name: 'Read', target: '/repo/b.ts' } })
})

describe('按需读取会话历史', () => {
  it('恢复对话时保留与最新页相接的已读历史，远端替换历史时不保留旧页', () => {
    const turn = (id: string, text = id) => ({
      id, status: 'completed', items: [item('agentMessage', `item-${id}`, { text })],
    })
    const page = (...turns: ReturnType<typeof turn>[]) => ({ id: 't1', status: { type: 'idle' }, turns }) as unknown as Thread
    const earlier = { turns: 'older-page' }
    const previous = loadRecentThreadHistory(emptyState(), page(turn('old'), turn('recent', '旧回复')), earlier, undefined)
    const before = previous.threads.t1
    const merged = loadRecentThreadHistory(previous, page(turn('recent', '更新回复'), turn('latest')), { turns: 'latest-page' }, before, { preserveEarlier: true })
    expect(merged.threads.t1).toMatchObject({ historyCursor: earlier,
      items: [{ id: 'item-old' }, { id: 'item-recent', text: '更新回复' }, { id: 'item-latest' }],
    })
    const replaced = loadRecentThreadHistory(previous, page(turn('other')), { turns: 'latest-page' }, before, { preserveEarlier: true })
    expect(replaced.threads.t1?.items.map(({ id }) => id)).toEqual(['item-other'])
  })

  it('运行中的长轮次只读到末尾一段时保持条目顺序，缺口两侧不混排', () => {
    const entries = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) =>
      item('agentMessage', `i${from + index}`, { text: `${from + index}` }))
    const turn = (from: number, to: number) => ({ id: 'active', status: 'inProgress', items: entries(from, to) }) as unknown as Turn
    const page = (from: number, to: number) => ({ id: 't1', status: { type: 'active' }, turns: [turn(from, to)] }) as unknown as Thread
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `i${from + index}`)
    const ids = (state: ConversationState) => state.threads.t1?.items.map(({ id }) => id)
    const cursor = { turn: turn(1, 0), items: 'tail', nextTurn: null }
    const before = reduce(loadRecentThreadHistory(emptyState(), page(1, 4), null, undefined), [
      note('item/started', { threadId: 't1', turnId: 'active', item: item('commandExecution', 'long', { command: 'build', status: 'inProgress' }) }),
    ])

    const touching = loadRecentThreadHistory(before, page(3, 6), cursor, before.threads.t1, { preserveEarlier: true })
    expect(ids(touching)).toEqual([...range(1, 6), 'long'])

    const away = loadRecentThreadHistory(before, page(8, 9), cursor, before.threads.t1, { preserveEarlier: true })
    expect(ids(away)).toEqual(['long', 'i8', 'i9'])
    expect(away.threads.t1).toMatchObject({ historyCursor: cursor, status: 'running', activeTurnId: 'active' })
    const filled = prependThreadHistory(away, 't1', { turns: [turn(1, 7)], earlier: null })
    expect(ids(filled)).toEqual([...range(1, 7), 'long', 'i8', 'i9'])
  })

  it('最近页保留实时条目和审批，前插早期页时去重且保持当前轮次', () => {
    const active = { id: 'active', status: 'inProgress', items: [] } as unknown as Turn
    let state = reduce(emptyState(), [
      note('turn/started', { threadId: 't1', turn: active }),
      note('item/started', { threadId: 't1', turnId: 'active', item: item('agentMessage', 'live', { text: '实时回复' }) }),
    ])
    state = applyServerRequest(state, request('item/commandExecution/requestApproval', 'approval', { threadId: 't1', itemId: 'command' }))
    const before = state.threads.t1
    const thread = { id: 't1', status: { type: 'active' }, turns: [active] } as unknown as Thread
    state = loadRecentThreadHistory(state, thread, { turns: 'previous' }, before)
    const older = { id: 'old', status: 'completed', items: [item('agentMessage', 'old-reply', { text: '早期回复' })] } as unknown as Turn
    state = prependThreadHistory(state, 't1', { turns: [older, { ...active, items: [item('agentMessage', 'live', { text: '旧快照' })] as unknown as Turn['items'] }], earlier: null })
    expect(state.threads.t1).toMatchObject({
      activeTurnId: 'active', status: 'running', pendingApprovals: [{ requestId: 'approval' }], historyCursor: null,
      items: [{ id: 'old-reply', text: '早期回复' }, { id: 'live', text: '实时回复' }],
      turns: [{ id: 'old' }, { id: 'active', itemIds: ['live'] }],
    })
  })
})

function threadOf(s: ConversationState, id = 't1') {
  const thread = s.threads[id]
  if (!thread) throw new Error(`missing thread ${id}`)
  return thread
}

function itemOf(s: ConversationState, id: string, threadId?: string): ItemView {
  const found = threadOf(s, threadId).items.find((entry) => entry.id === id)
  if (!found) throw new Error(`missing item ${id}`)
  return found
}

it('后台任务通知保留流式回复和用户占位，状态与结果在主时间线中可见', () => {
  const pending = addOptimisticUser(emptyState(), 't1', { kind: 'user', id: 'pending', text: '继续检查', pending: true })
  const task = item('backgroundTaskNotification', 'task', { status: 'stopped', summary: '检查', result: '**已停止**' })
  const state = reduce(pending, [
    note('item/agentMessage/delta', { threadId: 't1', turnId: 'active', itemId: 'reply', delta: '正在回复' }),
    note('item/completed', { threadId: 't1', turnId: '', item: task }),
  ])
  expect(itemOf(state, 'pending')).toMatchObject({ kind: 'user', pending: true })
  expect(itemOf(state, 'reply')).toMatchObject({ streaming: true })
  expect(threadOf(state)).toMatchObject({ status: 'running', activeTurnId: 'active', turns: [{ itemIds: ['reply'] }] })
  const thread = threadOf(state)
  expect(streamingReplyId(thread)).toBe('reply')
  const inTurn = applyNotification(state, note('item/completed', { threadId: 't1', turnId: 'active', item: task }))
  expect(streamingReplyId(threadOf(inTurn))).toBe('reply')
  expect(groupTurns(thread.items, thread.turns, true)).toContainEqual({
    kind: 'item', key: 'task', item: { kind: 'backgroundTask', id: 'task', status: 'stopped', summary: '检查', result: '**已停止**' },
  })
})

it('记录实际回复完成时间，重读历史时保留同条回复已收到的时间', () => {
  const raw = item('agentMessage', 'reply', { text: '已完成' })
  const startedAtMs = 1_796_000_000_000
  const completedAtMs = startedAtMs + 60_000
  const started = applyNotification(emptyState(), note('item/started', { threadId: 't1', item: raw, startedAtMs }))
  expect(itemOf(started, 'reply')).not.toHaveProperty('completedAtMs')
  const done = applyNotification(started, note('item/completed', { threadId: 't1', item: raw, completedAtMs }))
  expect(itemOf(done, 'reply')).toMatchObject({ completedAtMs, streaming: false })

  const turn = { id: 't', status: 'completed', completedAt: completedAtMs / 1000, items: [raw, { ...raw, id: 'unknown' }] }
  const reread = loadThread(done, { id: 't1', turns: [turn] } as unknown as LoadableThread)
  expect(itemOf(reread, 'reply')).toMatchObject({ completedAtMs })
  expect(itemOf(reread, 'unknown')).not.toHaveProperty('completedAtMs')
  const recorded = loadThread(emptyState(), { id: 't1', turns: [{ ...turn, items: [{ ...raw, completedAtMs }] }] } as unknown as LoadableThread)
  expect(itemOf(recorded, 'reply')).toMatchObject({ completedAtMs })
})

describe('步骤计时与真实改动', () => {
  const started = (raw: Params, startedAtMs: number) => note('item/started', { threadId: 't1', turnId: 'turn', item: raw, startedAtMs })
  const completed = (raw: Params, completedAtMs: number) => note('item/completed', { threadId: 't1', turnId: 'turn', item: raw, completedAtMs })
  const reload = (state: ConversationState, ...items: Params[]) =>
    loadThread(state, { id: 't1', turns: [{ id: 'turn', status: 'inProgress', items }] } as unknown as LoadableThread)
  const running = item('commandExecution', 'c', { command: 'ls', status: 'inProgress', durationMs: null })
  const done = { ...running, status: 'completed' }

  it('重发的开始通知不改变开始时间，答复审批后以条目自带的时间为准', () => {
    const state = reduce(emptyState(), [started(running, 1000), started({ ...running, aggregatedOutput: 'x' }, 5000)])
    expect(itemOf(state, 'c')).toMatchObject({ output: 'x', startedAtMs: 1000 })
    expect(itemOf(applyNotification(state, completed(done, 9000)), 'c')).toMatchObject({ startedAtMs: 1000, completedAtMs: 9000 })
    expect(itemOf(applyNotification(state, completed({ ...done, startedAtMs: 8000 }, 9000)), 'c')).toMatchObject({ startedAtMs: 8000 })
  })

  it('中途打开的对话不把重发的时刻当作开始时间', () => {
    const state = applyNotification(reload(emptyState(), running), started({ ...running, aggregatedOutput: 'x' }, 5000))
    expect(itemOf(state, 'c')).not.toHaveProperty('startedAtMs')
  })

  it('重读历史沿用已收到的计时，没收到过的不补', () => {
    const state = reduce(emptyState(), [started(running, 1000), completed(done, 9000)])
    expect(itemOf(reload(state, done), 'c')).toMatchObject({ startedAtMs: 1000, completedAtMs: 9000 })
    expect(itemOf(reload(emptyState(), done), 'c')).not.toHaveProperty('completedAtMs')
  })

  it('重读历史沿用已收到的真实补丁，只按参数推算的改动以历史为准', () => {
    const change = (path: string, kind: string, diff: string, extra: Params = {}) => ({ path, kind: { type: kind }, diff, ...extra })
    const real = change('a', 'update', '@@ -9 +9 @@\n-x\n+y', { authoritativeDiff: true })
    const state = applyNotification(emptyState(), completed(item('fileChange', 'f', { changes: [real, change('b', 'add', '+旧')] }), 1))
    const loaded = reload(state, item('fileChange', 'f', { changes: [change('a', 'add', '+y'), change('b', 'add', '+新')] }))
    expect(itemOf(loaded, 'f')).toMatchObject({ changes: [{ path: 'a', kind: 'update', diff: real.diff, authoritativeDiff: true }, { path: 'b', diff: '+新' }] })
  })

  it('转入后台的命令和子代理保留标记', () => {
    const agent = item('dynamicToolCall', 's', { namespace: 'claude', tool: 'Agent', arguments: {}, status: 'completed' })
    const state = reduce(emptyState(), [completed({ ...done, background: true }, 1), completed({ ...agent, background: true }, 1), completed({ ...done, id: 'd' }, 1)])
    expect(itemOf(state, 'c')).toMatchObject({ kind: 'command', background: true })
    expect(itemOf(state, 's')).toMatchObject({ kind: 'subagent', background: true })
    expect(itemOf(state, 'd')).not.toHaveProperty('background')
  })
})

it('本轮起点用实时收到开始通知的本机时间，中途打开时用目标机时间，重读不改变', () => {
  vi.useFakeTimers({ now: 50_000 })
  try {
    const turn = (startedAt: number | null, status = 'inProgress') => ({ id: 'turn', status, startedAt, items: [] })
    const load = (state: ConversationState, startedAt: number | null) =>
      loadThread(state, { id: 't1', turns: [turn(startedAt)] } as unknown as LoadableThread)
    const start = (state: ConversationState) => turnStartMs(threadOf(state).turns?.at(-1))
    const live = applyNotification(emptyState(), note('turn/started', { threadId: 't1', turn: turn(20) }))
    expect(start(live)).toBe(50_000)
    vi.setSystemTime(90_000)
    expect(start(load(live, 60))).toBe(50_000)
    expect(threadOf(load(live, 60)).turns).toMatchObject([{ startedAtMs: 20_000 }])
    const opened = load(emptyState(), 20)
    expect(start(opened)).toBe(20_000)
    expect(start(load(opened, 60))).toBe(20_000)
    expect(start(load(emptyState(), null))).toBe(90_000)
    expect(start(applyNotification(live, note('turn/completed', { threadId: 't1', turn: turn(null, 'completed') })))).toBe(20_000)
    expect(turnStartMs(undefined)).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

const userItem = item('userMessage', 'i-user', {
  clientId: null,
  content: [{ type: 'text', text: '请执行命令', text_elements: [] }],
})

it('加载会话时记下 Thread 上的模型与推理强度，后续不带配置的快照保留原值', () => {
  const loaded = loadThread(emptyState(), { id: 't1', model: 'gpt-5.5', reasoningEffort: 'high', turns: [] } as unknown as LoadableThread)
  expect(threadOf(loaded).savedConfig).toEqual({ model: 'gpt-5.5', effort: 'high' })
  const again = loadThread(loaded, { id: 't1', turns: [] } as unknown as LoadableThread)
  expect(threadOf(again).savedConfig).toEqual({ model: 'gpt-5.5', effort: 'high' })
  expect(threadOf(loadThread(emptyState(), { id: 't1', model: null, turns: [] } as unknown as LoadableThread)).savedConfig).toBeUndefined()
})

it('thread/resume 补进的服务档位记入会话配置，thread/read 的快照沿用原值', () => {
  const resumed = loadThread(emptyState(), { id: 't1', model: 'gpt-5.5', reasoningEffort: null, serviceTier: 'priority', turns: [] } as unknown as LoadableThread)
  expect(threadOf(resumed).savedConfig).toEqual({ model: 'gpt-5.5', effort: null, serviceTier: 'priority' })
  const read = loadThread(resumed, { id: 't1', model: 'gpt-5.5', reasoningEffort: null, turns: [] } as unknown as LoadableThread)
  expect(threadOf(read).savedConfig?.serviceTier).toBe('priority')
  const off = loadThread(read, { id: 't1', model: 'gpt-5.5', serviceTier: null, turns: [] } as unknown as LoadableThread)
  expect(threadOf(off).savedConfig?.serviceTier).toBeNull()
})

it('打开会话时采用 daemon 附带的用量，没带时沿用本机已有读数', () => {
  const usage = { total: { totalTokens: 40 }, last: { totalTokens: 30 }, modelContextWindow: 100 }
  const opened = loadThread(emptyState(), { id: 't1', tokenUsage: usage, turns: [] } as unknown as LoadableThread)
  expect(threadOf(opened).tokenUsage).toEqual(usage)
  const reread = loadThread(opened, { id: 't1', turns: [] } as unknown as LoadableThread)
  expect(threadOf(reread).tokenUsage).toEqual(usage)
  const newer = { ...usage, last: { totalTokens: 60 } }
  expect(threadOf(loadThread(reread, { id: 't1', tokenUsage: newer, turns: [] } as unknown as LoadableThread)).tokenUsage).toEqual(newer)
})

describe('跨端会话状态', () => {
  it('中途接入只收到条目结束时沿用列表状态，收到明确的轮次状态后以实时通知为准', () => {
    const partial = applyNotification(emptyState(), note('item/completed', {
      threadId: 't1', turnId: 'turn', item: item('agentMessage', 'step', { text: '正在检查' }),
    }))
    expect(threadDisplayStatus(partial.threads, 't1', 'running')).toBe('running')
    expect(threadDisplayStatus(partial.threads, 't1')).toBe('idle')
    expect(sessionStatus(threadOf(partial))).toBe('idle')
    const update = (status: Params) => applyNotification(partial, note('thread/status/changed', { threadId: 't1', status }))
    const pending = update({ type: 'active', activeFlags: ['waitingOnApproval'] })
    expect(threadDisplayStatus(pending.threads, 't1', 'running')).toBe('pending')
    const idle = update({ type: 'idle' })
    expect(threadDisplayStatus(idle.threads, 't1', 'running')).toBe('idle')
  })

  it('从状态事件区分待审批、待输入和运行中', () => {
    const change = (activeFlags: string[]) => note('thread/status/changed', { threadId: 't1', status: { type: 'active', activeFlags } })
    const pending = applyNotification(emptyState(), change(['waitingOnApproval']))
    expect(sessionStatus(threadOf(pending))).toBe('pending')
    const waiting = applyNotification(pending, change(['waitingOnUserInput']))
    expect(sessionStatus(threadOf(waiting))).toBe('input')
    expect(sessionStatus(threadOf(applyNotification(waiting, change([]))))).toBe('running')
  })

  it('已加载待回答状态的会话在最后一个问题解决后立即恢复运行', () => {
    const waiting = loadThread(emptyState(), {
      id: 't1', status: { type: 'active', activeFlags: ['waitingOnUserInput'] }, turns: [],
    } as unknown as LoadableThread)
    const question = (id: number) => request('item/tool/requestUserInput', id, {
      threadId: 't1', turnId: 'turn1', itemId: `question-${id}`,
      questions: [{ id: 'q', header: '选择', question: '目标分支？', options: [] }],
    })
    const resolve = (state: ConversationState, requestId: number) =>
      applyNotification(state, note('serverRequest/resolved', { threadId: 't1', requestId }))
    const asking = applyServerRequest(applyServerRequest(waiting, question(1)), question(2))
    expect(sessionStatus(threadOf(asking))).toBe('input')
    const stillAsking = resolve(asking, 1)
    expect(sessionStatus(threadOf(stillAsking))).toBe('input')
    const answered = resolve(stillAsking, 2)
    expect(threadOf(answered)).toMatchObject({ status: 'running', activity: 'running', pendingApprovals: [] })
    expect(sessionStatus(threadOf(answered))).toBe('running')
  })

  it('读取历史期间确认回答后，旧历史不会恢复同轮的待回答状态', () => {
    const asking = applyServerRequest(emptyState(), request('item/tool/requestUserInput', 1, {
      threadId: 't1', turnId: 'turn1', itemId: 'question',
      questions: [{ id: 'q', header: '选择', question: '目标分支？', options: [] }],
    }))
    expect(sessionStatus(threadOf(asking))).toBe('input')
    const answered = applyNotification(asking, note('serverRequest/resolved', { requestId: 1 }))
    const history = {
      id: 't1', status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
      turns: [{ id: 'turn1', status: 'inProgress', items: [] }],
    } as unknown as Thread
    const merged = loadRecentThreadHistory(answered, history, null, threadOf(asking))
    expect(threadOf(merged)).toMatchObject({ activeTurnId: 'turn1', activity: 'running', pendingApprovals: [] })
    expect(sessionStatus(threadOf(merged))).toBe('running')
  })

  it('offers continuation only for the current interrupted turn after a server restart', () => {
    const turn = { id: 'restart', status: 'inProgress', items: [] }
    const state = applyNotification(emptyState(), note('turn/started', { threadId: 't1', turn }))
    const stopped = interruptOnServerRestart(state)
    const view = threadOf(stopped)
    expect(view).toMatchObject({ activity: 'interrupted', activeTurnId: null, pendingApprovals: [] })
    expect(currentTurnErrorEntryKey(view)).toBe('error-restart')
    expect(canSendAfterInterruption(view)).toBe(true)
    expect(canSendAfterInterruption(view, { sending: true })).toBe(false)
    expect(canSendAfterInterruption(view, { error: 'paused' })).toBe(true)
    const next = applyNotification(stopped, note('turn/started', { threadId: 't1', turn: { ...turn, id: 'next' } }))
    expect(currentTurnErrorEntryKey(threadOf(next))).toBeUndefined()
    expect(canSendAfterInterruption(threadOf(next))).toBe(false)
  })

  it('进程退出时结束正在运行的会话并清除旧审批', () => {
    const state = applyServerRequest(emptyState(), request('item/commandExecution/requestApproval', 'r', { threadId: 't1', turnId: 'a', command: 'echo test' }))
    const exited = threadOf(failActiveThreads(state, 'Agent 进程已退出'))
    expect(exited).toMatchObject({ activity: 'failed', activeTurnId: null, pendingApprovals: [], error: 'Agent 进程已退出' })
    expect(sessionStatus(exited)).toBe('failed')
  })

  it.each(['completed', 'failed', 'interrupted'] as const)('idle 通知保留 %s，下一轮开始时恢复运行中', (status) => {
    const turn = { id: 'a', status, items: [], error: status === 'failed' ? { message: '发送失败' } : null }
    const finished = reduce(emptyState(), [
      note('turn/started', { threadId: 't1', turn: { ...turn, status: 'inProgress' } }),
      note('turn/completed', { threadId: 't1', turn }),
      note('thread/status/changed', { threadId: 't1', status: { type: 'idle' } }),
    ])
    expect(sessionStatus(threadOf(finished), 'running')).toBe(status)
    if (status === 'failed') expect(threadOf(finished).error).toBe('发送失败')
    const reloaded = loadThread(emptyState(), { id: 't1', status: { type: 'idle' }, turns: [turn] } as unknown as LoadableThread)
    expect(sessionStatus(threadOf(reloaded))).toBe(status)
    const next = applyNotification(finished, note('turn/started', { threadId: 't1', turn: { ...turn, id: 'b', status: 'inProgress' } }))
    expect(sessionStatus(threadOf(next), undefined, true)).toBe('running')
    expect(threadOf(next).error).toBeUndefined()
  })

  it('保留限流重试原文直到恢复输出，忽略已结束轮次迟到的重试', () => {
    const started = { id: 'a', status: 'inProgress', items: [] }
    const status = { type: 'active', activeFlags: [] }
    const retry = note('error', {
      threadId: 't1', turnId: 'a', willRetry: true,
      error: { message: 'Reconnecting... 2/5', additionalDetails: '429 Too Many Requests\nretry after 458s\napi_key=synthetic-marker' },
    })
    const raw = 'Reconnecting... 2/5\n429 Too Many Requests\nretry after 458s\napi_key=[redacted]'
    const state = reduce(emptyState(), [
      note('turn/started', { threadId: 't1', turn: started }), retry,
      note('thread/status/changed', { threadId: 't1', status }),
    ])
    expect(threadOf(state)).toMatchObject({ status: 'running', activeTurnId: 'a', error: raw })
    const reloaded = loadThread(state, { id: 't1', status, turns: [started] } as unknown as LoadableThread)
    expect(threadOf(reloaded).error).toBe(raw)
    const resumed = applyNotification(reloaded, note('item/agentMessage/delta', {
      threadId: 't1', turnId: 'a', itemId: 'reply', delta: '已恢复',
    }))
    expect(threadOf(resumed).error).toBeUndefined()
    const finish = note('turn/completed', { threadId: 't1', turn: { ...started, status: 'failed' } })
    const failed = reduce(reloaded, [finish, retry])
    expect(threadOf(failed)).toMatchObject({ status: 'error', activeTurnId: null, error: raw })
  })

  it('旧轮次迟到的条目和中断结果保留当前轮的运行状态', () => {
    const started = reduce(emptyState(), [
      note('turn/started', { threadId: 't1', turn: { id: 'old', status: 'inProgress', items: [] } }),
      note('turn/started', { threadId: 't1', turn: { id: 'current', status: 'inProgress', items: [] } }),
      note('item/agentMessage/delta', { threadId: 't1', turnId: 'current', itemId: 'reply', delta: '还在运行' }),
    ])
    const running = applyServerRequest(started, request('item/commandExecution/requestApproval', 'approval', {
      threadId: 't1', turnId: 'current', command: 'echo test',
    }))
    const updated = reduce(running, [
      note('item/completed', { threadId: 't1', turnId: 'old', item: userItem }),
      note('error', { threadId: 't1', turnId: 'old', willRetry: false, error: { message: '上一轮出错' } }),
      note('turn/completed', { threadId: 't1', turn: { id: 'old', status: 'interrupted', items: [] } }),
    ])
    const view = threadOf(updated)
    expect(view).toMatchObject({ status: 'running', activeTurnId: 'current' })
    expect(view.error).toBeUndefined()
    expect(view.pendingApprovals).toHaveLength(1)
    expect(view.turns?.[0]).toMatchObject({ id: 'old', outcome: 'interrupted', itemIds: ['i-user'] })
    expect(itemOf(updated, 'reply')).toMatchObject({ streaming: true })
    expect(itemOf(updated, 'i-user')).toMatchObject({ kind: 'user' })

    const finished = applyNotification(updated, note('turn/completed', {
      threadId: 't1', turn: { id: 'current', status: 'interrupted', items: [] },
    }))
    expect(threadOf(finished)).toMatchObject({ activity: 'interrupted', activeTurnId: null, pendingApprovals: [] })
    expect(itemOf(finished, 'reply')).toMatchObject({ streaming: false })
  })

  it('保留停止轮次的零毫秒用时和历史记录', () => {
    const stopped = { id: 'stopped', status: 'interrupted', items: [userItem], durationMs: 0 }
    const state = reduce(emptyState(), [
      note('turn/started', { threadId: 't1', turn: { ...stopped, status: 'inProgress', durationMs: null } }),
      note('turn/completed', { threadId: 't1', turn: stopped }),
      note('turn/started', { threadId: 't1', turn: { id: 'next', status: 'inProgress', items: [] } }),
    ])
    const expected = { id: 'stopped', outcome: 'interrupted', durationMs: 0, itemIds: ['i-user'] }
    expect(threadOf(state).turns?.[0]).toMatchObject(expected)
    const snapshot = { id: 't1', turns: [stopped, { id: 'next', status: 'completed', items: [] }] } as unknown as LoadableThread
    expect(threadOf(loadThread(emptyState(), snapshot)).turns?.[0]).toMatchObject(expected)
    const older = { ...stopped, id: 'older', durationMs: null, startedAt: 100, completedAt: 100 } as unknown as Turn
    const paged = prependThreadHistory(state, 't1', { turns: [older], earlier: null })
    expect(threadOf(paged).turns?.[0]).toMatchObject({ ...expected, id: 'older' })
  })

  it('实时、回放和历史读取使用服务端用时，缺少计时不按客户端时钟估算', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_796_000_000_050)
      const started = applyNotification(emptyState(), note('turn/started', { threadId: 't1', turn: { id: 't', status: 'inProgress', items: [] } }))
      const turn = { id: 't', status: 'interrupted', items: [], durationMs: 544_000 }
      const stopped = note('turn/completed', { threadId: 't1', turn })
      vi.setSystemTime(1_796_000_000_450)
      const done = applyNotification(started, stopped)
      vi.setSystemTime(1_796_000_010_000)
      const expected = { outcome: 'interrupted', durationMs: 544_000 }
      expect(threadOf(done).turns?.[0]).toMatchObject(expected)
      expect(threadOf(applyNotification(emptyState(), stopped)).turns?.[0]).toMatchObject(expected)
      const read = (durationMs: number | null) => loadThread(emptyState(), { id: 't1', turns: [{ ...turn, durationMs }] } as unknown as LoadableThread)
      expect(threadOf(read(544_000)).turns?.[0]).toMatchObject(expected)
      expect(threadOf(read(null)).turns?.[0]?.durationMs).toBeNull()
      const missing = note('turn/completed', { threadId: 't1', turn: { ...turn, durationMs: null } })
      expect(threadOf(applyNotification(started, missing)).turns?.[0]?.durationMs).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('子代理条目', () => {
  it.each(['turn/completed', 'thread/closed', 'thread/deleted'])('父轮次中断后继续显示子代理，直到子会话收到 %s', (method) => {
    const update = (state: ConversationState, name: string, params: Params) => applyNotification(state, note(name, params))
    let state = update(emptyState(), 'item/completed', { threadId: 't1', turnId: 'parent-turn',
      item: item('collabAgentToolCall', 'spawn', {
        tool: 'spawnAgent', status: 'completed', agentsStates: { child: { status: 'running' } },
      }),
    })
    state = update(state, 'turn/completed', { threadId: 't1', turn: { id: 'parent-turn', status: 'interrupted' } })
    expect(threadDisplayStatus(state.threads, 't1')).toBe('interrupted')
    expect(subagentProgressLabel(state.threads, 't1')).toBeUndefined()

    state = update(state, 'thread/started', { thread: { id: 'child', parentThreadId: 't1', status: { type: 'active' } } })
    state = update(state, 'turn/started', { threadId: 'child', turn: { id: 'child-turn', status: 'inProgress' } })
    expect(threadDisplayStatus(state.threads, 't1')).toBe('waiting')
    expect(subagentProgressLabel(state.threads, 't1')).toBe('子代理仍在处理…')
    expect(threadOf(state)).toMatchObject({ activity: 'interrupted', activeTurnId: null })
    expect(interruptTurnIdOf(threadOf(state))).toBeNull()
    expect(subagentProgressLabel(state.threads, 'unrelated')).toBeUndefined()

    state = update(state, method, { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } })
    expect(threadDisplayStatus(state.threads, 't1')).toBe('interrupted')
    expect(subagentProgressLabel(state.threads, 't1')).toBeUndefined()
  })

  it('Claude 后台任务只更新会话状态，不重复显示子会话进度，pi 仍按自己的轮次同步', () => {
    const stopped = applyNotification(emptyState(), note('turn/completed', {
      threadId: 't1', turn: { id: 'turn', status: 'interrupted' },
    }))
    const tasks = (type: string) => applyNotification(stopped, note('qingcode/backgroundTasks/snapshot', {
      threads: [{ threadId: 't1', tasks: [{ id: 'task', type, description: '核对变更' }] }],
    }))
    const delegated = tasks('local_agent')
    expect(threadDisplayStatus(delegated.threads, 't1')).toBe('waiting')
    expect(subagentProgressLabel(delegated.threads, 't1')).toBeUndefined()
    const bash = tasks('local_bash')
    expect(threadDisplayStatus(bash.threads, 't1')).toBe('interrupted')
    expect(subagentProgressLabel(bash.threads, 't1')).toBeUndefined()
    const cleared = applyNotification(delegated, note('qingcode/backgroundTasks/updated', { threadId: 't1', tasks: [] }))
    expect(threadDisplayStatus(cleared.threads, 't1')).toBe('interrupted')
    const piRun = applyNotification(stopped, note('turn/started', { threadId: 't1', turn: { id: 'next', status: 'inProgress' } }))
    expect(threadDisplayStatus(piRun.threads, 't1')).toBe('running')
    expect(subagentProgressLabel(piRun.threads, 't1')).toBeUndefined()
  })

  it('区分调用已返回和子代理自己的状态', () => {
    const spawn = item('collabAgentToolCall', 'spawn', { tool: 'spawnAgent', status: 'inProgress' })
    const atStart = applyNotification(emptyState(), note('item/started', { threadId: 't1', item: spawn }))
    expect(itemOf(atStart, 'spawn')).toMatchObject({ kind: 'subagent', title: '启动子代理', status: '调用中' })
    const completed = {
      ...spawn, status: 'completed', agentsStates: { child: { status: 'running', message: null } },
    }
    const atReturn = applyNotification(atStart, note('item/completed', { threadId: 't1', item: completed }))
    expect(itemOf(atReturn, 'spawn')).toMatchObject({
      status: '调用已返回',
      agents: [{ threadId: 'child', status: '运行中' }],
    })
  })

  it('从历史还原 Codex 子代理活动和 Claude 委派', () => {
    const items = [
      item('subAgentActivity', 'activity', { kind: 'completed', agentPath: '/root/review' }),
      item('dynamicToolCall', 'delegate', {
        tool: 'Agent', namespace: 'claude', status: 'failed', arguments: { description: '核对文档' },
      }),
    ]
    const thread = { id: 't1', status: { type: 'idle' }, turns: [{ id: 'turn', status: 'completed', items }] }
    const state = loadThread(emptyState(), thread as unknown as LoadableThread)
    expect(threadOf(state).items).toEqual([
      { kind: 'subagent', id: 'activity', title: '子代理', status: '已完成', detail: '/root/review' },
      { kind: 'subagent', id: 'delegate', toolCall: true, callOutcome: 'failed', title: '委派给子代理', status: '调用失败', detail: '核对文档', name: '核对文档' },
    ])
  })

  it('历史最后一轮失败时显示失败原因，之前失败而后成功则不显示', () => {
    const failed = { id: 'a', status: 'failed', error: { message: '429: usage limit' }, items: [] }
    const ok = { id: 'b', status: 'completed', error: null, items: [] }
    const load = (turns: unknown[]) =>
      threadOf(loadThread(emptyState(), { id: 't1', status: { type: 'idle' }, turns } as unknown as LoadableThread))
    expect(load([ok, failed])).toMatchObject({ status: 'error', error: '429: usage limit' })
    const recovered = load([failed, ok])
    expect(recovered.status).toBe('idle')
    expect(recovered.error).toBeUndefined()
  })
})

const reasoningStart = item('reasoning', 'i-reason', { summary: [], content: [] })
const reasoningDone = item('reasoning', 'i-reason', { summary: ['分析', '确认'], content: [] })

const commandStart = item('commandExecution', 'i-command', {
  command: 'echo hi',
  cwd: '/tmp',
  status: 'inProgress',
  commandActions: [],
  aggregatedOutput: '',
  exitCode: null,
  processId: null,
  source: 'userShell',
  pluginId: null,
  scriptPath: null,
  durationMs: null,
})
const commandDone = item('commandExecution', 'i-command', {
  ...commandStart,
  status: 'completed',
  aggregatedOutput: 'hi\n',
  exitCode: 0,
  durationMs: 12,
})

const patchChange = {
  path: 'a.txt',
  kind: { type: 'update', move_path: null },
  diff: '--- a/a.txt\n+++ b/a.txt\n+hello\n',
}
const patchChange2 = {
  path: 'b.txt',
  kind: { type: 'add' },
  diff: '--- /dev/null\n+++ b/b.txt\n+world\n',
}
const fileChangeStart = item('fileChange', 'i-file', {
  changes: [patchChange],
  status: 'inProgress',
})
const fileChangeDone = item('fileChange', 'i-file', {
  changes: [patchChange, patchChange2],
  status: 'completed',
})

const agentStart = item('agentMessage', 'i-agent', {
  text: '',
  phase: null,
  moderation: null,
  memoryCitation: null,
  delivery: null,
  questions: null,
})
const agentDone = item('agentMessage', 'i-agent', {
  ...agentStart,
  text: '完成了',
})

function fullTurnNotifications(): ServerNotification[] {
  return [
    note('thread/started', { thread: { id: 't1', status: { type: 'idle' }, turns: [] } }),
    note('turn/started', {
      threadId: 't1',
      turnId: 'turn1',
      turn: { id: 'turn1', status: 'inProgress', items: [], error: null },
    }),
    note('item/started', { threadId: 't1', turnId: 'turn1', item: userItem }),
    note('item/completed', { threadId: 't1', turnId: 'turn1', item: userItem }),
    note('item/started', { threadId: 't1', turnId: 'turn1', item: reasoningStart }),
    note('item/reasoning/summaryPartAdded', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-reason',
      summaryIndex: 0,
    }),
    note('item/reasoning/summaryTextDelta', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-reason',
      summaryIndex: 0,
      delta: '分析',
    }),
    note('item/reasoning/summaryPartAdded', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-reason',
      summaryIndex: 1,
    }),
    note('item/reasoning/summaryTextDelta', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-reason',
      summaryIndex: 1,
      delta: '确认',
    }),
    note('item/completed', { threadId: 't1', turnId: 'turn1', item: reasoningDone }),
    note('item/started', { threadId: 't1', turnId: 'turn1', item: commandStart }),
    note('item/commandExecution/outputDelta', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-command',
      delta: 'hi\n',
    }),
    note('item/completed', { threadId: 't1', turnId: 'turn1', item: commandDone }),
    note('item/started', { threadId: 't1', turnId: 'turn1', item: fileChangeStart }),
    note('item/fileChange/outputDelta', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-file',
      delta: 'patch output\n',
    }),
    note('item/fileChange/patchUpdated', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-file',
      changes: [patchChange, patchChange2],
    }),
    note('item/completed', { threadId: 't1', turnId: 'turn1', item: fileChangeDone }),
    note('item/started', { threadId: 't1', turnId: 'turn1', item: agentStart }),
    note('item/agentMessage/delta', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-agent',
      delta: '完成',
    }),
    note('item/agentMessage/delta', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-agent',
      delta: '了',
    }),
    note('item/completed', { threadId: 't1', turnId: 'turn1', item: agentDone }),
    note('thread/tokenUsage/updated', {
      threadId: 't1',
      turnId: 'turn1',
      tokenUsage: { total: { inputTokens: 10 }, last: { inputTokens: 2 }, modelContextWindow: null },
    }),
    note('turn/completed', {
      threadId: 't1',
      turn: { id: 'turn1', status: 'completed', items: [], error: null },
    }),
  ]
}

describe('conversation reducer', () => {
  it('还原一次完整 turn 的流式增量', () => {
    const initial = emptyState()
    const state = reduce(initial, fullTurnNotifications())
    const thread = threadOf(state)

    expect(initial.threads).toEqual({})
    expect(state).not.toBe(initial)
    expect(thread.items.map((entry) => entry.kind)).toEqual([
      'user',
      'reasoning',
      'command',
      'fileChange',
      'agent',
    ])
    expect(itemOf(state, 'i-user')).toMatchObject({ kind: 'user', text: '请执行命令' })
    expect(itemOf(state, 'i-reason')).toMatchObject({
      kind: 'reasoning',
      summary: '分析\n\n确认',
      streaming: false,
    })
    expect(itemOf(state, 'i-command')).toMatchObject({
      kind: 'command',
      command: 'echo hi',
      cwd: '/tmp',
      output: 'hi\n',
      exitCode: 0,
      status: 'completed',
    })
    expect(itemOf(state, 'i-file')).toMatchObject({
      kind: 'fileChange',
      status: 'completed',
      changes: [
        { path: 'a.txt', kind: 'update', diff: expect.stringContaining('patch output\n') },
        { path: 'b.txt', kind: 'add' },
        { path: '(patch output)', kind: 'output', diff: 'patch output\n' },
      ],
    })
    expect(itemOf(state, 'i-agent')).toMatchObject({
      kind: 'agent',
      text: '完成了',
      streaming: false,
    })
    expect(thread.status).toBe('idle')
    expect(thread.activeTurnId).toBeNull()
    expect(thread.tokenUsage).toEqual({
      total: { inputTokens: 10 },
      last: { inputTokens: 2 },
      modelContextWindow: null,
    })
  })

  it('审批出现、去重、本地解决与 server 通知解决', () => {
    const commandApproval = request('item/commandExecution/requestApproval', 5, {
      kind: 'command',
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-command',
      startedAtMs: 1,
      command: 'echo hi',
      cwd: '/tmp',
      reason: '需要执行 shell',
      commandActions: [],
      environmentId: null,
    })
    let state = applyServerRequest(emptyState(), commandApproval)
    expect(threadOf(state).pendingApprovals).toHaveLength(1)
    const approval = threadOf(state).pendingApprovals[0]!
    expect(approval).toMatchObject({
      requestId: 5,
      threadId: 't1',
      itemId: 'i-command',
      kind: 'command',
      method: 'item/commandExecution/requestApproval',
    })
    expect(approval.detail).toContain('echo hi')
    expect(threadOf(state).status).toBe('running')

    expect(approvalResponse(approval, 'accept')).toEqual({ decision: 'accept' })
    expect(approvalResponse(approval, 'acceptForSession')).toEqual({ decision: 'acceptForSession' })
    expect(approvalResponse(approval, 'decline')).toEqual({ decision: 'decline' })

    state = applyServerRequest(state, commandApproval)
    expect(threadOf(state).pendingApprovals).toHaveLength(1)
    state = resolveServerRequest(state, 5)
    expect(threadOf(state).pendingApprovals).toEqual([])

    state = applyServerRequest(state, request('item/fileChange/requestApproval', 6, {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-file',
      startedAtMs: 2,
      reason: '写入文件',
      grantRoot: null,
    }))
    expect(approvalResponse(threadOf(state).pendingApprovals[0]!, 'acceptForSession')).toEqual({
      decision: 'acceptForSession',
    })
    state = applyNotification(state, note('serverRequest/resolved', { threadId: 't1', requestId: 6 }))
    expect(threadOf(state).pendingApprovals).toEqual([])
  })

  it('权限与旧版审批生成 vendor 响应体', () => {
    const permissions = request('item/permissions/requestApproval', 7, {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-perm',
      environmentId: null,
      startedAtMs: 3,
      cwd: '/repo',
      reason: '需要网络',
      permissions: { network: { enabled: true }, fileSystem: null },
    })
    const state = applyServerRequest(emptyState(), permissions)
    const approval = threadOf(state).pendingApprovals[0]!
    expect(approval.kind).toBe('permissions')
    expect(approvalResponse(approval, 'accept')).toEqual({
      permissions: { network: { enabled: true } },
      scope: 'turn',
    })
    expect(approvalResponse(approval, 'acceptForSession')).toEqual({
      permissions: { network: { enabled: true } },
      scope: 'session',
    })
    expect(approvalResponse(approval, 'decline')).toEqual({ permissions: {}, scope: 'turn' })

    const legacyCommand = request('execCommandApproval', 8, {
      conversationId: 't2',
      callId: 'call-1',
      approvalId: null,
      command: ['git', 'status'],
      cwd: '/repo',
      reason: null,
      parsedCmd: [],
    })
    const legacyState = applyServerRequest(emptyState(), legacyCommand)
    const legacyApproval = threadOf(legacyState, 't2').pendingApprovals[0]!
    expect(legacyApproval.kind).toBe('command')
    expect(approvalResponse(legacyApproval, 'accept')).toEqual({ decision: 'approved' })
    expect(approvalResponse(legacyApproval, 'acceptForSession')).toEqual({
      decision: 'approved_for_session',
    })
    expect(approvalResponse(legacyApproval, 'decline')).toEqual({
      decision: { denied: { rejection: '用户拒绝该操作' } },
    })

    const legacyPatch = request('applyPatchApproval', 9, {
      conversationId: 't2',
      callId: 'call-2',
      fileChanges: { 'a.txt': { kind: 'update' } },
      reason: null,
      grantRoot: null,
    })
    const patchState = applyServerRequest(emptyState(), legacyPatch)
    const patchApproval = threadOf(patchState, 't2').pendingApprovals[0]!
    expect(patchApproval.detail).toContain('a.txt')
    expect(approvalResponse(patchApproval, 'accept')).toEqual({ decision: 'approved' })
  })

  it('中断、错误通知与未知通知', () => {
    let state = reduce(emptyState(), [
      note('turn/started', {
        threadId: 't1',
        turnId: 'turn1',
        turn: { id: 'turn1', status: 'inProgress', items: [], error: null },
      }),
      note('item/started', { threadId: 't1', turnId: 'turn1', item: agentStart }),
      note('turn/completed', {
        threadId: 't1',
        turn: { id: 'turn1', status: 'interrupted', items: [], error: null },
      }),
    ])
    expect(threadOf(state).status).toBe('error')
    expect(threadOf(state).activeTurnId).toBeNull()
    expect(threadOf(state).error).toBe('Turn interrupted')
    expect(itemOf(state, 'i-agent')).toMatchObject({ streaming: false })

    state = applyNotification(state, note('error', {
      threadId: 't1',
      turnId: 'turn2',
      willRetry: false,
      error: { message: '连接失败' },
    }))
    expect(threadOf(state).error).toBe('连接失败')

    const otherState = applyServerRequest(emptyState(), request('item/tool/requestUserInput', 12, {
      threadId: 't3',
      turnId: 'turn3',
      itemId: 'i-question',
      questions: [],
      isBlocking: true,
    }))
    expect(threadOf(otherState, 't3').pendingApprovals[0]).toMatchObject({
      kind: 'other',
      method: 'item/tool/requestUserInput',
    })

    const before = state
    const after = applyNotification(before, note('some/unknown', { threadId: 't1' }))
    expect(after).toBe(before)
    expect(() => applyNotification(before, { method: 'turn/started' } as unknown as ServerNotification)).not.toThrow()
  })

  it('loadThread 后可继续接收增量并保留未决审批', () => {
    const thread = {
      id: 't1',
      status: { type: 'idle' },
      turns: [
        {
          id: 'turn0',
          status: 'completed',
          error: null,
          items: [userItem, item('agentMessage', 'i-agent', { ...agentStart, text: '已有' })],
        },
      ],
    } as unknown as LoadableThread

    let state = applyServerRequest(emptyState(), request('item/commandExecution/requestApproval', 11, {
      threadId: 't1',
      turnId: 'turn0',
      itemId: 'i-command',
      command: 'echo hi',
    }))
    state = loadThread(state, thread)
    expect(threadOf(state).items).toHaveLength(2)
    expect(itemOf(state, 'i-agent')).toMatchObject({ text: '已有', streaming: false })
    expect(threadOf(state).pendingApprovals).toHaveLength(1)

    const before = state
    state = applyNotification(state, note('item/agentMessage/delta', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'i-agent',
      delta: '，新增',
    }))
    expect(before).not.toBe(state)
    expect(itemOf(before, 'i-agent')).toMatchObject({ text: '已有' })
    expect(itemOf(state, 'i-agent')).toMatchObject({ text: '已有，新增', streaming: true })

    state = applyNotification(state, note('item/completed', {
      threadId: 't1',
      turnId: 'turn1',
      item: item('agentMessage', 'i-agent', { ...agentStart, text: '已有，新增' }),
    }))
    expect(itemOf(state, 'i-agent')).toMatchObject({ text: '已有，新增', streaming: false })
  })

  it('用户消息解析图片、附件文件与技能', () => {
    const thread = {
      id: 't1',
      status: { type: 'idle' },
      turns: [
        {
          id: 'turn0',
          status: 'completed',
          startedAt: 1760000000,
          error: null,
          items: [
            item('userMessage', 'u1', {
              content: [
                { type: 'skill', name: 'commit-push', path: '/s/SKILL.md' },
                { type: 'text', text: '看图 /commit-push 继续' },
                { type: 'image', url: 'data:image/png;base64,AAAA' },
                { type: 'localImage', path: '/tmp/a.png' },
                { type: 'mention', name: 'a.log', path: '/tmp/a.log' },
              ],
            }),
          ],
        },
      ],
    } as unknown as LoadableThread
    const state = loadThread(emptyState(), thread)
    expect(itemOf(state, 'u1')).toEqual({
      kind: 'user',
      id: 'u1',
      text: '看图 /commit-push 继续',
      images: ['data:image/png;base64,AAAA', '/tmp/a.png'],
      files: ['/tmp/a.log'],
      skills: ['commit-push'],
      inputExtras: [
        { type: 'skill', name: 'commit-push', path: '/s/SKILL.md' },
        { type: 'image', url: 'data:image/png;base64,AAAA' },
        { type: 'localImage', path: '/tmp/a.png' },
        { type: 'mention', name: 'a.log', path: '/tmp/a.log' },
      ],
      sentAt: 1760000000000,
    })
  })
})

const textInput = (text: string): UserInput[] => [{ type: 'text', text, text_elements: [] }]

describe('乐观用户消息', () => {
  it('keeps only the manually typed continuation visible after a history reload', () => {
    const history = { id: 't1', status: { type: 'idle' }, turns: [
      { id: 'original', status: 'interrupted', items: [item('userMessage', 'ask', { content: textInput('Build') })] },
      { id: 'button', status: 'interrupted', items: [
        item('userMessage', 'echo', { clientId: '12345678-5143-8000-8000-123456789abc', content: textInput('继续') }),
        item('agentMessage', 'progress', { text: 'Working' }),
      ] },
      { id: 'typed', status: 'completed', items: [item('userMessage', 'manual', { content: textInput('继续') })] },
    ] } as unknown as Thread
    const { items, turns } = threadOf(loadRecentThreadHistory(emptyState(), history, null, undefined))
    expect(groupTurns(items, turns, false).map(entry => entry.key)).toEqual([
      'ask', 'stopped-original', 'progress', 'stopped-button', 'manual',
    ])
  })

  it('keeps a stopped opener before later turns across full and short history refreshes', () => {
    const stopped = { id: 'initial', status: 'interrupted', durationMs: 1655, items: [] }
    const resumed = { id: 'resumed', status: 'interrupted', items: [
      item('userMessage', 'continue', { content: textInput('Continue') }),
      item('agentMessage', 'progress', { text: 'Working' }),
    ] }
    const prompt = (id: string) => item('userMessage', id, { clientId: id, content: textInput('Update cards') })
    const previous = { id: 'previous', status: 'interrupted', durationMs: 187878, items: [prompt('first')] }
    const active = { id: 'active', status: 'inProgress', items: [prompt('second'), item('agentMessage', 'reply', { text: 'Checking' })] }
    const page = (...turns: Params[]) => ({ id: 't1', status: { type: 'active' }, turns }) as unknown as Thread
    let state = addOptimisticUser(emptyState(), 't1', userItemFromInput('package', textInput('Build installer')))
    state = applyNotification(state, note('turn/started', { threadId: 't1', turn: { id: stopped.id, status: 'inProgress', items: [] } }))
    state = linkOptimisticUserToTurn(state, 't1', stopped.id, 'package')
    state = applyNotification(state, note('turn/completed', { threadId: 't1', turn: stopped }))
    const check = () => {
      const { items, turns } = threadOf(state)
      expect(items.map(({ id }) => id)).toEqual(['package', 'continue', 'progress', 'first', 'second', 'reply'])
      expect(groupTurns(items, turns, true).map(({ key }) => key)).toEqual([
        'package', 'stopped-initial', 'continue', 'progress', 'stopped-resumed', 'first', 'stopped-previous', 'second', 'reply',
      ])
    }
    state = loadRecentThreadHistory(state, page(stopped, resumed, previous, active), null, threadOf(state))
    check()
    state = loadRecentThreadHistory(state, page(previous, active), { turns: 'older' }, threadOf(state), { preserveEarlier: true })
    check()
    expect(itemOf(state, 'package')).toMatchObject({ pending: true, accepted: true })
    const echo = item('userMessage', 'remote', { clientId: 'package', content: textInput('Build installer') })
    state = applyNotification(state, note('item/completed', { threadId: 't1', turnId: stopped.id, item: echo }))
    check()
    expect(itemOf(state, 'package')).not.toHaveProperty('pending')
  })

  it('keeps interrupted openers across a history gap and reconciles an echo on the older page', () => {
    const stopped = { id: 'initial', status: 'interrupted', items: [] }
    const input = textInput('Build installer')
    let state = addOptimisticUser(emptyState(), 't1', userItemFromInput('local', input))
    state = applyNotification(state, note('turn/completed', { threadId: 't1', turn: stopped }))
    state = linkOptimisticUserToTurn(state, 't1', stopped.id, 'local')
    const latest = { id: 't1', turns: [{ id: 'active', status: 'inProgress', items: [
      item('userMessage', 'new', { clientId: 'new', content: input }),
    ] }] } as unknown as Thread
    state = loadRecentThreadHistory(state, latest, { turns: 'older' }, threadOf(state), { preserveEarlier: true })
    expect(threadOf(state).items.map(({ id }) => id)).toEqual(['local', 'new'])
    expect(threadOf(state).turns?.[0]).toMatchObject({ id: 'initial', itemIds: ['local'], outcome: 'interrupted' })
    const echo = item('userMessage', 'remote', { clientId: 'local', content: input })
    for (const items of [[], [echo]]) {
      const turns = [
        { ...stopped, items },
        { id: 'middle', status: 'completed', items: [item('agentMessage', 'progress', { text: 'Working' })] },
      ] as unknown as Turn[]
      const filled = prependThreadHistory(state, 't1', { turns, earlier: null })
      expect(threadOf(filled).items.map(({ id }) => id)).toEqual(['local', 'progress', 'new'])
      const opener = itemOf(filled, 'local')
      expect(opener.kind === 'user' && !!opener.pending).toBe(!items.length)
    }
  })

  it('发送内容先转成占位气泡（含技能、图片、附件）', () => {
    const input: UserInput[] = [
      { type: 'skill', name: 'review', path: '/s/review' },
      { type: 'text', text: '看图 /review 继续', text_elements: [] },
      { type: 'image', url: 'data:image/png;base64,AAAA' },
      { type: 'mention', name: 'a.log', path: '/tmp/a.log' },
    ]
    expect(userItemFromInput('local-1', input)).toEqual({
      kind: 'user',
      id: 'local-1',
      text: '看图 /review 继续',
      images: ['data:image/png;base64,AAAA'],
      files: ['/tmp/a.log'],
      inputExtras: [input[0], input[2], input[3]],
      skills: ['review'],
      pending: true,
    })
  })

  it('草稿态占位搬到真实会话后，被服务端回显替换且不重复', () => {
    let state = addOptimisticUser(emptyState(), DRAFT_THREAD_ID, userItemFromInput('local-1', textInput('你好')))
    expect(threadOf(state, DRAFT_THREAD_ID).items[0]).toMatchObject({ id: 'local-1', pending: true })
    state = moveOptimisticUsers(state, DRAFT_THREAD_ID, 't1')
    expect(state.threads[DRAFT_THREAD_ID]).toBeUndefined()
    expect(threadOf(state).items.map((item) => item.id)).toEqual(['local-1'])
    state = applyNotification(state, note('item/completed', { threadId: 't1', turnId: 'turn1', item: userItem }))
    expect(threadOf(state).items).toHaveLength(1)
    expect(threadOf(state).items[0]).toMatchObject({ id: 'i-user', kind: 'user', text: '请执行命令' })
    expect(threadOf(state).items[0]).not.toHaveProperty('pending', true)
  })

  it('turn/started 里带回显时同样替换占位', () => {
    let state = addOptimisticUser(emptyState(), 't1', userItemFromInput('local-1', textInput('你好')))
    state = applyNotification(state, note('turn/started', {
      threadId: 't1',
      turnId: 'turn1',
      turn: { id: 'turn1', status: 'inProgress', items: [userItem] },
    }))
    expect(threadOf(state).items.map((item) => item.id)).toEqual(['i-user'])
  })

  it('历史快照和实时回显用同一个客户端消息 ID 合并带图消息', () => {
    const input: UserInput[] = [...textInput('看图'), { type: 'image', url: 'data:image/png;base64,AAAA' }]
    let state = addOptimisticUser(emptyState(), 't1', userItemFromInput('local-1', input))
    const before = threadOf(state)
    const turn = { id: 'turn1', status: 'inProgress', items: [] }
    state = reduce(state, [
      note('turn/started', { threadId: 't1', turn }),
      note('item/started', { threadId: 't1', turnId: turn.id, item: item('userMessage', 'live-user', {
        clientId: 'local-1', content: input,
      }), startedAtMs: 1760000000000 }),
      note('item/agentMessage/delta', { threadId: 't1', turnId: turn.id, itemId: 'reply', delta: '正在看图' }),
    ])
    const history = { ...turn, items: [item('userMessage', 'history-user', { clientId: 'local-1', content: input })] }
    const thread = { id: 't1', status: { type: 'active' }, turns: [history] } as unknown as Thread
    state = loadRecentThreadHistory(state, thread, null, before)
    expect(threadOf(state).items).toMatchObject([
      { id: 'local-1', kind: 'user', text: '看图', images: ['data:image/png;base64,AAAA'], sentAt: 1760000000000 },
      { id: 'reply', kind: 'agent', text: '正在看图' },
    ])
    expect(threadOf(state).turns?.[0]?.itemIds).toEqual(['local-1', 'reply'])
  })

  it('历史先收到回显时，合并与恢复发送都不会重新加回占位', () => {
    const input = textInput('问题')
    const pending = userItemFromInput('local-1', input)
    let state = addOptimisticUser(emptyState(), 't1', pending)
    const echo = item('userMessage', 'server-id', { clientId: 'local-1', content: input })
    const turn = { id: 'turn1', status: 'inProgress', items: [echo] }
    const thread = { id: 't1', turns: [turn] } as unknown as Thread
    state = loadRecentThreadHistory(state, thread, null, undefined)
    state = addOptimisticUser(state, 't1', pending)
    expect(threadOf(state).items).toMatchObject([{ id: 'local-1', text: '问题' }])
    expect(threadOf(state).items[0]).not.toHaveProperty('pending', true)
  })

  it('历史加载保留尚未回显的占位，确认后同内容的两次发送各显示一条', () => {
    const input: UserInput[] = [{ type: 'image', url: 'data:image/png;base64,AAAA' }]
    const older = item('userMessage', 'first-send', { content: input })
    const history = { id: 't1', turns: [{ id: 'older', items: [older] }] } as unknown as Thread
    let state = loadThread(emptyState(), history)
    state = addOptimisticUser(state, 't1', userItemFromInput('second-send', input))
    state = loadRecentThreadHistory(state, history, null, threadOf(state))
    expect(threadOf(state).items.map((entry) => entry.id)).toEqual(['first-send', 'second-send'])
    state = applyNotification(state, note('turn/started', {
      threadId: 't1',
      turn: { id: 'next', status: 'inProgress', items: [
        item('userMessage', 'second-item', { clientId: 'second-send', content: input }),
      ] },
    }))
    expect(threadOf(state).items.map((entry) => entry.id)).toEqual(['first-send', 'second-send'])
    expect(threadOf(state).items.every((entry) => entry.kind === 'user' && !entry.pending)).toBe(true)
  })

  it('搬运草稿占位时保留真实会话先到的回显', () => {
    const input = textInput('同一条消息')
    let state = addOptimisticUser(emptyState(), DRAFT_THREAD_ID, userItemFromInput('local-1', input))
    state = applyNotification(state, note('item/completed', {
      threadId: 't1', item: item('userMessage', 'echo', { clientId: 'local-1', content: input }),
    }))
    state = moveOptimisticUsers(state, DRAFT_THREAD_ID, 't1')
    expect(state.threads[DRAFT_THREAD_ID]).toBeUndefined()
    expect(threadOf(state).items).toMatchObject([{ id: 'local-1', text: '同一条消息' }])
    expect(threadOf(state).items[0]).not.toHaveProperty('pending', true)
  })

  it('旧消息的重复通知和其他客户端的相同正文都保留本地占位', () => {
    const input = textInput('相同正文')
    const first = item('userMessage', 'old', { content: input })
    const receive = (state: ConversationState, raw: Params) => applyNotification(state, note('item/completed', {
      threadId: 't1', turnId: 'turn1', item: raw,
    }))
    let state = receive(emptyState(), first)
    state = addOptimisticUser(state, 't1', userItemFromInput('local-1', input))
    state = receive(state, first)
    state = receive(state, item('userMessage', 'external', { clientId: 'external-1', content: input }))
    expect(threadOf(state).items.map((entry) => entry.id)).toEqual(['old', 'local-1', 'external-1'])
    expect(threadOf(state).items[1]).toMatchObject({ pending: true })
    state = receive(state, item('userMessage', 'local-echo', { clientId: 'local-1', content: input }))
    expect(threadOf(state).items.map((entry) => entry.id)).toEqual(['old', 'local-1', 'external-1'])
    expect(threadOf(state).items[1]).not.toHaveProperty('pending', true)
  })

  it.each(['claude', 'pi'] as const)('%s 引导保持等待，直到在实际接收轮次中收到对应回显', (agent) => {
    const input = textInput('补充要求')
    const receive = (state: ConversationState, turnId: string, raw: Params) => applyNotification(state, note('item/completed', {
      threadId: 't1', turnId, item: raw,
    }))
    let state = addOptimisticUser(emptyState(), 't1', pendingSteerItem(agent, 'local', input))
    state = receive(state, 'current', item('userMessage', 'external', { content: input }))
    expect(threadOf(state).items[0]).toMatchObject({ id: 'local', pendingSteer: true })

    const echo = item('userMessage', 'server', { clientId: 'local', content: input, steering: 'nextTurn' })
    state = receive(receive(state, 'next', echo), 'next', echo)
    expect(threadOf(state).items.map(({ id }) => id)).toEqual(['external', 'local'])
    expect(threadOf(state).items[1]).toMatchObject({ steering: 'nextTurn' })
    expect(threadOf(state).items[1]).not.toHaveProperty('pendingSteer')
    expect(threadOf(state).turns?.find(({ id }) => id === 'next')?.itemIds).toEqual(['local'])
  })

  it('旧版 Codex 的无标识回显按引导正文与附件确认送达', () => {
    const image: UserInput = { type: 'image', url: 'data:image/png;base64,AAAA' }
    const receive = (state: ConversationState, id: string, content: UserInput[]) =>
      applyNotification(state, note('item/completed', { threadId: 't1', turnId: 'turn1', item: item('userMessage', id, { content }) }))
    let state = addOptimisticUser(emptyState(), 't1', pendingSteerItem('codex', 'local', [image]))
    state = receive(state, 'external', textInput('另一条消息'))
    expect(threadOf(state).items[0]).toMatchObject({ pendingSteer: true })
    state = receive(state, 'echo', [image])
    expect(threadOf(state).items.map(({ id }) => id)).toEqual(['external', 'echo'])
    expect(steerOutcome(threadOf(state), { clientId: 'local', turnId: 'turn1' })).toBe('delivered')
  })

  it('连续两条占位按到达顺序分别被回显替换', () => {
    let state = addOptimisticUser(emptyState(), 't1', userItemFromInput('l1', textInput('一')))
    state = addOptimisticUser(state, 't1', userItemFromInput('l2', textInput('二')))
    state = applyNotification(state, note('item/completed', {
      threadId: 't1',
      item: item('userMessage', 'u1', { content: [{ type: 'text', text: '一' }] }),
    }))
    expect(threadOf(state).items.map((item) => item.id)).toEqual(['u1', 'l2'])
    state = applyNotification(state, note('item/completed', {
      threadId: 't1',
      item: item('userMessage', 'u2', { content: [{ type: 'text', text: '二' }] }),
    }))
    expect(threadOf(state).items.map((item) => item.id)).toEqual(['u1', 'u2'])
  })

  it('回显带技能前缀与附件说明时按原文找对应占位', () => {
    let state = addOptimisticUser(emptyState(), 't1', userItemFromInput('l1', textInput('一')))
    state = addOptimisticUser(state, 't1', userItemFromInput('l2', textInput('二')))
    state = applyNotification(state, note('item/completed', {
      threadId: 't1',
      item: item('userMessage', 'u2', {
        content: [{ type: 'text', text: '/review 二\n\n附件文件（请按需读取）：\n- a.log: /tmp/a.log' }],
      }),
    }))
    expect(threadOf(state).items.map((entry) => entry.id)).toEqual(['l1', 'u2'])
  })

  it('转入队列或离开草稿时撤掉占位并清掉空草稿线程', () => {
    let state = addOptimisticUser(emptyState(), DRAFT_THREAD_ID, userItemFromInput('local-1', textInput('你好')))
    state = applyNotification(state, note('item/started', {
      threadId: 't1',
      item: item('agentMessage', 'a1', { text: '', status: 'inProgress' }),
    }))
    state = dropOptimisticUsers(state, [DRAFT_THREAD_ID, 't1'])
    expect(state.threads[DRAFT_THREAD_ID]).toBeUndefined()
    expect(threadOf(state).items.map((item) => item.id)).toEqual(['a1'])
    expect(clearDraftThread(addOptimisticUser(emptyState(), DRAFT_THREAD_ID, userItemFromInput('l2', textInput('重试'))))).toEqual(emptyState())
  })

  it('送达未确认的气泡只由可关联的回显确认，不会吞掉下一条相同消息', () => {
    const content = textInput('同一条正文')
    let state = addOptimisticUser(emptyState(), 't1', userItemFromInput('request-1', content))
    state = markOptimisticUserFailed(state, 't1', 'request-1', 'unconfirmed')
    state = addOptimisticUser(state, 't1', userItemFromInput('request-2', content))
    const receive = (raw: Params) => {
      state = applyNotification(state, note('item/completed', { threadId: 't1', item: raw }))
    }
    receive(item('userMessage', 'legacy-echo', { content }))
    expect(threadOf(state).items).toMatchObject([
      { id: 'request-1', pending: true, sendError: 'unconfirmed' },
      { id: 'legacy-echo' },
    ])
    receive(item('userMessage', 'late-echo', { content, clientId: 'request-1' }))
    expect(threadOf(state).items).toHaveLength(2)
    expect(threadOf(state).items[0]).not.toHaveProperty('sendError')
    expect(threadOf(state).items[0]).not.toHaveProperty('pending')
  })
})


describe('流式光标收尾', () => {
  it('新条目出现时，上一条未收到 item/completed 的消息结束流式', () => {
    let state = applyNotification(emptyState(), note('item/agentMessage/delta', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'a1',
      delta: '先说明一下',
    }))
    expect(itemOf(state, 'a1')).toMatchObject({ streaming: true })
    state = applyNotification(state, note('item/commandExecution/outputDelta', {
      threadId: 't1',
      turnId: 'turn1',
      itemId: 'c1',
      delta: 'ok',
    }))
    expect(itemOf(state, 'a1')).toMatchObject({ streaming: false })
  })
})

describe('进行中轮次的历史加载', () => {
  it('只有最后一条回复保留流式光标', () => {
    const turn = {
      id: 'turn1',
      status: 'inProgress',
      items: [
        { type: 'agentMessage', id: 'a1', text: '先看看路线图' },
        { type: 'commandExecution', id: 'c1', command: 'ls', status: 'completed', aggregatedOutput: '', exitCode: 0 },
        { type: 'agentMessage', id: 'a2', text: '我会更新进度表' },
        { type: 'commandExecution', id: 'c2', command: 'cat', status: 'inProgress', aggregatedOutput: '' },
      ],
    }
    const state = loadThread(emptyState(), { id: 't1', status: { type: 'active' }, turns: [turn] } as unknown as LoadableThread)
    const agents = state.threads.t1!.items.filter((item) => item.kind === 'agent')
    expect(agents.map((item) => item.kind === 'agent' && item.streaming)).toEqual([false, false])
    expect(state.threads.t1!.status).toBe('running')
  })
})

describe('interruptTurnIdOf', () => {
  const base = { id: 't', items: [], pendingApprovals: [] }
  it('运行中缺 activeTurnId 时仍可中断', () => {
    expect(interruptTurnIdOf({ ...base, status: 'running', activeTurnId: 'a' })).toBe('a')
    expect(interruptTurnIdOf({ ...base, status: 'running', activeTurnId: null, turns: [
      { id: 'old', outcome: 'completed', startedAtMs: null, durationMs: null, itemIds: [] },
      { id: 'live', startedAtMs: null, durationMs: null, itemIds: [] },
    ] })).toBe('live')
    expect(interruptTurnIdOf({ ...base, status: 'running', activeTurnId: null })).toBe('')
    expect(interruptTurnIdOf({ ...base, status: 'idle', activeTurnId: null })).toBeNull()
    expect(interruptTurnIdOf(undefined)).toBeNull()
  })
})

describe('已结束轮次的迟到帧', () => {
  const started = (s: ConversationState) => applyNotification(s, note('turn/started', { threadId: 't1', turn: { id: 'u1', status: 'inProgress', items: [] } }))
  const delta = (params: Params) => note('item/agentMessage/delta', { threadId: 't1', itemId: 'a1', delta: '晚到', ...params })

  it('turn/completed 之后的增量、item/started 和 turn/started 不会把会话拉回运行中', () => {
    let s = started(emptyState())
    s = applyNotification(s, delta({ turnId: 'u1' }))
    s = applyNotification(s, note('turn/completed', { threadId: 't1', turn: { id: 'u1', status: 'completed', items: [] } }))
    expect(s.threads.t1!.status).toBe('idle')

    // 重连回放的旧帧晚于实时 turn/completed 到达。
    s = applyNotification(s, delta({ turnId: 'u1' }))
    s = applyNotification(s, note('item/started', { threadId: 't1', turnId: 'u1', item: { type: 'reasoning', id: 'r1', summary: [] } }))
    s = started(s)
    // 缺 turnId 的增量按条目归属判断。
    s = applyNotification(s, delta({}))
    const thread = s.threads.t1!
    expect(thread.status).toBe('idle')
    expect(thread.activeTurnId).toBeNull()
    expect(sessionStatus(thread)).toBe('completed')
  })

  it('新一轮的帧照常标记运行中', () => {
    let s = started(emptyState())
    s = applyNotification(s, note('turn/completed', { threadId: 't1', turn: { id: 'u1', status: 'completed', items: [] } }))
    s = applyNotification(s, note('item/agentMessage/delta', { threadId: 't1', turnId: 'u2', itemId: 'a2', delta: '新' }))
    expect(s.threads.t1!.status).toBe('running')
    expect(s.threads.t1!.activeTurnId).toBe('u2')
  })
})

it('中途切换模型的提示插在本轮用户消息前，重新加载历史后仍在原位', () => {
  const base = loadThread(emptyState(), { id: 't1', turns: [{ id: 'turn-1', status: 'completed', items: [
    { type: 'userMessage', id: 'u1', clientId: 'c1', content: [{ type: 'text', text: '第一条', text_elements: [] }] },
    { type: 'userMessage', id: 'u2', clientId: 'c2', content: [{ type: 'text', text: '第二条', text_elements: [] }] },
  ] }] } as unknown as LoadableThread)
  const noted = noteTurnConfig(base, 't1', { model: 'gpt-small', effort: 'low' }, { id: 'n1', text: '模型已切换', anchor: 'c2' })
  expect(threadOf(noted).items.map((item) => item.id)).toEqual(['c1', 'n1', 'c2'])
  expect(threadOf(noted).lastTurnConfig).toEqual({ model: 'gpt-small', effort: 'low' })
  const reloaded = loadThread(noted, { id: 't1', turns: [{ id: 'turn-1', status: 'completed', items: [
    { type: 'userMessage', id: 'u1', clientId: 'c1', content: [{ type: 'text', text: '第一条', text_elements: [] }] },
    { type: 'userMessage', id: 'u2', clientId: 'c2', content: [{ type: 'text', text: '第二条', text_elements: [] }] },
  ] }] } as unknown as LoadableThread)
  expect(threadOf(reloaded).items.map((item) => item.id)).toEqual(['c1', 'n1', 'c2'])
  // 消息还没回显时放在末尾。
  const pending = noteTurnConfig(base, 't1', { model: 'gpt-big', effort: null }, { id: 'n2', text: '模型已切换', anchor: 'c3' })
  expect(threadOf(pending).items.at(-1)?.id).toBe('n2')
})
