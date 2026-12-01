import { loadRecentThreadHistory, openThreadHistory, t } from '@qn/codex-client'
import type { StoreApi } from 'zustand'
import { agentLabel, DEFAULT_AGENT, sessionKey } from '../agents'
import { getGateway, serverRpc } from '../client'
import { NativeRequestError } from '../native'
import { agentOpenErrorText, errorCode, friendlyError, isRecord } from '../state'
import type { AgentSession, AppState } from '../store'
import { attachResult, maxSeq, openSeq } from '../transport'
import type { AgentKind, Connection } from '../types'
import { activeConnection, sendKey, type SendAddress } from './chatState'

const REPLAY_COMPLETION_TIMEOUT_MS = 10_000

function supportsMobileAccess(result: unknown): boolean {
  return isRecord(result) && result.mobileAccessModes === true
}

const openFailureMessage = (agent: AgentKind, err: unknown): string =>
  agentOpenErrorText(
    agentLabel(agent),
    err,
    agent === 'codex' ? t('Codex 未就绪，请确认目标已连接') : t('{agent} 打开失败，请确认目标机已安装并登录', { agent: agentLabel(agent) }),
  )

export const isTargetDisconnected = (err: unknown): boolean =>
  errorCode(err) === 'not_connected' || (isRecord(err) && errorCode(err.data) === 'not_connected')

export function disconnectedHostMessage(state: AppState, targetId: string): string {
  const target = state.targets.find(({ id }) => id === targetId)
  return state.targetErrors[targetId] ?? (target
    ? t('主机「{name}」未连接', { name: target.kind === 'local' ? t('本机') : target.name })
    : t('项目主机未连接'))
}

export const connectSavedTarget = (conn: Connection, targetId: string): Promise<unknown> =>
  getGateway().rpc(conn, 'target.connect', { id: targetId }, undefined, 120_000)

export type AgentSessionActions = {
  ensureOpen: (targetId: string, agent?: AgentKind, options?: { waitFor?: 'agent' | 'replay' }) => Promise<boolean>
  attachOpened: (targetId?: string, targetsReady?: Promise<void>) => Promise<void>
}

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
  reconcilePlanExit: (address: SendAddress) => void
  scheduleSteerCheck: (address: SendAddress) => void
  pendingQueueAddresses: (id: string) => SendAddress[]
  pauseQueue: (key: string, message: string) => void
}

export function createAgentSessions({
  getState: get, setState: set, connection, navigationEpoch, targetLinkEpoch, sessionFor, patchSession,
  clearPendingApprovals, readClaudeQuota, reconcilePlanExit, scheduleSteerCheck, pendingQueueAddresses, pauseQueue,
}: AgentSessionsContext) {
  const opening = new Map<string, Promise<boolean>>()
  const recovering = new Map<string, { streamEpoch: number; linkEpoch: number | undefined; replay: Promise<boolean>; task: Promise<void> }>()
  const currentRecovery = (key: string) => {
    const recovery = recovering.get(key)
    const session = get().sessions[key]
    return session && recovery?.streamEpoch === connection().eventStreamEpoch &&
      recovery.linkEpoch === targetLinkEpoch(session.targetId) ? recovery : undefined
  }

  /** 确认会话通道可用后执行；失败把原因写到 error。 */
  const withSession = async (targetId: string, agent: AgentKind, navigation: number): Promise<AgentSession | null> => {
    const epoch = connection().desktopEpoch
    if (!(await get().ensureOpen(targetId, agent))) {
      if (epoch !== connection().desktopEpoch || navigation !== navigationEpoch()) return null
      const key = sessionKey(targetId, agent)
      set({ error: get().sessions[key]?.openError ?? t('{agent} 未就绪', { agent: agentLabel(agent) }) })
      return null
    }
    if (epoch !== connection().desktopEpoch || navigation !== navigationEpoch()) return null
    return get().sessions[sessionKey(targetId, agent)] ?? null
  }

  const reloadConversation = async (session: AgentSession, threadId: string, isCurrent = () => true): Promise<boolean> => {
    try {
      const before = get().sessions[session.key]?.state.threads[threadId]
      const result = await openThreadHistory(session.rpc, threadId, 'read', isCurrent)
      if (!isCurrent() || result?.thread?.id !== threadId || get().sessions[session.key]?.transport !== session.transport) return false
      if (get().eventsConnected && get().sessions[session.key]?.opened) session.loadedThreads.add(threadId)
      patchSession(session.key, (value) => ({
        ...value, state: loadRecentThreadHistory(value.state, result.thread, result.earlier, before),
      }), session)
      const desktopId = get().activeId
      if (desktopId) {
        const address = { desktopId, targetId: session.targetId, agent: session.agent, threadId }
        reconcilePlanExit(address)
        scheduleSteerCheck(address)
      }
      return true
    } catch (err) {
      if (isCurrent() && showsConversation(session) && get().selectedThreadId === threadId
        && get().sessions[session.key]?.transport === session.transport) {
        set({ notice: friendlyError(err, t('暂时无法补齐对话历史，可再次打开对话')) })
      }
      return false
    }
  }

  const attachSession = async (conn: Connection, session: AgentSession, sinceSeq: number) => {
    const streamClosed = () => new Error(t('事件连接已断开'))
    if (!get().eventsConnected) throw streamClosed()
    const streamEpoch = connection().eventStreamEpoch
    const ready = session.transport.beginReplay()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const request = serverRpc<unknown>(conn, {
        targetId: session.targetId,
        method: 'codex.attach',
        params: { agent: session.agent, sinceSeq },
      })
      // 事件流和 HTTP 回包各自抵达，任一阶段断线都要结束这次接入。
      const result = await Promise.race([request, ready.then((completed) => {
        if (!completed) throw streamClosed()
        return request
      })])
      const isolatedReplay = isRecord(result) && result.isolatedReplay === true
      if (isolatedReplay) {
        // HTTP 已返回时，仍须等同一事件流应用完回放。未收到结束事件时允许重试。
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new NativeRequestError(t('请求超时，请检查电脑是否在线'), 'timeout')), REPLAY_COMPLETION_TIMEOUT_MS)
        })
        if (!(await Promise.race([ready, deadline]))) throw streamClosed()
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
      await reloadConversation(session, selectedThreadId)
    }
  }

  const showsConversation = (session: AgentSession): boolean => {
    const state = get()
    return state.page === 'chat' && state.selectedThreadId !== null
      && state.selectedTargetId === session.targetId && state.selectedAgent === session.agent
  }

  const actions: AgentSessionActions = {
    ensureOpen: async (targetId, agent = DEFAULT_AGENT, { waitFor } = {}) => {
      const epoch = connection().desktopEpoch
      const key = sessionKey(targetId, agent)
      if (waitFor) {
        // 打开历史和新建对话只依赖所选通道，发送和审批仍按原流程等待重连。
        const recovery = currentRecovery(key)
        if (recovery && waitFor === 'replay') {
          const attached = await recovery.replay
          if (recovery.streamEpoch !== connection().eventStreamEpoch || recovery.linkEpoch !== targetLinkEpoch(targetId)) return false
          if (!attached && get().sessions[key]?.opened) return false
        } else if (recovery) await recovery.task
      } else if (connection().reconnectTask) await connection().reconnectTask
      if (epoch !== connection().desktopEpoch) return false
      const existing = get().sessions[key]
      if (existing?.opened && existing.accessSupported !== undefined) return true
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
            accessSupported,
            opening: false,
            openError: null,
            lastSeq,
          }), session)
          if (truncated) void reloadActiveConversation(session)
          if (agent === 'codex') void get().refreshRateLimits(targetId)
          else if (agent === 'claude') void readClaudeQuota(session)
          // 打开即预取模型表，弹层打开时不必再等。
          void get().loadModels(targetId, agent, true)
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

    attachOpened: async (targetId, targetsReady) => {
      const conn = activeConnection(get())
      if (!conn) return
      const epoch = connection().desktopEpoch
      const streamEpoch = connection().eventStreamEpoch
      await Promise.all(Object.values(get().sessions).filter((session) => session.opened &&
        (targetId === undefined || session.targetId === targetId)).map((session) => {
        const pending = currentRecovery(session.key)
        if (pending) return pending.task
        const linkEpoch = targetLinkEpoch(session.targetId)
        const isCurrent = () => epoch === connection().desktopEpoch && streamEpoch === connection().eventStreamEpoch &&
          linkEpoch === targetLinkEpoch(session.targetId)
        // 先登记各通道的任务，等事件流状态更新后再发接入请求。
        let finishReplay!: (attached: boolean) => void
        const replay = new Promise<boolean>((resolve) => { finishReplay = resolve })
        const task = Promise.resolve().then(() => recoverSession(conn, session, isCurrent, finishReplay, targetsReady)).finally(() => {
          finishReplay(false)
          if (recovering.get(session.key)?.task === task) recovering.delete(session.key)
        })
        recovering.set(session.key, { streamEpoch, linkEpoch, replay, task })
        return task
      }))
    },
  }

  async function recoverSession(conn: Connection, session: AgentSession, isCurrent: () => boolean, finishReplay: (attached: boolean) => void, targetsReady?: Promise<void>) {
    if (!isCurrent()) return
    // 仅断开的目标需要先读取最新连接状态，其他目标可立即回放。
    if (session.linkInterrupted && get().targetStates[session.targetId]?.state !== 'ready') {
      await targetsReady
      if (!isCurrent() || get().targetStates[session.targetId]?.state !== 'ready') return
    }
    const epoch = connection().desktopEpoch
    const queued = () => pendingQueueAddresses(conn.id)
      .filter((address) => address.targetId === session.targetId && address.agent === session.agent)
    try {
      const cursor = session.transport.getLastSeq() ?? 0
      let attached
      try {
        attached = await attachSession(conn, session, cursor)
      } catch (err) {
        if (!isCurrent() || !showsConversation(session) || errorCode(err) !== 'not_connected') throw err
        await connectSavedTarget(conn, session.targetId)
        if (!isCurrent()) return
        attached = await attachSession(conn, session, cursor)
      }
      if (!isCurrent()) return
      let info = attachResult(attached)
      const restarted = info.lastSeq !== null && info.lastSeq < cursor
      let accessSupported = (!restarted && session.accessSupported) || supportsMobileAccess(attached)
      if (restarted) {
        session.transport.resetSequence()
        session.resumedCodexThreads.clear()
        clearPendingApprovals(session)
        // 接回用户正在看的一条对话时才允许启动重启后还没恢复的 Agent。
        if (showsConversation(session)) {
          const opened = await serverRpc(conn, {
            targetId: session.targetId,
            method: 'codex.open',
            params: { agent: session.agent },
          })
          accessSupported ||= supportsMobileAccess(opened)
          if (!isCurrent()) return
        }
        attached = await attachSession(conn, session, 0)
        info = attachResult(attached)
        if (!isCurrent()) return
      }
      patchSession(session.key, (value) => ({
        ...value,
        opened: true,
        accessSupported: accessSupported || supportsMobileAccess(attached) || (restarted ? undefined : session.accessSupported),
        openError: null,
        lastSeq: restarted ? info.lastSeq : maxSeq(value.lastSeq, info.lastSeq),
      }), session)
      // 新建只依赖通道回放，旧会话的历史和队列仍在下方恢复。
      finishReplay(true)
      // 断线期间可能错过模型更新通知；重新接到已打开的 Agent 后立即补读。
      if (!restarted || showsConversation(session)) void get().loadModels(session.targetId, session.agent, true)
      const quotaRead = session.agent === 'claude' ? readClaudeQuota(session) : undefined
      const queueAddresses = queued()
      const threadIds = new Set(queueAddresses.map((address) => address.threadId))
      const selected = get().selectedThreadId
      // 断线期间可能错过 turn/completed：正在看的会话仍显示运行中时也重新读取，避免卡在运行中。
      const selectedView = selected ? get().sessions[session.key]?.state.threads[selected] : undefined
      if ((session.linkInterrupted || restarted || info.truncated || session.transport.consumeReplayOverflow() || selectedView?.status === 'running')
        && selected && showsConversation(session)) threadIds.add(selected)
      // attach 的 HTTP 回包可能早于事件流；用当前会话状态判断队列能否继续。
      await Promise.all([...threadIds].map(async (threadId) => {
        const loaded = await reloadConversation(session, threadId, isCurrent)
        if (!isCurrent()) return
        const address = queueAddresses.find((item) => item.threadId === threadId)
        if (!address) return
        const key = sendKey(address)
        const view = get().sessions[session.key]?.state.threads[threadId]
        if (!loaded) {
          // 已交接的队列先由电脑继续管理，收回时会再核对当前轮次。
          if (!get().queuedSends[key]?.some((item) => item.relayPending)) {
            // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
            pauseQueue(key, '未能确认对话状态，队列已暂停')
          }
        } else if (view?.status === 'error' || view?.activity === 'interrupted') {
          // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
          pauseQueue(key, '上一轮未完成，队列已暂停')
        }
      }))
      if (queueAddresses.length) await quotaRead
      if (isCurrent()) {
        patchSession(session.key, (value) => ({ ...value, linkInterrupted: false }), session)
        if (session.agent === 'codex') void get().refreshRateLimits(session.targetId)
      }
    } catch (err) {
      if (!isCurrent()) return
      connection().markRepairError(conn, epoch, err)
      if (isTargetDisconnected(err)) {
        patchSession(session.key, (value) => ({ ...value, linkInterrupted: true }), session)
        return
      }
      patchSession(session.key, (value) => ({ ...value, opened: false, openError: t('对话连接已断开，操作时会尝试重新连接') }), session)
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      for (const address of queued()) pauseQueue(sendKey(address), '对话连接未能恢复，队列已暂停')
    }
  }

  return {
    actions,
    attachExisting,
    withSession,
    reloadConversation,
    isRecovering: (key: string) => currentRecovery(key) !== undefined,
    waitForRecovery: (key: string) => currentRecovery(key)?.task,
    clearOpening: () => {
      opening.clear()
      recovering.clear()
    },
  }
}
