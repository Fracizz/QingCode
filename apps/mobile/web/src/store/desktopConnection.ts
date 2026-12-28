import { clearAgentAuthCache } from '../agentAuthCache'
import { parseAccountInvite, QUOTA_POLL_CHECK_MS, t } from '@qn/codex-client'
import type { StoreApi } from 'zustand'
import { mobileChatEnabled, DEFAULT_AGENT } from '../agents'
import { callDevice, getGateway, isMockGateway, type Gateway } from '../client'
import type { DraftImage } from '../composerLogic'
import { offerAccountInvite } from '../accountState'
import { noteLink, startLinkJournal } from '../linkJournal'
import { draftFromInfo, hasHubLoginCode, hubRoutedConnection, isHubHost, isValidPairingCode, normalizeFingerprint, parseAddress, parsePairingLink, parsePort } from '../link'
import { useMobilePreferences } from '../mobilePreferences'
import type { ModelPrefs } from '../models'
import { NativeRequestError } from '../native'
import { clearCachedHistory } from '../offlineHistory'
import { useSkills } from '../skills'
import { connectionRepairReason, errorCode, friendlyError, makeId, parseProjects, serializeConnections, type RepairReason, type SavedChat, type ThreadSummary } from '../state'
import { EventStreamController, reconnectDelay } from '../transport'
import type { AgentKind, Connection, ConnectionDraft, ConnectionStatus, ProbeResult } from '../types'
import type { AppState, Page } from '../store'
import { isRetryableSessionRecovery } from './agentSessions'
import { activeConnection, type SendAddress } from './chatState'

declare global {
  interface Window {
    __qnResume?: (awayMs?: number) => void
    /** 原生壳在 Activity 暂停（锁屏、切走）时调用：后台连接开启时 WebView 不暂停，页面可能仍是 visible。 */
    __qnPause?: () => void
    __qnNetworkLost?: (revision?: number) => void
    __qnNetworkAvailable?: (revision?: number) => void
  }
}

export const STORAGE_CONNECTIONS = 'connections'
export const STORAGE_ACTIVE = 'active'
const CONNECTION_WAKE_INTERVAL_MS = 60_000
const NETWORK_CHECK_INTERVAL_MS = 1_500
const RESUME_RECONNECT_AFTER_MS = 30_000
const CONNECTION_PROBE_MAX_AGE_MS = 30_000

const FINGERPRINT_MISMATCH_HINT =
  t('地址指向了另一台电脑或证书已重新生成，请从电脑重新复制连接信息')

/** 打开会话时等待事件流恢复的上限。 */
const EVENTS_WAIT_MS = 15_000
const EVENTS_UNAVAILABLE_MESSAGE = t('暂时无法连接电脑，正在自动重试。')
const NETWORK_OFFLINE_MESSAGE = t('手机网络已断开，联网后将自动重连。')

let initialized = false
let controller: EventStreamController | null = null

/** 页面重载前关闭原生层事件流，否则旧连接会一直留到应用退出。 */
export function releaseEventStream(): void {
  controller?.stop()
  controller?.releaseParked()
}

export type FormState = {
  mode: 'add' | 'edit' | 'repair'
  editId: string | null
  returnPage: Exclude<Page, 'form'>
  draft: Omit<ConnectionDraft, 'port'> & { port: string }
  paste: string
  error: string | null
  testing: boolean
  saving: boolean
  probe: ProbeResult | null
  fpMismatch: string | null
}

const emptyForm = (
  mode: FormState['mode'], editId: string | null, returnPage: FormState['returnPage'], draft: ConnectionDraft,
): FormState => ({
  mode,
  editId,
  returnPage,
  draft: { ...draft, port: String(draft.port) },
  paste: '',
  error: null,
  testing: false,
  saving: false,
  probe: null,
  fpMismatch: null,
})

function draftEndpoint(draft: FormState['draft']): { host: string; port: number } | null {
  const address = parseAddress(draft.host)
  const port = address?.port ?? parsePort(draft.port)
  return address && port !== null ? { host: address.host, port } : null
}

export type DesktopConnectionActions = {
  init: () => () => void
  refreshStatuses: (reason?: 'reuse' | 'refresh') => Promise<void>
  openAddForm: () => void
  openEditForm: (id: string) => void
  beginRepair: (id: string) => void
  setFormPaste: (text: string) => void
  /** 返回是否读到了有效的连接信息。 */
  parsePaste: () => boolean
  /** 用户刚在本页扫码或粘贴导入后直接配对；信息不全或电脑身份有变时留在表单里由用户确认。 */
  connectImported: () => Promise<void>
  pasteFromClipboard: () => Promise<boolean>
  updateDraft: (field: Exclude<keyof ConnectionDraft, 'fp' | 'lan'>, value: string) => void
  testConnection: () => Promise<void>
  pairAndSave: () => Promise<void>
  saveEdit: () => Promise<void>
  /** 已配对的电脑改走 Hub 地址并连接；保存失败时抛出，拨号在后台进行。 */
  routeViaHub: (id: string, host: string, port: number) => Promise<void>
  closeForm: () => void
  removeConnection: (id: string) => Promise<void>
  /** 账户名单变化时整体替换连接列表，不涉及移除 */
  replaceConnections: (connections: Connection[]) => Promise<void>
  activate: (id: string, page?: 'connections' | 'workspace' | 'targets', options?: {
    startup?: boolean; restore?: boolean
    /** 临时改用另一条连接，下次启动仍用原来的 */
    temporary?: boolean
  }) => Promise<void>
  deactivate: () => void
  retryRecovery: (force?: boolean) => Promise<boolean>
}

type DesktopConnectionContext = Pick<StoreApi<AppState>, 'getState' | 'setState' | 'subscribe'> & {
  navigationEpoch: () => number
  beginNavigation: () => number
  noImages: readonly DraftImage[]
  queueStorageWrite: (key: string, write: () => Promise<void>) => Promise<void>
  hydrate: (gateway: Gateway) => Promise<boolean>
  savedChat: (id: string) => SavedChat | undefined
  modelPrefs: (id: string) => Record<string, ModelPrefs> | undefined
  saveSavedChats: () => void
  clearSavedChat: (desktopId: string) => void
  clearDesktopAccessPrefs: (desktopId: string) => void
  clearArchivedThreads: (desktopId: string) => void
  removeSavedDesktopState: (desktopId: string) => void
  resetSessions: () => void
  invalidateViewer: () => void
  invalidateThreadRefresh: () => void
  isArchived: (desktopId: string, targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>) => boolean
  targetAgents: (state: AppState, targetId: string) => AgentKind[]
  pauseQueues: (scope: string[], message: string) => void
  discardDesktopQueue: (id: string) => void
  handOffQueues: () => void
  syncQueues: () => Promise<boolean>
  flushDrafts: () => void
  takeBackQueues: (staleOnly?: boolean) => Promise<boolean>
  hasVersionedQueue: (desktopId: string) => boolean
  pendingQueueAddresses: (id: string) => SendAddress[]
  resumeQueue: (address: SendAddress) => void
  detachQuota: (key: string) => void
  restoreQuotaReadings: (conn: Connection) => Promise<Pick<AppState, 'quotaReadings' | 'cachedQuotaTargets'>>
  removeQuotaReadings: (id: string) => void
}

/** 保留原生后台开关的选择。消息关闭时，只有用户再次单独开启才允许常驻服务。 */
export function bindBackgroundConnection({ getState, setState, subscribe }: Pick<StoreApi<AppState>, 'getState' | 'setState' | 'subscribe'>) {
  const hasDesktop = (state: AppState) => !!state.activeId && !state.needsRepair[state.activeId]
    && !state.connectionVersionErrors[state.activeId]
  let syncing = Promise.resolve<unknown>(undefined)
  const sync = (state: AppState) => {
    const active = hasDesktop(state)
    const enabled = state.backgroundConnectionEnabled
    syncing = syncing.then(() => callDevice('background.connection', { active, enabled })).catch(() => undefined)
  }
  let revision = 0
  function refresh() {
    const current = ++revision
    const prefs = useMobilePreferences.getState()
    if (!prefs.chatNotifications && !prefs.backgroundWithoutNotifications) {
      setState({ backgroundConnectionEnabled: false })
      return
    }
    void callDevice<boolean>('background.get').then((enabled) => {
      if (current === revision && typeof enabled === 'boolean') setState({ backgroundConnectionEnabled: enabled })
    }).catch(() => undefined)
  }
  refresh()
  if (hasDesktop(getState())) sync(getState())
  const stopApp = subscribe((state, previous) => {
    if (state.backgroundConnectionEnabled !== previous.backgroundConnectionEnabled) revision++
    else if (hasDesktop(state) === hasDesktop(previous)) return
    sync(state)
  })
  const stopPreferences = useMobilePreferences.subscribe((now, before) => {
    if (now.chatNotifications !== before.chatNotifications ||
      now.backgroundWithoutNotifications !== before.backgroundWithoutNotifications) refresh()
  })
  return () => {
    revision++
    stopApp()
    stopPreferences()
  }
}

export function createDesktopConnection({
  getState: get, setState: set, subscribe, navigationEpoch, beginNavigation, noImages, queueStorageWrite, hydrate,
  savedChat, modelPrefs, saveSavedChats, clearSavedChat, clearDesktopAccessPrefs, clearArchivedThreads,
  removeSavedDesktopState, resetSessions, invalidateViewer, invalidateThreadRefresh,
  isArchived, targetAgents, pauseQueues, discardDesktopQueue, handOffQueues, syncQueues, flushDrafts, takeBackQueues, hasVersionedQueue,
  pendingQueueAddresses, resumeQueue, detachQuota,
  restoreQuotaReadings, removeQuotaReadings,
}: DesktopConnectionContext) {
  let desktopEpoch = 0
  let restoredDesktopEpoch = 0
  let eventStreamEpoch = 0
  let pendingRestore: SavedChat | null = null
  let restoreTask: Promise<void> | null = null
  let restoreRetry: ReturnType<typeof setTimeout> | undefined
  let reconnectTask: Promise<void> | null = null
  let routeAvailable: boolean | undefined
  let syncRouteForRetry: (() => boolean) | undefined
  const connectionProbes = new Map<Connection, Promise<void>>()
  const lastProbeAt = new WeakMap<Connection, number>()
  /** 换回设备时先显示上次的主机；事件流可复用时也一并恢复额度。 */
  const parkedReadings = new WeakMap<Connection, Pick<AppState, 'quotaReadings' | 'cachedQuotaTargets'>>()
  let appPaused = false
  let suspendedForBackground = false
  let endpointWrite: { id: string; resume: boolean } | undefined

  const invalidateEventStream = (): void => {
    eventStreamEpoch += 1
    clearTimeout(restoreRetry)
    restoreRetry = undefined
    restoreTask = null
    useSkills.getState().invalidate()
    for (const session of Object.values(get().sessions)) session.transport.interruptReplay(session.opened)
  }

  const setVersionError = (id: string, message?: string): void => {
    if (get().connectionVersionErrors[id] === message) return
    const connectionVersionErrors = { ...get().connectionVersionErrors }
    if (message === undefined) delete connectionVersionErrors[id]
    else connectionVersionErrors[id] = message
    set({ connectionVersionErrors })
    if (message && get().activeId === id && get().eventsConnected) controller?.wake(true)
  }

  const markRepair = (id: string, reason: RepairReason, message: string): void => {
    setVersionError(id)
    const showingCache = get().activeId === id && get().cachedConversation?.desktopId === id
    set((state) => {
      const active = state.activeId === id
      return {
        needsRepair: { ...state.needsRepair, [id]: reason },
        connectionStatus: { ...state.connectionStatus, [id]: reason === 'fingerprint' ? 'mismatch' : 'offline' },
        connectionLatencyMs: { ...state.connectionLatencyMs, [id]: null },
        ...(active ? { eventsConnected: false, eventsError: message, cachedConversation: null } : {}),
      }
    })
    void clearCachedHistory(id)
    if (get().activeId === id) {
      invalidateEventStream()
      if (showingCache) {
        resetSessions()
        set({ sessions: {}, viewer: null })
      }
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      pauseQueues([id], '需要重新配对，队列已暂停')
      controller?.stop()
    }
  }

  const markRepairError = (conn: Connection, epoch: number, err: unknown): void => {
    if (epoch !== desktopEpoch) return
    const active = activeConnection(get())
    if (active?.host !== conn.host || active.port !== conn.port || active.token !== conn.token) return
    if (errorCode(err) === 'incompatible_protocol') {
      setVersionError(conn.id, friendlyError(err, t('版本不兼容')))
      return
    }
    const reason = connectionRepairReason(err)
    if (reason) markRepair(conn.id, reason, friendlyError(err, t('请重新配对电脑')))
  }

  const restoreSavedChat = async (conn: Connection, attempt = 0): Promise<void> => {
    if (restoreTask || !pendingRestore || get().page !== 'workspace' || !get().eventsConnected || inBackground()) return
    clearTimeout(restoreRetry)
    restoreRetry = undefined
    const chat = pendingRestore
    if (!mobileChatEnabled(get().agentSettings, chat.targetId, chat.agent)) {
      pendingRestore = null
      return
    }
    const epoch = desktopEpoch
    const streamEpoch = eventStreamEpoch
    const navigation = navigationEpoch()
    const isCurrent = () => epoch === desktopEpoch && streamEpoch === eventStreamEpoch && navigation === navigationEpoch()
      && pendingRestore === chat && get().page === 'workspace'
    const retry = () => {
      if (!isCurrent() || get().needsRepair[conn.id]) return
      restoreRetry = setTimeout(() => {
        restoreRetry = undefined
        if (isCurrent()) void restoreSavedChat(conn, attempt + 1)
      }, reconnectDelay(attempt))
    }
    const task = (async () => {
      try {
        const [result] = await Promise.all([
          chat.projectId === null ? [] : getGateway().rpc<unknown>(conn, 'projects.list', { targetId: chat.targetId }),
          chat.agent === DEFAULT_AGENT ? undefined : get().loadAgentSettings('reuse'),
        ])
        if (!isCurrent()) return
        const projects = parseProjects(result)
        const state = get()
        if (chat.agent !== DEFAULT_AGENT && !state.agentSettings && !state.legacyAgentSettings) {
          retry()
          return
        }
        if (isArchived(conn.id, chat.targetId, { id: chat.threadId, agent: chat.agent })
          || (chat.projectId !== null && !projects.some((project) => project.id === chat.projectId))
          || !targetAgents(state, chat.targetId).includes(chat.agent)) {
          pendingRestore = null
          return
        }
        set({ projects, selectedTargetId: chat.targetId, selectedProjectId: chat.projectId })
        pendingRestore = null
        await get().openThread(chat.threadId, chat.agent, undefined, { restoring: true })
      } catch (err) {
        if (!isCurrent()) return
        markRepairError(conn, epoch, err)
        if (err instanceof TypeError || isRetryableSessionRecovery(err)) retry()
      }
    })()
    restoreTask = task
    try {
      await task
    } finally {
      if (restoreTask === task) restoreTask = null
    }
  }

  const persistConnections = (connections: Connection[]): Promise<void> => {
    const gateway = getGateway()
    const serialized = serializeConnections(connections)
    return queueStorageWrite(STORAGE_CONNECTIONS, () => gateway.storageSet(STORAGE_CONNECTIONS, serialized))
  }

  const persistActive = async (activeId: string | null): Promise<void> => {
    const gateway = getGateway()
    try {
      await queueStorageWrite(STORAGE_ACTIVE, () => gateway.storageSet(STORAGE_ACTIVE, activeId))
    } catch (err) {
      if (get().activeId === activeId) set({ error: friendlyError(err, t('保存连接失败')) })
    }
  }

  function inBackground(): boolean {
    return appPaused || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
  }

  // 只用于依赖当前事件流的准备步骤；请求已交给 Agent 后仍可从 HTTP 收到结果。
  async function whileConnected<T>(operation: () => Promise<T>): Promise<T> {
    const { activeId, eventsConnected } = get()
    const disconnected = () => new NativeRequestError(t('事件连接已断开'), 'disconnected')
    if (!eventsConnected) throw disconnected()
    let unsubscribe: (() => void) | undefined
    const interrupted = new Promise<never>((_, reject) => {
      unsubscribe = subscribe((state) => {
        if (!state.eventsConnected || state.activeId !== activeId) reject(disconnected())
      })
    })
    try {
      return await Promise.race([operation(), interrupted])
    } finally {
      unsubscribe?.()
    }
  }

  // 打开会话时可以等短暂的重连，持续失联由连接状态统一提示。
  async function waitForEvents(desktopId: string, alive: () => boolean): Promise<boolean> {
    if (get().eventsConnected) return alive()
    return new Promise((resolve) => {
      const finish = (ready: boolean) => {
        clearTimeout(timer)
        unsubscribe()
        resolve(ready)
      }
      const check = () => {
        const state = get()
        if (!alive() || state.needsRepair[desktopId] || state.connectionVersionErrors[desktopId] || state.activeId !== desktopId) finish(false)
        else if (state.eventsConnected) finish(true)
      }
      const unsubscribe = subscribe(check)
      const timer = setTimeout(() => finish(false), EVENTS_WAIT_MS)
      check()
      if (!get().eventsConnected && alive()) controller?.wake()
    })
  }

  const actions: DesktopConnectionActions = {
    retryRecovery: async (force = true) => {
      const state = get()
      const conn = activeConnection(state)
      if (!conn || state.needsRepair[conn.id]) return false
      const epoch = desktopEpoch
      const routeChanged = syncRouteForRetry?.() ?? false
      await controller?.retry(force || routeChanged)
      const current = get()
      if (epoch !== desktopEpoch || activeConnection(current) !== conn || current.needsRepair[conn.id] || current.connectionVersionErrors[conn.id]) return false
      if (!current.eventsConnected) {
        set({ eventsError: routeAvailable === false ? NETWORK_OFFLINE_MESSAGE : EVENTS_UNAVAILABLE_MESSAGE })
        return false
      }
      return true
    },
    init: () => {
      if (initialized) return () => undefined
      initialized = true
      const gateway = getGateway()
      let hydration: Promise<boolean> | undefined
      const hydrateConnection = (retryInFlight = false) => {
        if (gateway.browser && routeAvailable === false) {
          set({ booting: false })
          return
        }
        if (hydration) {
          // 网络恢复信号可能早于旧请求报错，旧请求失败后立即补一次读取。
          if (retryInFlight && gateway.browser) void hydration.then((loaded) => { if (!loaded) hydrateConnection() })
          return
        }
        hydration = hydrate(gateway).then((loaded) => {
          if (!loaded && gateway.browser) hydration = undefined
          return loaded
        })
      }
      const mock = isMockGateway()
      set({ mock })
      if (!mock && typeof window !== 'undefined' && window.QnNative) {
        bindBackgroundConnection({ getState: get, setState: set, subscribe })
      }
      let queueRetry: ReturnType<typeof setTimeout> | undefined
      const resumeQueues = (attempt = 0) => {
        clearTimeout(queueRetry)
        const desktopId = get().activeId
        if (!desktopId) return
        const epoch = desktopEpoch
        const streamEpoch = eventStreamEpoch
        const canResume = () => get().activeId === desktopId && epoch === desktopEpoch && streamEpoch === eventStreamEpoch
          && get().eventsConnected && !inBackground()
        if (!canResume()) return
        // 代发回执可直接从网关读取，不等各 Agent 的回放和历史恢复。
        void syncQueues().then((complete) => {
          if (!canResume()) return
          if (!complete) {
            clearTimeout(queueRetry)
            queueRetry = setTimeout(() => {
              if (canResume()) resumeQueues(attempt + 1)
            }, reconnectDelay(attempt))
            return
          }
          for (const address of pendingQueueAddresses(desktopId)) resumeQueue(address)
        }).catch(() => undefined)
      }
      let hiddenAt: number | null = null
      let networkChanged = false
      let routeRevision: number | undefined
      let routeTimer: ReturnType<typeof setTimeout> | undefined
      const keepBackgroundConnection = () => !gateway.browser && get().backgroundConnectionEnabled
      const resumeBackgroundQueues = (attempt = 0) => {
        const desktopId = get().activeId
        if (!desktopId) return
        const epoch = desktopEpoch
        const streamEpoch = eventStreamEpoch
        const isCurrent = () => epoch === desktopEpoch && streamEpoch === eventStreamEpoch && get().eventsConnected && inBackground()
        if (!get().agentSettings?.queueSession || !get().backgroundConnectionEnabled) {
          handOffQueues()
          return
        }
        // 回包丢失期间再次切后台时，仅收回已轮换的旧会话，当前网关队列继续推进。
        const sync = get().agentSettings?.queueStatus ? syncQueues() : takeBackQueues(true)
        void sync.then((complete) => {
          if (!isCurrent()) return
          if (!complete) {
            clearTimeout(queueRetry)
            queueRetry = setTimeout(() => { if (isCurrent()) resumeBackgroundQueues(attempt + 1) }, reconnectDelay(attempt))
            return
          }
          for (const address of pendingQueueAddresses(desktopId)) resumeQueue(address)
        }, () => undefined)
      }
      const refreshVisibleQuota = () => {
        if (inBackground()) return
        for (const session of Object.values(get().sessions)) {
          if (session.opened && session.agent === 'pi') void get().refreshPiQuota(session.targetId)
          if (session.opened && session.agent === 'codex') void get().refreshRateLimits(session.targetId)
        }
      }
      const updateForeground = () => {
        if (inBackground()) {
          controller?.setForeground(false)
          if (hiddenAt === null) {
            hiddenAt = Date.now()
            set({ foregroundSince: null })
            clearTimeout(queueRetry)
            flushDrafts()
            if (!reconnectTask && get().backgroundConnectionEnabled) handOffQueues()
          }
          if (!gateway.browser && !keepBackgroundConnection() && !suspendedForBackground) {
            suspendedForBackground = true
            controller?.stop('background')
            invalidateEventStream()
            set({ eventsConnected: false })
          }
          return
        }
        if (hiddenAt === null) return
        readBrowserNetwork()
        // 后台保持连接时原生层持续读取同一条流，事件按序到达且有游标兜底；
        // 流仍有新近心跳就继续用，避免每次解锁、选图都整轮重连回放。
        // 浏览器切后台后可能暂停读取，久离仍强制重连。
        const keptAlive = !gateway.browser && keepBackgroundConnection() && !suspendedForBackground
        const longPause = Date.now() - hiddenAt >= RESUME_RECONNECT_AFTER_MS
        const force = networkChanged || (gateway.browser ? longPause : !keptAlive || (longPause && !get().eventsConnected))
        hiddenAt = null
        networkChanged = false
        const { activeId: desktopId, needsRepair } = get()
        set({
          foregroundSince: Date.now(),
          // 系统锁屏时会限制后台联网，期间记下的断线不代表现在的网络，只按当前路由重新判断。
          ...(desktopId && needsRepair[desktopId] ? {} : { eventsError: routeAvailable === false ? NETWORK_OFFLINE_MESSAGE : null }),
        })
        if (routeAvailable === false) checkRoute()
        const reconnecting = controller?.setForeground(true, force) ?? true
        if (suspendedForBackground) {
          suspendedForBackground = false
          const activeId = get().activeId
          // 本地恢复尚未完成时，activate 会负责首次拨号。
          if (activeId && restoredDesktopEpoch === desktopEpoch && !get().needsRepair[activeId]) {
            // 用户已提交新地址，保存成功由 saveEdit 接入，失败才连回旧地址。
            if (endpointWrite?.id === activeId) endpointWrite.resume = true
            else controller?.start(true)
          }
        } else if (!reconnecting && get().eventsConnected && !reconnectTask) {
          // 沿用原事件流，不再出现断开窗口；仍按游标补齐各会话并核对正在看的对话。
          recoverSessions()
        }
        hydrateConnection(true)
        resumeQueues()
        refreshVisibleQuota()
        const conn = activeConnection(get())
        if (conn && pendingRestore) void restoreSavedChat(conn)
      }
      const onResume = (awayMs = 0) => {
        appPaused = false
        // 设置页等界面据此刷新系统状态（例如从系统设置返回后的电池优化豁免）。
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') window.dispatchEvent(new Event('qn-resume'))
        // WebView 暂停时可能未及时处理 __qnPause，用 Activity 实测时长补齐。
        if (awayMs > 0) {
          const pausedAt = Date.now() - awayMs
          hiddenAt = Math.min(hiddenAt ?? pausedAt, pausedAt)
        }
        readNativeNetwork(hiddenAt === null)
        updateForeground()
      }
      const onPause = () => {
        appPaused = true
        updateForeground()
      }
      const acceptNetworkRevision = (revision?: number): boolean => {
        if (revision === undefined) return true
        if (!Number.isSafeInteger(revision) || (routeRevision !== undefined && revision <= routeRevision)) return false
        routeRevision = revision
        return true
      }
      const onNetworkLost = (revision?: number) => {
        if (!acceptNetworkRevision(revision)) return
        checkRoute()
        if (routeAvailable === false) return
        routeAvailable = false
        networkChanged = true
        controller?.networkLost()
        const { activeId, needsRepair } = get()
        if (activeId && !needsRepair[activeId]) set({ eventsError: NETWORK_OFFLINE_MESSAGE })
      }
      const onNetworkAvailable = (revision?: number, mayDial = true) => {
        const priorRevision = routeRevision
        if (!acceptNetworkRevision(revision)) return
        clearTimeout(routeTimer)
        routeTimer = undefined
        const changed = routeAvailable === false || (priorRevision !== undefined && revision !== priorRevision)
          || (!gateway.browser && revision === undefined)
        routeAvailable = true
        // 有网后不再显示「网络已断开」，电脑是否可达由随后的拨号判断。
        if (get().eventsError === NETWORK_OFFLINE_MESSAGE) set({ eventsError: null })
        const background = inBackground()
        const dial = mayDial && (!background || keepBackgroundConnection())
        networkChanged = !dial && (networkChanged || changed)
        controller?.networkAvailable(changed, dial)
        if (!background && dial) hydrateConnection(true)
      }
      function checkRoute() {
        const native = typeof window !== 'undefined' && !!window.QnNative?.networkState
        if (!native && (!gateway.browser || typeof navigator === 'undefined')) return
        if (routeTimer !== undefined || inBackground()) return
        // 快速切网或唤醒时浏览器可能漏掉 online 事件。Android 刚解锁时也可能短暂读不到默认网络，
        // 解除限制后系统不一定再发通知。仅在前台离线期间复查系统状态。
        routeTimer = setTimeout(() => {
          routeTimer = undefined
          if (routeAvailable !== false || inBackground()) return
          if (native) readNativeNetwork(true)
          else if (navigator.onLine === true) onNetworkAvailable()
          if (routeAvailable === false) checkRoute()
        }, NETWORK_CHECK_INTERVAL_MS)
      }
      const readNativeNetwork = (mayDial: boolean) => {
        try {
          const value: unknown = JSON.parse(window.QnNative?.networkState?.() ?? 'null')
          if (!value || typeof value !== 'object' || !('available' in value) || !('revision' in value) ||
              typeof value.revision !== 'number' || typeof value.available !== 'boolean') return
          if (value.available) onNetworkAvailable(value.revision, mayDial)
          else onNetworkLost(value.revision)
        } catch {
          // 旧原生壳沿用无编号的通知和事件流实际状态。
        }
      }
      const readBrowserNetwork = () => {
        if (gateway.browser && typeof navigator !== 'undefined') {
          if (navigator.onLine === false) onNetworkLost()
          else if (navigator.onLine === true && routeAvailable === false) onNetworkAvailable(undefined, false)
        }
      }
      syncRouteForRetry = () => {
        if (typeof window !== 'undefined' && window.QnNative) readNativeNetwork(false)
        else readBrowserNetwork()
        if (routeAvailable === false || !networkChanged) return false
        networkChanged = false
        return true
      }
      if (typeof window !== 'undefined') {
        window.__qnBack = () => get().goBack()
        window.__qnResume = onResume
        window.__qnPause = onPause
        window.__qnNetworkAvailable = (revision) => onNetworkAvailable(revision)
        window.__qnNetworkLost = onNetworkLost
        if (!window.QnNative) {
          window.addEventListener('offline', () => {
            if (!gateway.browser || typeof navigator === 'undefined' || navigator.onLine !== true) onNetworkLost()
          })
          window.addEventListener('online', () => {
            if (!gateway.browser || typeof navigator === 'undefined' || navigator.onLine !== false) onNetworkAvailable()
          })
        }
        if (gateway.browser) {
          window.addEventListener('pagehide', onPause)
          window.addEventListener('pageshow', (event) => {
            if (event.persisted) {
              // 从往返缓存返回时，浏览器可能已暂停旧事件流的读取。
              networkChanged = true
              onResume()
            }
          })
        }
      }
      // 重连或回到前台后接回各会话：重读目标与 Agent 设置，按游标补齐事件，再继续队列。
      function recoverSessions(): void {
        const epoch = eventStreamEpoch
        const desktopId = get().activeId
        for (const session of Object.values(get().sessions)) session.loadedThreads.clear()
        const targetsReady = get().loadTargets()
        const task = Promise.all([
          // 仅链路中断的 Agent 需要等目标状态，已就绪的会话可先恢复。
          get().attachOpened(undefined, targetsReady), get().loadAgentSettings(),
        ]).then(() => undefined)
        reconnectTask = task
        void task.then(() => {
          if (reconnectTask !== task) return
          reconnectTask = null
          if (!desktopId || epoch !== eventStreamEpoch || get().activeId !== desktopId || !get().eventsConnected) return
          // 前台在事件流就绪时已开始核对队列。后台恢复后继续交给电脑。
          if (inBackground()) resumeBackgroundQueues()
        }, () => { if (reconnectTask === task) reconnectTask = null })
      }
      startLinkJournal(gateway)
      controller = new EventStreamController(gateway, () => activeConnection(get()), {
        onLink: (conn, entry) => noteLink(gateway, conn, entry),
        onEvent: (event) => get().handleGatewayEvent(event),
        onOpen: (reconnected) => {
          const conn = activeConnection(get())
          if (conn && get().connectionVersionErrors[conn.id]) setVersionError(conn.id)
          if (reconnected || (get().page === 'chat' && get().selectedThreadId)) recoverSessions()
          set((state) => ({
            eventsConnected: true, eventsError: null,
            ...(conn?.lan ? { connectionStatus: { ...state.connectionStatus, [conn.id]: 'online' } } : {}),
          }))
          if (!inBackground()) resumeQueues()
          if (conn && pendingRestore) void restoreSavedChat(conn)
        },
        onClose: () => {
          clearTimeout(queueRetry)
          invalidateEventStream()
          for (const session of Object.values(get().sessions)) detachQuota(session.key)
          set({ eventsConnected: false })
        },
        onUnavailable: () => set({ eventsError: EVENTS_UNAVAILABLE_MESSAGE }),
        onIncompatibleProtocol: (message) => {
          const id = get().activeId
          if (id) setVersionError(id, message)
        },
        onRepair: (reason, message) => {
          const id = get().activeId
          if (id) markRepair(id, reason, message)
        },
      })
      if (typeof window !== 'undefined' && window.QnNative) readNativeNetwork(false)
      else readBrowserNetwork()
      subscribe((state, previous) => {
        if (state.backgroundConnectionEnabled === previous.backgroundConnectionEnabled) return
        if (inBackground()) updateForeground()
        else if (state.backgroundConnectionEnabled) handOffQueues()
        else resumeQueues()
      })
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', updateForeground)
        updateForeground()
      }
      hydrateConnection()
      setInterval(() => {
        const background = inBackground()
        if (!background || keepBackgroundConnection()) controller?.wake()
        if (!background) hydrateConnection()
      }, CONNECTION_WAKE_INTERVAL_MS)
      setInterval(refreshVisibleQuota, QUOTA_POLL_CHECK_MS)
      // WebView 生命周期内不拆除事件流，避免 React 开发态重复挂载造成重连风暴。
      return () => undefined
    },

    refreshStatuses: async (reason = 'refresh') => {
      await Promise.all(get().connections.map((item) => {
        const existing = connectionProbes.get(item)
        if (existing) return existing
        const { activeId, eventsConnected, needsRepair } = get()
        if (reason === 'reuse' && (needsRepair[item.id] || (activeId === item.id && eventsConnected && getGateway().browser) ||
          Date.now() - (lastProbeAt.get(item) ?? -Infinity) < CONNECTION_PROBE_MAX_AGE_MS)) return
        const task = (async () => {
          if (!get().needsRepair[item.id]) {
            set((state) => ({ connectionStatus: { ...state.connectionStatus, [item.id]: 'checking' } }))
          }
          let status: ConnectionStatus = 'offline'
          let latencyMs: number | null = null
          let versionError: string | undefined
          try {
            const started = performance.now()
            const gateway = getGateway()
            const probe = await (item.lan && gateway.probeConnection
              ? gateway.probeConnection(item)
              : gateway.probe(item.host, item.port, item.fp, undefined, true))
            status = normalizeFingerprint(probe.fingerprint) === item.fp ? 'online' : 'mismatch'
            if (status === 'online') latencyMs = Math.ceil(probe.rttMs ?? performance.now() - started)
          } catch (err) {
            if (errorCode(err) === 'incompatible_protocol') {
              versionError = friendlyError(err, t('版本不兼容'))
            }
          }
          if (!get().connections.includes(item)) return
          // 事件流可能在状态探测期间完成选路，旧地址的失败不能覆盖已验证的连接。
          if (item.lan && status !== 'online' && get().activeId === item.id && get().eventsConnected) {
            set((state) => ({ connectionStatus: { ...state.connectionStatus, [item.id]: 'online' } }))
            return
          }
          lastProbeAt.set(item, Date.now())
          // 主地址的探测失败时，配对过的电脑仍有机会用局域网地址完成指纹校验。
          if (status === 'mismatch' && !item.lan) markRepair(item.id, 'fingerprint', FINGERPRINT_MISMATCH_HINT)
          else if (!get().needsRepair[item.id]) {
            if (status === 'online' || versionError) setVersionError(item.id, versionError)
            set((state) => ({
              connectionStatus: { ...state.connectionStatus, [item.id]: status === 'mismatch' ? 'offline' : status },
              connectionLatencyMs: { ...state.connectionLatencyMs, [item.id]: latencyMs },
            }))
          }
        })().finally(() => connectionProbes.delete(item))
        connectionProbes.set(item, task)
        return task
      }))
    },

    openAddForm: () => {
      beginNavigation()
      pendingRestore = null
      set({
        page: 'form',
        form: emptyForm('add', null, get().page === 'workspace' ? 'workspace' : 'connections', {
          name: '', host: '', port: 38500, fp: '', code: '',
        }),
        error: null,
      })
    },

    openEditForm: (id) => {
      const conn = get().connections.find((item) => item.id === id)
      if (!conn) return
      if (conn.accountNode) {
        // 账户节点没有配对密码，只能重新登录；被移出账户时由「我的机器」给出指引。
        const needsRepair = { ...get().needsRepair }
        delete needsRepair[id]
        set({ needsRepair })
        void get().activate(id)
        return
      }
      beginNavigation()
      pendingRestore = null
      const page = get().page
      const returnPage = page === 'form' ? 'connections' : page
      set({
        page: 'form',
        form: emptyForm('edit', id, returnPage, {
          name: conn.name,
          host: conn.host,
          port: conn.port,
          fp: conn.fp,
          code: '',
          ...(conn.lan ? { lan: conn.lan } : {}),
        }),
        error: null,
      })
    },

    beginRepair: (id) => {
      const conn = get().connections.find((item) => item.id === id)
      if (!conn) return
      beginNavigation()
      pendingRestore = null
      const page = get().page
      set({
        page: 'form',
        form: emptyForm('repair', id, page === 'form' ? 'connections' : page, {
          name: conn.name,
          host: conn.host,
          port: conn.port,
          fp: get().needsRepair[id] === 'fingerprint' ? '' : conn.fp,
          code: '',
          ...(conn.lan && get().needsRepair[id] !== 'fingerprint' ? { lan: conn.lan } : {}),
        }),
      })
    },

    setFormPaste: (text) => {
      const form = get().form
      if (!form || form.saving) return
      set({ form: { ...form, paste: text, testing: false, error: null } })
    },

    parsePaste: () => {
      const form = get().form
      if (!form || form.saving) return false
      const info = parsePairingLink(form.paste)
      if (!info && !getGateway().browser && parseAccountInvite(form.paste)) {
        const link = form.paste
        set({ form: { ...form, paste: '' } })
        get().closeForm()
        offerAccountInvite(link)
        return false
      }
      if (!info && hasHubLoginCode(form.paste)) {
        // 登录码是账号凭据，识别后不留在可见的粘贴框里。
        set({ form: { ...form, paste: '', testing: false, error: t('这是 Hub 登录码，请在电脑上用它登录 Hub，再点「添加手机」，把配对信息导入手机。') } })
        return false
      }
      if (!info) {
        set({ form: { ...form, testing: false, error: t('未找到有效的连接信息，请粘贴包含 qingcode-next://pair? 的文本') } })
        return false
      }
      if (form.mode === 'edit' && info.fp !== normalizeFingerprint(form.draft.fp)) {
        set({ form: { ...form, testing: false, error: t('这份连接信息的证书指纹不同，请作为新连接导入') } })
        return false
      }
      const draft = draftFromInfo(info)
      set({
        form: {
          ...form,
          draft: form.mode === 'edit'
            ? { ...form.draft, host: draft.host, port: String(draft.port), lan: draft.lan }
            : { ...draft, port: String(draft.port) },
          paste: '',
          testing: false,
          error: null,
          probe: null,
          fpMismatch: null,
        },
      })
      return true
    },

    connectImported: async () => {
      const form = get().form
      if (!form || form.mode === 'edit' || !isValidPairingCode(form.draft.code)) return
      // 重新配对时指纹变了，保存会清掉旧电脑的会话记录，须由用户核对后再点。
      if (form.mode === 'repair' &&
        get().connections.find((item) => item.id === form.editId)?.fp !== normalizeFingerprint(form.draft.fp)) return
      await get().pairAndSave()
    },

    pasteFromClipboard: async () => {
      const form = get().form
      if (!form || form.saving) return false
      try {
        const text = await getGateway().readClipboard()
        if (get().form !== form) return false
        get().setFormPaste(text)
        return get().parsePaste()
      } catch (err) {
        if (get().form === form) {
          set({ form: { ...form, testing: false, error: friendlyError(err, t('读取剪贴板失败')) } })
        }
        return false
      }
    },

    updateDraft: (field, value) => {
      const form = get().form
      if (!form || form.saving) return
      const draft = { ...form.draft, [field]: value }
      if (field === 'host' || field === 'port') delete draft.lan
      set({ form: { ...form, draft, testing: false, error: null, probe: null, fpMismatch: null } })
    },

    testConnection: async () => {
      const form = get().form
      if (!form || form.saving || form.testing) return
      const endpoint = draftEndpoint(form.draft)
      const fp = normalizeFingerprint(form.draft.fp)
      if (!endpoint || !fp) {
        set({ form: { ...form, error: t('请先填写有效的主机、端口与 64 位证书指纹') } })
        return
      }
      const pending = { ...form, testing: true, error: null, fpMismatch: null, probe: null }
      set({ form: pending })
      try {
        const result = await getGateway().probe(endpoint.host, endpoint.port, fp)
        const actual = normalizeFingerprint(result.fingerprint)
        if (get().form !== pending) return
        if (actual === null) {
          set({ form: { ...pending, testing: false, error: t('电脑未返回有效的证书指纹') } })
        } else if (actual !== fp) {
          set({ form: { ...pending, testing: false, fpMismatch: FINGERPRINT_MISMATCH_HINT } })
        } else {
          set({ form: { ...pending, testing: false, probe: result } })
        }
      } catch (err) {
        if (get().form === pending) {
          set({ form: { ...pending, testing: false, error: friendlyError(err, t('测试连接失败，请检查地址与电脑是否在线')) } })
        }
      }
    },

    pairAndSave: async () => {
      const form = get().form
      if (!form || form.mode === 'edit' || form.saving || form.testing) return
      const endpoint = draftEndpoint(form.draft)
      const fp = normalizeFingerprint(form.draft.fp)
      if (!endpoint || !fp) {
        set({ form: { ...form, error: t('连接信息不完整，请重新粘贴或填写') } })
        return
      }
      const draft: ConnectionDraft = { ...form.draft, ...endpoint, fp }
      if (!isValidPairingCode(draft.code)) {
        set({ form: { ...form, error: t('配对密码需为 6–20 位且不含空白字符') } })
        return
      }
      if (form.fpMismatch) {
        set({ form: { ...form, error: FINGERPRINT_MISMATCH_HINT } })
        return
      }
      const pending = { ...form, saving: true, error: null }
      set({ form: pending })
      // 同一台电脑再次导入时沿用原记录。公网与局域网地址并存的连接不合并，避免丢掉其中一条线路。
      const known = form.mode === 'add' ? get().connections.find((item) => item.fp === fp &&
        (isHubHost(draft.host) || (item.host === draft.host && item.port === draft.port))) : undefined
      try {
        const result = await getGateway().pair(
          draft,
          // 留空由原生层填写机型。
          get().mock ? t('浏览器调试') : '',
        )
        if (get().form !== pending) return
        const previous = get().connections.find((item) => item.id === (form.mode === 'repair' ? form.editId : known?.id))
        if (form.mode === 'repair' && !previous) throw new Error(t('此电脑连接已移除'))
        const lan = draft.lan ?? (known && previous ? hubRoutedConnection(previous, draft.host, draft.port).lan : undefined)
        const conn: Connection = {
          id: previous?.id ?? makeId(),
          name: (known && previous?.name) || draft.name.trim() || '未命名电脑', // i18n-ignore: 默认名按原文保存，展示时翻译
          host: draft.host,
          port: draft.port,
          fp,
          token: result.token,
          desktopName: result.desktopName || draft.name,
          createdAt: previous?.createdAt ?? Date.now(),
          pairingId: makeId(),
          ...(previous?.linkedNode && previous.fp === fp ? { linkedNode: previous.linkedNode } : {}),
          ...(lan ? { lan } : {}),
        }
        const connections = previous
          ? get().connections.map((item) => item.id === conn.id ? conn : item)
          : [...get().connections, conn]
        await persistConnections(connections)
        if (get().form !== pending) return
        const needsRepair = { ...get().needsRepair }
        delete needsRepair[conn.id]
        if (previous && previous.fp !== fp) {
          // 新证书只能证明刚确认的电脑，旧会话及草稿不能自动带过去。
          clearSavedChat(conn.id)
          saveSavedChats()
          clearArchivedThreads(conn.id)
          clearDesktopAccessPrefs(conn.id)
          discardDesktopQueue(conn.id)
          removeQuotaReadings(conn.id)
          clearAgentAuthCache(conn.id)
        }
        set((state) => ({
          connections, needsRepair, form: null, page: 'connections',
          connectionLatencyMs: { ...state.connectionLatencyMs, [conn.id]: null },
        }))
        setVersionError(conn.id)
        void get().refreshStatuses('reuse')
        await get().activate(conn.id)
      } catch (err) {
        if (get().form !== pending) return
        let failure = err
        // Hub 配对码只能用一次。这台电脑已配对过时，重复导入同一份信息直接连接，不再要求重新生成。
        if (errorCode(err) === 'pair_failed' && known && !get().needsRepair[known.id]) {
          try {
            await get().routeViaHub(known.id, draft.host, draft.port)
            if (get().form === pending) set((state) => ({ form: null, page: state.page === 'form' ? 'connections' : state.page }))
            return
          } catch (routeError) {
            failure = routeError
          }
        }
        if (get().form === pending) set({ form: { ...pending, saving: false, error: friendlyError(failure, t('配对失败')) } })
      }
    },

    saveEdit: async () => {
      const form = get().form
      if (!form || form.mode !== 'edit' || !form.editId || form.saving || form.testing) return
      const endpoint = draftEndpoint(form.draft)
      if (!endpoint) {
        set({ form: { ...form, error: t('主机或端口格式不正确') } })
        return
      }
      if (form.fpMismatch) return
      const previous = get().connections.find((item) => item.id === form.editId)
      if (!previous) return
      const updated: Connection = { ...previous, ...endpoint, name: form.draft.name.trim() || previous.name }
      if (form.draft.lan) updated.lan = form.draft.lan
      else delete updated.lan
      const connections = get().connections.map((item) => (item.id === form.editId ? updated : item))
      const changedEndpoint = updated.host !== previous.host || updated.port !== previous.port || updated.lan !== previous.lan
      const write = { id: previous.id, resume: false }
      if (changedEndpoint) endpointWrite = write
      set({ form: { ...form, saving: true, error: null } })
      try {
        await persistConnections(connections)
      } catch (err) {
        set({ form: { ...form, error: friendlyError(err, t('保存修改失败')) } })
        if (write.resume && !suspendedForBackground && activeConnection(get()) === previous && !get().needsRepair[previous.id]) {
          controller?.start(true)
        }
        return
      } finally {
        if (endpointWrite === write) endpointWrite = undefined
      }
      if (changedEndpoint) setVersionError(updated.id)
      set((state) => ({
        connections, form: null, page: form.returnPage,
        ...(changedEndpoint ? { connectionLatencyMs: { ...state.connectionLatencyMs, [updated.id]: null } } : {}),
      }))
      if (get().activeId === previous.id && changedEndpoint) {
        invalidateEventStream()
        set({ eventsConnected: false, eventsError: routeAvailable === false ? NETWORK_OFFLINE_MESSAGE : null, targets: [], error: null })
        controller?.stop()
        if (suspendedForBackground) return
        controller?.start(true)
        if (routeAvailable === false) return
        await get().loadTargets()
      }
      void get().refreshStatuses('reuse')
    },

    routeViaHub: async (id, host, port) => {
      const previous = get().connections.find((item) => item.id === id)
      if (!previous) return
      const updated = hubRoutedConnection(previous, host, port)
      if (updated !== previous) {
        const connections = get().connections.map((item) => (item.id === id ? updated : item))
        const write = { id, resume: false }
        endpointWrite = write
        try {
          await persistConnections(connections)
        } catch (err) {
          if (write.resume && !suspendedForBackground && activeConnection(get()) === previous && !get().needsRepair[id]) {
            controller?.start(true)
          }
          throw err
        } finally {
          if (endpointWrite === write) endpointWrite = undefined
        }
        setVersionError(id)
        set((state) => ({
          connections: state.connections.map((item) => (item.id === id ? updated : item)),
          connectionLatencyMs: { ...state.connectionLatencyMs, [id]: null },
        }))
      }
      const state = get()
      if (updated === previous || state.activeId !== id || !state.eventsConnected) {
        void state.activate(id, 'targets')
        return
      }
      // 同一网关换线路时先废弃旧事件流，重连后按原队列会话核对回执。
      state.cancelPendingNavigation()
      invalidateEventStream()
      set({
        page: 'targets', targetsReturnPage: 'connections',
        eventsConnected: false, eventsError: routeAvailable === false ? NETWORK_OFFLINE_MESSAGE : null, targets: [], error: null,
      })
      controller?.stop()
      void get().refreshStatuses('reuse')
      if (suspendedForBackground) return
      controller?.start(true)
      if (routeAvailable !== false) void get().loadTargets()
    },

    closeForm: () => {
      const form = get().form
      if (form && !form.saving) set({ form: null, page: form.returnPage })
    },

    removeConnection: async (id) => {
      controller?.releaseParked(id)
      if (get().activeId === id && get().eventsConnected && hasVersionedQueue(id)) await takeBackQueues().catch(() => false)
      const wasActive = get().activeId === id
      const connections = get().connections.filter((item) => item.id !== id)
      const activeId = wasActive ? null : get().activeId
      if (wasActive) {
        controller?.stop()
        desktopEpoch += 1
        beginNavigation()
        pendingRestore = null
        restoreTask = null
        resetSessions()
        invalidateViewer()
        set({
          sessions: {},
          models: {},
          rateLimits: {},
          claudeRateLimits: {},
          quotaReadings: {},
          cachedQuotaTargets: [],
          claudeCosts: {},
          modelPrefs: {},
          targets: [],
          projects: [],
          threads: [],
          agentErrors: {},
          agentSettings: null,
          legacyAgentSettings: false,
          viewer: null,
          targetStates: {},
          selectedTargetId: null,
          selectedProjectId: null,
          selectedThreadId: null,
          selectedLocalDraftId: null,
          cachedConversation: null,
          eventsConnected: false,
          eventsError: null,
          sending: false,
          slowSends: {},
          sendPreviews: {},
          draftText: '',
          draftImages: noImages,
          annotations: [],
          approvalSubmitting: {},
        })
      }
      removeSavedDesktopState(id)
      removeQuotaReadings(id)
      clearAgentAuthCache(id)
      const needsRepair = { ...get().needsRepair }
      delete needsRepair[id]
      set((state) => {
        const connectionStatus = { ...state.connectionStatus }
        const connectionVersionErrors = { ...state.connectionVersionErrors }
        const connectionLatencyMs = { ...state.connectionLatencyMs }
        delete connectionStatus[id]
        delete connectionVersionErrors[id]
        delete connectionLatencyMs[id]
        return { connections, activeId, needsRepair, connectionStatus, connectionVersionErrors, connectionLatencyMs, page: wasActive ? 'connections' : state.page }
      })
      try {
        await persistConnections(connections)
        if (wasActive && get().activeId === null) await persistActive(null)
      } catch (err) {
        set({ error: friendlyError(err, t('保存连接失败')) })
      }
      void get().refreshStatuses('reuse')
    },

    replaceConnections: async (connections) => {
      set({ connections })
      try {
        await persistConnections(connections)
      } catch (err) {
        set({ error: friendlyError(err, t('保存连接失败')) })
      }
      void get().refreshStatuses('reuse')
    },

    activate: async (id, page = 'workspace', { startup = false, restore = page === 'workspace', temporary = false } = {}) => {
      const state = get()
      const conn = state.connections.find((item) => item.id === id)
      if (!conn) return
      if (state.needsRepair[id] || (page === 'targets' && state.connectionStatus[id] === 'mismatch')) {
        state.beginRepair(id)
        return
      }
      if (page === 'targets' && id === state.activeId && state.eventsConnected) {
        state.cancelPendingNavigation()
        set({ page, targetsReturnPage: 'connections' })
        return
      }
      if (state.activeId && state.eventsConnected && !state.agentSettings?.queueStatus && hasVersionedQueue(state.activeId)) {
        const epoch = desktopEpoch
        await takeBackQueues().catch(() => false)
        if (epoch !== desktopEpoch) return
      }
      const previous = activeConnection(state)
      const cachedTargets = state.targets.length ? state.targets : state.cachedQuotaTargets
      if (previous && cachedTargets.length) {
        parkedReadings.set(previous, {
          quotaReadings: state.quotaReadings,
          cachedQuotaTargets: cachedTargets,
        })
      }
      controller?.park(Object.values(get().sessions).flatMap((session) => session.transport.pendingReplay() ?? []))
      const readings = parkedReadings.get(conn)
      // 刚切走又切回时沿用原连接，不等本地存储，界面不会闪过「连接中」。
      const resumed = !restore && !suspendedForBackground && controller?.canResume(conn) ? readings : undefined
      const epoch = ++desktopEpoch
      beginNavigation()
      invalidateThreadRefresh()
      invalidateViewer()
      resetSessions()
      pendingRestore = restore ? savedChat(id) ?? null : null
      clearTimeout(restoreRetry)
      restoreRetry = undefined
      restoreTask = null
      set({
        activeId: id,
        page,
        ...(startup ? { unanimatedNavigation: state.unanimatedNavigation + 1 } : {}),
        targetsReturnPage: page === 'targets' ? 'connections' : 'workspace',
        eventsConnected: false,
        eventsError: routeAvailable === false ? NETWORK_OFFLINE_MESSAGE : null,
        targets: [],
        targetStates: {},
        targetErrors: {},
        projects: [],
        selectedTargetId: null,
        selectedProjectId: null,
        selectedThreadId: null,
        selectedLocalDraftId: null,
        cachedConversation: null,
        threads: [],
        agentErrors: {},
        agentSettings: null,
        legacyAgentSettings: false,
        sessions: {},
        models: {},
        rateLimits: {},
        claudeRateLimits: {},
        quotaReadings: {},
        cachedQuotaTargets: readings?.cachedQuotaTargets ?? [],
        ...resumed,
        claudeCosts: {},
        modelPrefs: modelPrefs(id) ?? {},
        selectedAgent: DEFAULT_AGENT,
        connectingId: null,
        projectsLoading: false,
        threadsLoading: false,
        threadsError: null,
        credential: null,
        directory: null,
        sending: false,
        slowSends: {},
        sendPreviews: {},
        draftText: '',
        draftImages: noImages,
        annotations: [],
        approvalSubmitting: {},
        viewer: null,
        error: null,
        notice: null,
      })
      if (!temporary) void persistActive(id)
      const chat = pendingRestore
      if (!resumed) {
        const [quotaCache, restoredLocally] = await Promise.all([
          restoreQuotaReadings(conn),
          restore ? get().restoreLocalConversation(chat ?? undefined).catch(() => false) : false,
        ])
        if (epoch !== desktopEpoch || get().activeId !== id) return
        if (restoredLocally && pendingRestore === chat) pendingRestore = null
        set((current) => ({
          quotaReadings: quotaCache.quotaReadings,
          cachedQuotaTargets: current.targets.length || current.cachedQuotaTargets.length ? current.cachedQuotaTargets : quotaCache.cachedQuotaTargets,
        }))
      }
      restoredDesktopEpoch = epoch
      // 读取本地缓存时可能已经锁屏，等回到前台由恢复流程统一接入。
      if (suspendedForBackground) return
      controller?.start(false)
      if (routeAvailable !== false) await Promise.all([get().loadTargets('activate'), get().loadAgentSettings()])
    },

    deactivate: () => {
      beginNavigation()
      pendingRestore = null
      set({ page: 'connections' })
    },
  }

  return {
    actions,
    get desktopEpoch() { return desktopEpoch },
    get eventStreamEpoch() { return eventStreamEpoch },
    get reconnectTask() { return reconnectTask },
    get pendingRestore() { return pendingRestore },
    clearRestore: () => {
      pendingRestore = null
      clearTimeout(restoreRetry)
      restoreRetry = undefined
    },
    clearReconnectTask: () => { reconnectTask = null },
    inBackground,
    whileConnected,
    waitForEvents,
    markRepair,
    markRepairError,
  }
}
