import { addOptimisticUser, confirmedModelConfig, loadRecentThreadHistory, parseAsyncQuestionReply, noteTurnConfig, openThreadHistory, sentModelPrefs, t, userItemFromInput } from '@qn/codex-client'
import { isAgentKind, sessionKey } from '../agents'
import { getGateway } from '../client'
import type { ModelPrefs } from '../models'
import { applyRelayResult, releaseRelayedSends, relayRequest, type QueuedSend } from '../queuedSends'
import { errorCode, isRecord, makeId } from '../state'
import { reconnectDelay } from '../transport'
import type { AgentKind, Connection } from '../types'
import type { AgentSession, AppState } from '../store'
import { isRetryableSessionRecovery } from './agentSessions'
import { accessPreference, activeConnection, mobileTurnAccess, sendKey, type SendAddress } from './chatState'

type QueueUpdate = (list: QueuedSend[]) => QueuedSend[]

type QueueRelayContext = {
  get: () => AppState
  epochs: { readonly desktop: number; readonly stream: number }
  inBackground: () => boolean
  pendingQueueAddresses: (desktopId: string) => SendAddress[]
  isSubmitting: (key: string) => boolean
  isEditing: (id: string) => boolean
  queueLimited: (address: Pick<SendAddress, 'agent' | 'targetId'>) => boolean
  updateQueue: (key: string, update: QueueUpdate) => Promise<void>
  updateQueues: (updates: ReadonlyArray<readonly [string, QueueUpdate]>, persist: boolean, desktopId: string, forcePersist?: boolean) => Promise<void>
  pauseQueue: (key: string, message: string) => void
  scheduleSteerCheck: (address: SendAddress) => void
  scheduleAllSteerChecks: () => void
  rememberSentModelPrefs: (address: SendAddress, sent: ModelPrefs, seen?: ModelPrefs['seen']) => void
  patchSession: (key: string, update: (session: AgentSession) => AgentSession, source?: AgentSession) => void
  waitForRecovery: (key: string) => Promise<void> | undefined
  retryQueueHistory: (conn: Connection, session: AgentSession, threadId: string) => void
  advanceQueueSession: (desktopId: string, prior: string, next: string) => void
  resumeQueue: (address: SendAddress) => void
}

export function createQueueRelay({
  get, epochs, inBackground, pendingQueueAddresses, isSubmitting, isEditing, queueLimited, updateQueue, updateQueues,
  pauseQueue, scheduleSteerCheck, scheduleAllSteerChecks, rememberSentModelPrefs, patchSession, waitForRecovery, retryQueueHistory, advanceQueueSession, resumeQueue,
}: QueueRelayContext) {
  const remoteQueues = new Map<string, string | undefined>()
  const handingOff = new Set<string>()
  const drained = new Set<string>()
  const handOffTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const takeBackTasks = new Map<string, { task: Promise<boolean>; staleOnly: boolean }>()

  function canUseDesktopQueue(state: AppState): boolean {
    return !!(state.agentSettings?.queueStatus && state.agentSettings.queueSession)
  }

  /** 新网关在手机在线时即接管。旧网关仍只在进入后台时交接。 */
  async function handOffQueue(address: SendAddress, attempt = 0): Promise<void> {
    const key = sendKey(address)
    const state = get()
    const conn = activeConnection(state)
    const list = state.queuedSends[key]
    const relaySession = state.agentSettings?.queueSession
    const modern = canUseDesktopQueue(state)
    const mayHandOff = () => modern
      ? !inBackground() || get().backgroundConnectionEnabled
      : get().backgroundConnectionEnabled && (!!relaySession || inBackground())
    if (!conn || conn.id !== address.desktopId || !state.agentSettings?.backgroundQueue || !state.eventsConnected || !mayHandOff()) return
    if (handingOff.has(key) || isSubmitting(key) || takeBackTasks.has(conn.id) || !list?.length || list[0]!.error) return
    if (remoteQueues.has(key) && (!relaySession || remoteQueues.get(key) !== relaySession)) return
    if (list.some((item) => item.sending || item.saving || isEditing(item.id) ||
      (item.relayPending && (!relaySession || item.relaySession !== relaySession)))) return
    const { targetId, agent, threadId } = address
    const session = state.sessions[sessionKey(targetId, agent)]
    const view = session?.state.threads[threadId]
    if (!session?.opened || session.linkInterrupted || session.queueHistoryPending.has(threadId) || !view || queueLimited(address)) return
    const running = view.status === 'running' || !!state.compactingThreads[key]
    if (agent === 'codex' && !session.resumedCodexThreads.has(threadId) && !(relaySession && running && view.activeTurnId)) return
    if (!running && (view.status !== 'idle' || view.activity === 'interrupted')) return
    const epoch = epochs.desktop
    const streamEpoch = epochs.stream
    clearTimeout(handOffTimers.get(key))
    handOffTimers.delete(key)
    handingOff.add(key)
    let retry = false
    let reconsider = false
    try {
      for (const item of list) {
        if (!mayHandOff() || isSubmitting(key) || item.compact || item.error || parseAsyncQuestionReply(item.text)) break
        if (item.relayAccepted) continue
        const access = mobileTurnAccess(get(), agent, accessPreference(get(), address) ?? item.accessMode, address)
        // 计划批准后切回的权限档位仍由手机处理。
        if (access.accessMode === 'plan') break
        const request = relayRequest(targetId, threadId, agent, item, access, !!session.accessSupported, modern ? item.id : makeId())
        const params = { targetId, agent, threadId, id: item.id, running, activeTurnId: view.activeTurnId ?? undefined,
          request, ...(relaySession ? { session: relaySession } : {}) }
        if (new TextEncoder().encode(JSON.stringify({ method: 'mobile.queue.put', params })).length > 1_048_576) break
        const markPending = (pending: boolean, accepted?: true) => updateQueue(key, (items) => items.map((entry) =>
          entry.id === item.id ? { ...entry, relayPending: pending ? true : undefined,
            relaySession: pending ? relaySession : undefined, relayAccepted: accepted } : entry))
        if (!item.relayPending) {
          // 新网关以队列 ID 作为客户端消息 ID，直接沿用直发的回显合并逻辑。
          if (modern && !running && item === list[0]) {
            const preview = userItemFromInput(item.id, request.params.msg.params.input)
            patchSession(session.key, (value) => ({
              ...value, state: addOptimisticUser(value.state, threadId, preview),
            }), session)
          }
          try {
            await markPending(true)
          } catch {
            void markPending(false)
            break
          }
        }
        if (epoch !== epochs.desktop) return
        const latest = get()
        const current = latest.sessions[session.key]
        if (streamEpoch !== epochs.stream || !mayHandOff() || isSubmitting(key) || !latest.eventsConnected || !current?.opened
          || current.linkInterrupted || current.queueHistoryPending.has(threadId)) {
          if (!item.relayPending) void markPending(false)
          reconsider = streamEpoch !== epochs.stream
          break
        }
        remoteQueues.set(key, relaySession)
        drained.delete(key)
        try {
          await getGateway().rpc(conn, 'mobile.queue.put', params)
        } catch (err) {
          const code = errorCode(err)
          // 同一代发会话可按消息 ID 重试；新会话可能来自电脑重启，须核对旧回执。
          retry = !!relaySession && ['network', 'timeout', 'port_replaced', 'disconnected'].includes(code)
          if (relaySession && code === 'queue_session_changed') {
            void get().loadAgentSettings('invalidate').then(async () => {
              if (epoch !== epochs.desktop || inBackground()) return
              if (await syncQueues()) resumeQueue(address)
            })
          }
          break
        }
        // 交接回包可能晚于设备切换。只确认原连接上仍属于本次交接的消息。
        if (relaySession && get().connections.some(({ id, fp }) => id === conn.id && fp === conn.fp) &&
          get().queuedSends[key]?.some((entry) => entry.id === item.id && entry.relaySession === relaySession)) {
          void markPending(true, true)
        }
        if (epoch !== epochs.desktop) return
        reconsider = true
      }
    } catch {
      // 组装失败的消息留给手机正常发送。
    } finally {
      handingOff.delete(key)
      if (!remoteQueues.has(key)) scheduleSteerCheck(address)
      // 快速切回时，回执核对和历史恢复可能都在本次交接解锁前结束。
      if (epoch !== epochs.desktop && get().activeId === conn.id && activeConnection(get())?.fp === conn.fp && get().eventsConnected) {
        resumeQueue(address)
      } else if (epoch === epochs.desktop && retry && get().eventsConnected && mayHandOff()) {
        handOffTimers.set(key, setTimeout(() => {
          handOffTimers.delete(key)
          if (epoch === epochs.desktop) void handOffQueue(address, attempt + 1)
        }, reconnectDelay(attempt)))
      } else if (epoch === epochs.desktop && reconsider && (streamEpoch !== epochs.stream || get().queuedSends[key]?.some((item) => !list.some(({ id }) => id === item.id)))) {
        void handOffQueue(address)
      }
    }
  }

  function handOffQueues(): void {
    const desktopId = get().activeId
    if (!desktopId || !get().agentSettings?.backgroundQueue) return
    for (const address of pendingQueueAddresses(desktopId)) void handOffQueue(address)
  }

  function rememberRelayedPrefs(address: SendAddress, sentIds: readonly string[], context: Pick<AppState, 'sessions' | 'models'>): void {
    const { targetId, agent, threadId } = address
    const state = get()
    const list = state.queuedSends[sendKey(address)]
    if (!list?.length) return
    const pending = new Map(list.filter((item) => item.relayPending).map((item) => [item.id, item]))
    let confirmed: QueuedSend | undefined
    for (const id of sentIds) confirmed = pending.get(id) ?? confirmed
    if (!confirmed) return
    const key = sessionKey(targetId, agent)
    const session = context.sessions[key]
    const view = session?.state.threads[threadId]
    const current = view?.lastTurnConfig ?? view?.savedConfig
    const overrides = confirmed.overrides
    const sent = sentModelPrefs(agent, context.models[key]?.models ?? [], overrides, current)
    const config = confirmedModelConfig(sent, overrides, current)
    if (state.activeId === address.desktopId && state.sessions[key]?.transport === session?.transport && view && config) {
      patchSession(key, (value) => ({ ...value, state: noteTurnConfig(value.state, threadId, config) }), session)
    }
    rememberSentModelPrefs(address, sent, config)
  }

  /**
   * 收回队列时补读可能遗漏的代发结果与轮次状态。
   * 直接读一次历史；优先走 HTTP，事件流还没发现自己断开时也能拿到结果。
   */
  async function syncRelayedThread(origin: Connection, address: SendAddress): Promise<void> {
    const { targetId, agent, threadId } = address
    const key = sessionKey(targetId, agent)
    const epoch = epochs.desktop
    const streamEpoch = epochs.stream
    // 回执已入库。等同一 Agent 的恢复读取结束，避免两个历史快照交错写入。
    await waitForRecovery(key)
    if (epoch !== epochs.desktop || streamEpoch !== epochs.stream || !get().eventsConnected) return
    const state = get()
    const conn = activeConnection(state)
    const session = state.sessions[key]
    if (!conn || conn.id !== origin.id || conn.fp !== origin.fp || !session) return
    // 下次打开会话时重新读取，不沿用锁屏前的缓存。
    session.loadedThreads.delete(threadId)
    const before = session.state.threads[threadId]
    // 链路中断的会话由重连流程补读。
    if (!before || !session.opened || session.linkInterrupted) return
    const isCurrent = () => epoch === epochs.desktop && streamEpoch === epochs.stream && get().eventsConnected &&
      get().sessions[key]?.transport === session.transport && get().sessions[key]?.restartEpoch === session.restartEpoch
    try {
      let history: Awaited<ReturnType<typeof openThreadHistory>> | undefined
      if (get().agentSettings?.fastHistoryOpen) {
        try {
          history = await getGateway().rpc(conn, 'mobile.history.open', { targetId, agent, threadId })
        } catch (err) {
          if (!['forbidden', 'unknown_method', 'method_not_found', 'response_too_large'].includes(errorCode(err))) throw err
        }
      }
      if (!isCurrent()) return
      history ??= await openThreadHistory(session.rpc, threadId, 'read', isCurrent)
      if (!isCurrent()) return
      const { thread, earlier } = history
      if (thread?.id !== threadId) throw new Error(t('电脑返回的对话与所选对话不一致，请重试'))
      patchSession(key, (value) => ({
        ...value, state: loadRecentThreadHistory(value.state, thread, earlier, before, { preserveEarlier: true }),
      }), session)
      session.queueHistoryPending.delete(threadId)
    } catch (err) {
      if (!isCurrent()) return
      if (isRetryableSessionRecovery(err)) {
        retryQueueHistory(conn, session, threadId)
        return
      }
      session.queueHistoryPending.delete(threadId)
      // 看不到电脑代发的结果时不能接着发下一条。
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      pauseQueue(sendKey(address), '未能确认对话状态，队列已暂停')
    }
  }

  /** 收回后先持久化回执，再通知网关清理；同一代发会话的收回可以重复调用。 */
  function takeBackQueues(staleOnly = false, includeLegacy = false): Promise<boolean> {
    const source = get()
    const conn = activeConnection(source)
    if (!conn || !source.eventsConnected) return Promise.resolve(false)
    const existing = takeBackTasks.get(conn.id)
    const epoch = epochs.desktop
    if (existing) {
      if (staleOnly || !existing.staleOnly) return existing.task
      // 解锁时若后台仍在收回旧会话，随后也收回当前会话。
      return existing.task.then((complete) => complete && epoch === epochs.desktop && takeBackQueues())
    }
    const prefix = `[${JSON.stringify(conn.id)},`
    const remainsPaired = () => get().connections.some(({ id, fp }) => id === conn.id && fp === conn.fp)
    const task = (async () => {
      // 等正在进行的交接；新版网关也会拒绝已收回会话的迟到提交。
      while ([...handingOff].some((key) => key.startsWith(prefix))) await new Promise((resolve) => setTimeout(resolve, 50))
      if (!remainsPaired() || epoch !== epochs.desktop || !get().eventsConnected || (!staleOnly && inBackground())) return false
      for (const [key, items] of Object.entries(get().queuedSends)) {
        const pending = key.startsWith(prefix) && items.find((item) => item.relayPending)
        if (pending) remoteQueues.set(key, pending.relaySession)
      }
      const currentSession = get().agentSettings?.queueSession
      const owned = [...remoteQueues].filter(([key, session]) => key.startsWith(prefix) &&
        (!staleOnly || (!!currentSession && (includeLegacy || !!session) && session !== currentSession)))
      const sessions = new Set(owned.map(([, session]) => session))
      // 旧手机没有持久化代发会话标识，保留原来的整机收回路径。
      if (!sessions.size && !staleOnly) sessions.add(undefined)
      for (const session of sessions) {
        const keys = owned.filter(([, owner]) => owner === session).map(([key]) => key)
        let result: unknown
        try {
          result = await getGateway().rpc<unknown>(conn, 'mobile.queue.take', session ? { session } : {})
        } catch (err) {
          const code = errorCode(err)
          if (keys.length && code !== 'queue_session_changed' &&
            !['forbidden', 'unknown_method', 'method_not_found', '-32601'].includes(code)) return false
        }
        if (!remainsPaired()) return false
        const entries = isRecord(result) && Array.isArray(result.queues) ? result.queues : []
        const known = new Set<string>()
        const stale: SendAddress[] = []
        const updates: [string, QueueUpdate][] = []
        const context = epoch === epochs.desktop ? get() : source
        for (const entry of entries) {
          if (!isRecord(entry) || typeof entry.targetId !== 'string' || typeof entry.threadId !== 'string' || !isAgentKind(entry.agent)) continue
          const address = { desktopId: conn.id, targetId: entry.targetId, agent: entry.agent, threadId: entry.threadId }
          const key = sendKey(address)
          const sentIds = Array.isArray(entry.sentIds) ? entry.sentIds.filter((id): id is string => typeof id === 'string') : []
          known.add(key)
          if (sentIds.length) rememberRelayedPrefs(address, sentIds, context)
          const current = context.sessions[sessionKey(address.targetId, address.agent)]
          if (sentIds.length || (context.queuedSends[key]?.some((item) => item.relayPending) && !current?.loadedThreads.has(address.threadId))) {
            stale.push(address)
          }
          const error = typeof entry.error === 'string' ? entry.error : undefined
          updates.push([key, (list) => releaseRelayedSends(applyRelayResult(list, sentIds, error), entry.sentIdsTruncated !== true)])
        }
        // 网关已重启等情况会失去回执，可能交付过的消息保留供核对。
        for (const key of keys) {
          if (known.has(key)) continue
          // 有明确收回回执且队列不存在，表示网关从未接收该批次的 put。
          const withdrawnBeforePut = !!session && isRecord(result) && typeof result.nextSession === 'string'
          updates.push([key, (list) => releaseRelayedSends(list, withdrawnBeforePut)])
          const [desktopId, targetId, agent, threadId] = JSON.parse(key) as [string, string, AgentKind, string]
          stale.push({ desktopId, targetId, agent, threadId })
        }
        try {
          await updateQueues(updates, true, conn.id, !!session)
        } catch {
          return false
        }
        if (session && isRecord(result) && typeof result.nextSession === 'string') {
          if (epoch === epochs.desktop) advanceQueueSession(conn.id, session, result.nextSession)
          void getGateway().rpc(conn, 'mobile.queue.ack', { session }).catch(() => undefined)
        }
        await Promise.all(stale.map((address) => syncRelayedThread(conn, address)))
        for (const key of keys) {
          remoteQueues.delete(key)
          drained.delete(key)
        }
      }
      return true
    })()
    takeBackTasks.set(conn.id, { task, staleOnly })
    const finish = () => {
      takeBackTasks.delete(conn.id)
      if (get().activeId !== conn.id) return
      if (inBackground()) handOffQueues()
      scheduleAllSteerChecks()
    }
    void task.then(finish, finish)
    return task
  }

  /** 实时通知和重连快照都按队列 ID 移除电脑已消费的消息。 */
  function applyRelayUpdate(payload: unknown, refreshHistory = false): SendAddress | undefined {
    const desktopId = get().activeId
    if (!desktopId || !isRecord(payload) || typeof payload.targetId !== 'string' || typeof payload.threadId !== 'string' || !isAgentKind(payload.agent)) return
    const address = { desktopId, targetId: payload.targetId, agent: payload.agent, threadId: payload.threadId }
    const key = sendKey(address)
    if (!remoteQueues.has(key) || remoteQueues.get(key) !== payload.session) return
    if (payload.session && payload.remaining === 0) drained.add(key)
    const sentIds = Array.isArray(payload.sentIds) ? payload.sentIds.filter((id): id is string => typeof id === 'string') : []
    rememberRelayedPrefs(address, sentIds, get())
    const pending = get().queuedSends[key] ?? []
    void updateQueue(key, (list) => applyRelayResult(list, sentIds, typeof payload.error === 'string' ? payload.error : undefined))
    if (refreshHistory) return pending.some(({ id }) => sentIds.includes(id)) ? address : undefined
    if (payload.session && pending.length) resumeQueue(address)
  }

  async function syncQueues(): Promise<boolean> {
    const origin = get()
    const conn = activeConnection(origin)
    if (!conn || !origin.eventsConnected) return false
    const prefix = `[${JSON.stringify(conn.id)},`
    const pending = () => Object.entries(get().queuedSends).filter(([key, items]) =>
      key.startsWith(prefix) && items.some((item) => item.relayPending))
    const { desktop, stream } = epochs
    const isCurrent = () => desktop === epochs.desktop && stream === epochs.stream && get().eventsConnected
    if (!origin.agentSettings && pending().some(([, items]) => items.some((item) => item.relaySession))) {
      await get().loadAgentSettings('reuse')
      if (!isCurrent()) return false
      if (!get().agentSettings && !get().legacyAgentSettings) return false
    }
    const session = get().agentSettings?.queueSession
    if (!session || !canUseDesktopQueue(get())) return takeBackQueues()
    if (!pending().length) return true
    if (pending().some(([, items]) => items.some((item) => item.relayPending && item.relaySession !== session))) {
      if (!(await takeBackQueues(true, true)) || !isCurrent()) return false
    }
    for (const [key, items] of pending()) {
      if (items.some((item) => item.relayPending && item.relaySession === session)) remoteQueues.set(key, session)
    }
    let result: unknown
    try {
      result = await getGateway().rpc(conn, 'mobile.queue.status', { session })
    } catch (err) {
      if (isCurrent() && errorCode(err) === 'queue_session_changed') await get().loadAgentSettings('invalidate')
      return false
    }
    if (!isCurrent() || get().agentSettings?.queueSession !== session || !isRecord(result) || !Array.isArray(result.queues)) return false
    for (const entry of result.queues) {
      const address = applyRelayUpdate(entry, true)
      if (address) void syncRelayedThread(conn, address).then(() => resumeQueue(address))
    }
    return true
  }

  return {
    handOffQueue,
    handOffQueues,
    takeBackQueues,
    syncQueues,
    canUseDesktopQueue,
    applyRelayUpdate,
    ownsOrIsTakingQueue: (desktopId: string, key: string) => takeBackTasks.has(desktopId) || remoteQueues.has(key) || handingOff.has(key),
    ownsQueue: (key: string) => remoteQueues.has(key) || handingOff.has(key),
    hasVersionedQueue: (desktopId: string) => [...remoteQueues].some(([key, owner]) =>
      !!owner && key.startsWith(`[${JSON.stringify(desktopId)},`)) || Object.entries(get().queuedSends).some(([key, items]) =>
      key.startsWith(`[${JSON.stringify(desktopId)},`) && items.some((item) => item.relaySession)),
    canTakeQueue: (key: string, idle: boolean) => !handingOff.has(key) && (idle ? remoteQueues.has(key) : drained.has(key)),
    clearHandoffTimers: () => {
      for (const timer of handOffTimers.values()) clearTimeout(timer)
      handOffTimers.clear()
    },
    getTakeBackTask: (desktopId: string, key?: string) => {
      if (key && !remoteQueues.has(key) && !handingOff.has(key) && !get().queuedSends[key]?.some((item) => item.relayPending)) return undefined
      return takeBackTasks.get(desktopId)?.task
    },
  }
}
