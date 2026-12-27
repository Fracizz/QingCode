import { checkedAlertResponse, mobileNotificationType, t, type AlertTap, type ChatAddress } from '@qn/codex-client'
import type { NotificationSnapshot, TermInfo, ThreadAttentionEntry } from '@qn/protocol'
import { AGENTS, archivedThreadKey, enabledAgents, isAgentKind, mobileChatEnabled, sessionKey } from './agents'
import { callDevice, getGateway, serverRpc } from './client'
import { useMobilePreferences } from './mobilePreferences'
import { getWindowNativePort } from './native'
import { projectRpc } from './projectApi'
import { isRecord, parseProjects } from './state'
import { mobileAlerts, notificationsEnabled, onServerEvt, useApp, type AppState } from './store'
import { isRetryableSessionRecovery } from './store/agentSessions'
import { activeConnection, displayedAccessMode, isCachedAddress, selectedAccessMode, selectedQueuedSends, selectedSendAddress, sendKey } from './store/chatState'
import { closeTerminalLaunch, focusTerminal } from './terminalLaunch'
import { toast } from './toast'
import type { AgentKind, Connection } from './types'
import { parseUnreadChange } from './unread'
import { closeTopSheet, useWorkspace, workspaceProject } from './workspace'

function validTap(tap: unknown): tap is AlertTap {
  if (!isRecord(tap) || !isRecord(tap.address)) return false
  const { desktopId, targetId, agent, threadId, termId, projectId } = tap.address
  return typeof desktopId === 'string' && !!desktopId && typeof targetId === 'string' && !!targetId &&
    ('termId' in tap.address ? typeof termId === 'string' && !!termId && typeof projectId === 'string'
      : isAgentKind(agent) && typeof threadId === 'string' && !!threadId) &&
    typeof tap.revision === 'string' && (tap.text === undefined || typeof tap.text === 'string') &&
    ['open', 'reply', 'accept', 'decline'].includes(String(tap.operation))
}

async function readStatus(conn: Connection, targetId: string, agent: AgentKind, notificationQuestion?: { threadId: string; id: string }) {
  const result = await serverRpc<{ notifications?: NotificationSnapshot; guardedNotifications?: boolean }>(
    conn, { targetId, method: 'codex.status', params: { agent, notifications: true, notificationQuestion } })
  const snapshot = result?.notifications
  if (result?.guardedNotifications && snapshot && Array.isArray(snapshot.running) &&
    Array.isArray(snapshot.completed) && Array.isArray(snapshot.requests) && Number.isSafeInteger(snapshot.through)) return snapshot
}

function visibleChat(state: AppState) {
  return state.page === 'chat' && !state.viewer && state.foregroundSince !== null ? selectedSendAddress(state) : null
}

function ready(state: AppState, address: ChatAddress) {
  const selected = visibleChat(state)
  const session = state.sessions[sessionKey(address.targetId, address.agent)]
  return selected && sendKey(address) === sendKey(selected) && session?.opened && !session.linkInterrupted &&
    !state.openingThread && !isCachedAddress(state, address) && state.eventsConnected && !state.sending &&
    state.targetStates[address.targetId]?.state === 'ready' && !state.needsRepair[address.desktopId] &&
    displayedAccessMode(state) !== 'fullAccess' && selectedAccessMode(state) !== 'fullAccess' && session.loadedThreads.has(address.threadId) &&
    !session.queueHistoryPending.has(address.threadId) ? session.state.threads[address.threadId] : undefined
}

type Action = ReturnType<typeof mobileAlerts.take>
async function respond(tap: AlertTap, action: Action, valid: () => boolean) {
  const { address } = tap
  if (!valid() || !action || 'termId' in address) return
  const before = useApp.getState()
  const connection = activeConnection(before)
  if (!connection || !ready(before, address)) return
  const { agent, targetId, threadId } = address
  const [snapshot, attention] = await Promise.all([
    readStatus(connection, targetId, agent, action.question && action.requestId === undefined
      ? { threadId, id: action.question.id } : undefined),
    serverRpc<{ threads: ThreadAttentionEntry[]; dismissed?: Array<{ agent: AgentKind; threadId: string; dismissed: string[] }> }>(
      connection, { targetId, method: 'thread.attention.list' }),
  ])
  const state = useApp.getState()
  const view = ready(state, address)
  if (!valid() || !view || !snapshot || !notificationsEnabled(mobileNotificationType(action.outcome)) || activeConnection(state) !== connection ||
    before.sessions[sessionKey(targetId, agent)]?.transport !== state.sessions[sessionKey(targetId, agent)]?.transport) return
  const waiting = attention.threads.find((item) => item.agent === agent && item.threadId === threadId)
  if (action.outcome === 'permission' && !waiting?.approvals || action.outcome === 'question' && !waiting?.questions ||
    action.outcome === 'done' && (waiting?.questions || waiting?.approvals || snapshot.running.includes(threadId))) return
  const dismissed = attention.dismissed?.find((item) => item.agent === agent && item.threadId === threadId)?.dismissed
  const result = checkedAlertResponse(action, tap, view, snapshot, selectedQueuedSends(state), dismissed)
  if (result?.kind === 'approval') return state.respondApproval(result.id, result.decision, result.guard)
  if (result?.kind === 'input') return state.respondUserInput(result.id, result.answers, result.guard)
  if (result?.kind === 'message') return state.send(result.text, [], false, result.steer ? 'steer' : 'queue', { keepDraft: true })
}

function unavailable() {
  const state = useApp.getState()
  state.cancelPendingNavigation()
  useApp.setState({ page: state.activeId ? 'workspace' : 'connections', selectedThreadId: null,
    selectedLocalDraftId: null, cachedConversation: null, missingThread: null, viewer: null })
  toast(t('暂时打不开这条对话'), { tone: 'warn' })
}

/** 收到通知时先核对当前配对。重连或切换电脑可以恢复去向，但不在恢复后代交旧操作。 */
async function openNotification(tap: AlertTap, action: Action, current: () => boolean, valid: () => boolean): Promise<void> {
  const { address } = tap
  const { desktopId, targetId } = address
  const first = useApp.getState()
  const conn = activeConnection(first)
  if (!current() || conn?.id !== desktopId || !first.eventsConnected) return
  closeTopSheet()
  closeTerminalLaunch()
  first.cancelPendingNavigation()
  useWorkspace.setState({ tab: 'sessions' })
  useApp.setState({ viewer: null })
  await first.loadAgentSettings('known')
  const state = useApp.getState()
  if (!current() || state.activeId !== desktopId || !state.eventsConnected) return
  if ('termId' in address) {
    const projects = parseProjects(await getGateway().rpc(conn, 'projects.list', { targetId }))
    const project = projects.find((p) => p.id === address.projectId && p.targetId === targetId)
    if (!current()) return
    if (!project || !state.agentSettings?.agentTerminals || state.agentSettings.terminalEnabled === false) return unavailable()
    const result = await projectRpc<{ terminals: TermInfo[] }>(project, 'mobile.term.list', {}, desktopId)
    if (!current()) return
    const term = result.terminals.find((item) => item.termId === address.termId)
    if (!term?.alive || (address.threadId && term.agent?.sessionId !== address.threadId) ||
      (address.agent && term.agent?.kind !== address.agent)) return unavailable()
    focusTerminal(desktopId, project, term.termId)
    mobileAlerts.opened(address)
    return
  }
  const { threadId, agent } = address
  if (!enabledAgents(state.agentSettings, targetId).includes(agent) || !mobileChatEnabled(state.agentSettings, targetId, agent) ||
    state.archivedThreads[archivedThreadKey(desktopId, targetId, { agent, id: threadId })]) return unavailable()
  const workspace = useWorkspace.getState()
  const row = workspace.threads[desktopId]?.find((item) => item.targetId === targetId && item.agent === agent && item.id === threadId)
  const project = workspace.projects[desktopId]?.items.find((item) => item.targetId === targetId && item.id === row?.projectId)
  const opened = await state.openThread(threadId, agent, project ? workspaceProject(project, desktopId) : undefined, { targetId })
  if (!current()) return
  if (!opened) {
    const missing = useApp.getState().missingThread
    if (missing && sendKey(missing) === sendKey(address)) unavailable()
    return
  }
  mobileAlerts.opened(address)
  if (tap.operation !== 'open' && !await respond(tap, action, valid).catch(() => false)) {
    toast(t('还不确定操作是否成功，请在对话里看一下'), { tone: 'warn' })
  }
}

export function startNotificationNavigation() {
  if (!getWindowNativePort()?.notificationVersion) return
  let disposed = false
  let reading = false
  let waiting: AlertTap | undefined
  let generation = 0
  const scopes = new Map<string, object>()
  const syncTargets = (state: AppState) => {
    const conn = activeConnection(state)
    const enabled = notificationsEnabled() && state.eventsConnected
    for (const id of scopes.keys()) {
      if (enabled && state.targetStates[id]?.state === 'ready') continue
      if (conn) mobileAlerts.disconnect(conn.id, id)
      scopes.delete(id)
    }
    if (!enabled || !conn) return
    for (const [id, target] of Object.entries(state.targetStates)) {
      if (target.state !== 'ready' || scopes.has(id)) continue
      const token = {}
      scopes.set(id, token)
      for (const agent of AGENTS) void readStatus(conn, id, agent).then((snapshot) => {
        if (snapshot && !disposed && scopes.get(id) === token) mobileAlerts.reconcile(conn.id, id, agent, snapshot)
      }).catch(() => undefined)
    }
  }
  const drain = async () => {
    const state = useApp.getState()
    if (disposed || reading || state.booting || state.foregroundSince === null || state.form?.saving) return
    reading = true
    try {
      while (!disposed) {
        // 另一条通知可以接替尚未连上的去向，例如原来的电脑已离线。
        const tap = await callDevice<unknown>('notifications.pending') ?? waiting
        if (disposed || !validTap(tap)) return
        waiting = tap
        let app = useApp.getState()
        if (app.foregroundSince === null) return
        const { desktopId, targetId } = tap.address
        if (!app.connections.some((conn) => conn.id === desktopId)) {
          waiting = undefined
          unavailable()
          continue
        }
        const action = app.activeId === desktopId && app.eventsConnected && app.targetStates[targetId]?.state === 'ready' &&
          notificationsEnabled() ? mobileAlerts.take(tap) : undefined
        if (!action) waiting = { address: tap.address, revision: '', operation: 'open' }
        if (app.activeId !== desktopId) {
          await app.activate(desktopId, 'workspace', { restore: false })
          app = useApp.getState()
        }
        if (app.activeId !== desktopId || !app.eventsConnected || app.foregroundSince === null || app.needsRepair[desktopId]) return
        waiting = undefined
        const epoch = ++generation
        const current = () => !disposed && generation === epoch && useApp.getState().activeId === desktopId
        try {
          const scope = scopes.get(targetId)
          await openNotification(tap, action, current, () => current() && !!scope && scopes.get(targetId) === scope)
          if (current() && !useApp.getState().eventsConnected) {
            waiting = { address: tap.address, revision: '', operation: 'open' }
            return
          }
        } catch (err) {
          if (!current()) return
          if (isRetryableSessionRecovery(err)) {
            waiting = { address: tap.address, revision: '', operation: 'open' }
            return
          }
          unavailable()
        }
      }
    } finally {
      reading = false
      const address = visibleChat(useApp.getState())
      if (address && !disposed) mobileAlerts.opened(address)
    }
  }
  const wake = () => { void drain().catch(() => undefined) }
  const off = useApp.subscribe((now, before) => {
    if (now.activeId !== before.activeId) {
      if (before.activeId) mobileAlerts.disconnect(before.activeId)
      scopes.clear()
      generation++
    }
    if (now.activeId !== before.activeId || now.eventsConnected !== before.eventsConnected || now.targetStates !== before.targetStates) syncTargets(now)
    if (now.booting !== before.booting || now.eventsConnected !== before.eventsConnected || now.foregroundSince !== before.foregroundSince ||
      now.form?.saving !== before.form?.saving || (waiting && now.targetStates !== before.targetStates)) queueMicrotask(wake)
    if (now.page !== before.page || now.selectedThreadId !== before.selectedThreadId || now.viewer !== before.viewer) {
      const address = visibleChat(now)
      if (address && notificationsEnabled()) mobileAlerts.opened(address)
    }
  })
  const preferences = useMobilePreferences.subscribe((now, before) => {
    if (now.chatNotifications && now.mutedNotifications !== before.mutedNotifications) {
      for (const category of now.mutedNotifications) {
        if (before.mutedNotifications.includes(category)) continue
        const addresses = mobileAlerts.mute(category)
        if ((getWindowNativePort()?.notificationVersion?.() ?? 0) >= 3) {
          // 原生层还能撤下上个进程留下的同类通知。
          void callDevice('notifications.cancel', { category }).catch(() => undefined)
        } else {
          for (const address of addresses) void callDevice('notifications.cancel', { address }).catch(() => undefined)
        }
      }
    }
    if (now.chatNotifications === before.chatNotifications) return
    if (!now.chatNotifications) mobileAlerts.reset()
    syncTargets(useApp.getState())
  })
  const restart = onServerEvt((desktopId, targetId, name, payload) => {
    if (name === 'thread.unread') {
      const change = parseUnreadChange(payload)
      if (change && !change.unread) mobileAlerts.resultRead({ desktopId, targetId, agent: change.agent, threadId: change.threadId })
      return
    }
    if (name !== 'server.restarted' && name !== 'codex.exited') return
    mobileAlerts.disconnect(desktopId, targetId)
    scopes.delete(targetId)
    syncTargets(useApp.getState())
  })
  window.addEventListener('qn-resume', wake)
  window.addEventListener('qn-notification-focus', wake)
  syncTargets(useApp.getState())
  wake()
  return () => {
    disposed = true
    window.removeEventListener('qn-resume', wake)
    window.removeEventListener('qn-notification-focus', wake)
    off()
    preferences()
    restart()
  }
}
