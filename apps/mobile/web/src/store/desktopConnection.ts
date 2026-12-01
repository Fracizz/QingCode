import { QUOTA_POLL_CHECK_MS, t } from '@qn/codex-client'
import type { StoreApi } from 'zustand'
import { DEFAULT_AGENT } from '../agents'
import { callDevice, getGateway, isMockGateway, type Gateway } from '../client'
import type { DraftImage } from '../composerLogic'
import { draftFromInfo, isValidPairingCode, normalizeFingerprint, parseAddress, parsePairingLink, parsePort } from '../link'
import type { ModelPrefs } from '../models'
import { connectionRepairReason, friendlyError, makeId, parseProjects, serializeConnections, type RepairReason, type SavedChat, type ThreadSummary } from '../state'
import { EventStreamController } from '../transport'
import type { AgentKind, Connection, ConnectionDraft, ConnectionStatus, ProbeResult } from '../types'
import type { AppState, Page } from '../store'
import { activeConnection, type SendAddress } from './chatState'

declare global {
  interface Window {
    __qnResume?: () => void
    /** 原生壳在 Activity 暂停（锁屏、切走）时调用：后台连接开启时 WebView 不暂停，页面可能仍是 visible。 */
    __qnPause?: () => void
  }
}

export const STORAGE_CONNECTIONS = 'connections'
export const STORAGE_ACTIVE = 'active'
const CONNECTION_WAKE_INTERVAL_MS = 60_000

const DEVICE_NAME = t('QingCode Next 手机')
const FINGERPRINT_MISMATCH_HINT =
  t('地址指向了另一台电脑或证书已重新生成，请从电脑重新复制连接信息')

/** 打开会话时等待事件流恢复的上限（整体仍受 OPEN_THREAD_TIMEOUT_MS 约束）。 */
const EVENTS_WAIT_MS = 15_000
const EVENTS_UNAVAILABLE_MESSAGE = t('暂时无法连接电脑，正在自动重试。')

let initialized = false
let controller: EventStreamController | null = null

/** 页面重载前关闭原生层事件流，否则旧连接会一直留到应用退出。 */
export function releaseEventStream(): void {
  controller?.stop()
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
  refreshStatuses: () => Promise<void>
  openAddForm: () => void
  openEditForm: (id: string) => void
  beginRepair: (id: string) => void
  setFormPaste: (text: string) => void
  parsePaste: () => void
  pasteFromClipboard: () => Promise<void>
  updateDraft: (field: Exclude<keyof ConnectionDraft, 'fp'>, value: string) => void
  testConnection: () => Promise<void>
  pairAndSave: () => Promise<void>
  saveEdit: () => Promise<void>
  closeForm: () => void
  removeConnection: (id: string) => Promise<void>
  activate: (id: string, page?: 'connections' | 'workspace' | 'targets', options?: { startup?: boolean }) => Promise<void>
  deactivate: () => void
}

type DesktopConnectionContext = Pick<StoreApi<AppState>, 'getState' | 'setState' | 'subscribe'> & {
  navigationEpoch: () => number
  beginNavigation: () => number
  noImages: readonly DraftImage[]
  queueStorageWrite: (key: string, write: () => Promise<void>) => Promise<void>
  hydrate: (gateway: Gateway) => Promise<void>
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
  reconcileSelectedRunning: () => void
  isArchived: (desktopId: string, targetId: string, thread: Pick<ThreadSummary, 'agent' | 'id'>) => boolean
  targetAgents: (state: AppState, targetId: string) => AgentKind[]
  pauseQueues: (scope: string[], message: string) => void
  discardDesktopQueue: (id: string) => void
  handOffQueues: () => void
  flushDrafts: () => void
  takeBackQueues: () => Promise<void>
  pendingQueueAddresses: (id: string) => SendAddress[]
  flushQueue: (address: SendAddress) => Promise<void>
  detachQuota: (key: string) => void
  restoreQuotaReadings: (conn: Connection) => Promise<Pick<AppState, 'quotaReadings' | 'cachedQuotaTargets'>>
  removeQuotaReadings: (id: string) => void
}

export function createDesktopConnection({
  getState: get, setState: set, subscribe, navigationEpoch, beginNavigation, noImages, queueStorageWrite, hydrate,
  savedChat, modelPrefs, saveSavedChats, clearSavedChat, clearDesktopAccessPrefs, clearArchivedThreads,
  removeSavedDesktopState, resetSessions, invalidateViewer, invalidateThreadRefresh, reconcileSelectedRunning,
  isArchived, targetAgents, pauseQueues, discardDesktopQueue, handOffQueues, flushDrafts, takeBackQueues, pendingQueueAddresses, flushQueue, detachQuota,
  restoreQuotaReadings, removeQuotaReadings,
}: DesktopConnectionContext) {
  let desktopEpoch = 0
  let eventStreamEpoch = 0
  let pendingRestore: SavedChat | null = null
  let restoreTask: Promise<void> | null = null
  let reconnectTask: Promise<void> | null = null
  const connectionProbes = new Map<Connection, Promise<void>>()
  let appPaused = false

  const invalidateEventStream = (): void => {
    eventStreamEpoch += 1
    for (const session of Object.values(get().sessions)) session.transport.interruptReplay(session.opened)
  }

  const markRepair = (id: string, reason: RepairReason, message: string): void => {
    set((state) => {
      const active = state.activeId === id
      return {
        needsRepair: { ...state.needsRepair, [id]: reason },
        connectionStatus: { ...state.connectionStatus, [id]: reason === 'fingerprint' ? 'mismatch' : 'offline' },
        connectionLatencyMs: { ...state.connectionLatencyMs, [id]: null },
        ...(active ? { eventsConnected: false, eventsError: message } : {}),
      }
    })
    if (get().activeId === id) {
      invalidateEventStream()
      // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
      pauseQueues([id], '电脑需要重新配对，队列已暂停')
      controller?.stop()
    }
  }

  const markRepairError = (conn: Connection, epoch: number, err: unknown): void => {
    if (epoch !== desktopEpoch) return
    const active = activeConnection(get())
    if (active?.host !== conn.host || active.port !== conn.port || active.token !== conn.token) return
    const reason = connectionRepairReason(err)
    if (reason) markRepair(conn.id, reason, friendlyError(err, t('请重新配对电脑')))
  }

  const restoreSavedChat = async (conn: Connection): Promise<void> => {
    if (restoreTask || !pendingRestore) return
    const chat = pendingRestore
    const epoch = desktopEpoch
    const navigation = navigationEpoch()
    const isCurrent = () => epoch === desktopEpoch && navigation === navigationEpoch() && get().page === 'workspace'
    const task = (async () => {
      try {
        const [result] = await Promise.all([
          getGateway().rpc<unknown>(conn, 'projects.list', { targetId: chat.targetId }),
          get().loadAgentSettings(),
        ])
        const projects = parseProjects(result)
        if (!isCurrent()) return
        if (isArchived(conn.id, chat.targetId, { id: chat.threadId, agent: chat.agent })
          || !projects.some((project) => project.id === chat.projectId) || !targetAgents(get(), chat.targetId).includes(chat.agent)) {
          pendingRestore = null
          return
        }
        set({ projects, selectedTargetId: chat.targetId, selectedProjectId: chat.projectId })
        await get().openThread(chat.threadId, chat.agent, undefined, { restoring: true })
        if (epoch === desktopEpoch && get().page === 'chat') pendingRestore = null
      } catch (err) {
        if (isCurrent()) markRepairError(conn, epoch, err)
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
        if (!alive() || state.needsRepair[desktopId] || state.activeId !== desktopId) finish(false)
        else if (state.eventsConnected) finish(true)
      }
      const unsubscribe = subscribe(check)
      const timer = setTimeout(() => finish(false), EVENTS_WAIT_MS)
      check()
      if (!get().eventsConnected && alive()) controller?.wake()
    })
  }

  const actions: DesktopConnectionActions = {
    init: () => {
      if (initialized) return () => undefined
      initialized = true
      const gateway = getGateway()
      const mock = isMockGateway()
      set({ mock })
      if (!mock && typeof window !== 'undefined' && window.QnNative) {
        void callDevice<boolean>('background.get').then((enabled) => {
          if (typeof enabled === 'boolean') set({ backgroundConnectionEnabled: enabled })
        }).catch(() => undefined)
        let syncing = Promise.resolve<unknown>(undefined)
        const hasDesktop = (state: AppState) => !!state.activeId && !state.needsRepair[state.activeId]
        subscribe((state, previous) => {
          const active = hasDesktop(state)
          if (active === hasDesktop(previous)) return
          syncing = syncing.then(() => callDevice('background.connection', { active })).catch(() => undefined)
        })
      }
      const resumeQueues = () => {
        const desktopId = get().activeId
        void takeBackQueues().then(() => {
          if (!desktopId || get().activeId !== desktopId) return
          for (const address of pendingQueueAddresses(desktopId)) void flushQueue(address)
        }, () => undefined)
      }
      // 记录进入后台的时间；离开超过阈值再回来时核对当前会话状态。
      let hiddenAt: number | null = null
      const RECONCILE_AFTER_MS = 30_000
      const markHidden = () => { hiddenAt ??= Date.now() }
      const reconcileAfterIdle = () => {
        const since = hiddenAt
        hiddenAt = null
        if (since !== null && Date.now() - since >= RECONCILE_AFTER_MS) reconcileSelectedRunning()
      }
      const refreshVisibleQuota = () => {
        if (inBackground()) return
        for (const session of Object.values(get().sessions)) {
          if (session.opened && session.agent === 'codex') void get().refreshRateLimits(session.targetId)
        }
      }
      const onResume = () => {
        appPaused = false
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        controller?.wake()
        resumeQueues()
        reconcileAfterIdle()
        refreshVisibleQuota()
      }
      const onPause = () => {
        appPaused = true
        markHidden()
        flushDrafts()
        handOffQueues()
      }
      if (typeof window !== 'undefined') {
        window.__qnBack = () => get().goBack()
        window.__qnResume = onResume
        window.__qnPause = onPause
        window.addEventListener('online', () => {
          if (document.visibilityState !== 'hidden') controller?.wake(true)
        })
        if (gateway.browser) {
          window.addEventListener('pagehide', onPause)
          window.addEventListener('pageshow', (event) => {
            if (!event.persisted || document.visibilityState === 'hidden') return
            controller?.wake(true)
            onResume()
          })
        }
      }
      controller = new EventStreamController(gateway, () => activeConnection(get()), {
        onEvent: (event) => get().handleGatewayEvent(event),
        onOpen: (reconnected) => {
          if (reconnected) {
            const epoch = eventStreamEpoch
            const desktopId = get().activeId
            for (const session of Object.values(get().sessions)) session.loadedThreads.clear()
            const restoreTargets = get().loadTargets().then(() => {
              if (epoch === eventStreamEpoch && get().activeId === desktopId) return get().attachOpened()
            })
            const task = Promise.all([restoreTargets, get().loadAgentSettings()]).then(() => undefined)
            reconnectTask = task
            void task.then(() => {
              if (reconnectTask !== task) return
              reconnectTask = null
              if (!desktopId || epoch !== eventStreamEpoch || get().activeId !== desktopId || !get().eventsConnected) return
              // 仍在后台时继续交给电脑；在前台则先收回再由手机发送。
              if (inBackground()) handOffQueues()
              else resumeQueues()
            }, () => { if (reconnectTask === task) reconnectTask = null })
          }
          set({ eventsConnected: true, eventsError: null })
          // 首次连上：收回上次（可能在应用被杀前）交给电脑的队列。
          if (!reconnected && !inBackground()) resumeQueues()
          const conn = activeConnection(get())
          if (conn && pendingRestore) void restoreSavedChat(conn)
        },
        onClose: () => {
          invalidateEventStream()
          for (const session of Object.values(get().sessions)) detachQuota(session.key)
          set({ eventsConnected: false })
        },
        onUnavailable: () => set({ eventsError: EVENTS_UNAVAILABLE_MESSAGE }),
        onRepair: (reason, message) => {
          const id = get().activeId
          if (id) markRepair(id, reason, message)
        },
      })
      if (typeof document !== 'undefined') {
        const updateForeground = () => {
          const foreground = document.visibilityState !== 'hidden'
          controller?.setForeground(foreground)
          if (!foreground) {
            markHidden()
            flushDrafts()
            handOffQueues()
            return
          }
          appPaused = false
          if (gateway.browser && hiddenAt !== null) controller?.wake(true)
          resumeQueues()
          reconcileAfterIdle()
          refreshVisibleQuota()
        }
        document.addEventListener('visibilitychange', updateForeground)
        updateForeground()
      }
      void hydrate(gateway)
      setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        controller?.wake()
      }, CONNECTION_WAKE_INTERVAL_MS)
      setInterval(refreshVisibleQuota, QUOTA_POLL_CHECK_MS)
      // WebView 生命周期内不拆除事件流，避免 React 开发态重复挂载造成重连风暴。
      return () => undefined
    },

    refreshStatuses: async () => {
      await Promise.all(get().connections.map((item) => {
        const existing = connectionProbes.get(item)
        if (existing) return existing
        const task = (async () => {
          if (!get().needsRepair[item.id]) {
            set((state) => ({ connectionStatus: { ...state.connectionStatus, [item.id]: 'checking' } }))
          }
          let status: ConnectionStatus = 'offline'
          let latencyMs: number | null = null
          try {
            const started = performance.now()
            const probe = await getGateway().probe(item.host, item.port)
            status = normalizeFingerprint(probe.fingerprint) === item.fp ? 'online' : 'mismatch'
            if (status === 'online') latencyMs = Math.ceil(performance.now() - started)
          } catch {
            status = 'offline'
          }
          if (!get().connections.includes(item)) return
          if (status === 'mismatch') markRepair(item.id, 'fingerprint', FINGERPRINT_MISMATCH_HINT)
          else if (!get().needsRepair[item.id]) {
            set((state) => ({
              connectionStatus: { ...state.connectionStatus, [item.id]: status },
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
      if (!form || form.saving) return
      const info = parsePairingLink(form.paste)
      if (!info) {
        set({ form: { ...form, testing: false, error: t('未找到有效的连接信息，请粘贴包含 qingcode-next://pair? 的文本') } })
        return
      }
      if (form.mode === 'edit' && info.fp !== normalizeFingerprint(form.draft.fp)) {
        set({ form: { ...form, testing: false, error: t('这份连接信息的证书指纹不同，请作为新连接导入') } })
        return
      }
      const { name, host, port, fp, code } = draftFromInfo(info)
      set({
        form: {
          ...form,
          draft: form.mode === 'edit'
            ? { ...form.draft, host, port: String(port) }
            : { name, host, port: String(port), fp, code },
          paste: '',
          testing: false,
          error: null,
          probe: null,
          fpMismatch: null,
        },
      })
    },

    pasteFromClipboard: async () => {
      const form = get().form
      if (!form || form.saving) return
      try {
        const text = await getGateway().readClipboard()
        if (get().form !== form) return
        get().setFormPaste(text)
        get().parsePaste()
      } catch (err) {
        if (get().form === form) {
          set({ form: { ...form, testing: false, error: friendlyError(err, t('读取剪贴板失败')) } })
        }
      }
    },

    updateDraft: (field, value) => {
      const form = get().form
      if (!form || form.saving) return
      const draft = { ...form.draft, [field]: value }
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
        const result = await getGateway().probe(endpoint.host, endpoint.port)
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
      try {
        const result = await getGateway().pair(
          draft,
          get().mock ? t('浏览器调试') : DEVICE_NAME,
        )
        if (get().form !== pending) return
        const previous = form.mode === 'repair' ? get().connections.find((item) => item.id === form.editId) : null
        if (form.mode === 'repair' && !previous) throw new Error(t('此电脑连接已移除'))
        const conn: Connection = {
          id: previous?.id ?? makeId(),
          name: draft.name.trim() || '未命名电脑', // i18n-ignore: 默认名按原文保存，展示时翻译
          host: draft.host,
          port: draft.port,
          fp,
          token: result.token,
          desktopName: result.desktopName || draft.name,
          createdAt: previous?.createdAt ?? Date.now(),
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
        }
        set((state) => ({
          connections, needsRepair, form: null, page: 'connections',
          connectionLatencyMs: { ...state.connectionLatencyMs, [conn.id]: null },
        }))
        void get().refreshStatuses()
        await get().activate(conn.id)
      } catch (err) {
        const current = get().form
        if (current === pending) {
          set({ form: { ...current, saving: false, error: friendlyError(err, t('配对失败')) } })
        }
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
      const connections = get().connections.map((item) => (item.id === form.editId ? updated : item))
      set({ form: { ...form, saving: true, error: null } })
      try {
        await persistConnections(connections)
      } catch (err) {
        set({ form: { ...form, error: friendlyError(err, t('保存修改失败')) } })
        return
      }
      const changedEndpoint = updated.host !== previous.host || updated.port !== previous.port
      set((state) => ({
        connections, form: null, page: form.returnPage,
        ...(changedEndpoint ? { connectionLatencyMs: { ...state.connectionLatencyMs, [updated.id]: null } } : {}),
      }))
      if (get().activeId === previous.id && changedEndpoint) {
        invalidateEventStream()
        set({ eventsConnected: false, eventsError: null, targets: [], error: null })
        controller?.stop()
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        pauseQueues([previous.id], '电脑连接已切换，队列已暂停')
        controller?.start(true)
        await get().loadTargets()
      }
      void get().refreshStatuses()
    },

    closeForm: () => {
      const form = get().form
      if (form && !form.saving) set({ form: null, page: form.returnPage })
    },

    removeConnection: async (id) => {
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
          eventsConnected: false,
          eventsError: null,
          sending: false,
          sendPreviews: {},
          draftText: '',
          draftImages: noImages,
          annotations: [],
          approvalSubmitting: {},
        })
      }
      removeSavedDesktopState(id)
      removeQuotaReadings(id)
      const needsRepair = { ...get().needsRepair }
      delete needsRepair[id]
      set((state) => {
        const connectionStatus = { ...state.connectionStatus }
        const connectionLatencyMs = { ...state.connectionLatencyMs }
        delete connectionStatus[id]
        delete connectionLatencyMs[id]
        return { connections, activeId, needsRepair, connectionStatus, connectionLatencyMs, page: wasActive ? 'connections' : state.page }
      })
      try {
        await persistConnections(connections)
        if (wasActive && get().activeId === null) await persistActive(null)
      } catch (err) {
        set({ error: friendlyError(err, t('保存连接失败')) })
      }
      void get().refreshStatuses()
    },

    activate: async (id, page = 'workspace', { startup = false } = {}) => {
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
      controller?.stop()
      const epoch = ++desktopEpoch
      beginNavigation()
      invalidateThreadRefresh()
      invalidateViewer()
      resetSessions()
      pendingRestore = page === 'workspace' ? savedChat(id) ?? null : null
      restoreTask = null
      set({
        activeId: id,
        page,
        ...(startup ? { unanimatedNavigation: state.unanimatedNavigation + 1 } : {}),
        targetsReturnPage: page === 'targets' ? 'connections' : 'workspace',
        eventsConnected: false,
        eventsError: null,
        targets: [],
        targetStates: {},
        targetErrors: {},
        projects: [],
        selectedTargetId: null,
        selectedProjectId: null,
        selectedThreadId: null,
        threads: [],
        agentErrors: {},
        agentSettings: null,
        legacyAgentSettings: false,
        sessions: {},
        models: {},
        rateLimits: {},
        claudeRateLimits: {},
        quotaReadings: {},
        cachedQuotaTargets: [],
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
        sendPreviews: {},
        draftText: '',
        draftImages: noImages,
        annotations: [],
        approvalSubmitting: {},
        viewer: null,
        error: null,
        notice: null,
      })
      void persistActive(id)
      const quotaCache = await restoreQuotaReadings(conn)
      if (epoch !== desktopEpoch || get().activeId !== id) return
      set(quotaCache)
      controller?.start(false)
      await Promise.all([get().loadTargets(), get().loadAgentSettings()])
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
    clearRestore: () => { pendingRestore = null },
    clearReconnectTask: () => { reconnectTask = null },
    inBackground,
    waitForEvents,
    markRepair,
    markRepairError,
  }
}
