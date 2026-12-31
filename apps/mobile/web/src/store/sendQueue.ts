import {
  AGENT_CAPABILITIES, ARCHIVED_THREAD_ERROR, acceptOptimisticUser, addOptimisticUser, applyNotification, asyncQuestionAnswerState, canSendAfterInterruption, claudeQuotaBlocked, codexQuotaBlocked,
  codexQuotaResetDue, confirmedModelConfig, inheritedModelPrefs, interruptTurn, isActiveWriterError, isArchivedThreadError, isMessageDeliveryUnconfirmed, isQueuedTranslationFailure, isSteerRejected,
  dropOptimisticUsers, editQueuedMessage, forkLatestHistory, linkOptimisticUserToTurn, loadRecentThreadHistory, loadThread, markOptimisticUserFailed, noteTurnConfig,
  messageRevisionModes, messageRevisionNote, moveQueuedMessage, openThreadHistory, parseAsyncQuestionReply, pendingSteerItem, planSteer,
  prepareQuietRetry, reconnectForModelChange, readLatestEndedTurnId, revisionOutcomeUnconfirmed, sendInput, sendWithReceipt, sentModelPrefs, startThread, startThreadCompaction,
  STEER_ECHO_GRACE_MS, steerOutcome, steerTurn, t, translateMessage, turnModelNote, truncateThreadHistory,
  continuationMessageId, userItemFromInput,
  type AddedQueueAttachment, type ItemView, type MessageRevisionMode, type QueuedMessageSkill, type SendMode, type ServerNotification, type SessionAccessSelection, type Thread, type ThreadView, type TrackedSteer, type TurnOverrides, type UserInput,
} from '@qn/codex-client'
import type { StoreApi } from 'zustand'
import { sessionKey } from '../agents'
import { getGateway } from '../client'
import { EMPTY_PREFS, overridesFor, resolveSelection, threadPrefsKey, triggerLabel, type ModelOption, type ModelPrefs } from '../models'
import {
  mobileTurnFits, queuedInput, QUEUE_STORAGE_KEY, resumesAfterTurn,
  serializeQueues, UNCONFIRMED_QUEUED_SEND, type QueuedSend,
} from '../queuedSends'
import { draftKey, errorCode, formatQuotedMessage, friendlyError, isRecord, makeId, type ThreadSummary } from '../state'
import type { AgentKind, Connection } from '../types'
import type { AgentSession, AppState, ComposerDraft } from '../store'
import { isRetryableSessionRecovery, isTargetDisconnected } from './agentSessions'
import {
  accessPreference, activeConnection, currentCwd, isCachedAddress, mobileTurnAccess, modelPrefsOf, selectedAccessPreference,
  selectedCompactionBlockedReason, selectedSendAddress, sendKey, type SendAddress,
} from './chatState'
import { createQueueRelay } from './queueRelay'

export type QueuedThreadMode = 'start' | 'continue'

export type SendActions = {
  retryQuietTurn: (turnId: string, mode: 'retry' | 'fork') => Promise<boolean>
  compactConversation: (instructions?: string) => Promise<boolean>
  /** 修改后在原对话重发。中断且无法回退时追加新轮次。 */
  sendRevision: (itemId: string, text: string, attachments: UserInput[], mode?: MessageRevisionMode) => Promise<boolean>
  /** replaced 是要由这条消息替换的排队消息 ID，和发送在同一次队列操作里完成。 */
  send: (text: string, attachments?: UserInput[], delegate?: boolean, mode?: SendMode,
    options?: { continuation?: boolean; keepDraft?: boolean; replaced?: readonly string[] }) => Promise<boolean>
  removeQueuedSend: (id: string) => void
  /** 把排队消息移到另一条之前或之后，必要时先从电脑收回队列。 */
  moveQueuedSend: (id: string, anchorId: string, placement: 'before' | 'after') => Promise<boolean>
  beginQueuedEdit: (id: string) => QueueEditRelease | null | Promise<QueueEditRelease | null>
  editQueuedSend: (id: string, text: string, availableSkills?: readonly QueuedMessageSkill[], removedImages?: readonly number[], added?: readonly AddedQueueAttachment[]) => Promise<boolean>
  steerQueuedSend: (id: string) => Promise<boolean>
  /** 插入：打断当前一轮后立即发送这条排队消息，其余消息继续排队。 */
  interruptQueuedSend: (id: string) => Promise<boolean>
  sendQueuedInNewThread: (id: string, mode: QueuedThreadMode) => Promise<boolean>
  /** 传入队首 ID 时只发送尚未暂停的消息。恢复归档需要用户明确选择。 */
  retryQueuedSend: (unpausedId?: string, restoreArchived?: boolean, originalId?: string) => Promise<void>
}

type QueueEditRelease = (resume?: boolean) => void

type SteerRecord = TrackedSteer & {
  address: SendAddress
  message: Pick<QueuedSend, 'text' | 'annotations' | 'attachments' | 'delegate' | 'overrides'>
  answerQueueId?: string
  accepted?: boolean
  restoredId?: string
}

type PendingUser = Extract<ItemView, { kind: 'user' }>

// i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
const UNDELIVERED_STEER = '引导消息未送达，检查后可继续发送'
const QUEUE_RETRY_DELAY_MS = 1000

/** 分支点之后的计划批准属于原对话，不能作为新分支的历史。 */
function inheritedItems(view: ThreadView | undefined, turnId: string | null): ItemView[] | undefined {
  const index = view?.turns?.findIndex((turn) => turn.id === turnId) ?? -1
  if (!view || index < 0) return undefined
  const ids = new Set(view.turns?.slice(0, index + 1).flatMap((turn) => turn.itemIds))
  return view.items.filter((item) => ids.has(item.id))
}

type SendQueueContext = Pick<StoreApi<AppState>, 'getState' | 'setState'> & {
  epochs: { readonly desktop: number; readonly stream: number; readonly navigation: number }
  inBackground: () => boolean
  reconnecting: () => boolean
  queueStorageWrite: (key: string, write: () => Promise<void>) => Promise<void>
  drafts: {
    key: (state?: AppState) => string | null
    get: (key: string) => ComposerDraft | undefined
    save: (key: string, draft: ComposerDraft) => void
    hide: (key: string, draft: ComposerDraft) => void
    finish: (key: string, draft: ComposerDraft, accepted: boolean) => void
    show: () => void
    saveActiveChat: () => void
  }
  patchSession: (key: string, update: (session: AgentSession) => AgentSession, source?: AgentSession) => void
  withSession: (targetId: string, agent: AgentKind, navigation: number, waitFor?: 'agent') => Promise<AgentSession | null>
  waitForEvents: (desktopId: string, isCurrent: () => boolean) => Promise<boolean>
  waitForRecovery: (key: string) => Promise<void> | undefined
  retryQueueHistory: (conn: Connection, session: AgentSession, threadId: string) => void
  reloadConversation: (session: AgentSession, threadId: string, isCurrent?: () => boolean) => Promise<boolean>
  flushDeltas: (key: string) => void
  turnCompleted: (session: AgentSession, turnId: string) => boolean
  isArchived: (desktopId: string, targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>) => boolean
  rememberBranchAccess: (source: SendAddress, threadId: string, items: readonly ItemView[] | undefined) => SessionAccessSelection
  isFreshThread: (key: string) => boolean
  rememberFreshThread: (key: string, cwd: string) => void
  rememberLocalThread: (address: SendAddress, input: UserInput[]) => void
  /** 排队消息「新对话继续」创建的分支，同样在会话列表标记。 */
  rememberForkedThread: (address: SendAddress, threadId: string) => void
  rememberSentModelPrefs: (address: SendAddress, sent: ModelPrefs, seen?: ModelPrefs['seen']) => void
  selectSentThread: (threadId: string) => number
}

export function createSendQueue({
  getState: get, setState: set, epochs, inBackground, reconnecting, queueStorageWrite, drafts, patchSession,
  withSession, waitForEvents, reloadConversation, waitForRecovery, retryQueueHistory, flushDeltas, turnCompleted, isArchived, rememberBranchAccess, isFreshThread, rememberFreshThread,
  rememberLocalThread, rememberForkedThread, rememberSentModelPrefs, selectSentThread,
}: SendQueueContext) {
  const submitting = new Set<string>()
  const reclaiming = new Set<string>()
  const manualSends = new Map<string, { id: string; removed: boolean }>()
  const queueRetries = new Map<string, { id: string; timer?: ReturnType<typeof setTimeout> }>()
  const replacing = new Set<string>()
  const editingQueue = new Set<string>()
  const savingQueue = new Set<string>()
  const queueingDrafts = new Set<string>()
  /** 已提交、待确认送达的引导，按 clientUserMessageId 记录，仅存内存。 */
  const steers = new Map<string, SteerRecord>()
  let lastFailedSend: string | undefined
  const steerTimers = new Map<string, ReturnType<typeof setTimeout>>()

  type QueueUpdate = (list: QueuedSend[]) => QueuedSend[]

  function updateQueues(updates: ReadonlyArray<readonly [string, QueueUpdate]>, persist = true, desktopId = get().activeId, forcePersist = false): Promise<void> {
    let snapshot: AppState['queuedSends'] | undefined
    const withdrawn: [string, string][] = []
    set((state) => {
      for (const [key, update] of updates) {
        const current = (snapshot ?? state.queuedSends)[key] ?? []
        const next = update(current)
        if (next === current || (!next.length && !current.length)) continue
        // 收回或暂停后由队列展示。已消费的队首会被移除，保留它的气泡直到正文回显。
        const head = current[0]
        if (head?.relayPending && next[0]?.id === head.id && (!next[0].relayPending || next[0].error)) {
          withdrawn.push([key, head.id])
        }
        const retry = queueRetries.get(key)
        if (retry && retry.id !== next[0]?.id) {
          clearTimeout(retry.timer)
          queueRetries.delete(key)
        }
        snapshot ??= { ...state.queuedSends }
        if (next.length) snapshot[key] = next
        else delete snapshot[key]
      }
      return snapshot ? { queuedSends: snapshot } : state
    })
    for (const [key, id] of withdrawn) {
      const [owner, targetId, agent, threadId] = JSON.parse(key) as [string, string, AgentKind, string]
      if (owner === get().activeId) dropPendingUser({ desktopId: owner, targetId, agent, threadId }, id)
    }
    if ((!snapshot && !forcePersist) || !persist) return Promise.resolve()
    const json = serializeQueues(snapshot ?? get().queuedSends, get().connections)
    const gateway = getGateway()
    const task = queueStorageWrite(QUEUE_STORAGE_KEY, () => gateway.storageSet(QUEUE_STORAGE_KEY, json))
    void task.catch(() => {
      if (get().activeId === desktopId) set({ notice: t('无法写入本地发送队列，请检查手机存储') })
    })
    return task
  }

  function updateQueue(key: string, update: QueueUpdate, persist = true): Promise<void> {
    return updateQueues([[key, update]], persist)
  }

  function dropQueuedSend(key: string, id: string): Promise<void> {
    return updateQueue(key, (list) => {
      const first = list[0]
      const remaining = list.filter((item) => item.id !== id)
      if (first?.id === id && first.error && remaining[0]) {
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        remaining[0] = { ...remaining[0], error: remaining[0].error ?? '队列已暂停' }
      }
      return remaining
    })
  }

  function removeQueuedSend(address: SendAddress, id: string): void {
    const key = sendKey(address)
    const item = get().queuedSends[key]?.find((entry) => entry.id === id)
    if (!item || item.relayPending || item.sending || item.saving || editingQueue.has(id) || savingQueue.has(id)) return
    void dropQueuedSend(key, id)
    void flushQueue(address)
  }

  function retryQueueSoon(address: SendAddress, id: string): boolean {
    const key = sendKey(address)
    const prior = queueRetries.get(key)
    if (prior?.id === id) return false
    const head = get().queuedSends[key]?.[0]
    if (head?.id !== id || head.error) return false
    clearTimeout(prior?.timer)
    const epoch = epochs.desktop
    const retry = { id, timer: setTimeout(() => {
      if (epoch !== epochs.desktop || get().queuedSends[key]?.[0]?.id !== id) return
      queueRetries.set(key, { id })
      void flushQueue(address)
    }, QUEUE_RETRY_DELAY_MS) }
    queueRetries.set(key, retry)
    return true
  }

  function trackSteer(
    session: AgentSession, address: SendAddress, clientId: string, turnId: string, input: UserInput[], message: SteerRecord['message'],
    answerQueueId?: string,
  ): SteerRecord {
    const record: SteerRecord = { address, clientId, turnId, message, answerQueueId }
    steers.set(clientId, record)
    patchSession(session.key, (value) => ({
      ...value, state: addOptimisticUser(value.state, address.threadId, pendingSteerItem(address.agent, clientId, input)),
    }), session)
    return record
  }

  function dropPendingUser(address: SendAddress, clientId: string): void {
    patchSession(sessionKey(address.targetId, address.agent), (session) => ({
      ...session, state: dropOptimisticUsers(session.state, [address.threadId], clientId),
    }))
  }

  function acceptSteer(record: SteerRecord): void {
    record.accepted = true
    const { targetId, agent, threadId } = record.address
    patchSession(sessionKey(targetId, agent), (session) => ({
      ...session, state: acceptOptimisticUser(session.state, threadId, record.clientId),
    }))
    // 轮次可能在回执到达前就结束了。
    scheduleSteerCheck(record.address)
  }

  const waitingSteers = (key: string): SteerRecord[] => [...steers.values()]
    .filter((record) => record.accepted && !record.restoredId && sendKey(record.address) === key)

  function reconcileQuestionAnswers(address: SendAddress): void {
    if (!AGENT_CAPABILITIES[address.agent].asyncQuestions) return
    const key = sendKey(address)
    const answers = (get().queuedSends[key] ?? []).flatMap((item) => {
      const reply = !item.relayPending && parseAsyncQuestionReply(item.text)
      return reply ? [{ id: item.id, reply }] : []
    })
    if (!answers.length) return
    const view = get().sessions[sessionKey(address.targetId, address.agent)]?.state.threads[address.threadId]
    if (!view) return
    const { answered } = asyncQuestionAnswerState(view.items.filter((item) => item.kind !== 'user' || !item.pending))
    const confirmed = new Set(answers.filter(({ reply }) => reply.every(({ questionItemId }) => answered.has(questionItemId)))
      .map(({ id }) => id))
    if (!confirmed.size) return
    for (const record of steers.values()) {
      if (record.answerQueueId && confirmed.has(record.answerQueueId) && sendKey(record.address) === key) {
        steers.delete(record.clientId)
      }
    }
    for (const id of confirmed) dropPendingUser(address, id)
    void updateQueue(key, (list) => list.filter(({ id }) => !confirmed.has(id)))
    void flushQueue(address)
  }

  function scheduleSteerCheck(address: SendAddress): void {
    reconcileQuestionAnswers(address)
    const key = sendKey(address)
    if (!waitingSteers(key).length) return
    const epoch = epochs.desktop
    clearTimeout(steerTimers.get(key))
    steerTimers.set(key, setTimeout(() => {
      steerTimers.delete(key)
      if (epoch === epochs.desktop) checkSteers(address)
    }, STEER_ECHO_GRACE_MS))
  }

  /** 停止时被撤回的引导不会回显：放回队首暂停，等用户确认，不自动重发。 */
  function checkSteers(address: SendAddress): void {
    const key = sendKey(address)
    // 队列在电脑上时不能改：收回的结果会覆盖队首的暂停原因。收回后会再判断一次。
    if (relay.ownsOrIsTakingQueue(address.desktopId, key)) return
    const { desktopId, targetId, agent, threadId } = address
    const sessionId = sessionKey(targetId, agent)
    flushDeltas(sessionId)
    const state = get()
    const session = state.sessions[sessionId]
    if (!state.eventsConnected || session?.linkInterrupted) return
    const view = session?.state.threads[threadId]
    const archived = isArchived(desktopId, targetId, { agent, id: threadId })
    const lost: SteerRecord[] = []
    const unconfirmedAnswers = new Set<string>()
    let delivered = false
    for (const record of waitingSteers(key)) {
      // 归档会话的队列已清空，不再追踪。
      const outcome = archived ? 'delivered' : steerOutcome(view, record)
      if (outcome === 'delivered') {
        steers.delete(record.clientId)
        delivered = true
        if (archived) dropPendingUser(address, record.clientId)
        if (record.answerQueueId) void dropQueuedSend(key, record.answerQueueId)
      } else if (outcome === 'undelivered') {
        lost.push(record)
      } else if (record.answerQueueId && view && view.status !== 'running' && !view.turns?.some((turn) => turn.id === record.turnId)) {
        // 长时间断线后，已结束的原轮次可能已不在最近历史里。
        lost.push(record)
        unconfirmedAnswers.add(record.answerQueueId)
      }
    }
    if (!lost.length) {
      if (delivered) void flushQueue(address)
      return
    }
    const pausedAnswers = new Set(lost.flatMap(({ answerQueueId }) => answerQueueId ? [answerQueueId] : []))
    const restored = lost.flatMap((record): QueuedSend[] => {
      if (record.answerQueueId) {
        steers.delete(record.clientId)
        return []
      }
      record.restoredId = makeId()
      return [{ ...record.message, id: record.restoredId, error: UNDELIVERED_STEER }]
    })
    void updateQueue(key, (list) => [...restored, ...list.map((item) => pausedAnswers.has(item.id)
      ? { ...item, sending: false, error: unconfirmedAnswers.has(item.id) ? UNCONFIRMED_QUEUED_SEND : UNDELIVERED_STEER }
      : item)])
    for (const record of lost) dropPendingUser(address, record.clientId)
    set({ notice: unconfirmedAnswers.size ? t('未确认回答已送达，请核对发送队列') : t('引导消息未送达，已放回发送队列') })
  }

  function confirmSteer(address: Omit<SendAddress, 'threadId'>, notification: ServerNotification): void {
    if (notification.method !== 'item/started' && notification.method !== 'item/completed') return
    const item = notification.params?.item
    if (item?.type !== 'userMessage') return
    const thread = { ...address, threadId: notification.params.threadId }
    reconcileQuestionAnswers(thread)
    const record = steers.get(item.clientId ?? item.id) ?? steers.get(item.id)
    if (!record || sendKey(record.address) !== sendKey(thread)) return
    steers.delete(record.clientId)
    if (record.answerQueueId) void dropQueuedSend(sendKey(thread), record.answerQueueId)
    if (record.restoredId) {
      // 迟到回显已确认送达，撤掉队列里的副本。
      void updateQueue(sendKey(record.address), (list) => list.filter((entry) => entry.id !== record.restoredId || entry.sending))
    } else if (record.accepted) {
      void flushQueue(record.address)
    }
  }

  function pauseQueue(key: string, message: string): void {
    updateQueue(key, (list) => {
      const index = list.findIndex((item) => !item.sending)
      const item = list[index]
      return item && !item.error ? list.map((value, at) => at === index ? { ...value, error: message } : value) : list
    })
  }

  function pauseQueues(scope: string[], message: string): void {
    const prefix = `${JSON.stringify(scope).slice(0, -1)},`
    for (const key of Object.keys(get().queuedSends)) {
      if (key.startsWith(prefix)) pauseQueue(key, message)
    }
  }

  function discardDesktopQueue(desktopId: string): void {
    const prefix = `[${JSON.stringify(desktopId)},`
    for (const key of Object.keys(get().queuedSends)) {
      if (key.startsWith(prefix)) updateQueue(key, () => [])
    }
  }

  function queueLimited(address: Pick<SendAddress, 'agent' | 'targetId'>): boolean {
    const state = get()
    if (address.agent === 'claude') return claudeQuotaBlocked(state.claudeRateLimits[address.targetId])
    const snapshot = address.agent === 'codex' ? state.rateLimits[address.targetId]?.snapshot : null
    return codexQuotaBlocked(snapshot)
  }

  function confirmExpiredQuota(targetId: string, agent: AgentKind): Promise<void> | undefined {
    if (agent === 'codex' && codexQuotaResetDue(get().rateLimits[targetId]?.snapshot)) {
      return get().refreshRateLimits(targetId, 'revalidate')
    }
  }

  function pendingQueueAddresses(desktopId: string): SendAddress[] {
    return Object.entries(get().queuedSends).flatMap(([key, items]) => {
      if (!items.length || items[0]?.error) return []
      const [owner, targetId, agent, threadId] = JSON.parse(key) as [string, string, AgentKind, string]
      return owner === desktopId ? [{ desktopId, targetId, agent, threadId }] : []
    })
  }

  function canSendInBackground(): boolean {
    return get().backgroundConnectionEnabled || !inBackground()
  }

  async function resumeCodexConversation(session: AgentSession, threadId: string, isCurrent = () => true): Promise<void> {
    const before = get().sessions[session.key]?.state.threads[threadId]
    const { thread, earlier } = await openThreadHistory(session.rpc, threadId, 'resume', isCurrent)
    if (!isCurrent()) return
    session.resumedCodexThreads.add(threadId)
    patchSession(session.key, (value) => ({
      ...value, state: loadRecentThreadHistory(value.state, thread, earlier, before, { preserveEarlier: true }),
    }), session)
  }

  function delivery(session: AgentSession, address: SendAddress, clientId: string, late?: (message: string) => void) {
    const epoch = epochs.desktop
    const key = sendKey(address)
    return {
      rpc: session.rpc, agent: address.agent, threadId: address.threadId, clientId,
      disconnected: () => epoch === epochs.desktop && (!get().eventsConnected || !!get().sessions[session.key]?.linkInterrupted),
      view: () => epoch === epochs.desktop ? get().sessions[session.key]?.state.threads[address.threadId] : undefined,
      slow: (stop?: () => void) => set(state => {
        if (epoch !== epochs.desktop) return state
        const slowSends = { ...state.slowSends }
        if (stop) slowSends[key] = { clientId, stop }
        else if (slowSends[key]?.clientId === clientId) delete slowSends[key]
        return { slowSends }
      }),
      late: (message: string) => {
        if (epoch !== epochs.desktop) return
        patchSession(session.key, value => ({
          ...value, state: acceptOptimisticUser(value.state, address.threadId, clientId),
        }))
        late?.(message)
      },
    }
  }

  function lateQueue(address: SendAddress, id: string) {
    const key = sendKey(address)
    const original = get().queuedSends[key]?.find(item => item.id === id)
    return () => {
      const item = get().queuedSends[key]?.find(item => item.id === id)
      if (original && item && !item.sending && !item.relayPending && item.error === UNCONFIRMED_QUEUED_SEND &&
        item.text === original.text && item.attachments === original.attachments && item.annotations === original.annotations) {
        void dropQueuedSend(key, id)
      }
    }
  }

  async function startMessageTurn(
    session: AgentSession, address: SendAddress, input: UserInput[], overrides: TurnOverrides, selection?: SessionAccessSelection,
    { onSubmit, preview, queuedId, late, skipTranslation, insert, retryCurrent }: {
      retryCurrent?: () => boolean
      insert?: boolean
      skipTranslation?: boolean
      onSubmit?: () => void; preview?: PendingUser; queuedId?: string; late?: (message: string) => void
    } = {},
  ): Promise<void> {
    const { targetId, agent, threadId } = address
    const quotaCheck = confirmExpiredQuota(targetId, agent)
    if (quotaCheck) {
      await quotaCheck
      if (get().activeId !== address.desktopId || get().sessions[session.key]?.transport !== session.transport) {
        throw new Error(t('对话已切换，请重新打开后发送'))
      }
      if (queueLimited(address)) throw new Error(t('当前额度已用完'))
    }
    const access = mobileTurnAccess(get(), agent, selection, address)
    const { accessMode, inheritAccess } = access
    const opened = get().sessions[session.key]
    if (accessMode !== 'default' && !opened?.accessSupported) {
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      throw new Error('暂不支持当前访问模式，请升级后重试')
    }
    if (!mobileTurnFits(targetId, agent, threadId, input, overrides, undefined, access, insert)) {
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      throw new Error('消息和附件合计超过 1 MiB，请移除部分内容后再发送')
    }
    rememberLocalThread(address, input)
    const user = preview ?? userItemFromInput(queuedId ?? makeId(), input)
    const pendingUser = insert ? { ...user, sendMode: 'insert' as const } : user
    const clientUserMessageId = pendingUser.id
    // 与上一轮相比换了模型或强度时，在本轮消息前留一行提示（参考 Codex）。
    const models = get().models[session.key]?.models ?? []
    const view = opened?.state.threads[threadId]
    const config = view?.lastTurnConfig ?? view?.savedConfig
    const reconnect = opened?.threadRecovery && !retryCurrent && reconnectForModelChange(session.rpc, agent, view, models, overrides)
    if (reconnect) await reconnect
    if (reconnect || retryCurrent) {
      const live = get().sessions[session.key]
      if (!live?.opened || live.transport !== session.transport || live.linkInterrupted ||
          live.state.threads[threadId]?.status === 'running' || (retryCurrent && !retryCurrent())) {
        throw new Error(t('对话已切换，请重新打开后发送'))
      }
    }
    const sent = sentModelPrefs(agent, models, overrides, config)
    const confirmed = confirmedModelConfig(sent, overrides, config)
    const modelNote = turnModelNote(agent, models, view, confirmed ?? {}, clientUserMessageId,
      (config) => triggerLabel(resolveSelection(models, { ...EMPTY_PREFS, model: config.model, effort: config.effort })))
    const params = { threadId, input, clientUserMessageId, model: overrides.model || undefined, effort: overrides.effort || undefined,
      serviceTier: overrides.serviceTier, mobileAccessMode: access, ...(insert && { qingcodeInsert: true }), ...(skipTranslation && { qingcodeSkipTranslation: true }) }
    patchSession(session.key, (value) => ({ ...value, state: addOptimisticUser(value.state, threadId, pendingUser) }), session)
    onSubmit?.()
    let result
    try {
      const receipt = delivery(session, address, clientUserMessageId, queuedId ? lateQueue(address, queuedId) : late)
      result = await sendWithReceipt(receipt, () => accessMode === 'default' && inheritAccess === undefined
        ? sendInput(session.rpc, threadId, input, overrides, clientUserMessageId, skipTranslation, insert)
        : session.rpc.request('turn/start', params))
    } catch (err) {
      // 排队消息和修订失败在原队列反馈；直接发送的气泡交由调用方标记。
      if (!preview) patchSession(session.key, (value) => ({
        ...value, state: dropOptimisticUsers(value.state, [threadId], clientUserMessageId),
      }), session)
      throw err
    }
    if (get().activeId === address.desktopId && get().sessions[session.key]?.transport === session.transport) {
      if (confirmed) {
        patchSession(session.key, (value) => ({
          ...value, state: noteTurnConfig(value.state, threadId, confirmed, modelNote?.notice),
        }), session)
      }
      rememberSentModelPrefs(address, sent, confirmed)
    }
    const current = get().sessions[session.key]
    if (current?.transport !== session.transport) return
    const { turn, turnId } = result
    // 极短的一轮可能先完成，轮次响应也可能已是终态。
    const completed = turnCompleted(session, turnId)
    const active = current.state.threads[threadId]?.activeTurnId
    if (!completed && (turn ? turn.status === 'inProgress' : active === turnId)) {
      // 由网关兜底时没有本轮的权限快照，等待设置刷新后再显示。
      if (inheritAccess !== undefined || (selection && selection !== 'inherit') || agent === 'pi' || get().legacyAgentSettings) {
        patchSession(session.key, (value) => ({
          ...value,
          activeTurnAccess: { ...value.activeTurnAccess, [threadId]: { turnId, mode: accessMode } },
        }), session)
      }
    }
    if (!turn) return
    const needsTurn = !completed && !(turn.status === 'inProgress' && current.state.threads[threadId]?.activeTurnId === turn.id)
    const notification = {
      method: turn.status === 'inProgress' ? 'turn/started' : 'turn/completed',
      params: { threadId, turn },
    } as ServerNotification
    patchSession(session.key, (value) => ({
      ...value,
      state: linkOptimisticUserToTurn(needsTurn ? applyNotification(value.state, notification) : value.state,
        threadId, turn.id, clientUserMessageId),
    }), session)
    // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
    if (needsTurn && (turn.status === 'failed' || turn.status === 'interrupted')) pauseQueue(sendKey(address), '上一轮未完成，队列已暂停')
  }

  /** 执行排到队首的压缩；返回时压缩轮次已经开始。 */
  async function startQueuedCompaction(session: AgentSession, address: SendAddress, instructions?: string): Promise<void> {
    const key = sendKey(address)
    const epoch = epochs.desktop
    set((state) => ({ compactingThreads: { ...state.compactingThreads, [key]: true } }))
    try {
      if (instructions && (!AGENT_CAPABILITIES[address.agent].compactInstructions || !session.state.threads[address.threadId]?.compactInstructions)) {
        throw new Error(t('当前目标服务不支持填写压缩重点'))
      }
      await startThreadCompaction(session.rpc, address.threadId, instructions)
    } finally {
      if (epoch === epochs.desktop) {
        set((state) => {
          const compactingThreads = { ...state.compactingThreads }
          delete compactingThreads[key]
          return { compactingThreads }
        })
      }
    }
  }

  async function flushQueue(address: SendAddress, manual?: { id: string; retry: boolean; isCurrent: () => boolean; repeated?: boolean; originalId?: string }): Promise<void> {
    const { desktopId, targetId, agent, threadId } = address
    const state = get()
    const key = sendKey(address)
    const next = state.queuedSends[key]?.[0]
    const session = state.sessions[sessionKey(targetId, agent)]
    const view = session?.state.threads[threadId]
    // 因上一轮中断或失败暂停的队列，在之后有一轮正常完成（用户继续或会话恢复）时自动恢复。
    const retry = manual?.retry === true || (!manual && !!next && resumesAfterTurn(next, view))
    const delayed = queueRetries.get(key)
    if (state.activeId !== desktopId || !next || (manual && (next.id !== manual.id || !manual.isCurrent())) || (!retry && next.error)) return
    if (isCachedAddress(state, address)) return
    if ((!manual && (reclaiming.has(key) || manualSends.has(key) || (delayed?.id === next.id && delayed.timer)))
      || isArchived(desktopId, targetId, { agent, id: threadId })) return
    if (view?.items.some((item) => item.kind === 'user' && item.pendingSteer)) return
    const takeBackTask = relay.getTakeBackTask(desktopId, key)
    if (takeBackTask) {
      void takeBackTask.then((complete) => { if (complete) void flushQueue(address, manual) }, () => undefined)
      return
    }
    if (session && waitForRecovery(session.key)) return
    const background = inBackground()
    const idle = view?.status === 'idle' && !state.compactingThreads[key]
    // 新网关也接管空闲对话的普通发送。用户指定的队列操作沿用当前会话的即时发送。
    const desktopQueue = !manual && relay.canUseDesktopQueue(state)
    if (!manual && (desktopQueue || background || !idle)) void relay.handOffQueue(address)
    if (relay.ownsQueue(key)) {
      if (!background && (!desktopQueue || !next.relayPending) &&
          relay.canTakeQueue(key, !desktopQueue && idle && !next.relayPending)) {
        void relay.takeBackQueues().then((complete) => { if (complete) void flushQueue(address, manual) }, () => undefined)
      }
      return
    }
    if (next.relayPending || next.sending || next.saving || submitting.has(key) || state.compactingThreads[key]
      || editingQueue.has(next.id) || savingQueue.has(next.id)) return
    if (!canSendInBackground()) return
    if (!session?.opened || session.linkInterrupted || session.queueHistoryPending.has(threadId)
      || !state.eventsConnected || !view) return
    if (queueLimited(address)) {
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      pauseQueue(key, '当前额度已用完，队列已暂停')
      return
    }
    if (view.status === 'running') {
      if (retry && !manual?.originalId) updateQueue(key, (list) => list.map((item) => item.id === next.id ? { ...item, error: undefined } : item))
      return
    }
    if (!retry && (view.status !== 'idle' || view.activity === 'interrupted')) {
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      pauseQueue(key, '上一轮未完成，队列已暂停')
      return
    }

    const epoch = epochs.desktop
    const streamEpoch = epochs.stream
    submitting.add(key)
    let preparing = false
    let submitted = false
    let retryAfterDisconnect = false
    const readyToSend = (): boolean => {
      if ((manual && !manual.isCurrent()) || !get().eventsConnected || isCachedAddress(get(), address) || waitForRecovery(session.key) || !canSendInBackground()) return false
      const current = get().sessions[session.key]
      if (!current?.opened || current.linkInterrupted || current.queueHistoryPending.has(threadId) || current.transport !== session.transport) return false
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      if (queueLimited(address)) throw new Error('当前额度已用完，队列已暂停')
      const thread = current.state.threads[threadId]
      if (thread?.status === 'running') return false
      if (!retry && (thread?.status !== 'idle' || thread.activity === 'interrupted')) {
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        throw new Error('上一轮未完成，队列已暂停')
      }
      return true
    }
    const settle = (error?: string) => updateQueue(key, (list) => list.map((item) => item.id === next.id
      ? { ...item, sending: false, error } : item))
    try {
      await updateQueue(key, (list) => list.map((item) => item.id === next.id ? { ...item, sending: true, error: undefined } : item))
      if (epoch !== epochs.desktop) return
      const quotaCheck = retry && next.compact ? confirmExpiredQuota(targetId, agent) : undefined
      if (quotaCheck) await quotaCheck
      if (epoch !== epochs.desktop) return
      let ready = readyToSend()
      let resumed = false
      if (ready && agent === 'codex' && !session.resumedCodexThreads.has(threadId)) {
        preparing = true
        await resumeCodexConversation(session, threadId, () => epoch === epochs.desktop && streamEpoch === epochs.stream)
        preparing = false
        if (epoch !== epochs.desktop) return
        ready = streamEpoch === epochs.stream && readyToSend()
        resumed = true
      }
      if (!ready || (desktopQueue && resumed)) {
        void settle(next.error)
      } else {
        // 升级前的队列可能只有消息快照，显式修改会话权限后即以新设置为准。
        const mode = accessPreference(get(), address) ?? next.accessMode
        if (next.compact) {
          submitted = true
          await startQueuedCompaction(session, address, next.compactInstructions)
        } else {
          await startMessageTurn(session, address, queuedInput(agent, next), next.overrides, mode, {
            queuedId: next.id, skipTranslation: manual?.originalId === next.id, onSubmit: () => { submitted = true },
          })
        }
        if (epoch === epochs.desktop) void dropQueuedSend(key, next.id)
      }
    } catch (err) {
      if (epoch === epochs.desktop) {
        const streamChanged = streamEpoch !== epochs.stream
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        const message = isArchivedThreadError(err) ? ARCHIVED_THREAD_ERROR : friendlyError(err, next.compact ? '压缩对话失败' : '排队消息未发送')
        // turn/start 的回包不参加事件回放，发出后丢失回包可能已经在电脑执行。
        const linkInterrupted = get().sessions[session.key]?.linkInterrupted
        if (preparing && isRetryableSessionRecovery(err)) {
          const conn = activeConnection(get())
          if (!streamChanged && !linkInterrupted && conn) retryQueueHistory(conn, session, threadId)
          void settle(next.error)
          return
        }
        // not_connected 由 backend 在转发前返回，即使没有收到就绪事件也可以再试一次。
        if (isTargetDisconnected(err)) {
          retryAfterDisconnect = manual ? !manual.repeated : retryQueueSoon(address, next.id)
          void settle(retryAfterDisconnect ? next.error : message)
        } else {
          void settle(preparing && (streamChanged || linkInterrupted) ? next.error
            : submitted && (streamChanged || isRetryableSessionRecovery(err)) ? UNCONFIRMED_QUEUED_SEND : message)
        }
      }
    } finally {
      if (epoch === epochs.desktop) submitting.delete(key)
    }
    if (retryAfterDisconnect) {
      if (manual) {
        await new Promise<void>((resolve) => setTimeout(resolve, QUEUE_RETRY_DELAY_MS))
        if (get().queuedSends[key]?.[0]?.error === next.error) {
          await flushQueue(address, { ...manual, repeated: true })
        }
      }
      return
    }
    // 快速完成可能已在 RPC 返回前收到结束事件，锁解除后再检查一次。
    if (epoch === epochs.desktop && !get().queuedSends[key]?.[0]?.error) void flushQueue(address)
    // 锁屏时正在发送的那条结束后，剩余消息再交给电脑。
    if (epoch === epochs.desktop && inBackground()) void relay.handOffQueue(address)
  }

  async function interruptAndWait(session: AgentSession, threadId: string, turnId: string): Promise<boolean> {
    let unsubscribe = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    let interrupted = false
    const finished = new Promise<boolean>((resolve) => {
      unsubscribe = session.rpc.onNotification((note) => {
        if (note.method !== 'turn/completed' || note.params?.threadId !== threadId || note.params.turn?.id !== turnId) return
        interrupted = note.params.turn.status === 'interrupted'
        stopped = interrupted || note.params.turn.status === 'completed'
        resolve(stopped)
      })
      timer = setTimeout(() => resolve(false), 30_000)
    })
    try {
      try {
        await interruptTurn(session.rpc, threadId, turnId)
      } catch (err) {
        // 轮次可能在中断请求到达前自然结束。
        if (!stopped) throw err
      }
      if (!(await finished)) throw new Error(t('未确认当前一轮已停止，请检查对话后重试'))
      return interrupted
    } finally {
      clearTimeout(timer)
      unsubscribe()
    }
  }

  const relay = createQueueRelay({
    get, epochs, inBackground, pendingQueueAddresses, queueLimited, updateQueue, updateQueues, pauseQueue,
    scheduleSteerCheck, rememberSentModelPrefs, patchSession, waitForRecovery, retryQueueHistory,
    isSubmitting: (key) => submitting.has(key) || reclaiming.has(key) || manualSends.has(key) || !!queueRetries.get(key)?.timer,
    isEditing: (id) => editingQueue.has(id) || savingQueue.has(id),
    scheduleAllSteerChecks: () => {
      for (const record of steers.values()) scheduleSteerCheck(record.address)
    },
    advanceQueueSession: (desktopId, prior, next) => {
      const { activeId, agentSettings } = get()
      if (activeId === desktopId && agentSettings?.queueSession === prior) {
        set({ agentSettings: { ...agentSettings, queueSession: next } })
      } else if (activeId === desktopId && !agentSettings?.queueSession) {
        void get().loadAgentSettings('invalidate')
      }
    },
    resumeQueue: (address) => { void flushQueue(address) },
  })

  function withLocalQueue<T>(address: SendAddress | null, operation: () => T | Promise<T>, unavailable: T): T | Promise<T> {
    if (!address) return operation()
    const key = sendKey(address)
    const state = get()
    const versioned = state.queuedSends[key]?.some((item) => item.relaySession) ||
      (!!state.agentSettings?.queueSession && relay.ownsQueue(key))
    if (!versioned) return operation()
    if (reclaiming.has(key) || submitting.has(key)) return Promise.resolve(unavailable)
    const navigation = epochs.navigation
    const epoch = epochs.desktop
    reclaiming.add(key)
    return (async () => {
      try {
        if (!(await relay.takeBackQueues())) {
          if (epoch === epochs.desktop && navigation === epochs.navigation) set({ error: t('无法恢复队列') })
          return unavailable
        }
        if (epoch !== epochs.desktop || navigation !== epochs.navigation) return unavailable
        return await operation()
      } finally {
        if (epoch === epochs.desktop) {
          reclaiming.delete(key)
          for (const pending of pendingQueueAddresses(address.desktopId)) void flushQueue(pending)
        }
      }
    })()
  }

  const actions = {
    retryQuietTurn: async (turnId, mode) => {
      const initial = get()
      const address = selectedSendAddress(initial)
      if (!address || address.agent !== 'codex' || initial.sending || reconnecting()) return false
      const { threadId, targetId, agent } = address
      const key = sendKey(address)
      const session = initial.sessions[sessionKey(targetId, agent)]
      if (!session?.opened || !session.threadRecovery || submitting.has(key)) return false
      const epoch = epochs.desktop
      const navigation = epochs.navigation
      const selected = (id: string) => {
        const state = get()
        const live = state.sessions[session.key]
        return epoch === epochs.desktop && state.eventsConnected && live?.opened && !live.linkInterrupted &&
          live.transport === session.transport && state.selectedThreadId === id && state.selectedTargetId === targetId &&
          state.selectedAgent === agent ? live.state.threads[id] : undefined
      }
      const current = () => navigation === epochs.navigation ? selected(threadId) : undefined
      if (!current()) return false
      submitting.add(key)
      set({ sending: true, error: null })
      let destination = threadId
      try {
        const { input, overrides } = await prepareQuietRetry(session.rpc, threadId, turnId, mode, current)
        if (mode === 'fork') {
          let branch: string | undefined
          await get().forkConversation(undefined, id => { branch = id })
          if (!branch) return false
          destination = branch
        }
        const valid = () => mode === 'fork' ? !!selected(destination) : current()?.turns?.at(-1)?.id === turnId
        if (!valid()) return false
        await startMessageTurn(session, { ...address, threadId: destination }, input, overrides, selectedAccessPreference(get()), { retryCurrent: valid })
        return true
      } catch (error) {
        if (selected(destination)) set({ error: friendlyError(error, t('恢复对话失败，请重新打开对话后重试')) })
        return false
      } finally {
        if (epoch === epochs.desktop) {
          submitting.delete(key)
          set({ sending: false })
          void flushQueue(address)
        }
      }
    },
    sendRevision: async (itemId, text, attachments, mode = 'revert') => {
      const initial = get()
      const address = selectedSendAddress(initial)
      if (!address || initial.sending || !text.trim() && !attachments.length) return false
      const { targetId, agent, threadId } = address
      const caps = AGENT_CAPABILITIES[agent]
      const key = sendKey(address)
      const sessionId = sessionKey(targetId, agent)
      const fail = (message: string) => {
        set({ error: message })
        return false
      }
      if (submitting.has(key) || initial.compactingThreads[key] || reconnecting() || !initial.eventsConnected) {
        return fail(t('对话正在处理消息或恢复连接，请稍后再试'))
      }
      const view = initial.sessions[sessionId]?.state.threads[threadId]
      if (view?.status === 'running') return fail(t('当前轮次仍在运行，请先停止再修改消息'))
      if (messageRevisionModes(view, caps).get(itemId) !== mode) {
        return fail(t('未找到原消息的轮次，请重新打开对话后再试'))
      }
      const note = messageRevisionNote(mode)
      if (note.blocked) return fail(note.text)
      if (mode === 'replace' && !canSendAfterInterruption(view, initial.queuedSends[key]?.[0])) {
        return fail(t('对话正在处理消息或恢复连接，请稍后再试'))
      }
      const models = initial.models[sessionId]?.models ?? []
      // 修订沿用原会话的模型、推理强度与访问模式。
      const prefs = modelPrefsOf(initial, targetId, agent, threadId)
      const overrides = overridesFor(agent, models, prefs)
      const input = queuedInput(agent, { text, annotations: [], attachments, delegate: false })
      const selection = selectedAccessPreference(initial)
      if (!mobileTurnFits(targetId, agent, threadId, input, overrides, undefined, mobileTurnAccess(initial, agent, selection, address))) {
        return fail(t('消息和附件合计超过 1 MiB，请移除部分内容后再发送'))
      }
      const epoch = epochs.desktop
      const navigation = epochs.navigation
      const connection = activeConnection(initial)
      const isCurrent = () => epoch === epochs.desktop && navigation === epochs.navigation
      let revertRequested = false
      let reverted = false
      let submitted = false
      const didSubmit = () => { submitted = true }
      submitting.add(key)
      set({ sending: true, error: null })
      try {
        const session = await withSession(targetId, agent, navigation)
        if (!session || !isCurrent()) return false
        const isSessionCurrent = () => epoch === epochs.desktop && get().sessions[session.key]?.transport === session.transport
        if (agent === 'codex' && !session.resumedCodexThreads.has(threadId)) {
          await resumeCodexConversation(session, threadId, isCurrent)
          if (!isCurrent()) return false
        }
        const latest = get().sessions[session.key]?.state.threads[threadId]
        const turn = latest?.turns?.findLast((item) => item.itemIds.includes(itemId))
        if (!latest || !turn || messageRevisionModes(latest, caps).get(itemId) !== mode) {
          throw new Error(t('未找到原消息的轮次，请重新打开对话后再试'))
        }
        const switched = () => new Error(t('对话已切换，请重新打开后发送'))
        if (!isSessionCurrent()) throw switched()
        // 回退已送出后继续校对原会话历史，避免切换页面让界面停留在旧历史。
        revertRequested = true
        const result = await session.rpc.request('thread/revert', { threadId, beforeTurnId: turn.id })
        if (result?.thread?.id !== threadId) throw new Error(t('电脑返回的对话与所选对话不一致，请重试'))
        reverted = true
        session.loadedThreads.delete(threadId)
        if (!isSessionCurrent()) throw switched()
        patchSession(session.key, (value) => ({
          ...value,
          state: truncateThreadHistory(value.state, threadId, turn.id, itemId),
        }), session)
        // 首条消息前没有可显示的历史。分支侧聊若重读，会把继承的主聊内容带进侧栏。
        if (mode === 'revert') {
          const before = get().sessions[session.key]?.state.threads[threadId]
          const history = await openThreadHistory(session.rpc, threadId, 'read', isSessionCurrent)
          if (!isSessionCurrent()) throw switched()
          patchSession(session.key, (value) => ({
            ...value, state: loadRecentThreadHistory(value.state, history.thread, history.earlier, before, { preserveEarlier: true }),
          }), session)
        }
        if (!isCurrent()) throw switched()
        await startMessageTurn(session, address, input, overrides, selection, { onSubmit: didSubmit })
        return true
      } catch (err) {
        const message = friendlyError(err, t('发送修订失败'))
        const revertUnconfirmed = revertRequested && !reverted && revisionOutcomeUnconfirmed(err)
        const sendUnconfirmed = submitted && revisionOutcomeUnconfirmed(err)
        const stillPaired = connection && get().connections.some((item) => item.id === connection.id && item.fp === connection.fp)
        if (stillPaired && (reverted || revertUnconfirmed)) {
          const detail = revertUnconfirmed ? t('历史回退结果未确认，请核对对话后再继续')
            : sendUnconfirmed ? UNCONFIRMED_QUEUED_SEND
              : t('历史已回退，修改后的消息已放入队列')
          const recovery = { id: makeId(), text, annotations: [], attachments, delegate: false, overrides, error: detail }
          await updateQueue(key, (list) => [recovery, ...list]).catch(() => undefined)
          if (isCurrent()) set({ error: detail })
        } else if (isCurrent()) set({ error: sendUnconfirmed ? t('上次发送结果未确认，请核对对话后再继续') : message })
        return false
      } finally {
        if (epoch === epochs.desktop) {
          submitting.delete(key)
          set({ sending: false })
          if (get().selectedTargetId === targetId) void get().refreshThreads({ skipFailed: true })
          void flushQueue(address)
        }
      }
    },

    compactConversation: async (instructions) => {
      const initial = get()
      const address = selectedSendAddress(initial)
      if (!address || selectedCompactionBlockedReason(initial)) return false
      const key = sendKey(address)
      if (reconnecting()) {
        set({ error: t('对话正在处理消息或恢复连接，请稍后再压缩') })
        return false
      }
      const { targetId, agent, threadId } = address
      const session = initial.sessions[sessionKey(targetId, agent)]!
      const view = session.state.threads[threadId]!
      const compactInstructions = instructions?.trim() || undefined
      if (compactInstructions && (!AGENT_CAPABILITIES[agent].compactInstructions || !view.compactInstructions)) {
        set({ error: t('当前目标服务不支持填写压缩重点') })
        return false
      }
      // 会话在忙或前面还有排队内容时，压缩排到队尾。
      const enqueue = async () => {
        const item: QueuedSend = { id: makeId(), text: '/compact', annotations: [], attachments: [], delegate: false, overrides: {}, compact: true,
          ...(compactInstructions ? { compactInstructions } : {}) }
        set({ error: null })
        await updateQueue(key, (list) => list.some((entry) => entry.compact) ? list : [...list, item])
        void flushQueue(address)
        if (inBackground()) void relay.handOffQueue(address)
        return true
      }
      if (submitting.has(key) || initial.sending || view.status === 'running' || view.pendingApprovals.length > 0
        || initial.queuedSends[key]?.length) return enqueue()
      const epoch = epochs.desktop
      const navigation = epochs.navigation
      const isCurrent = () => {
        const state = get()
        const selected = selectedSendAddress(state)
        return epoch === epochs.desktop && navigation === epochs.navigation && state.page === 'chat'
          && selected !== null && sendKey(selected) === key
      }
      set((state) => ({ compactingThreads: { ...state.compactingThreads, [key]: true }, error: null }))
      try {
        const quotaCheck = confirmExpiredQuota(targetId, agent)
        if (quotaCheck) await quotaCheck
        if (!isCurrent()) return false
        if (agent === 'codex' && !session.resumedCodexThreads.has(threadId)) await resumeCodexConversation(session, threadId)
        if (!isCurrent()) return false
        const state = get()
        const current = state.sessions[session.key]
        if (!state.eventsConnected || !current?.opened || current.transport !== session.transport || reconnecting()) {
          throw new Error(t('对话连接已中断，请重新打开后再压缩'))
        }
        const thread = current.state.threads[threadId]
        if (!thread || isArchived(address.desktopId, targetId, { agent, id: threadId })) throw new Error(t('请重新打开对话'))
        if (thread.status === 'running' || thread.pendingApprovals.length > 0) return await enqueue()
        if (queueLimited(address)) throw new Error(t('当前额度已用完'))

        await startThreadCompaction(session.rpc, threadId, compactInstructions)
        return true
      } catch (err) {
        if (isCurrent()) {
          set({ error: t('压缩对话失败。{message}', { message: translateMessage(friendlyError(err, t('请稍后重试'))) }) })
        }
        return false
      } finally {
        if (epoch === epochs.desktop) {
          set((state) => {
            const compactingThreads = { ...state.compactingThreads }
            delete compactingThreads[key]
            return { compactingThreads }
          })
          // 启动压缩期间发送的消息在排队；压缩没能开始时这里接着发送。
          void flushQueue(address)
          if (inBackground()) void relay.handOffQueue(address)
        }
      }
    },

    send: async (text, attachments = [], delegate = false, mode = 'queue', { keepDraft = false, continuation = false } = {}) => {
      const initial = get()
      const conn = activeConnection(initial)
      const { selectedTargetId: targetId, selectedAgent: agent } = initial
      const annotations = keepDraft ? [] : initial.annotations
      const finalText = formatQuotedMessage(annotations, text)
      if (!finalText.trim() && !attachments.length) return false
      const key = drafts.key(initial)
      if (!targetId || !key || !conn) {
        set({ error: t('请先选择目标') })
        return false
      }
      if (!keepDraft && queueingDrafts.has(key)) return false
      const images = initial.draftImages
      const draft = { text: images.length ? initial.draftText : text, annotations, images }
      const epoch = epochs.desktop
      const navigation = epochs.navigation
      const sessionId = sessionKey(targetId, agent)
      let address = selectedSendAddress(initial)
      if (keepDraft && !address) return false
      let queueKey = address ? sendKey(address) : null
      const view = address ? initial.sessions[sessionId]?.state.threads[address.threadId] : undefined
      const modelList = initial.models[sessionId]
      // 模型与推理强度按会话记：已有会话用它自己的选择（没记录时取历史配置），草稿用 agent 默认。
      const prefs = modelPrefsOf(initial, targetId, agent, initial.selectedThreadId)
      const hasImage = attachments.some((item) => item.type === 'image' || item.type === 'localImage')
      const hasLocalImage = attachments.some((item) => item.type === 'localImage')
      const message = { text, annotations, attachments, delegate }
      const input = queuedInput(agent, message)
      const isQuestionAnswer = keepDraft && AGENT_CAPABILITIES[agent].asyncQuestions && !!parseAsyncQuestionReply(text)
      let overrides = overridesFor(agent, modelList?.models ?? [], prefs)
      const accessSelection = selectedAccessPreference(initial)
      const compactionStarting = !!(queueKey && initial.compactingThreads[queueKey])
      // 引导不可用时的去向：轮次已结束就按普通消息发送，压缩中、斜杠命令等转入排队。
      const plan = mode === 'steer' && address ? planSteer({ agent, view, input, compactionStarting }) : null
      const validateInput = (models: readonly ModelOption[]): boolean => {
        if (hasLocalImage || (hasImage && resolveSelection(models, prefs).model?.imageInput === false)) {
          set({ error: t('当前模型不支持此图片附件，或附件类型无效') })
          return false
        }
        if (!mobileTurnFits(targetId, agent, initial.selectedThreadId, input, overrides,
          plan?.route === 'steer' ? plan.turnId : undefined, mobileTurnAccess(initial, agent, accessSelection, address ?? undefined),
          mode === 'immediate' && view?.status === 'running')) {
          set({ error: t('消息和附件合计超过 1 MiB，请移除部分内容后再发送') })
          return false
        }
        return true
      }
      if (!validateInput(modelList?.models ?? [])) return false

      const messageId = makeId()
      const pendingUser = userItemFromInput(continuation ? continuationMessageId(messageId) : messageId, input)
      let answerQueueId: string | undefined
      let previewKey = key
      let sentDraftKey = key
      const setPreview = (item?: PendingUser) => {
        if (epoch !== epochs.desktop) return
        set((state) => {
          if (!item && state.sendPreviews[previewKey]?.id !== pendingUser.id) return state
          const sendPreviews = { ...state.sendPreviews }
          if (item) sendPreviews[previewKey] = item
          else delete sendPreviews[previewKey]
          return { sendPreviews }
        })
      }
      const hideDraft = () => {
        if (keepDraft) return
        drafts.save(key, draft)
        drafts.hide(key, draft)
      }
      const late = (message: string) => {
        if (!keepDraft && drafts.get(sentDraftKey) === draft) drafts.save(sentDraftKey, { text: '', annotations: [] })
        if (answerQueueId && queueKey && get().queuedSends[queueKey]?.some(item =>
          item.id === answerQueueId && !item.sending && item.error === UNCONFIRMED_QUEUED_SEND)) {
          void dropQueuedSend(queueKey, answerQueueId)
        }
        if (lastFailedSend === pendingUser.id && navigation === epochs.navigation && get().error === message) set({ error: null })
      }
      const finishDraft = (accepted: boolean) => { if (!keepDraft) drafts.finish(sentDraftKey, draft, accepted) }
      // 发送（含排队）时把实际使用的选择固定到会话上，之后改默认不会再影响它。
      const rememberPrefs = (threadId: string) => {
        if (epoch !== epochs.desktop) return
        const recordKey = threadPrefsKey(sessionId, threadId)
        const remembered = get().modelPrefs[recordKey]
        if (remembered !== initial.modelPrefs[recordKey]) return
        if (remembered?.model !== prefs.model || remembered?.effort !== prefs.effort || remembered?.serviceTier !== prefs.serviceTier) {
          get().rememberThreadPrefs(targetId, agent, threadId, prefs)
        }
      }
      const enqueue = async (chat: SendAddress, sentDraftKey: string, error?: string, prepend = !!error) => {
        const chatKey = sendKey(chat)
        rememberPrefs(chat.threadId)
        const item: QueuedSend = { ...message, id: pendingUser.id, overrides, saving: true, ...(error ? { error } : {}) }
        if (!keepDraft) queueingDrafts.add(sentDraftKey)
        try {
          // 打断失败或已尝试但明确未转发的消息优先于随后入队的消息。
          await updateQueue(chatKey, (list) => {
            const remaining = answerQueueId ? list.filter((entry) => entry.id !== answerQueueId) : list
            return prepend ? [item, ...remaining] : [...remaining, item]
          })
          answerQueueId = undefined
        } catch {
          if (!answerQueueId) void dropQueuedSend(chatKey, item.id)
          setPreview()
          return false
        } finally {
          if (!keepDraft) queueingDrafts.delete(sentDraftKey)
        }
        void updateQueue(chatKey, (list) => list.map((entry) => entry.id === item.id ? { ...entry, saving: undefined } : entry), false)
        finishDraft(true)
        // Codex 可能需要先恢复长对话。等队首交给发送流程后再撤掉输入框的预览。
        void flushQueue(chat).finally(() => setPreview())
        return true
      }
      if (address && queueKey) {
        const busy = submitting.has(queueKey)
        const session = initial.sessions[sessionId]
        const head = initial.queuedSends[queueKey]?.[0]
        const directAfterStop = canSendAfterInterruption(view, head) && !head?.relayPending && !relay.ownsQueue(queueKey)
        const offline = !initial.eventsConnected || !!session?.linkInterrupted
        const cached = isCachedAddress(initial, address)
        const waiting = busy || offline || reconnecting() || !!session?.queueHistoryPending.has(address.threadId) ||
          view?.status === 'running' || (!directAfterStop && !!head) ||
          view?.items.some((item) => item.kind === 'user' && item.pendingSteer)
        const desktopQueue = !directAfterStop && relay.canUseDesktopQueue(initial)
        if (cached || compactionStarting || plan?.route === 'queue' || (plan?.route === 'steer' && (busy || offline)) ||
          (isQuestionAnswer && relay.ownsOrIsTakingQueue(address.desktopId, queueKey)) ||
          ((mode === 'queue' || plan?.route === 'send') && (waiting || desktopQueue))) {
          // 空闲时也要先持久化再交给电脑。保存期间先显示，真正排队的消息仍只出现在队列里。
          const preview = desktopQueue && !waiting && !cached && !compactionStarting && !plan && session?.opened &&
            view?.status === 'idle' && view.activity !== 'interrupted' && !queueLimited(address)
          hideDraft()
          if (preview) setPreview(pendingUser)
          set({ error: null })
          try { return await enqueue(address, key) } finally { finishDraft(false) }
        }
      }
      if (initial.sending || (queueKey && submitting.has(queueKey))) return false
      hideDraft()
      setPreview(plan?.route === 'steer' && !isQuestionAnswer ? pendingSteerItem(agent, pendingUser.id, input)
        : mode === 'immediate' && view?.status === 'running' ? { ...pendingUser, sendMode: 'insert' } : pendingUser)
      set({ sending: true, error: null })
      if (queueKey) submitting.add(queueKey)
      // 引导本身结果未确认时不动队列；改走普通发送后，失败时与普通发送一样暂停队列。
      let startingTurn = plan?.route !== 'steer'
      let submitted = false
      let waitingForAnswerEcho = false
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      let answerError = '回答尚未发送，已保留在队列'
      const onSubmit = () => {
        submitted = true
        setPreview()
      }
      try {
        if (isQuestionAnswer && queueKey) {
          // 答案不属于输入框草稿。先存进队列，再等连接和 Agent 回执，应用关闭后仍可核对或继续发送。
          const item: QueuedSend = { ...message, id: pendingUser.id, overrides, sending: true }
          try {
            await updateQueue(queueKey, (list) => [item, ...list])
          } catch {
            void dropQueuedSend(queueKey, item.id)
            return false
          }
          answerQueueId = item.id
          if (epoch !== epochs.desktop || navigation !== epochs.navigation) return false
        }
        // 先显示用户消息，再等新会话的模型表，确保首轮用上已记住的选择。
        const modelsReady = queueKey && isFreshThread(queueKey) && modelList?.loading && !modelList.models.length &&
          (prefs.model || prefs.effort || prefs.serviceTier) ? get().loadModels(targetId, agent) : undefined
        const session = await withSession(targetId, agent, navigation)
        if (!session || epoch !== epochs.desktop || navigation !== epochs.navigation) return false
        if (address && session.linkInterrupted && mode !== 'immediate') return await enqueue(address, key)
        if (modelsReady) {
          await modelsReady
          if (epoch !== epochs.desktop || navigation !== epochs.navigation) return false
          const models = get().models[sessionId]?.models ?? []
          overrides = overridesFor(agent, models, prefs)
          if (!validateInput(models)) {
            setPreview()
            return false
          }
        }
        let threadId = initial.selectedThreadId
        if (!threadId) {
          const cwd = currentCwd(initial)
          const created = await startThread(session.rpc, cwd ? { cwd } : {})
          if (epoch !== epochs.desktop || navigation !== epochs.navigation) return false
          patchSession(session.key, (value) => ({ ...value, state: loadThread(value.state, created.thread) }), session)
          threadId = created.thread.id
          address = { desktopId: conn.id, targetId, agent, threadId }
          queueKey = sendKey(address)
          submitting.add(queueKey)
          rememberFreshThread(queueKey, cwd || created.thread.cwd || '')
          if (agent === 'codex') session.resumedCodexThreads.add(threadId)
          sentDraftKey = draftKey(conn.id, targetId, initial.selectedProjectId, agent, threadId, conn.fp)
          const moved = drafts.get(key) ?? draft
          drafts.hide(sentDraftKey, draft)
          drafts.save(sentDraftKey, moved)
          drafts.finish(key, draft, true)
          if (drafts.get(key)) drafts.save(key, { text: '', annotations: [] })
          set((state) => {
            const { [previewKey]: preview, ...sendPreviews } = state.sendPreviews
            return { selectedThreadId: threadId, sendPreviews: { ...sendPreviews, [sentDraftKey]: preview ?? pendingUser } }
          })
          previewKey = sentDraftKey
          // 切换到实际会话后同步输入框，新草稿可见，发送中的原稿仍隐藏。
          drafts.show()
          drafts.saveActiveChat()
          void get().refreshThreads({ skipFailed: true })
        } else if (agent === 'codex' && !session.resumedCodexThreads.has(threadId)) {
          await resumeCodexConversation(session, threadId)
          if (epoch !== epochs.desktop || navigation !== epochs.navigation) return false
        }
        if (!address || !queueKey) return false
        // 回放可能已补到同一问题的答案，已确认的队列项会被移除。
        if (answerQueueId && !get().queuedSends[queueKey]?.some((item) => item.id === answerQueueId)) return true
        rememberPrefs(threadId)
        let current = get().sessions[session.key]?.state.threads[threadId]
        if (plan?.route === 'steer') {
          // 等待连接期间轮次可能已结束或切换，按最新状态再判断一次。
          const latest = planSteer({ agent, view: current, input, expectedTurnId: plan.turnId })
          let rejected = false
          if (latest.route === 'steer') {
            const steerId = pendingUser.id
            const record = trackSteer(session, address, steerId, latest.turnId, input, { ...message, overrides }, answerQueueId)
            onSubmit()
            try {
              const id = threadId
              await sendWithReceipt({ ...delivery(session, address, steerId, late), steer: true },
                () => steerTurn(session.rpc, id, latest.turnId, input, steerId))
              finishDraft(true)
              if (epoch === epochs.desktop) {
                waitingForAnswerEcho = !!answerQueueId
                acceptSteer(record)
              }
              return true
            } catch (err) {
              if (epoch === epochs.desktop) {
                if (!steers.delete(steerId)) {
                  finishDraft(true)
                  return true
                }
              }
              // 只有明确拒绝才改走其他路径；结果未确认时保留草稿，避免重复发送。
              if (!isSteerRejected(err) || epoch !== epochs.desktop) throw err
              dropPendingUser(address, steerId)
              submitted = false
              setPreview(pendingUser)
              rejected = true
            }
            current = get().sessions[session.key]?.state.threads[threadId]
          }
          if (current?.status === 'running' || get().queuedSends[queueKey]?.some((item) => item.id !== answerQueueId)) {
            if (rejected) set({ notice: t('当前无法引导，消息已排队') })
            return await enqueue(address, sentDraftKey)
          }
          // 轮次刚结束，继续按普通消息发送。
          startingTurn = true
        }
        let inserted = false
        if (current?.status === 'running') {
          if (mode !== 'immediate') return await enqueue(address, sentDraftKey)
          try {
            const turnId = current.activeTurnId
            if (!turnId) throw new Error(t('暂未收到当前轮次，请稍后重试'))
            replacing.add(queueKey)
            inserted = await interruptAndWait(session, threadId, turnId)
            if (epoch !== epochs.desktop) return false
            if (navigation !== epochs.navigation) throw new Error(t('对话已切换，请重新打开后发送'))
            if (get().sessions[session.key]?.state.threads[threadId]?.status === 'running') {
              throw new Error(t('对话已开始另一轮，请检查后再发送'))
            }
            replacing.delete(queueKey)
          } catch (err) {
            if (epoch !== epochs.desktop) return false
            if (navigation === epochs.navigation) set({ error: friendlyError(err, t('未确认当前一轮已停止，请检查对话后重试')) })
            // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
            return await enqueue(address, sentDraftKey, '打断未成功，消息已保留在队列')
          }
        }
        await startMessageTurn(session, address, input, overrides, accessSelection, { onSubmit, preview: pendingUser, late, insert: inserted })
        finishDraft(true)
        if (epoch !== epochs.desktop) return true
        if (answerQueueId) void dropQueuedSend(queueKey, answerQueueId)
        answerQueueId = undefined
        return true
      } catch (err) {
        if (epoch === epochs.desktop && address && mode === 'queue'
          && submitted && startingTurn && !isQuestionAnswer && isTargetDisconnected(err)) {
          const threadId = address.threadId
          patchSession(sessionId, (value) => ({
            ...value, state: dropOptimisticUsers(value.state, [threadId], pendingUser.id),
          }))
          const queued = await enqueue(address, sentDraftKey, undefined, true)
          const head = get().queuedSends[sendKey(address)]?.[0]
          if (queued && head) retryQueueSoon(address, head.id)
          return queued
        }
        if (epoch === epochs.desktop && submitted && address) {
          const { threadId } = address
          const unconfirmed = !startingTurn || isMessageDeliveryUnconfirmed(err)
          if (unconfirmed) answerError = UNCONFIRMED_QUEUED_SEND
          if (answerQueueId) dropPendingUser(address, pendingUser.id)
          else patchSession(sessionId, (value) => ({
            ...value,
            state: markOptimisticUserFailed(value.state, threadId, pendingUser.id, unconfirmed ? 'unconfirmed' : 'failed'),
          }))
        }
        if (epoch === epochs.desktop && navigation === epochs.navigation) {
          lastFailedSend = pendingUser.id
          set({ error: answerQueueId && answerError === UNCONFIRMED_QUEUED_SEND
            ? t('未确认回答已送达，请核对发送队列') : friendlyError(err, t('未确认消息已发送，草稿已保留')) })
        }
        if (epoch === epochs.desktop && queueKey && startingTurn) {
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          pauseQueue(queueKey, '上一条消息未确认发送，队列已暂停')
        }
        return false
      } finally {
        finishDraft(false)
        if (epoch === epochs.desktop) {
          const preview = get().sendPreviews[previewKey]
          if (preview?.id === pendingUser.id) {
            if (!answerQueueId && navigation === epochs.navigation) setPreview({ ...preview, pendingSteer: undefined, sendError: 'failed' })
            else setPreview()
          }
          if (queueKey) {
            submitting.delete(queueKey)
            replacing.delete(queueKey)
            if (answerQueueId && !waitingForAnswerEcho) {
              void updateQueue(queueKey, (list) => list.map((item) => item.id === answerQueueId
                ? { ...item, sending: false, saving: undefined, error: answerError } : item))
            }
          }
          set({ sending: false })
          if (address) void flushQueue(address)
          // 发送期间切到后台时这条会话没能交给电脑，结束后补交排队消息。
          if (address && inBackground()) void relay.handOffQueue(address)
        }
      }
    },

    moveQueuedSend: async (id, anchorId, placement) => {
      const address = selectedSendAddress(get())
      if (!address) return false
      const key = sendKey(address)
      const list = get().queuedSends[key] ?? []
      // 电脑按交接时的顺序代发，没有收回前在手机上排序不会生效。
      if (manualSends.has(key) || relay.ownsOrIsTakingQueue(address.desktopId, key) || list.some((item) => item.relayPending || item.saving)) {
        set({ notice: t('对话正在处理消息或恢复连接，请稍后再试') })
        return false
      }
      const move: QueueUpdate = (items) => moveQueuedMessage(items, id, anchorId, placement, {
        // i18n-ignore: 随发送队列持久化并参与比较，展示时用 translateMessage 翻译
        message: '队列已暂停', isQueuePause: (error) => error.endsWith('队列已暂停'),
      })
      if (move(list) === list) return false
      void updateQueue(key, move)
      void flushQueue(address)
      return true
    },

    beginQueuedEdit: (id) => {
      const address = selectedSendAddress(get())
      if (!address) return null
      const item = get().queuedSends[sendKey(address)]?.find((entry) => entry.id === id)
      if (!item || item.compact || item.relayPending || item.sending || item.saving || savingQueue.has(id) || editingQueue.has(id)) return null
      editingQueue.add(id)
      return (resume = true) => {
        if (editingQueue.delete(id) && resume) void flushQueue(address)
      }
    },

    editQueuedSend: async (id, draft, availableSkills, removedImages, added) => {
      const address = selectedSendAddress(get())
      if (!address || !editingQueue.has(id) || savingQueue.has(id)) return false
      const key = sendKey(address)
      const item = get().queuedSends[key]?.find((entry) => entry.id === id)
      if (!item || item.sending) return false
      const { text, input: attachments } = editQueuedMessage(item.text, draft, item.attachments, availableSkills, removedImages, added)
      const edited = { ...item, text, attachments }
      const input = queuedInput(address.agent, edited)
      if ((!formatQuotedMessage(item.annotations, text).trim() && !attachments.length)
        || !mobileTurnFits(address.targetId, address.agent, address.threadId, input, item.overrides, undefined,
          mobileTurnAccess(get(), address.agent, accessPreference(get(), address) ?? item.accessMode, address))) return false
      savingQueue.add(id)
      try {
        await updateQueue(key, (list) => list.map((entry) => entry.id === id ? edited : entry))
        return true
      } catch {
        void updateQueue(key, (list) => list.map((entry) => entry.id === id ? { ...entry, text: item.text, attachments: item.attachments } : entry))
        return false
      } finally {
        savingQueue.delete(id)
      }
    },

    steerQueuedSend: async (id: string, expectedTurnId?: string) => {
      const state = get()
      const address = selectedSendAddress(state)
      if (!address) return false
      const { targetId, agent, threadId } = address
      const key = sendKey(address)
      const session = state.sessions[sessionKey(targetId, agent)]
      const view = session?.state.threads[threadId]
      const item = state.queuedSends[key]?.find((entry) => entry.id === id)
      if (!item || item.compact) return false
      if (!state.eventsConnected || !session?.opened || item.relayPending || item.sending || item.saving ||
        submitting.has(key) || editingQueue.has(id) || savingQueue.has(id)) {
        set({ notice: t('对话正在处理消息或恢复连接，请稍后再试') })
        return false
      }
      const questionAnswer = AGENT_CAPABILITIES[agent].asyncQuestions && !!parseAsyncQuestionReply(item.text)
      const input = queuedInput(agent, item)
      const plan = planSteer({ agent, view, input, expectedTurnId,
        compactionStarting: !!state.compactingThreads[key] })
      if (plan.route !== 'steer') {
        set({ notice: t('当前无法引导，消息继续排队') })
        return false
      }
      const { turnId } = plan
      if (!mobileTurnFits(targetId, agent, threadId, input, {}, turnId)) {
        set({ error: t('消息和附件合计超过 1 MiB，请重新编辑后再引导') })
        return false
      }
      const epoch = epochs.desktop
      const navigation = epochs.navigation
      // 轮次已结束、切换或 Agent 拒绝时消息照常排队；本轮若是被停止或失败结束，暂停等用户确认，不自动续发。
      const keepQueued = () => {
        const activity = get().sessions[session.key]?.state.threads[threadId]?.activity
        const stopped = activity === 'interrupted' || activity === 'failed'
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        const error = stopped ? '上一轮未完成，队列已暂停' : item.error
        void updateQueue(key, (list) => list.map((entry) => entry.id === id ? { ...entry, sending: false, error } : entry))
        if (navigation === epochs.navigation) set({ notice: t('当前无法引导，消息继续排队') })
        return false
      }
      const steerId = questionAnswer ? id : makeId()
      let record: SteerRecord | undefined
      submitting.add(key)
      set({ error: null })
      try {
        await updateQueue(key, (list) => list.map((entry) => entry.id === id ? { ...entry, sending: true } : entry))
        // 当前 Agent 补齐轮次即可引导，桌面设置和其他 Agent 的恢复可以继续在后台进行。
        await waitForRecovery(session.key)
        if (epoch !== epochs.desktop) return false
        if (navigation !== epochs.navigation) return keepQueued()
        if (questionAnswer && item.error) {
          const loaded = await reloadConversation(session, threadId, () => epoch === epochs.desktop && navigation === epochs.navigation)
          if (epoch !== epochs.desktop) return false
          if (!loaded || navigation !== epochs.navigation) return keepQueued()
        }
        const latest = get()
        const current = latest.sessions[session.key]
        if (!latest.eventsConnected || !current?.opened || current.linkInterrupted || current.transport !== session.transport ||
          current.restartEpoch !== session.restartEpoch || current.queueHistoryPending.has(threadId)) {
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          throw new Error('连接已中断，排队消息已保留')
        }
        if (!latest.queuedSends[key]?.some((entry) => entry.id === id)) return questionAnswer
        if (planSteer({ agent, view: current.state.threads[threadId], input, expectedTurnId: turnId,
          compactionStarting: !!latest.compactingThreads[key] }).route !== 'steer') return keepQueued()
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        if (queueLimited(address)) throw new Error('当前额度已用完，排队消息已保留')
        const { text, annotations, attachments, delegate, overrides } = item
        record = trackSteer(session, address, steerId, turnId, input, { text, annotations, attachments, delegate, overrides }, questionAnswer ? id : undefined)
        await sendWithReceipt({ ...delivery(session, address, steerId, lateQueue(address, id)), steer: true },
          () => steerTurn(session.rpc, threadId, turnId, input, steerId))
        if (epoch === epochs.desktop) {
          if (!questionAnswer) void dropQueuedSend(key, id)
          acceptSteer(record)
        }
        return true
      } catch (err) {
        if (epoch === epochs.desktop) {
          if (record && !steers.delete(steerId)) {
            void dropQueuedSend(key, id)
            return true
          }
          if (record) dropPendingUser(address, steerId)
          if (isSteerRejected(err)) return keepQueued()
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          const error = (questionAnswer && record) || isMessageDeliveryUnconfirmed(err) ? UNCONFIRMED_QUEUED_SEND : friendlyError(err, '未确认引导成功，排队消息已保留')
          void updateQueue(key, (list) => list.map((entry) => entry.id === id ? { ...entry, sending: false, error } : entry))
          if (navigation === epochs.navigation) set({ error })
        }
        return false
      } finally {
        if (epoch === epochs.desktop) {
          submitting.delete(key)
          void flushQueue(address)
          if (inBackground()) void relay.handOffQueue(address)
        }
      }
    },

    interruptQueuedSend: async (id) => {
      const state = get()
      const address = selectedSendAddress(state)
      if (!address || !state.eventsConnected || reconnecting()) return false
      const { targetId, agent, threadId } = address
      const key = sendKey(address)
      const session = state.sessions[sessionKey(targetId, agent)]
      const view = session?.state.threads[threadId]
      const item = state.queuedSends[key]?.find((entry) => entry.id === id)
      // 队列交给电脑代发期间不能再从手机发送，否则同一条会发两次。
      if (!session?.opened || session.linkInterrupted || view?.status !== 'running' || !item || item.compact || item.relayPending || item.sending || item.saving
        || submitting.has(key) || editingQueue.has(id) || savingQueue.has(id) || state.compactingThreads[key]
        || relay.ownsOrIsTakingQueue(address.desktopId, key)) return false
      const turnId = view.activeTurnId
      if (!turnId) {
        set({ notice: t('暂未收到当前轮次，请稍后重试') })
        return false
      }
      // 先确认这条消息能发出去，再打断当前一轮。
      if (queueLimited(address)) {
        set({ error: t('当前额度已用完，排队消息已保留') })
        return false
      }
      const input = queuedInput(agent, item)
      const mode = accessPreference(state, address) ?? item.accessMode
      if (!mobileTurnFits(targetId, agent, threadId, input, item.overrides, undefined, mobileTurnAccess(state, agent, mode, address), true)) {
        set({ error: t('消息和附件合计超过 1 MiB，请重新编辑后再发送') })
        return false
      }
      const epoch = epochs.desktop
      const streamEpoch = epochs.stream
      let stopped = false
      submitting.add(key)
      // 这次中断是为了换上新消息，不能按“上一轮未完成”暂停队列。
      replacing.add(key)
      set({ error: null })
      try {
        await updateQueue(key, (list) => list.map((entry) => entry.id === id ? { ...entry, sending: true, error: undefined } : entry))
        if (epoch !== epochs.desktop) return false
        if (agent === 'codex' && !session.resumedCodexThreads.has(threadId)) {
          await resumeCodexConversation(session, threadId)
          if (epoch !== epochs.desktop) return false
        }
        const insert = await interruptAndWait(session, threadId, turnId)
        if (epoch !== epochs.desktop) return false
        replacing.delete(key)
        if (get().sessions[session.key]?.state.threads[threadId]?.status === 'running') {
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          throw new Error('对话已开始另一轮，请检查后再发送')
        }
        stopped = true
        await startMessageTurn(session, address, input, item.overrides, mode, { queuedId: item.id, insert })
        if (epoch === epochs.desktop) void dropQueuedSend(key, id)
        return true
      } catch (err) {
        if (epoch === epochs.desktop) {
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          const message = friendlyError(err, stopped ? '排队消息未发送' : '打断未成功，消息已保留在队列')
          const replyLost = isMessageDeliveryUnconfirmed(err) || message.startsWith('Codex request timed out:')
          // turn/start 发出后丢失回包时可能已经在电脑执行。
          const error = stopped && (streamEpoch !== epochs.stream || replyLost) ? UNCONFIRMED_QUEUED_SEND : message
          // 没送出的消息本来要优先发送：放到队首并暂停，等用户确认。
          void updateQueue(key, (list) => {
            const failed = list.find((entry) => entry.id === id)
            return failed ? [{ ...failed, sending: false, error }, ...list.filter((entry) => entry.id !== id)] : list
          })
          if (!isActiveWriterError(error)) set({ error })
        }
        return false
      } finally {
        if (epoch === epochs.desktop) {
          submitting.delete(key)
          replacing.delete(key)
          void flushQueue(address)
          if (inBackground()) void relay.handOffQueue(address)
        }
      }
    },

    sendQueuedInNewThread: async (id, mode) => {
      const state = get()
      const address = selectedSendAddress(state)
      if (!address || !state.eventsConnected || reconnecting() || state.sending) return false
      const { targetId, agent, threadId } = address
      if (mode === 'continue' && !AGENT_CAPABILITIES[agent].fork) return false
      const key = sendKey(address)
      const session = state.sessions[sessionKey(targetId, agent)]
      const item = state.queuedSends[key]?.find((entry) => entry.id === id)
      if (!session?.opened || !item || item.compact || item.relayPending || item.sending || item.saving || submitting.has(key)
        || editingQueue.has(id) || savingQueue.has(id) || state.compactingThreads[key]) return false
      if (queueLimited(address)) {
        set({ error: t('当前额度已用完，排队消息已保留') })
        return false
      }
      const input = queuedInput(agent, item)
      const epoch = epochs.desktop
      const navigation = epochs.navigation
      const streamEpoch = epochs.stream
      const isCurrent = () => epoch === epochs.desktop && navigation === epochs.navigation
      const checkConnection = () => {
        const current = get().sessions[session.key]
        if (streamEpoch !== epochs.stream || !get().eventsConnected || reconnecting()
          || !current?.opened || current.transport !== session.transport) {
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          throw new Error('连接已中断，排队消息已保留')
        }
      }
      let submitted = false
      let created = false
      submitting.add(key)
      set({ error: null })
      try {
        let lastTurnId = mode === 'continue' ? await readLatestEndedTurnId(session.rpc, threadId, isCurrent) : null
        if (!isCurrent() || !get().queuedSends[key]?.some((entry) => entry.id === id)) return false
        checkConnection()

        // 先持久化发送状态，防止断线或进程重开后在原队列再次自动发送。
        await updateQueue(key, (list) => list.map((entry) => entry.id === id ? { ...entry, sending: true } : entry))
        if (!isCurrent()) return false
        checkConnection()
        let result: { thread: Thread }
        if (mode === 'continue') {
          // 首轮尚未结束时省略轮次边界，由 Agent 复制已保存的历史。
          const forked = await forkLatestHistory(session.rpc, threadId, lastTurnId ?? undefined, { excludeTurns: true })
          lastTurnId = forked.lastTurnId ?? null
          result = forked
        } else {
          const cwd = currentCwd(state)
          result = await startThread(session.rpc, cwd ? { cwd } : {})
        }
        const { thread } = result
        if (!isCurrent()) return false
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        if (!thread?.id || thread.id === threadId) throw new Error('未确认新对话已创建，排队消息已保留')
        created = true
        if (mode === 'continue') rememberForkedThread(address, thread.id)
        checkConnection()
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        if (queueLimited(address)) throw new Error('当前额度已用完，排队消息已保留')
        // 原会话的授权只适用于原会话；计划模式更严格，带到新会话。
        const source = get().sessions[session.key]?.state.threads[threadId]
        const carriedItems = mode === 'start' ? undefined : lastTurnId ? inheritedItems(source, lastTurnId) : source?.items
        const selection = rememberBranchAccess(address, thread.id, carriedItems)
        if (!mobileTurnFits(targetId, agent, thread.id, input, item.overrides, undefined, mobileTurnAccess(get(), agent, selection, { ...address, threadId: thread.id }))) {
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          throw new Error('消息和附件合计超过 1 MiB，请重新编辑后再发送')
        }
        if (agent === 'codex') session.resumedCodexThreads.add(thread.id)
        patchSession(session.key, (value) => ({ ...value, state: loadThread(value.state, thread) }), session)
        // 新会话沿用原会话的模型与推理强度。
        get().rememberThreadPrefs(targetId, agent, thread.id,
          inheritedModelPrefs(modelPrefsOf(get(), targetId, agent, threadId), item.overrides))
        submitted = true
        rememberFreshThread(sendKey({ ...address, threadId: thread.id }), currentCwd(state) || thread.cwd || '')
        await startMessageTurn(session, { ...address, threadId: thread.id }, input, item.overrides, selection)
        if (epoch !== epochs.desktop) return true
        void dropQueuedSend(key, id)
        if (isCurrent()) {
          const opened = selectSentThread(thread.id)
          if (mode === 'continue') {
            void reloadConversation(session, thread.id, () => epoch === epochs.desktop && opened === epochs.navigation)
          }
        }
        return true
      } catch (err) {
        if (epoch === epochs.desktop) {
          const modeChanged = isRecord(err) && errorCode(err.data) === 'access_mode_changed'
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          const error = submitted && !modeChanged ? UNCONFIRMED_QUEUED_SEND : friendlyError(err, '新对话发送失败，排队消息已保留')
          // 创建或发送失败时保留这条消息，待用户确认后再发送。
          void updateQueue(key, (list) => list.map((entry) => entry.id === id ? { ...entry, sending: false, error } : entry))
          if (isCurrent()) set({ error })
        }
        return false
      } finally {
        if (epoch === epochs.desktop) {
          submitting.delete(key)
          if (!isCurrent() && !submitted) {
            void updateQueue(key, (list) => list.map((entry) => entry.id === id && entry.sending
              // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
              ? { ...entry, sending: false, error: '已切换对话，排队消息已保留' } : entry))
          }
          if (created && get().selectedTargetId === targetId) void get().refreshThreads({ skipFailed: true })
          void flushQueue(address)
        }
      }
    },

    retryQueuedSend: async (unpausedId, restoreArchived, originalId) => {
      const initial = get()
      const address = selectedSendAddress(initial)
      if (!address) return
      const key = sendKey(address)
      const sessionId = sessionKey(address.targetId, address.agent)
      const first = initial.queuedSends[key]?.[0]
      const matches = (item?: QueuedSend) => !!item && (originalId === undefined || (item.id === originalId && isQueuedTranslationFailure(item.error))) && (unpausedId === undefined ? !!item.error : item.id === unpausedId && !item.error)
      if (!first || !matches(first) || first.relayPending || first.sending || first.saving || editingQueue.has(first.id) || savingQueue.has(first.id)
        || submitting.has(key) || !initial.eventsConnected ||
        (unpausedId !== undefined && initial.sessions[sessionId]?.state.threads[address.threadId]?.status === 'running')) return
      const canRestore = restoreArchived && AGENT_CAPABILITIES[address.agent].archive && isArchivedThreadError(first.error)
      const epoch = epochs.desktop
      const streamEpoch = epochs.stream
      const navigation = epochs.navigation
      const isSameHead = () => {
        const state = get()
        return epoch === epochs.desktop && streamEpoch === epochs.stream && navigation === epochs.navigation &&
          state.eventsConnected && first.id === state.queuedSends[key]?.[0]?.id
      }
      const isCurrent = () => isSameHead() && matches(get().queuedSends[key]?.[0])
      submitting.add(key)
      try {
        set({ error: null })
        await waitForRecovery(sessionId)
        if (!isCurrent()) return
        const session = await withSession(address.targetId, address.agent, navigation, 'agent')
        if (!session || !isCurrent()) return
        const current = get().sessions[sessionId]
        if (!current?.opened || current.linkInterrupted) throw new Error(t('对话连接已断开，操作时会尝试重新连接'))
        const sameSession = () => isCurrent() && get().sessions[sessionId]?.transport === session.transport &&
          get().sessions[sessionId]?.restartEpoch === session.restartEpoch
        const before = current.state.threads[address.threadId]
        const openHistory = () => openThreadHistory(session.rpc, address.threadId, address.agent === 'codex' ? 'resume' : 'read', sameSession)
        const openWithRetry = async () => {
          try {
            return await openHistory()
          } catch (err) {
            if (!sameSession() || !isRetryableSessionRecovery(err)) throw err
            await new Promise<void>((resolve) => setTimeout(resolve, QUEUE_RETRY_DELAY_MS))
            if (!sameSession()) throw err
            return openHistory()
          }
        }
        const { thread, earlier } = await openWithRetry().catch(async (err: unknown) => {
          if (!canRestore || !sameSession() || !isArchivedThreadError(err)) throw err
          // 先尝试打开，兼容对话已在另一端恢复或上一次恢复回包丢失的情况。
          await get().restoreConversation(address.targetId, { agent: address.agent, id: address.threadId })
          return openHistory()
        })
        if (!sameSession()) return
        if (address.agent === 'codex') session.resumedCodexThreads.add(address.threadId)
        session.queueHistoryPending.delete(address.threadId)
        patchSession(session.key, (value) => ({
          ...value, state: loadRecentThreadHistory(value.state, thread, earlier, before),
        }), session)
        reconcileQuestionAnswers(address)
        if (!sameSession()) return
        if (first.error === UNCONFIRMED_QUEUED_SEND && thread.turns.some((turn) => turn.items.some((item) =>
          item.type === 'userMessage' && (item.clientId === first.id || item.id === first.id)))) {
          // 历史已确认原消息送达，继续处理剩余队列即可。
          void updateQueue(key, (list) => list.filter(({ id }) => id !== first.id))
          return
        }
      } catch (err) {
        if (isCurrent()) {
          if (first.error !== UNCONFIRMED_QUEUED_SEND && isArchivedThreadError(err)) {
            void updateQueue(key, (list) => list.map((item) => item.id === first.id ? { ...item, error: ARCHIVED_THREAD_ERROR } : item))
            if (canRestore) set({ error: t('恢复对话失败') })
          } else {
            const error = friendlyError(err, t('无法恢复队列'))
            if (isActiveWriterError(error) && (!first.error || isActiveWriterError(first.error))) {
              void updateQueue(key, (list) => list.map((item) => item.id === first.id ? { ...item, error } : item))
            } else {
              set({ error })
            }
          }
        }
        return
      } finally {
        if (epoch === epochs.desktop) submitting.delete(key)
      }
      await flushQueue(address, { id: first.id, retry: unpausedId === undefined, isCurrent: isSameHead, originalId })
    },
  } satisfies Omit<SendActions, 'removeQueuedSend'>

  return {
    actions: {
      ...actions,
      retryQuietTurn: (...args) => Promise.resolve(withLocalQueue(selectedSendAddress(get()), () => actions.retryQuietTurn(...args), false)),
      sendRevision: (...args) => Promise.resolve(withLocalQueue(selectedSendAddress(get()), () => actions.sendRevision(...args), false)),
      send: (...args) => {
        const state = get()
        const address = selectedSendAddress(state)
        if (address) {
          const view = state.sessions[sessionKey(address.targetId, address.agent)]?.state.threads[address.threadId]
          if ((args[3] && args[3] !== 'queue') || (state.eventsConnected &&
            canSendAfterInterruption(view, state.queuedSends[sendKey(address)]?.[0]))) {
            return Promise.resolve(withLocalQueue(address, () => {
              for (const id of args[4]?.replaced ?? []) removeQueuedSend(address, id)
              return actions.send(...args)
            }, false))
          }
        }
        return actions.send(...args)
      },
      removeQueuedSend: (id) => {
        const address = selectedSendAddress(get())
        if (!address) return
        const key = sendKey(address)
        const manual = manualSends.get(key)
        const item = get().queuedSends[key]?.find((entry) => entry.id === id)
        if (manual?.id === id && item && !item.sending && !item.saving) {
          if (item.relayPending) manual.removed = true
          else removeQueuedSend(address, id)
          return
        }
        void withLocalQueue(address, () => removeQueuedSend(address, id), undefined)
      },
      moveQueuedSend: (...args) => Promise.resolve(withLocalQueue(selectedSendAddress(get()), () => actions.moveQueuedSend(...args), false)),
      beginQueuedEdit: (id) => withLocalQueue(selectedSendAddress(get()), () => actions.beginQueuedEdit(id), null),
      steerQueuedSend: async (id) => {
        const state = get()
        const address = selectedSendAddress(state)
        if (!address) return false
        const key = sendKey(address)
        if (!state.queuedSends[key]?.some((item) => item.id === id)) return false
        if (reclaiming.has(key) || submitting.has(key)) {
          set({ notice: t('对话正在处理消息或恢复连接，请稍后再试') })
          return false
        }
        const { targetId, agent, threadId } = address
        const turnId = state.sessions[sessionKey(targetId, agent)]?.state.threads[threadId]?.activeTurnId
        if (!turnId) {
          set({ notice: t('当前无法引导，消息继续排队') })
          return false
        }
        return withLocalQueue(address, () => actions.steerQueuedSend(id, turnId), false)
      },
      interruptQueuedSend: (id) => Promise.resolve(withLocalQueue(selectedSendAddress(get()), () => actions.interruptQueuedSend(id), false)),
      sendQueuedInNewThread: (id, mode) => Promise.resolve(withLocalQueue(selectedSendAddress(get()), () => actions.sendQueuedInNewThread(id, mode), false)),
      retryQueuedSend: async (unpausedId, restoreArchived, originalId) => {
        const state = get()
        const address = selectedSendAddress(state)
        if (!address) return
        const key = sendKey(address)
        const first = state.queuedSends[key]?.[0]
        if (!first || (unpausedId === undefined ? !first.error : first.id !== unpausedId || first.error)
          || first.sending || first.saving || manualSends.has(key) || submitting.has(key)) return
        const manual = { id: first.id, removed: false }
        const navigation = epochs.navigation
        const desktop = epochs.desktop
        const isCurrent = () => desktop === epochs.desktop && navigation === epochs.navigation && get().queuedSends[key]?.[0]?.id === first.id
        manualSends.set(key, manual)
        try {
          if (!state.eventsConnected && !(await waitForEvents(address.desktopId, isCurrent))) return
          if (!isCurrent()) return
          await withLocalQueue(address, () => {
            if (!isCurrent() || manual.removed) return
            return actions.retryQueuedSend(unpausedId, restoreArchived, originalId)
          }, undefined)
        } finally {
          if (manualSends.get(key) === manual) {
            manualSends.delete(key)
            if (desktop === epochs.desktop && manual.removed) removeQueuedSend(address, first.id)
            // 运行中继续发送只清除暂停标记。等手动操作解锁后，再把同一队首交给电脑代发。
            const head = get().queuedSends[key]?.[0]
            if (desktop === epochs.desktop && (head?.id !== first.id || (first.error && !head.error))) void flushQueue(address)
          }
        }
      },
    } satisfies SendActions,
    updateQueue,
    pauseQueue,
    pauseQueues,
    discardDesktopQueue,
    pendingQueueAddresses,
    flushQueue,
    resumeQueue: (address: SendAddress) => {
      if (inBackground()) void relay.handOffQueue(address)
      void flushQueue(address)
    },
    handOffQueues: relay.handOffQueues,
    syncQueues: relay.syncQueues,
    takeBackQueues: relay.takeBackQueues,
    hasVersionedQueue: relay.hasVersionedQueue,
    withLocalQueue,
    applyRelayUpdate: relay.applyRelayUpdate,
    scheduleSteerCheck,
    confirmSteer,
    isReplacing: (key: string) => replacing.has(key),
    takeBackTask: relay.getTakeBackTask,
    resetFlights: () => {
      // 切换设备只丢失直发中的回包。待发项仍归原会话，已交接的消息由原网关继续处理。
      const desktopId = get().activeId
      if (desktopId) {
        const prefix = `[${JSON.stringify(desktopId)},`
        for (const [key, items] of Object.entries(get().queuedSends)) {
          if (!key.startsWith(prefix) || !items.some((item) => item.sending)) continue
          void updateQueue(key, (list) => list.map((item) => item.sending
            ? { ...item, sending: false, error: UNCONFIRMED_QUEUED_SEND } : item))
        }
      }
      submitting.clear()
      reclaiming.clear()
      manualSends.clear()
      for (const { timer } of queueRetries.values()) clearTimeout(timer)
      queueRetries.clear()
      relay.clearHandoffTimers()
      replacing.clear()
      editingQueue.clear()
      steers.clear()
      for (const timer of steerTimers.values()) clearTimeout(timer)
      steerTimers.clear()
    },
  }
}
