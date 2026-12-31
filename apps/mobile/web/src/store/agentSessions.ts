import { isMessageDeliveryUnconfirmed, isTargetDisabled, loadRecentThreadHistory, openThreadHistory, t } from '@qn/codex-client'
import type { StoreApi } from 'zustand'
import { agentLabel, DEFAULT_AGENT, mobileTerminalView, sessionKey } from '../agents'
import { getGateway, serverRpc } from '../client'
import { NativeRequestError } from '../native'
import { agentOpenErrorText, errorCode, friendlyError, isRecord } from '../state'
import type { AgentSession, AppState } from '../store'
import { attachResult, maxSeq, openSeq, reconnectDelay } from '../transport'
import type { AgentKind, Connection, Target } from '../types'
import { activeConnection, isCachedAddress, sendKey, type SendAddress } from './chatState'

const REPLAY_COMPLETION_TIMEOUT_MS = 10_000
// 按 1s→30s 退避，约一分钟后仍失败才放弃自动接回。
const MAX_VISIBLE_RECOVERY_RETRIES = 5

function supportsMobileAccess(result: unknown): boolean {
  return isRecord(result) && result.mobileAccessModes === true
}

function supportsThreadRecovery(opened: unknown): boolean {
  return isRecord(opened) && opened.mobileThreadRecovery === true
}

function backgroundTaskCapability(opened: unknown): boolean | undefined {
  const capability = isRecord(opened) && isRecord(opened.capabilities) ? opened.capabilities.backgroundTasks : undefined
  return typeof capability === 'boolean' ? capability : undefined
}

const openFailureMessage = (agent: AgentKind, err: unknown): string =>
  agentOpenErrorText(
    agentLabel(agent),
    err,
    agent === 'codex' ? t('Codex 未就绪，请确认目标已连接') : t('{agent} 打开失败，请确认目标机已安装并登录', { agent: agentLabel(agent) }),
  )

export const isTargetDisconnected = (err: unknown): boolean =>
  errorCode(err) === 'not_connected' || (isRecord(err) && errorCode(err.data) === 'not_connected')

export function isRetryableSessionRecovery(err: unknown): boolean {
  const code = errorCode(err) || (isRecord(err) ? errorCode(err.data) : '')
  return ['network', 'timeout', 'closed', 'disconnected', 'not_connected', 'port_replaced'].includes(code) || isMessageDeliveryUnconfirmed(err)
}

export function disconnectedHostMessage(state: AppState, targetId: string): string {
  const target = state.targets.find(({ id }) => id === targetId)
  if (isTargetDisabled(target)) return t('目标已禁用，请在电脑的连接设置中启用。')
  return state.targetErrors[targetId] ?? (target
    ? t('主机「{name}」未连接', { name: target.kind === 'local' ? t('本机') : target.name })
    : t('项目主机未连接'))
}

export async function connectSavedTarget(conn: Connection, targetId: string, targets: Target[]): Promise<unknown> {
  if (isTargetDisabled(targets.find(({ id }) => id === targetId))) {
    throw new NativeRequestError(t('目标已禁用，请在电脑的连接设置中启用。'), 'target_disabled')
  }
  return getGateway().rpc(conn, 'target.connect', { id: targetId }, undefined, 120_000)
}

export type AgentSessionActions = {
  ensureOpen: (targetId: string, agent?: AgentKind, options?: { waitFor?: 'agent' | 'replay'; prefetchModels?: boolean }) => Promise<boolean>
  attachOpened: (targetId?: string, targetsReady?: Promise<void>, agent?: AgentKind) => Promise<void>
}

type RecoveryOptions = { incrementalThread?: string; targetsReady?: Promise<void>; attempt?: number; reconnectTarget?: boolean }
type OpenedHistory = Awaited<ReturnType<typeof openThreadHistory>> & { resumed: boolean }

type AgentSessionsContext = Pick<StoreApi<AppState>, 'getState' | 'setState'> & {
  connection: () => {
    readonly desktopEpoch: number
    readonly eventStreamEpoch: number
    readonly reconnectTask: Promise<void> | null
    whileConnected: <T>(operation: () => Promise<T>) => Promise<T>
    markRepairError: (conn: Connection, epoch: number, err: unknown) => void
  }
  navigationEpoch: () => number
  targetLinkEpoch: (targetId: string) => number | undefined
  sessionFor: (targetId: string, agent: AgentKind) => AgentSession
  patchSession: (key: string, update: (session: AgentSession) => AgentSession, source?: AgentSession) => void
  clearPendingApprovals: (session: AgentSession) => void
  readClaudeQuota: (session: AgentSession) => Promise<boolean>
  conversationRecovered: (address: SendAddress) => void
  reconcilePlanExit: (address: SendAddress) => void
  scheduleSteerCheck: (address: SendAddress) => void
  pendingQueueAddresses: (id: string) => SendAddress[]
  pauseQueue: (key: string, message: string) => void
  resumeQueue: (address: SendAddress) => void
}

export function createAgentSessions({
  getState: get, setState: set, connection, navigationEpoch, targetLinkEpoch, sessionFor, patchSession,
  clearPendingApprovals, readClaudeQuota, conversationRecovered, reconcilePlanExit, scheduleSteerCheck, pendingQueueAddresses, pauseQueue, resumeQueue,
}: AgentSessionsContext) {
  const opening = new Map<string, Promise<boolean>>()
  const recovering = new Map<string, {
    streamEpoch: number
    linkEpoch: number | undefined
    restartEpoch: number | undefined
    replay: Promise<boolean>
    task: Promise<void>
  }>()
  const recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const currentRecovery = (key: string) => {
    const recovery = recovering.get(key)
    const session = get().sessions[key]
    return session && recovery?.streamEpoch === connection().eventStreamEpoch &&
      recovery.linkEpoch === targetLinkEpoch(session.targetId) && recovery.restartEpoch === session.restartEpoch ? recovery : undefined
  }
  const clearRecoveryTimer = (key: string) => {
    clearTimeout(recoveryTimers.get(key))
    recoveryTimers.delete(key)
  }

  /** 确认会话通道可用后执行；失败把原因写到 error。 */
  const withSession = async (targetId: string, agent: AgentKind, navigation: number, waitFor?: 'agent'): Promise<AgentSession | null> => {
    const epoch = connection().desktopEpoch
    if (!(await get().ensureOpen(targetId, agent, { waitFor }))) {
      if (epoch !== connection().desktopEpoch || navigation !== navigationEpoch()) return null
      const key = sessionKey(targetId, agent)
      set({ error: get().sessions[key]?.openError ?? t('{agent} 未就绪', { agent: agentLabel(agent) }) })
      return null
    }
    if (epoch !== connection().desktopEpoch || navigation !== navigationEpoch()) return null
    return get().sessions[sessionKey(targetId, agent)] ?? null
  }

  const readGatewayHistory = async (conn: Connection, targetId: string, agent: AgentKind, threadId: string, mode: 'resume' | 'read') => {
    const settings = get().agentSettings
    if (!(mode === 'read' ? settings?.fastHistoryRead : settings?.fastHistoryOpen)) return undefined
    try {
      const method = mode === 'read' ? 'mobile.history.read' : 'mobile.history.open'
      return await getGateway().rpc<OpenedHistory>(conn, method, { targetId, agent, threadId })
    } catch (err) {
      // 旧网关、HTTP 超时或超限时，仍可由已连接的事件流读取。
      if (err instanceof TypeError || ['forbidden', 'unknown_method', 'method_not_found', 'response_too_large',
        'network', 'timeout', 'disconnected'].includes(errorCode(err))) return undefined
      throw err
    }
  }

  const reloadConversation = async (session: AgentSession, threadId: string, isCurrent = () => true,
    { onError, preserveEarlier }: { onError?: (err: unknown) => void; preserveEarlier?: boolean } = {}): Promise<boolean> => {
    const current = () => isCurrent() && get().sessions[session.key]?.transport === session.transport &&
      get().sessions[session.key]?.restartEpoch === session.restartEpoch
    try {
      if (!current()) return false
      const before = get().sessions[session.key]?.state.threads[threadId]
      const conn = activeConnection(get())
      const direct = conn ? await connection().whileConnected(() =>
        readGatewayHistory(conn, session.targetId, session.agent, threadId, 'read')) : undefined
      if (!current()) return false
      const result = direct ?? await connection().whileConnected(() => openThreadHistory(session.rpc, threadId, 'read', current, 'short'))
      if (!current()) return false
      if (result?.thread?.id !== threadId) throw new Error(t('电脑返回的对话与所选对话不一致，请重试'))
      patchSession(session.key, (value) => ({
        ...value, state: loadRecentThreadHistory(value.state, result.thread, result.earlier, before, { preserveEarlier }),
      }), session)
      if (get().eventsConnected && get().sessions[session.key]?.opened) {
        session.loadedThreads.add(threadId)
        session.queueHistoryPending.delete(threadId)
      }
      const desktopId = get().activeId
      if (desktopId) {
        const address = { desktopId, targetId: session.targetId, agent: session.agent, threadId }
        reconcilePlanExit(address)
        scheduleSteerCheck(address)
      }
      return true
    } catch (err) {
      if (!current()) return false
      onError?.(err)
      if (!onError && showsConversation(session) && get().selectedThreadId === threadId) {
        set({ notice: friendlyError(err, t('暂时无法补齐对话历史，可再次打开对话')) })
      }
      return false
    }
  }

  const attachSession = async (conn: Connection, session: AgentSession, sinceSeq: number) => {
    const streamClosed = () => new NativeRequestError(t('事件连接已断开'), 'disconnected')
    if (!get().eventsConnected) throw streamClosed()
    const streamEpoch = connection().eventStreamEpoch
    let ready = session.transport.beginReplay()
    let timer: ReturnType<typeof setTimeout> | undefined
    const replayIdle = (waitingSince: number, error: () => unknown) => new Promise<never>((_, reject) => {
      const check = () => {
        const idle = Date.now() - Math.max(waitingSince, session.transport.replayActivity())
        if (idle >= REPLAY_COMPLETION_TIMEOUT_MS) reject(error())
        else timer = setTimeout(check, REPLAY_COMPLETION_TIMEOUT_MS - idle)
      }
      check()
    })
    const startedAt = Date.now()
    try {
      const request = serverRpc<unknown>(conn, {
        targetId: session.targetId,
        method: 'codex.attach',
        params: { agent: session.agent, sinceSeq },
      }).catch(async (err: unknown) => {
        // 慢网下回放本身可能超过单次 HTTP 时限。回放帧仍在抵达时改以事件流的结束事件为准，
        // 否则每次重试都会超时，对话一直停在「暂时无法接回」。
        if (!['network', 'timeout'].includes(errorCode(err)) || session.transport.replayActivity() < startedAt) throw err
        if (!await Promise.race([ready, replayIdle(0, () => err)])) throw streamClosed()
        return session.transport.replayResult()
      })
      // 事件流和 HTTP 回包各自抵达，任一阶段断线都要结束这次接入。
      const result = await Promise.race([request, ready.then((completed) => {
        if (!completed) throw streamClosed()
        return request
      })])
      const isolatedReplay = isRecord(result) && result.isolatedReplay === true
      if (isolatedReplay) {
        // HTTP 已返回时，仍须等同一事件流应用完回放。回放帧仍在抵达就继续等，
        // 连续 10 秒既无回放帧也无结束事件才允许重试。
        const deadline = replayIdle(Date.now(), () => new NativeRequestError(t('请求超时，请检查电脑是否在线'), 'timeout'))
        let completed = await Promise.race([ready, deadline])
        // 上一次超时接入的结束事件可能迟到，游标未覆盖本次回放时继续等本次的结束事件。
        const target = attachResult(result).lastSeq
        const stale = () => {
          const through = session.transport.replayCompletedThrough()
          return target !== null && through !== null && through < target
        }
        while (completed && stale()) {
          ready = session.transport.beginReplay()
          completed = await Promise.race([ready, deadline])
        }
        if (!completed) throw streamClosed()
      }
      if (streamEpoch !== connection().eventStreamEpoch) throw streamClosed()
      if (!isolatedReplay) session.transport.completeReplay()
      return result
    } catch (error) {
      // 下次重连仍从已应用的回放游标继续，别把暂存的实时帧推进到游标里。
      session.transport.cancelReplay(ready)
      if (streamEpoch !== connection().eventStreamEpoch) throw streamClosed()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  const attachExisting = async (conn: Connection, targetId: string, agent: AgentKind, epoch: number): Promise<AgentSession | null> => {
    const key = sessionKey(targetId, agent)
    const recovery = currentRecovery(key)
    if (recovery) await recovery.task
    if (epoch !== connection().desktopEpoch) return null
    const state = get()
    const existing = state.sessions[key]
    if (existing?.opened && !existing.linkInterrupted) return existing
    const target = state.targetStates[targetId]
    if (target && target.state !== 'ready') return null
    const status = await serverRpc<unknown>(conn, { targetId, method: 'codex.status', params: { agent } })
    if (epoch !== connection().desktopEpoch || !isRecord(status) || status.running !== true) return null
    const busy = opening.get(key)
    if (busy) await busy
    if (epoch !== connection().desktopEpoch) return null
    const session = sessionFor(targetId, agent)
    if (!session.opened) {
      const task = (async () => {
        try {
          // 发现首页会话时只订阅正在运行的 Agent；游标前的未决审批仍会由 daemon 补发。
          const result = await attachSession(conn, session, Number.MAX_SAFE_INTEGER)
          const attached = attachResult(result)
          if (epoch !== connection().desktopEpoch) return false
          session.transport.setLastSeq(attached.lastSeq)
          patchSession(key, (current) => ({
            ...current,
            opened: true,
            accessSupported: supportsMobileAccess(result) || undefined,
            threadRecovery: supportsThreadRecovery(status),
            backgroundTasksSupported: typeof status.backgroundTasks === 'boolean' ? status.backgroundTasks : undefined,
            openError: null,
            lastSeq: attached.lastSeq,
          }), session)
          if (agent === 'claude') void readClaudeQuota(session)
          return true
        } catch (err) {
          connection().markRepairError(conn, epoch, err)
          return false
        }
      })()
      opening.set(key, task)
      try {
        if (!(await task)) return null
      } finally {
        if (opening.get(key) === task) opening.delete(key)
      }
    }
    return epoch === connection().desktopEpoch ? get().sessions[key] ?? null : null
  }

  const reloadActiveConversation = async (session: AgentSession): Promise<void> => {
    const { selectedTargetId, selectedThreadId, selectedAgent } = get()
    if (selectedThreadId && selectedTargetId === session.targetId && selectedAgent === session.agent) {
      await reloadConversation(session, selectedThreadId, undefined, { preserveEarlier: true })
    }
  }

  const showsConversation = (session: AgentSession): boolean => {
    const state = get()
    return state.page === 'chat' && state.selectedThreadId !== null
      && state.selectedTargetId === session.targetId && state.selectedAgent === session.agent
  }

  const sdkSelected = (targetId: string, agent: AgentKind) =>
    mobileTerminalView(get().agentSettings, targetId, agent) === 'sdk'

  const actions: AgentSessionActions = {
    ensureOpen: async (targetId, agent = DEFAULT_AGENT, { waitFor, prefetchModels = true } = {}) => {
      const epoch = connection().desktopEpoch
      const key = sessionKey(targetId, agent)
      if (waitFor) {
        // 调用方可只等待所选通道，后续操作各自核对需要的轮次状态。
        let recovery = currentRecovery(key)
        const session = get().sessions[key]
        if (!recovery && waitFor === 'replay' && session?.opened && session.linkInterrupted) {
          const conn = activeConnection(get())
          if (conn) {
            // 新建可以主动接回选中的 Agent，不必等后台退避或其他目标的恢复。
            void recoverAttached(conn, session, { reconnectTarget: true })
            recovery = currentRecovery(key)
          }
        }
        if (recovery && waitFor === 'replay') {
          const attached = await recovery.replay
          if (recovery.streamEpoch !== connection().eventStreamEpoch || recovery.linkEpoch !== targetLinkEpoch(targetId) ||
              recovery.restartEpoch !== get().sessions[key]?.restartEpoch) return false
          if (!attached && get().sessions[key]?.opened) return false
        } else if (recovery) {
          // 打开历史只依赖该通道接回，其它对话的历史补读与队列核对在后台继续。
          if (!(await recovery.replay)) await recovery.task
        }
      } else {
        const reconnect = connection().reconnectTask
        if (reconnect) await reconnect
        const recovery = currentRecovery(key)
        if (recovery) await recovery.task
      }
      if (epoch !== connection().desktopEpoch) return false
      const existing = get().sessions[key]
      const claudeSdk = sdkSelected(targetId, agent)
      if (existing?.opened && existing.accessSupported !== undefined && !!existing.claudeSdk === claudeSdk) return true
      const busy = opening.get(key)
      if (busy) return busy
      const conn = activeConnection(get())
      if (!conn) {
        set({ error: t('尚未选择电脑') })
        return false
      }
      const session = sessionFor(targetId, agent)
      const isCurrent = () => epoch === connection().desktopEpoch && get().sessions[key]?.restartEpoch === session.restartEpoch
      patchSession(key, (value) => ({ ...value, opening: true, openError: null, openErrorCode: undefined }), session)
      const task = (async () => {
        try {
          // 可执行文件路径由网关按电脑设置补上，手机不传路径。
          const opened = await connection().whileConnected(() => serverRpc<unknown>(conn, {
            targetId,
            method: 'codex.open',
            params: { agent },
          }))
          if (!isCurrent()) return false
          if (claudeSdk && (!isRecord(opened) || !isRecord(opened.capabilities) || opened.capabilities.chat !== true)) {
            throw new Error(t('当前目标不支持 Claude SDK 对话，请升级目标服务'))
          }
          const hostSeq = openSeq(opened)
          const seen = session.transport.getLastSeq()
          const reset = seen !== null && hostSeq !== null && hostSeq < seen
          if (reset) {
            session.transport.resetSequence()
            session.resumedCodexThreads.clear()
            clearPendingApprovals(session)
          }
          let accessSupported = supportsMobileAccess(opened)
          let lastSeq = reset ? hostSeq : seen ?? hostSeq
          let truncated = reset
          try {
            // 每个 agent 有独立的回放缓冲，attach 必须带上 agent。
            const attached = await attachSession(conn, session, lastSeq ?? 0)
            accessSupported ||= supportsMobileAccess(attached)
            const info = attachResult(attached)
            lastSeq = maxSeq(lastSeq, info.lastSeq)
            truncated ||= info.truncated
          } catch (err) {
            if (!['unknown_method', 'method_not_found', '-32601'].includes(errorCode(err))) throw err
            session.transport.completeReplay()
          }
          if (!isCurrent()) return false
          session.transport.setLastSeq(lastSeq)
          patchSession(key, (value) => ({
            ...value,
            opened: true,
            claudeSdk, accessSupported,
            threadRecovery: supportsThreadRecovery(opened),
            backgroundTasksSupported: backgroundTaskCapability(opened),
            opening: false,
            openError: null,
            openErrorCode: undefined,
            lastSeq,
            linkInterrupted: false,
            recoveryError: undefined,
          }), session)
          if (truncated) {
            session.loadedThreads.clear()
            void reloadActiveConversation(session)
          }
          if (agent === 'pi') void get().refreshPiQuota(targetId)
          if (agent === 'codex') void get().refreshRateLimits(targetId)
          else if (agent === 'claude') void readClaudeQuota(session)
          // 仅为工作台列表打开的通道不预取模型。进入对话后 ModelSheet 会加载所选通道。
          if (prefetchModels) void get().loadModels(targetId, agent, true)
          return true
        } catch (err) {
          if (!isCurrent()) return false
          connection().markRepairError(conn, epoch, err)
          const disconnected = isTargetDisconnected(err)
          patchSession(key, (value) => ({
            ...value,
            opened: false,
            opening: false,
            openError: disconnected ? disconnectedHostMessage(get(), targetId) : openFailureMessage(agent, err),
            openErrorCode: disconnected ? 'not_connected' : errorCode(err),
          }), session)
          return false
        } finally {
          if (epoch === connection().desktopEpoch) {
            opening.delete(key)
            patchSession(key, (value) => ({ ...value, opening: false }), session)
          }
        }
      })()
      opening.set(key, task)
      return task
    },

    attachOpened: async (targetId, targetsReady, agent) => {
      const conn = activeConnection(get())
      if (!conn) return
      const sessions = Object.values(get().sessions).filter((session) =>
        (targetId === undefined || session.targetId === targetId) &&
        (agent === undefined || session.agent === agent) &&
        (session.opened || (!session.opening && showsConversation(session))),
      )
      const selected = sessions.find(showsConversation)
      const id = get().selectedThreadId
      const incrementalThread = targetsReady && id && selected?.loadedThreads.has(id) ? id : undefined
      // 先记下断线前确实加载过的当前对话，其它对话仍在打开时重新核对。
      if (targetsReady) for (const session of Object.values(get().sessions)) session.loadedThreads.clear()
      const restoreSelected = selected && recoverAttached(conn, selected, { targetsReady, incrementalThread })
      const background = sessions.filter((session) => session !== selected)
      // 当前对话先登记，其他通道分批回放，避免把页面的共享事件流占满。
      const restoreBackground = async () => {
        for (let start = 0; start < background.length; start += 2) {
          if (activeConnection(get()) !== conn || !get().eventsConnected) return
          await Promise.all(background.slice(start, start + 2).map((session) => recoverAttached(conn, session, { targetsReady })))
        }
      }
      await Promise.all([restoreSelected, Promise.resolve().then(restoreBackground)])
    },
  }

  function scheduleRecovery(conn: Connection, session: AgentSession, attempt: number): void {
    if (recoveryTimers.has(session.key)) return
    const epoch = connection().desktopEpoch
    const streamEpoch = connection().eventStreamEpoch
    const linkEpoch = targetLinkEpoch(session.targetId)
    const { restartEpoch } = session
    const isCurrent = () => epoch === connection().desktopEpoch && streamEpoch === connection().eventStreamEpoch &&
      linkEpoch === targetLinkEpoch(session.targetId) && get().eventsConnected
    recoveryTimers.set(session.key, setTimeout(() => {
      recoveryTimers.delete(session.key)
      const current = get().sessions[session.key]
      if (!isCurrent() || !current || current.transport !== session.transport || current.restartEpoch !== restartEpoch ||
          (!current.opened && (!showsConversation(current) || current.opening))) return
      void recoverAttached(conn, current, { attempt: attempt + 1 })
    }, reconnectDelay(attempt)))
  }

  function recoverAttached(conn: Connection, session: AgentSession, options: RecoveryOptions = {}): Promise<void> {
    const pending = currentRecovery(session.key)
    if (pending) return pending.task
    clearRecoveryTimer(session.key)
    const epoch = connection().desktopEpoch
    const streamEpoch = connection().eventStreamEpoch
    const linkEpoch = targetLinkEpoch(session.targetId)
    const { restartEpoch } = session
    const isCurrent = () => {
      const current = get().sessions[session.key]
      return epoch === connection().desktopEpoch && streamEpoch === connection().eventStreamEpoch &&
        linkEpoch === targetLinkEpoch(session.targetId) && get().eventsConnected &&
        current?.transport === session.transport && current.restartEpoch === restartEpoch
    }
    // 先登记各通道的任务，等事件流状态更新后再发接入请求。
    let finishReplay!: (attached: boolean) => void
    const replay = new Promise<boolean>((resolve) => { finishReplay = resolve })
    const task = Promise.resolve().then(async () => {
      if (await recoverSession(conn, session, isCurrent, finishReplay, options) && isCurrent()) {
        scheduleRecovery(conn, session, options.attempt ?? 0)
      }
    }).finally(() => {
      finishReplay(false)
      if (recovering.get(session.key)?.task !== task) return
      recovering.delete(session.key)
      if (!isCurrent()) return
      // 当前 Agent 处理完自己的恢复后即可推进队列。
      for (const address of pendingQueueAddresses(conn.id)) {
        if (address.targetId === session.targetId && address.agent === session.agent) resumeQueue(address)
      }
    })
    recovering.set(session.key, { streamEpoch, linkEpoch, restartEpoch, replay, task })
    return task
  }

  async function recoverSession(conn: Connection, session: AgentSession, isCurrent: () => boolean, finishReplay: (attached: boolean) => void,
    { targetsReady, incrementalThread, attempt = 0, reconnectTarget = false }: RecoveryOptions) {
    if (!isCurrent() || (!session.opened && !showsConversation(session))) return
    const canReconnectTarget = () => reconnectTarget || showsConversation(session)
    const targetState = () => get().targetStates[session.targetId]?.state
    if (session.linkInterrupted && targetState() && targetState() !== 'ready') {
      await targetsReady
      if (!isCurrent() || (!session.opened && !showsConversation(session))) return
      // 正在拨号的目标由就绪事件接回。用户操作的目标可以主动重连。
      const state = targetState()
      if (state === 'connecting' || state === 'deploying' || (state !== 'ready' && !canReconnectTarget())) return
    }
    const epoch = connection().desktopEpoch
    const queued = () => pendingQueueAddresses(conn.id)
      .filter((address) => address.targetId === session.targetId && address.agent === session.agent)
    for (const { threadId } of queued()) session.queueHistoryPending.add(threadId)
    try {
      const previousInstance = session.transport.replayResult().instance
      const previousCursor = session.transport.getLastSeq()
      let cursor = previousCursor
      let accessSupported = session.accessSupported
      let threadRecovery = session.threadRecovery
      let backgroundTasksSupported = session.backgroundTasksSupported
      const claudeSdk = sdkSelected(session.targetId, session.agent)
      const openAgent = () => serverRpc(conn, { targetId: session.targetId, method: 'codex.open', params: { agent: session.agent } })
      const attach = async () => {
        if (!session.opened || claudeSdk || session.claudeSdk) {
          const opened = await openAgent()
          if (!isCurrent()) return undefined
          // 从缓存恢复且没有事件游标时，会读取所选对话的历史。按 Agent 当前游标接入，
          // 避免把同一目标的全部旧事件重放一次，拖慢弱网下的重连。
          cursor ??= openSeq(opened)
          accessSupported = supportsMobileAccess(opened)
          threadRecovery = supportsThreadRecovery(opened)
          backgroundTasksSupported = backgroundTaskCapability(opened)
          session.resumedCodexThreads.clear()
        }
        return attachSession(conn, session, cursor ?? 0)
      }
      let attached
      try {
        attached = await attach()
      } catch (err) {
        if (!isCurrent() || !canReconnectTarget() || !isTargetDisconnected(err)) throw err
        await connectSavedTarget(conn, session.targetId, get().targets)
        if (!isCurrent()) return
        attached = await attach()
      }
      if (!isCurrent()) return
      let info = attachResult(attached)
      const replay = session.transport.replayResult()
      const changedInstance = previousInstance && replay.instance && previousInstance !== replay.instance
      const restarted = !!changedInstance || (cursor !== null && info.lastSeq !== null && info.lastSeq < cursor)
      if (restarted) {
        session.transport.resetSequence()
        session.resumedCodexThreads.clear()
        clearPendingApprovals(session)
        if (session.opened) {
          accessSupported = undefined
          threadRecovery = undefined
          backgroundTasksSupported = undefined
        }
        // 接回用户操作的 Agent 时才主动启动重启后尚未恢复的进程。
        if (session.opened && canReconnectTarget()) {
          const opened = await openAgent()
          accessSupported = supportsMobileAccess(opened)
          threadRecovery = supportsThreadRecovery(opened)
          backgroundTasksSupported = backgroundTaskCapability(opened)
          if (!isCurrent()) return
        }
        attached = await attachSession(conn, session, 0)
        info = attachResult(attached)
        if (!isCurrent()) return
      }
      if (!restarted) session.transport.setLastSeq(cursor)
      // 回放有缺口或已精简，其他对话再次打开时要重读历史。
      if (info.truncated) session.loadedThreads.clear()
      patchSession(session.key, (value) => ({
        ...value,
        opened: true,
        claudeSdk, accessSupported: supportsMobileAccess(attached) || accessSupported,
        threadRecovery, backgroundTasksSupported,
        openError: null,
        openErrorCode: undefined,
        lastSeq: restarted ? info.lastSeq : maxSeq(value.lastSeq, info.lastSeq),
      }), session)
      // 新建只依赖通道回放，旧会话的历史和队列仍在下方恢复。
      finishReplay(true)
      // 断线期间可能错过模型更新通知；重新接到已打开的 Agent 后立即补读。
      if (!restarted || showsConversation(session)) void get().loadModels(session.targetId, session.agent, true)
      const quotaRead = session.agent === 'claude' ? readClaudeQuota(session) : undefined
      const queueAddresses = new Map(queued().map((address) => [address.threadId, address]))
      const threadIds = new Set([...session.queueHistoryPending, ...queueAddresses.keys()])
      const selected = showsConversation(session) ? get().selectedThreadId : null
      const selectedAddress = selected ? { desktopId: conn.id, targetId: session.targetId, agent: session.agent, threadId: selected } : null
      // 旧网关可能只返回目标游标。手机尚未应用到该游标时，空闲对话也可能漏掉整轮消息。
      const replayBehind = info.lastSeq !== null && info.lastSeq > (session.transport.getLastSeq() ?? 0)
      const selectedView = selected ? get().sessions[session.key]?.state.threads[selected] : undefined
      const overflow = session.transport.consumeReplayOverflow()
      if (selectedAddress) {
        // HTTP 接入和同一事件流的结束标记必须都覆盖这次游标。旧网关、离线缓存及排队消息仍走补读。
        const continuous = previousInstance && previousInstance === replay.instance && previousCursor !== null &&
          replay.sinceSeq === previousCursor && replay.truncated === false && info.lastSeq !== null &&
          isRecord(attached) && attached.isolatedReplay === true && attached.instance === previousInstance &&
          attached.sinceSeq === previousCursor && replay.lastSeq === info.lastSeq && incrementalThread === selected
        const needsHistory = !session.opened || session.linkInterrupted || restarted || info.truncated || overflow || replayBehind ||
          isCachedAddress(get(), selectedAddress) || !selectedView || (!selectedView.items.length && !selectedView.historyCursor)
        if (needsHistory || (!continuous && selectedView?.status === 'running')) threadIds.add(selectedAddress.threadId)
        else if (continuous && !threadIds.has(selectedAddress.threadId)) session.loadedThreads.add(selectedAddress.threadId)
      }
      if (!selected || !threadIds.has(selected)) {
        patchSession(session.key, (value) => ({ ...value, linkInterrupted: false, recoveryError: undefined }), session)
      }
      const needsRetry = await Promise.all([...threadIds].map(async (threadId) => {
        const address = queueAddresses.get(threadId)
        const key = address && sendKey(address)
        if (key) session.queueHistoryPending.add(threadId)
        let retryable = false
        let historyError: string | undefined
        const loaded = await reloadConversation(session, threadId, isCurrent, {
          preserveEarlier: threadId === selected && !restarted,
          onError(err) {
            retryable = isRetryableSessionRecovery(err)
            historyError = retryable ? t('暂时无法补齐对话历史，请重试') :
              friendlyError(err, t('暂时无法补齐对话历史，可再次打开对话'))
          },
        })
        if (!isCurrent()) return
        const stillSelected = threadId === selected && showsConversation(session) && get().selectedThreadId === threadId
        const retryActive = !loaded && retryable && stillSelected
        if (threadId === selected) {
          // 当前对话读完即可结束同步，其他排队对话的补读可以继续。
          // 队列有自己的历史校验，需保留电脑代发收回后立即再次补读的入口。
          patchSession(session.key, (value) => ({
            ...value, linkInterrupted: retryActive && !key,
            recoveryError: stillSelected && !loaded ? historyError : undefined,
          }), session)
          if (loaded && selectedAddress) conversationRecovered(selectedAddress)
          else if (historyError && stillSelected && !retryable && !key && selectedAddress && !isCachedAddress(get(), selectedAddress)) {
            set({ notice: historyError })
          }
        }
        if (!key) {
          session.queueHistoryPending.delete(threadId)
          return retryActive
        }
        const view = get().sessions[session.key]?.state.threads[threadId]
        if (!loaded) {
          // 已交接的队列先由电脑继续管理，收回时会再核对当前轮次。
          if (get().queuedSends[key]?.some((item) => item.relayPending)) return retryActive
          if (retryable) return true
          session.queueHistoryPending.delete(threadId)
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          pauseQueue(key, '未能确认对话状态，队列已暂停')
        } else if (view?.status === 'error' || view?.activity === 'interrupted') {
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          pauseQueue(key, '上一轮未完成，队列已暂停')
        }
      }))
      if (queueAddresses.size) await quotaRead
      if (isCurrent() && session.agent === 'pi') void get().refreshPiQuota(session.targetId)
      if (isCurrent() && session.agent === 'codex') {
        void get().refreshRateLimits(session.targetId)
      }
      return needsRetry.some(Boolean)
    } catch (err) {
      if (!isCurrent()) return
      connection().markRepairError(conn, epoch, err)
      if (!isCurrent() || errorCode(err) === 'incompatible_protocol' || get().needsRepair[conn.id]) return
      const retryable = isRetryableSessionRecovery(err)
      // 正在查看的对话遇到非网络错误也按退避再试几次，避免停在旧内容上不再更新。
      if (retryable || (showsConversation(session) && attempt < MAX_VISIBLE_RECOVERY_RETRIES)) {
        // 事件流还在线时先自动重试一次。持续失败后再提示当前对话的接入问题。
        const recoveryError = retryable ? (attempt > 0 ? t('暂时无法接回对话') : undefined)
          : friendlyError(err, t('暂时无法接回对话'))
        patchSession(session.key, (value) => ({
          ...value, linkInterrupted: true, recoveryError,
        }), session)
        return true
      }
      patchSession(session.key, (value) => ({
        ...value, opened: false, recoveryError: undefined, openError: t('对话连接已断开，操作时会尝试重新连接'),
      }), session)
      session.queueHistoryPending.clear()
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      for (const address of queued()) pauseQueue(sendKey(address), '未能确认对话状态，队列已暂停')
    }
  }

  return {
    actions,
    attachExisting,
    withSession,
    readGatewayHistory,
    reloadConversation,
    retryQueueHistory: (conn: Connection, session: AgentSession, threadId: string) => {
      session.queueHistoryPending.add(threadId)
      scheduleRecovery(conn, session, 0)
    },
    isRecovering: (key: string) => currentRecovery(key) !== undefined,
    waitForRecovery: (key: string) => currentRecovery(key)?.task,
    clearOpening: () => {
      opening.clear()
      recovering.clear()
      for (const key of recoveryTimers.keys()) clearRecoveryTimer(key)
    },
  }
}
