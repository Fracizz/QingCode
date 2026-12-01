import { confirmedModelConfig, loadRecentThreadHistory, noteTurnConfig, openThreadHistory, sentModelPrefs, t } from '@qn/codex-client'
import { isAgentKind, sessionKey } from '../agents'
import { getGateway } from '../client'
import type { ModelPrefs } from '../models'
import { applyRelayResult, releaseRelayedSends, relayRequest, type QueuedSend } from '../queuedSends'
import { errorCode, isRecord, makeId } from '../state'
import type { AgentKind, Connection } from '../types'
import type { AgentSession, AppState } from '../store'
import { accessPreference, activeConnection, mobileTurnAccess, sendKey, type SendAddress } from './chatState'

type QueueUpdate = (list: QueuedSend[]) => QueuedSend[]

type QueueRelayContext = {
  get: () => AppState
  epochs: { readonly desktop: number }
  inBackground: () => boolean
  pendingQueueAddresses: (desktopId: string) => SendAddress[]
  isSubmitting: (key: string) => boolean
  isEditing: (id: string) => boolean
  queueLimited: (address: Pick<SendAddress, 'agent' | 'targetId'>) => boolean
  updateQueue: (key: string, update: QueueUpdate) => Promise<void>
  updateQueues: (updates: ReadonlyArray<readonly [string, QueueUpdate]>, persist: boolean, desktopId: string) => Promise<void>
  pauseQueue: (key: string, message: string) => void
  scheduleSteerCheck: (address: SendAddress) => void
  scheduleAllSteerChecks: () => void
  rememberSentModelPrefs: (address: SendAddress, sent: ModelPrefs, seen?: ModelPrefs['seen']) => void
  patchSession: (key: string, update: (session: AgentSession) => AgentSession, source?: AgentSession) => void
}

export function createQueueRelay({
  get, epochs, inBackground, pendingQueueAddresses, isSubmitting, isEditing, queueLimited, updateQueue, updateQueues,
  pauseQueue, scheduleSteerCheck, scheduleAllSteerChecks, rememberSentModelPrefs, patchSession,
}: QueueRelayContext) {
  // 已交给电脑网关代发的会话队列：期间手机不再自己发送，回到前台时收回。
  const remoteQueues = new Set<string>()
  const handingOff = new Set<string>()
  const takeBackTasks = new Map<string, Promise<boolean>>()

  /** 把一个会话的排队消息逐条交给电脑网关；交出第一条后该会话即归网关发送。 */
  async function handOffQueue(address: SendAddress): Promise<void> {
    const key = sendKey(address)
    const state = get()
    const conn = activeConnection(state)
    const list = state.queuedSends[key]
    if (!conn || conn.id !== address.desktopId || !state.agentSettings?.backgroundQueue || !state.eventsConnected) return
    if (remoteQueues.has(key) || handingOff.has(key) || isSubmitting(key) || takeBackTasks.has(conn.id) || !list?.length || list[0]!.error) return
    if (list.some((item) => item.relayPending || item.sending || item.saving || isEditing(item.id))) return
    const { targetId, agent, threadId } = address
    // 计划模式的队列留在手机：批准后要按切回的档位发送，电脑代发拿不到这次切换。
    if (mobileTurnAccess(state, agent, accessPreference(state, address) ?? list[0]!.accessMode, address).accessMode === 'plan') return
    const session = state.sessions[sessionKey(targetId, agent)]
    const view = session?.state.threads[threadId]
    if (!session?.opened || session.linkInterrupted || !view || queueLimited(address)) return
    // 网关不会替手机恢复 Codex 会话；没恢复过的留给手机回到前台后处理。
    if (agent === 'codex' && !session.resumedCodexThreads.has(threadId)) return
    const running = view.status === 'running' || !!state.compactingThreads[key]
    // 上一轮被中断时手机本身也会暂停队列，交给电脑前保持一致。
    if (!running && (view.status !== 'idle' || view.activity === 'interrupted')) return
    const epoch = epochs.desktop
    handingOff.add(key)
    try {
      for (const item of list) {
        // 电脑代发只支持消息；压缩及其后的内容留到手机回到前台再处理。
        if (!inBackground() || item.compact || item.error) break
        const access = mobileTurnAccess(get(), agent, accessPreference(get(), address) ?? item.accessMode, address)
        const request = relayRequest(targetId, threadId, agent, item, access, !!session.accessSupported, makeId())
        // 请求发出前先落盘，WebView 被杀或回包丢失时也知道要向电脑核对。
        const markPending = (relayPending: true | undefined) => updateQueue(key, (items) => items.map((entry) =>
          entry.id === item.id ? { ...entry, relayPending } : entry))
        try {
          await markPending(true)
        } catch {
          void markPending(undefined)
          break
        }
        if (epoch !== epochs.desktop) return
        if (!inBackground() || !get().eventsConnected) {
          void markPending(undefined)
          break
        }
        remoteQueues.add(key)
        await getGateway().rpc(conn, 'mobile.queue.put', {
          targetId, agent, threadId, id: item.id, running, activeTurnId: view.activeTurnId ?? undefined, request,
        })
        if (epoch !== epochs.desktop) return
      }
    } catch {
      // 未交接的消息留在手机，已尝试交接的等收回时核对。
    } finally {
      handingOff.delete(key)
      if (!remoteQueues.has(key)) scheduleSteerCheck(address)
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
    const state = get()
    const conn = activeConnection(state)
    const session = state.sessions[key]
    if (!conn || conn.id !== origin.id || conn.fp !== origin.fp || !session) return
    // 下次打开会话时重新读取，不沿用锁屏前的缓存。
    session.loadedThreads.delete(threadId)
    const before = session.state.threads[threadId]
    // 链路中断的会话由重连流程补读。
    if (!before || !session.opened || session.linkInterrupted) return
    const epoch = epochs.desktop
    const isCurrent = () => epoch === epochs.desktop && get().sessions[key]?.transport === session.transport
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
        ...value, state: loadRecentThreadHistory(value.state, thread, earlier, before),
      }), session)
    } catch {
      // 看不到电脑代发的结果时不能接着发下一条。
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      if (isCurrent()) pauseQueue(sendKey(address), '未能确认对话状态，队列已暂停')
    }
  }

  /** 回到前台：收回交给电脑的队列，去掉电脑已发出的消息，再由手机继续发送。 */
  function takeBackQueues(): Promise<boolean> {
    const source = get()
    const conn = activeConnection(source)
    if (!conn || !source.eventsConnected) return Promise.resolve(false)
    const existing = takeBackTasks.get(conn.id)
    if (existing) return existing
    const epoch = epochs.desktop
    const prefix = `[${JSON.stringify(conn.id)},`
    const remainsPaired = () => get().connections.some(({ id, fp }) => id === conn.id && fp === conn.fp)
    const task = (async () => {
      // 先等进行中的交接结束，否则收回后还可能再交出一条。
      while ([...handingOff].some((key) => key.startsWith(prefix))) await new Promise((resolve) => setTimeout(resolve, 50))
      if (!remainsPaired() || epoch !== epochs.desktop || !get().eventsConnected || inBackground()) return false
      for (const [key, items] of Object.entries(get().queuedSends)) {
        if (key.startsWith(prefix) && items.some((item) => item.relayPending)) remoteQueues.add(key)
      }
      const owned = [...remoteQueues].filter((key) => key.startsWith(prefix))
      let queues: unknown[] = []
      try {
        const result = await getGateway().rpc<unknown>(conn, 'mobile.queue.take', {})
        queues = isRecord(result) && Array.isArray(result.queues) ? result.queues : []
      } catch (err) {
        // 瞬时失联时保留归属，前台自动重试；旧网关则沿用未确认的降级处理。
        if (owned.length && !['forbidden', 'unknown_method', 'method_not_found', '-32601'].includes(errorCode(err))) return false
      }
      if (!remainsPaired()) return false
      const known = new Set<string>()
      const stale: SendAddress[] = []
      const updates: [string, QueueUpdate][] = []
      const context = epoch === epochs.desktop ? get() : source
      // 网关收回后会删除回执。即使切换电脑，也要按来源写完这一批队列与模型记录。
      for (const entry of queues) {
        if (!isRecord(entry) || typeof entry.targetId !== 'string' || typeof entry.threadId !== 'string' || !isAgentKind(entry.agent)) continue
        const address = { desktopId: conn.id, targetId: entry.targetId, agent: entry.agent, threadId: entry.threadId }
        const key = sendKey(address)
        const sentIds = Array.isArray(entry.sentIds) ? entry.sentIds.filter((id): id is string => typeof id === 'string') : []
        known.add(key)
        if (sentIds.length) rememberRelayedPrefs(address, sentIds, context)
        const session = context.sessions[sessionKey(address.targetId, address.agent)]
        // 重连时没读到历史，哪怕电脑还没代发，也要确认当前轮次后才能由手机续发。
        if (sentIds.length || (context.queuedSends[key]?.some((item) => item.relayPending) && !session?.loadedThreads.has(address.threadId))) {
          stale.push(address)
        }
        const error = typeof entry.error === 'string' ? entry.error : undefined
        updates.push([key, (list) => releaseRelayedSends(applyRelayResult(list, sentIds, error), true)])
      }
      // 交出过但电脑已没有记录（电脑端重启）：无法确认发送情况，暂停等用户核对。
      for (const key of owned) {
        if (!known.has(key)) {
          updates.push([key, (list) => releaseRelayedSends(list, false)])
          const [desktopId, targetId, agent, threadId] = JSON.parse(key) as [string, string, AgentKind, string]
          stale.push({ desktopId, targetId, agent, threadId })
        }
        remoteQueues.delete(key)
      }
      await updateQueues(updates, true, conn.id)
      // 读完历史前收回任务不结束，手机续发时能看到电脑发起的轮次仍在运行。
      await Promise.all(stale.map((address) => syncRelayedThread(conn, address)))
      return true
    })()
    takeBackTasks.set(conn.id, task)
    const finish = () => {
      takeBackTasks.delete(conn.id)
      // 读历史期间又进了后台时交接会被跳过，这里补交。
      if (get().activeId !== conn.id) return
      if (inBackground()) handOffQueues()
      // 代发期间暂缓判断的引导。
      scheduleAllSteerChecks()
    }
    void task.then(finish, finish)
    return task
  }

  /** 电脑代发后推来的进度：手机仍在后台运行时及时去掉已发出的消息。 */
  function applyRelayUpdate(payload: unknown): void {
    const desktopId = get().activeId
    if (!desktopId || !isRecord(payload) || typeof payload.targetId !== 'string' || typeof payload.threadId !== 'string' || !isAgentKind(payload.agent)) return
    const address = { desktopId, targetId: payload.targetId, agent: payload.agent, threadId: payload.threadId }
    const key = sendKey(address)
    if (!remoteQueues.has(key)) return
    const sentIds = Array.isArray(payload.sentIds) ? payload.sentIds.filter((id): id is string => typeof id === 'string') : []
    rememberRelayedPrefs(address, sentIds, get())
    void updateQueue(key, (list) => applyRelayResult(list, sentIds, typeof payload.error === 'string' ? payload.error : undefined))
  }

  return {
    handOffQueue,
    handOffQueues,
    takeBackQueues,
    applyRelayUpdate,
    ownsOrIsTakingQueue: (desktopId: string, key: string) => takeBackTasks.has(desktopId) || remoteQueues.has(key) || handingOff.has(key),
    ownsQueue: (key: string) => remoteQueues.has(key) || handingOff.has(key),
    getTakeBackTask: (desktopId: string) => takeBackTasks.get(desktopId),
  }
}
