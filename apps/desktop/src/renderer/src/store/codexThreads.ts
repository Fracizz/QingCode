import { useSettings } from '../features/settings/settingsStore'
import { agentChatEnabled, createProgressTimeout } from '@qn/protocol'
import {
  AGENT_CAPABILITIES, applyEarlierPlan, archiveThread, isActiveWriterError, isThreadHistoryMissing, isOversizeHistoryResponse, isThreadListTimeout, listThreads,
  loadRecentThreadHistory, openThreadHistory, prependThreadHistory, projectPathKey, readEarlierPlan,
  readHistoryPreview, readThreadHistoryPage, t, THREAD_LIST_PAGE_SIZE,
} from '@qn/codex-client'
import type { AgentKind, AppSettings } from '../../../shared/backendApi'
import { on } from '../lib/backend'
import { hasReadingPosition, rememberReadingPosition } from '../lib/chatReadingPositions'
import { friendlyError } from '../lib/errors'
import {
  mergeThreadSummaries, refreshThreadOrder, reuseThreadSummaries, threadKey, threadPreviewText, toThreadSummaries, withLocalThreads,
  type ThreadSummary,
} from '../lib/threads'
import { archivedThreadSummaries, isInactiveForArchive } from '../lib/threadPrefs'
import { agentLabel, AGENTS, sessionKey } from '../lib/agents'
import { useDock } from './dock'
import { restoreTargetConnection, TARGET_CONNECTION_TIMEOUT_MS, useTargets } from './targets'
import { chatTitle } from './chatTitle'
import { useThreadPrefs } from './threadPrefs'
import { markThreadUnread } from './unreadSync'
import {
  currentSideKey, currentThreads, isMainChat, isOpeningChat, noThreads, parentAddress, pendingSendKey, threadCwd, threadListKey, type ChatAddress, type CodexState,
  type CodexStore, type TargetSession, type ThreadChange,
} from './codexState'
import type { createCodexSessions } from './codexSessions'
// 旧版 server 会丢弃超长回包，请求永远等不到响应；超时后释放“打开中”并允许重试。
const OPEN_THREAD_TIMEOUT_MS = 30_000
const NAVIGATION_LIST_TTL_MS = 15_000
const HOUR_MS = 60 * 60 * 1000

export function createCodexThreads({ get, set }: CodexStore, {
  sessions, resetForNavigation, threadHasWork, pausePending, flushPending,
}: {
  sessions: Pick<ReturnType<typeof createCodexSessions>, 'configDirFor' | 'ensureOpen' | 'patchSession' | 'probeAgent' | 'probeAgents' |
    'requireThreadSession' | 'statusFor'>
  resetForNavigation: () => Pick<CodexState, 'sessions' | 'access' | 'draftAgentExplicit' | 'composerDraftRevision'>
  threadHasWork: (chat: ChatAddress) => boolean
  pausePending: (chat: ChatAddress, error: string) => void
  flushPending: (chat: ChatAddress) => Promise<void>
}) {
  const { configDirFor, ensureOpen, patchSession, probeAgent, probeAgents, requireThreadSession, statusFor } = sessions
  const threadListRequests = new Map<string, { targetId: string; request: Promise<void> }>()
  type ListQueue = {
    active: number
    waiting: Array<{ cwd: string | null; resume: () => void }>
  }
  type TargetLists = { controller: AbortController; agents: Map<AgentKind, ListQueue>; pending: number }
  const threadListSlots = new Map<string, TargetLists>()
  const recentLists = new WeakMap<CodexState['threadLists'][string], { until: number; settings: AppSettings['agents'][string] | undefined }>()

  // 旧连接的 JSON-RPC 可能直到超时才返回。新连接不能沿用旧请求或排在它后面。
  function resetThreadLists(targetId: string) {
    for (const [key, entry] of historyRequests) {
      if (entry.targetId !== targetId) continue
      historyRequests.delete(key)
      entry.disconnect()
    }
    const slots = threadListSlots.get(targetId)
    threadListSlots.delete(targetId)
    slots?.controller.abort()
    for (const queue of slots?.agents.values() ?? []) {
      for (const pending of queue.waiting) pending.resume()
    }
    for (const [key, entry] of threadListRequests) {
      if (entry.targetId === targetId) threadListRequests.delete(key)
    }
    const lists = get().threadLists
    let next: typeof lists | undefined
    for (const [key, list] of Object.entries(lists)) {
      if (list.targetId !== targetId) continue
      recentLists.delete(list)
      if (!list.loading) continue
      next ??= { ...lists }
      next[key] = { ...list, loading: false }
    }
    if (next) set({ threadLists: next })
  }

  const pendingRestoreRefreshes = new Map<string, { cwd: string; paths: Set<string | null> }>()
  /** 本窗口新建、服务端列表还没返回的会话，按 pendingSendKey 记录；列表查到后移除。 */
  const localThreads = new Map<string, { targetId: string; summary: ThreadSummary }>()
  const localThreadsFor = (targetId: string, incoming: ThreadSummary[]): ThreadSummary[] => {
    const listed = new Set(incoming.map((thread) => threadKey(thread.agent, thread.id)))
    const result: ThreadSummary[] = []
    for (const [key, entry] of localThreads) {
      if (entry.targetId !== targetId) continue
      if (listed.has(threadKey(entry.summary.agent, entry.summary.id))) localThreads.delete(key)
      else result.push(entry.summary)
    }
    return result
  }
  /**
   * 本窗口已归档或删除的会话：pendingSendKey → 移除序号。移除前发出的 thread/list 回包仍带着它，
   * 刷新又会复用进行中的请求，不滤掉就会重新出现在侧栏，看起来像归档没生效。
   * 只过滤移除之前发出的请求，之后的请求以目标机为准；没有进行中的列表请求时清空。
   */
  const removedThreads = new Map<string, number>()
  let removalSeq = 0
  const withoutRemoved = (targetId: string, threads: ThreadSummary[], since: number): ThreadSummary[] => {
    if (!removedThreads.size) return threads
    const kept = threads.filter((thread) =>
      (removedThreads.get(pendingSendKey({ targetId, agent: thread.agent, threadId: thread.id })) ?? 0) <= since)
    return kept.length === threads.length ? threads : kept
  }
  /** 记下本地新建的会话，并立即插入已加载的匹配列表；不等 probe + thread/list 往返，侧栏马上可见。 */
  const rememberLocalThread = (key: string, targetId: string, summary: ThreadSummary) => {
    if (removedThreads.has(key)) return
    localThreads.set(key, { targetId, summary })
    set((state) => {
      let changed = false
      const threadLists = { ...state.threadLists }
      for (const [id, list] of Object.entries(state.threadLists)) {
        if (list.targetId !== targetId) continue
        const merged = withLocalThreads(list.threads, [summary], list.cwd)
        if (merged === list.threads) continue
        threadLists[id] = { ...list, threads: merged }
        changed = true
      }
      return changed ? { threadLists } : {}
    })
  }
  let openThreadToken = 0
  // A → B → A 时接回尚未结束的恢复请求。合并实时增量必须用第一次发请求前的快照。
  type HistoryRequest = {
    targetId: string
    config: TargetSession['openedConfig']
    before: TargetSession['state']['threads'][string] | undefined
    check: () => boolean
    request: Promise<Awaited<ReturnType<typeof openThreadHistory>> & { writerConflict?: boolean }>
    disconnect: () => void
  }
  const historyRequests = new Map<string, HistoryRequest>()
  const disconnected = Symbol()

  function resumeHistory(key: string, session: TargetSession, threadId: string, recent: boolean, check: () => boolean) {
    const existing = historyRequests.get(key)
    if (existing && existing.config === session.openedConfig) {
      existing.check = check
      return existing
    }
    const current = () => {
      if (historyRequests.get(key) !== entry) return false
      if (entry.check()) return true
      historyRequests.delete(key)
      return false
    }
    // 有阅读位置时保留较大的首屏。其余先读短页，向上翻页仍按正常大小读取。
    const firstPage = hasReadingPosition(key) ? 'normal' : 'short'
    let disconnect!: () => void
    const interrupted = new Promise<never>((_, reject) => { disconnect = () => reject(disconnected) })
    // 恢复和只读回退共用一个请求，切换、超时和服务换代时一起作废。
    const loading = Promise.resolve().then(async () => {
      try {
        return await openThreadHistory(session.rpc, threadId, 'resume', current, recent ? 'recent' : firstPage,
          { includeFirstPage: true, allowReadOnly: session.agent === 'codex' })
      } catch (error) {
        if (session.agent !== 'codex' || !current() || isOversizeHistoryResponse(error)) throw error
        const history = await openThreadHistory(session.rpc, threadId, 'read', current, firstPage, { includeFirstPage: true })
        return { ...history, readOnly: true as const, writerConflict: isActiveWriterError(error) }
      }
    })
    const entry: HistoryRequest = {
      targetId: session.targetId,
      config: session.openedConfig,
      before: session.state.threads[threadId],
      check,
      disconnect,
      request: Promise.race([loading, interrupted]).finally(() => {
        if (historyRequests.get(key) === entry) historyRequests.delete(key)
      }),
    }
    historyRequests.set(key, entry)
    return entry
  }

  // openedConfig 在重连和重新打开 Agent 时换引用，旧连接的历史不能直接展示为本次打开结果。
  const loadedHistories = new WeakMap<NonNullable<TargetSession['openedConfig']>, Set<string>>()
  function rememberHistory(config: NonNullable<TargetSession['openedConfig']>, threadId: string) {
    const histories = loadedHistories.get(config) ?? new Set<string>()
    histories.add(threadId)
    loadedHistories.set(config, histories)
  }
  // 切走缓存预览后，有待发消息的对话仍要完成此次校验，再按目标返回的写入状态处理队列。
  const checkingCachedHistories = new Map<string, number>()
  let pendingSelection: { chat: ChatAddress; previous: Pick<CodexState, 'currentThreadId' | 'currentAgent'> } | undefined

  const refreshThreadListsFor = (targetId: string, agent: AgentKind, threadId?: string, cwd?: string, deferred?: Set<string | null>) => {
    const state = get()
    const pathKey = cwd === undefined ? undefined : projectPathKey(cwd)
    const refresh = (path: string | null) => {
      if (deferred) deferred.add(path)
      else void state.refreshThreads({ targetId, cwd: path })
    }
    if (state.currentTargetId === targetId) refresh(state.currentCwd)
    for (const list of Object.values(state.threadLists)) {
      if (list.targetId !== targetId || (state.currentTargetId === targetId && state.currentCwd === list.cwd)) continue
      if ((pathKey !== undefined && (list.cwd === null || projectPathKey(list.cwd) === pathKey)) ||
        list.threads.some((thread) => thread.agent === agent && thread.id === threadId)) {
        refresh(list.cwd)
      }
    }
  }

  function onThreadUnarchived(targetId: string, agent: AgentKind, threadId: string) {
    removedThreads.delete(pendingSendKey({ targetId, agent, threadId }))
    const batch = pendingRestoreRefreshes.get(pendingSendKey({ targetId, agent, threadId }))
    refreshThreadListsFor(targetId, agent, threadId, batch?.cwd, batch?.paths)
  }

  function setThreadChange(key: string, action: ThreadChange | null) {
    set((state) => {
      const threadChanges = new Map(state.threadChanges)
      if (action) threadChanges.set(key, action)
      else threadChanges.delete(key)
      return { threadChanges }
    })
  }

  async function restoreThread(
    targetId: string, { agent, id: threadId, cwd }: ThreadSummary, batch?: { cwd: string; paths: Set<string | null> },
  ) {
    const key = pendingSendKey({ targetId, agent, threadId })
    if (get().threadChanges.has(key)) throw new Error(t('正在更新该对话，请稍后重试'))
    setThreadChange(key, 'restore')
    if (batch) pendingRestoreRefreshes.set(key, batch)
    try {
      const session = await requireThreadSession(targetId, agent)
      await session.rpc.request('thread/unarchive', { threadId })
      removedThreads.delete(key)
      useThreadPrefs.getState().setArchived(targetId, agent, threadId, false)
      batch?.paths.add(batch.cwd)
      refreshThreadListsFor(targetId, agent, threadId, cwd, batch?.paths)
    } finally {
      setThreadChange(key, null)
      pendingRestoreRefreshes.delete(key)
    }
  }

  function removeFromThreadLists({ targetId, agent, threadId }: ChatAddress) {
    const key = pendingSendKey({ targetId, agent, threadId })
    removedThreads.set(key, ++removalSeq)
    historyRequests.delete(key)
    localThreads.delete(key)
    const config = get().sessions[sessionKey(targetId, agent)]?.openedConfig
    if (config) loadedHistories.get(config)?.delete(threadId)
    set((state) => ({
      threadLists: Object.fromEntries(Object.entries(state.threadLists).map(([id, list]) => {
        if (list.targetId !== targetId) return [id, list]
        const threads = list.threads.filter((thread) => thread.id !== threadId || thread.agent !== agent)
        return [id, threads.length === list.threads.length ? list : { ...list, threads }]
      })),
    }))
  }

  // 每个 Agent 同时查两个项目。慢的 Agent 在补旧页时，其他 Agent 可以继续查后面的项目。
  async function withListSlot<T>(slots: TargetLists, targetId: string, cwd: string | null, agent: AgentKind, load: () => Promise<T>) {
    const queue: ListQueue = slots.agents.get(agent) ?? { active: 0, waiting: [] }
    slots.agents.set(agent, queue)
    if (queue.active >= 2) await new Promise<void>((resume) => queue.waiting.push({ cwd, resume }))
    else queue.active++
    slots.controller.signal.throwIfAborted()
    try {
      return await load()
    } finally {
      if (!slots.controller.signal.aborted) {
        // 用户可能在等待期间切了项目，按释放名额时的选中项提到队首。
        const { currentTargetId, currentCwd } = get()
        const priority = currentTargetId === targetId ? queue.waiting.findIndex((item) => item.cwd === currentCwd) : -1
        const next = priority > 0 ? queue.waiting.splice(priority, 1)[0] : queue.waiting.shift()
        if (next) next.resume()
        else if (--queue.active === 0) slots.agents.delete(agent)
      }
    }
  }

  async function loadThreadList(targetId: string, cwd: string | null, slots: TargetLists, showFirstPage: (threads: ThreadSummary[]) => void) {
    const { signal } = slots.controller
    const lists = await Promise.all(AGENTS.map((agent) => withListSlot(slots, targetId, cwd, agent, async () => {
      await probeAgent(targetId, agent)
      signal.throwIfAborted()
      if (agent === 'codex' && statusFor(targetId, agent)?.state !== 'unavailable') await ensureOpen(targetId, agent, false)
      const session = get().sessions[sessionKey(targetId, agent)]
      const status = statusFor(targetId, agent)
      if (status?.state !== 'ready' || !session?.opened) return { threads: [], error: null }
      const pages: ThreadSummary[][] = []
      const isCurrent = () => {
        const current = get().sessions[session.key]
        return current?.opened && current.openedConfig === session.openedConfig
      }
      try {
        await listThreads(session.rpc, cwd ?? undefined, undefined, {
          signal,
          ...(agent === 'codex' ? { pageSize: THREAD_LIST_PAGE_SIZE } : {}),
          onPage: (page) => {
            if (!isCurrent()) return
            const rows = toThreadSummaries(page, agent)
            pages.push(rows)
            if (pages.length === 1) showFirstPage(rows)
          },
        })
        if (!isCurrent()) return { threads: [], error: null }
        // onPage 已对每批去重后的记录生成摘要，合并各 Agent 时会统一排序。
        const threads = pages.length === 1 ? pages[0]! : pages.flat()
        void migrateLocalArchives(targetId, session, threads)
        return { threads, error: null }
      } catch (err) {
        if (!isCurrent()) return { threads: [], error: null }
        let threads = pages[0] ?? []
        if (isThreadListTimeout(err)) {
          // 超时只表示列表没读完。同一项目中，该 Agent 上次列出的对话仍可从侧栏打开。
          const cached = get().threadLists[threadListKey({ targetId, cwd })]?.threads.filter((row) => row.agent === agent) ?? []
          threads = refreshThreadOrder(cached, pages.flat(), { partial: true })
        }
        return { threads, error: t('{agent}：{detail}', { agent: agentLabel(agent), detail: friendlyError(err, t('加载对话列表失败')) }) }
      }
    })))
    return { threads: mergeThreadSummaries(lists.map(({ threads }) => threads)), error: lists.find(({ error }) => error)?.error ?? null }
  }

  /**
   * 只在本机记录的归档（旧版 Claude/pi，或目标机找不到历史时的 Codex）：补写到目标机，
   * 成功后清掉本地标记，手机端随之隐藏；目标机仍找不到时保留本地标记。
   */
  const migratingArchives = new Set<string>()
  async function migrateLocalArchives(targetId: string, session: { rpc: Parameters<typeof archiveThread>[0] }, threads: readonly ThreadSummary[]) {
    const prefs = useThreadPrefs.getState()
    for (const thread of threads) {
      const key = pendingSendKey({ targetId, agent: thread.agent, threadId: thread.id })
      if (!prefs.byTarget[targetId]?.hidden[threadKey(thread.agent, thread.id)] || migratingArchives.has(key)) continue
      migratingArchives.add(key)
      try {
        await archiveThread(session.rpc, thread.id)
        useThreadPrefs.getState().clearHidden(targetId, threadKey(thread.agent, thread.id))
      } catch {
        // 留着本地标记，下次加载列表再试；列表仍按本地标记隐藏。
      } finally {
        migratingArchives.delete(key)
      }
    }
  }

  async function archiveInactiveLocalThreads(days: number, isCurrent: () => boolean) {
    const targetId = 'local'
    await probeAgents(targetId)
    if (!isCurrent()) return
    const cutoff = Date.now() - days * 24 * HOUR_MS
    const changedDirectories = new Set<string>()
    await Promise.all(AGENTS.map(async (agent) => {
      if (agent === 'codex' && statusFor(targetId, agent)?.state !== 'unavailable') await ensureOpen(targetId, agent, false)
      const session = get().sessions[sessionKey(targetId, agent)]
      if (!session) return
      const isSessionCurrent = () => {
        const current = get().sessions[session.key]
        return isCurrent() && current?.opened && current.openedConfig === session.openedConfig &&
          current.openedConfig?.directory === configDirFor(targetId, agent)
      }
      if (!isSessionCurrent()) return
      try {
        const result = await listThreads(session.rpc)
        const threads = toThreadSummaries(result.data.filter((thread) => !thread.ephemeral && !thread.parentThreadId), agent)
        for (const thread of threads) {
          if (!isSessionCurrent()) break
          const chat = { targetId, agent, threadId: thread.id }
          const key = pendingSendKey(chat)
          const state = get()
          const prefs = useThreadPrefs.getState()
          if (!isInactiveForArchive(thread, prefs.byTarget[targetId], cutoff) || state.threadChanges.has(key) ||
            isMainChat(state, chat) || (state.openingThread && pendingSendKey(state.openingThread) === key) ||
            threadHasWork(chat) || Object.values(state.sideChats).some((side) => pendingSendKey(parentAddress(side)) === key)) continue
          setThreadChange(key, 'archive')
          try {
            await archiveThread(session.rpc, thread.id)
            changedDirectories.add(thread.cwd)
            removeFromThreadLists(chat)
            prefs.setArchived(targetId, agent, thread.id, true)
          } catch {
            // 单个会话归档失败时，下一轮检查会重新读取它的状态。
          } finally {
            setThreadChange(key, null)
          }
        }
      } catch {
        // Agent 离线或读取失败时保留会话，等下次检查。
      }
    }))
    for (const { targetId: listTarget, cwd } of Object.values(get().threadLists)) {
      if (listTarget === targetId && (cwd === null ? changedDirectories.size > 0 : changedDirectories.has(cwd))) {
        void get().refreshThreads({ targetId, cwd })
      }
    }
  }

  const actions: Pick<CodexState, 'refreshThreads' | 'listArchivedThreads' | 'restoreThread' | 'restoreProjectThreads' |
    'openThread' | 'loadEarlierHistory'> = {
    refreshThreads: (scope, options) => {
      const { targetId, cwd } = scope ?? { targetId: get().currentTargetId, cwd: get().currentCwd }
      if (!targetId) return Promise.resolve()
      const key = threadListKey({ targetId, cwd })
      const existing = threadListRequests.get(key)
      if (existing) return existing.request
      // 只有导航可复用刚成功刷完的列表，手动刷新、归档、通知和终端轮询照常读取。
      const list = get().threadLists[key]
      const recent = list && recentLists.get(list)
      const settings = useSettings.getState().settings.agents[targetId]
      if (options?.navigation && recent && recent.until > Date.now() && recent.settings === settings &&
          AGENTS.every((agent) => statusFor(targetId, agent)?.state === 'unavailable' || get().sessions[sessionKey(targetId, agent)]?.opened)) {
        return Promise.resolve()
      }
      const slots: TargetLists = threadListSlots.get(targetId) ?? { controller: new AbortController(), agents: new Map(), pending: 0 }
      slots.pending++
      threadListSlots.set(targetId, slots)
      const { signal } = slots.controller
      const update = (threads: ThreadSummary[], loading: boolean, error: string | null) => {
        set((state) => {
          const current = state.threadLists[key]
          const rows = reuseThreadSummaries(current?.threads ?? noThreads, threads)
          // 内容没变时不发新状态：Agent 终端运行时会定期刷新列表，每次都换引用会让侧栏整树重绘。
          if (current && current.threads === rows && current.loading === loading && current.error === error) return state
          return { threadLists: { ...state.threadLists, [key]: { targetId, cwd, threads: rows, loading, error } } }
        })
      }
      const since = removalSeq
      const request = Promise.resolve().then(async () => {
        if (signal.aborted) return
        const loaded = get().threadLists[key]
        // 后台刷新已正常加载的列表时保持 loading 为 false：每轮切一次会让侧栏与欢迎页整片重绘，打断终端输入。
        const showLoading = !(options?.quiet && loaded && !loaded.loading && loaded.error === null)
        update(loaded?.threads ?? noThreads, showLoading, null)
        try {
          // 各 Agent 就绪后各自读取首批会话，慢的探测不会挡住已经可用的列表。
          const probing = get().probeAgents(targetId)
          const listing = loadThreadList(targetId, cwd, slots, (page) => {
            const previous = get().threadLists[key]?.threads ?? noThreads
            update(refreshThreadOrder(previous, withoutRemoved(targetId, page, since), { partial: true }), showLoading, null)
          })
          const [{ threads, error }] = await Promise.all([listing, probing])
          if (signal.aborted) return
          const listed = withoutRemoved(targetId, threads, since)
          const merged = withLocalThreads(listed, localThreadsFor(targetId, listed), cwd)
          update(refreshThreadOrder(get().threadLists[key]?.threads ?? noThreads, merged), false, error)
          const complete = get().threadLists[key]
          if (!signal.aborted && complete && !error) recentLists.set(complete, { until: Date.now() + NAVIGATION_LIST_TTL_MS, settings })
        } catch (err) {
          if (signal.aborted) return
          update(get().threadLists[key]?.threads ?? noThreads, false, friendlyError(err, t('加载对话列表失败')))
        }
      }).finally(() => {
        if (threadListRequests.get(key)?.request === request) threadListRequests.delete(key)
        if (!signal.aborted && --slots.pending === 0) threadListSlots.delete(targetId)
        if (!threadListRequests.size) removedThreads.clear()
      })
      threadListRequests.set(key, { targetId, request })
      return request
    },

    listArchivedThreads: async (targetId, { cwd, signal, onProgress } = {}) => {
      const agents = AGENTS.filter((agent) => AGENT_CAPABILITIES[agent].archive)
      const pending = new Set(agents)
      const lists = new Map<AgentKind, ThreadSummary[]>()
      const snapshot = () => archivedThreadSummaries(mergeThreadSummaries([...lists.values()]), useThreadPrefs.getState().byTarget[targetId])
      const reportProgress = () => {
        if (!onProgress || signal?.aborted || pending.size === 0) return
        const pageEnds = new Set<string>()
        for (const agent of pending) {
          const last = lists.get(agent)?.at(-1)
          if (!last) return
          pageEnds.add(threadKey(agent, last.id))
        }
        // 归档页按更新时间降序返回。只显示排在所有未读页之前的对话，后续结果不会插到这些行上方。
        const rows = snapshot()
        const end = rows.findIndex(({ agent, id }) => pageEnds.has(threadKey(agent, id)))
        if (end >= 0) onProgress(rows.slice(0, end + 1))
      }
      const errors = await Promise.all(agents.map(async (agent) => {
        const key = sessionKey(targetId, agent)
        const agentError = (detail: string) => t('{agent}：{detail}', { agent: agentLabel(agent), detail })
        try {
          signal?.throwIfAborted()
          const opened = get().sessions[key]
          // 已打开的 Agent 可以直接查归档，避免等待其他 Agent 探测或启动。
          if (!opened?.opened || opened.openedConfig?.directory !== configDirFor(targetId, agent)) {
            await probeAgents(targetId)
            signal?.throwIfAborted()
            if (agent === 'codex' && statusFor(targetId, agent)?.state !== 'unavailable') await ensureOpen(targetId, agent)
          }
          const session = get().sessions[key]
          const status = statusFor(targetId, agent)
          if (!session?.opened || session.openedConfig?.directory !== configDirFor(targetId, agent)) {
            return status?.state === 'error' ? agentError(status.detail ?? t('未就绪')) : null
          }
          const isCurrent = () => {
            const current = get().sessions[key]
            return current?.opened && current.openedConfig === session.openedConfig &&
              current.openedConfig?.directory === configDirFor(targetId, agent)
          }
          try {
            await listThreads(session.rpc, cwd, undefined, {
              archived: true,
              ...(agent === 'codex' ? { pageSize: THREAD_LIST_PAGE_SIZE } : {}),
              signal,
              onPage: (page) => {
                if (!isCurrent()) return
                const threads = toThreadSummaries(page, agent)
                const previous = lists.get(agent)
                if (previous) {
                  for (const thread of threads) previous.push(thread)
                } else {
                  lists.set(agent, threads)
                  reportProgress()
                }
              },
            })
          } finally {
            if (!isCurrent()) lists.delete(agent)
          }
          return null
        } catch (error) {
          return signal?.aborted ? null : agentError(friendlyError(error, t('加载已归档对话失败')))
        } finally {
          pending.delete(agent)
          reportProgress()
        }
      }))
      return { threads: snapshot(), error: errors.find(Boolean) ?? null }
    },

    restoreThread,

    restoreProjectThreads: async (targetId, cwd, threads) => {
      const failures = new Map<string, string>()
      const paths = new Set<string | null>()
      for (const thread of threads) {
        try {
          await restoreThread(targetId, thread, { cwd, paths })
        } catch (error) {
          failures.set(threadKey(thread.agent, thread.id), friendlyError(error, t('恢复对话失败')))
        }
      }
      for (const path of paths) {
        // 正在读取的列表可能还没有本批次恢复的对话，读完后再刷新。
        const current = threadListRequests.get(threadListKey({ targetId, cwd: path }))
        if (current) void current.request.then(() => get().refreshThreads({ targetId, cwd: path }))
        else void get().refreshThreads({ targetId, cwd: path })
      }
      return failures
    },

    openThread: async (threadId, agent, options) => {
      const dock = useDock.getState()
      if (dock.view !== 'preview') dock.setView('chat')
      const state = get()
      const { currentTargetId: targetId, currentAgent, currentThreadId } = state
      if (!targetId) {
        set({ error: t('请先选择目标') })
        return
      }
      const picked = agent ?? currentAgent
      // 不提供对话的 Agent（如 Claude）的会话一律在终端打开；各处入口（列表、搜索、历史、派发）都经这里。
      if (!agentChatEnabled(picked, useSettings.getState().settings.agents[targetId]?.[picked])) {
        const cwd = state.currentCwd ?? threadCwd(state, targetId, picked, threadId)
        if (!cwd) {
          set({ error: t('请先选择项目') })
          return
        }
        // 终端模块依赖本 store，按需加载以免循环引用。
        const { openThreadInTerminal } = await import('../features/terminal/agentConversation')
        openThreadInTerminal(targetId, cwd, picked, threadId)
        return
      }
      const chat = { targetId, agent: picked, threadId }
      if (isOpeningChat(state, chat)) return
      const chatKey = pendingSendKey(chat)
      if (state.threadChanges.has(chatKey)) {
        set({ error: t('正在更新该对话，请稍后重试') })
        return
      }
      // 缓存命中时会立即渲染。普通切换从最新消息开始，只有重启自动续读才恢复旧锚点。
      if (!options?.restoreReadingPosition && !isMainChat(state, chat)) rememberReadingPosition(chatKey)
      const token = ++openThreadToken
      const isCurrent = () => token === openThreadToken
      const key = sessionKey(targetId, picked)
      const cached = state.sessions[key]
      const config = cached?.openedConfig
      const showCached = !!cached?.opened && !!config && config.directory === configDirFor(targetId, picked)
        && cached.state.threads[threadId]?.historyCursor !== undefined && loadedHistories.get(config)?.has(threadId)
      // A list click can select the conversation before connecting to the target.
      // Never display old messages from an unconfirmed session or configuration.
      const listed = !options?.restoreReadingPosition
        ? currentThreads(state).find(row => row.agent === picked && row.id === threadId) : undefined
      const showNow = showCached || !!listed
      const opening = listed && !showCached ? {
        ...chat, excerpt: threadPreviewText(listed), hideStale: !!cached?.state.threads[threadId]?.items.length,
      } : chat
      if (showCached) checkingCachedHistories.set(chatKey, token)
      else checkingCachedHistories.delete(chatKey)
      const isLatestCachedCheck = () => checkingCachedHistories.get(chatKey) === token
      const shouldLoad = () => isCurrent() || (isLatestCachedCheck() && !!get().pendingSends[chatKey]?.length)
      const previous = pendingSelection && isMainChat(state, pendingSelection.chat)
        ? pendingSelection.previous : { currentThreadId, currentAgent }
      pendingSelection = showNow ? { chat, previous } : undefined
      set({
        ...resetForNavigation(),
        ...(showNow ? { currentThreadId: threadId, currentAgent: picked } : previous),
        openingThread: opening, error: null, missingThread: null,
      })
      const timeout = new Error(t('打开对话超时，请检查目标连接后重试'))
      let stopWaiting: (() => void) | undefined
      let confirmed = false
      let timedOut = false
      let writerConflict = false
      let checkHistory: (() => boolean) | undefined
      const load = async (retry = false): Promise<void> => {
        const ready = await ensureOpen(targetId, picked, !retry)
        if (!shouldLoad()) return
        const session = get().sessions[key]
        if (!ready || !session?.openedConfig) {
          throw new Error(session?.openError ?? t('{agent} 未就绪', { agent: agentLabel(picked) }))
        }
        const config = session.openedConfig
        const isSameSession = () => {
          const live = get().sessions[key]
          return live?.opened && live.rpc === session.rpc && live.openedConfig === config
            && config.directory === configDirFor(targetId, picked)
        }
        const shouldRead = () => shouldLoad() && !!isSameSession()
        // 同一连接上已有正文时只核对最近几轮，仍由 resume 确认写入权。早期内容仅在两页相接时复用。
        const refreshRecent = !!showCached && config === cached?.openedConfig && !!session.state.threads[threadId]?.items.length
        checkHistory = shouldRead
        // Preview only on explicit navigation to a cold, idle conversation.
        // Never merge the preview into session state, even if the resume fails.
        if (config.historyPreview && !threadHasWork(chat) &&
          !showCached && !session.state.threads[threadId]?.items.length &&
          !historyRequests.has(chatKey) && listed?.previewAvailable) {
          void readHistoryPreview(session.rpc, threadId).then(preview => {
            if (!preview || !isCurrent() || !isSameSession() || get().openingThread !== opening ||
              historyRequests.get(chatKey)?.check !== shouldRead || threadHasWork(chat) || get().sessions[key]?.state.threads[threadId]?.items.length) return
            set({ openingThread: { ...opening, preview } })
          }).catch(() => {}) // Preview failures never block resume.
        }
        const { before, request } = resumeHistory(chatKey, session, threadId, refreshRecent, shouldRead)
        let result: Awaited<typeof request>
        try {
          result = await request
        } catch (err) {
          if (!shouldLoad()) return
          if (err === disconnected) {
            // 覆盖升级时旧 Server 可能在历史回包前就退出。只等已在进行的重连，不主动重拨或重发消息。
            if (!retry && isCurrent() && (useTargets.getState().states[targetId]?.state === 'ready' ||
              await restoreTargetConnection(targetId, false)) && isCurrent() && config.directory === configDirFor(targetId, picked) &&
              agentChatEnabled(picked, useSettings.getState().settings.agents[targetId]?.[picked])) return load(true)
            throw new Error(t('连接或配置目录已切换，请重新打开对话'))
          }
          if (!isSameSession()) throw new Error(t('连接或配置目录已切换，请重新打开对话'))
          throw err
        }
        if (!shouldLoad()) return
        if (!isSameSession()) throw new Error(t('连接或配置目录已切换，请重新打开对话'))
        if (result.thread?.id !== threadId) throw new Error(t('返回的对话与所选对话不一致，请重试'))
        const { readOnly } = result
        writerConflict = !!result.writerConflict
        patchSession(key, (value) => {
          const threadsAwaitingResume = new Set(value.threadsAwaitingResume)
          if (readOnly) threadsAwaitingResume.add(threadId)
          else threadsAwaitingResume.delete(threadId)
          return {
            ...value, threadsAwaitingResume,
            state: loadRecentThreadHistory(value.state, result.thread, result.earlier, before, { preserveEarlier: refreshRecent && !readOnly }),
          }
        })
        rememberHistory(config, threadId)
        confirmed = true
        if (writerConflict) {
          const message = t('对话被另一个 Codex 进程占用，当前可查看历史。释放对话后可再次发送')
          pausePending(chat, message)
          if (isCurrent()) set({ notice: message })
        }
        if (!isCurrent()) return
        set({ currentThreadId: threadId, currentAgent: picked, error: null })
        markThreadUnread(targetId, picked, threadId, false)
        // 清单只挂在发生变化的轮次上，首页没有时到更早的页里找。
        const view = get().sessions[key]?.state.threads[threadId]
        if (AGENT_CAPABILITIES[picked].historyPlan && view?.historyCursor && !view.plan) {
          void readEarlierPlan(session.rpc, threadId, view.historyCursor, () => isCurrent() && !!isSameSession()).then((plan) => {
            if (plan && isSameSession()) {
              patchSession(key, (value) => ({ ...value, state: applyEarlierPlan(value.state, threadId, plan) }))
            }
          })
        }
      }
      try {
        const targetState = useTargets.getState().states[targetId]?.state
        // 目标尚未就绪时，给连接、服务部署和指纹确认预留额外时间。
        const timeoutMs = OPEN_THREAD_TIMEOUT_MS + (targetState && targetState !== 'ready' ? TARGET_CONNECTION_TIMEOUT_MS : 0)
        const deadline = new Promise<never>((_, reject) => {
          // 连接部署有进度、历史还在传输时重新计时。单个请求由 CodexRpc 限制总时长。
          const timer = createProgressTimeout(timeoutMs, () => reject(timeout), Infinity)
          const offReceiving = on('target.receiving', (event) => { if (event.targetId === targetId) timer.extend() })
          const offState = useTargets.subscribe((next, previous) => {
            if (next.states[targetId] !== previous.states[targetId]) timer.extend()
          })
          stopWaiting = () => { timer.clear(); offReceiving(); offState() }
        })
        await Promise.race([load(), deadline])
      } catch (err) {
        timedOut = err === timeout
        const message = timedOut ? timeout.message : friendlyError(err, t('打开对话失败'))
        if (isLatestCachedCheck()) {
          patchSession(key, (session) => session.openedConfig === config && !session.threadsAwaitingResume.has(threadId)
            ? { ...session, threadsAwaitingResume: new Set([...session.threadsAwaitingResume, threadId]) }
            : session)
          pausePending(chat, message)
        }
        if (shouldLoad() && isThreadHistoryMissing(err)) {
          if (config) loadedHistories.get(config)?.delete(threadId)
          // 重试同一目标也打不开，改在主区常驻横幅里给出归档等下一步，不用会自动消失的 Toast。
          if (isCurrent()) set({ missingThread: { ...chat, title: chatTitle(get(), chat) } })
        } else if (isCurrent()) {
          set({ notice: message })
        }
      } finally {
        stopWaiting?.()
        if (timedOut && checkHistory && historyRequests.get(chatKey)?.check === checkHistory) historyRequests.delete(chatKey)
        const current = isCurrent()
        const latestCachedCheck = isLatestCachedCheck()
        if (latestCachedCheck) checkingCachedHistories.delete(chatKey)
        if (current) {
          // 超时后同一个 RPC 还可能回来，先作废，再恢复原对话和可写状态。
          if (timedOut) ++openThreadToken
          pendingSelection = undefined
          set((latest) => ({ openingThread: null, ...(!confirmed && showNow && isMainChat(latest, chat) ? previous : {}) }))
        }
        if ((current || latestCachedCheck) && confirmed && !writerConflict) void flushPending(chat)
      }
    },

    loadEarlierHistory: async (beforeApply, sideKey) => {
      const visibleChat = (state: CodexState) => {
        if (sideKey === undefined) {
          const { currentTargetId: targetId, currentAgent: agent, currentThreadId: threadId } = state
          return targetId && threadId ? { targetId, agent, threadId } : undefined
        }
        const side = state.sideChats[sideKey]
        if (currentSideKey(state) !== sideKey || !side?.open || side.expired || !side.threadId) return
        return { targetId: side.targetId, agent: side.agent, threadId: side.threadId }
      }
      const state = get()
      const chat = visibleChat(state)
      if (!chat || isOpeningChat(state, chat)) return
      const { targetId, agent, threadId } = chat
      const key = sessionKey(targetId, agent)
      const session = state.sessions[key]
      const cursor = session?.state.threads[threadId]?.historyCursor
      if (!session || !cursor) return
      const token = openThreadToken
      const isCurrent = () => {
        const state = get()
        const latest = visibleChat(state)
        const current = state.sessions[key]
        return token === openThreadToken && latest?.threadId === threadId && latest.targetId === targetId && latest.agent === agent &&
          current?.rpc === session.rpc && current.state.threads[threadId]?.historyCursor === cursor
      }
      try {
        const page = await readThreadHistoryPage(session.rpc, threadId, cursor, isCurrent)
        if (!isCurrent()) return
        beforeApply()
        patchSession(key, (value) => ({ ...value, state: prependThreadHistory(value.state, threadId, page) }))
      } catch (error) {
        if (isCurrent()) throw error
      }
    },

  }

  return {
    actions, rememberHistory, resetThreadLists, setThreadChange, rememberLocalThread, refreshThreadListsFor, removeFromThreadLists, archiveInactiveLocalThreads, onThreadUnarchived,
    checkingCachedHistory: (chat: ChatAddress) => checkingCachedHistories.has(pendingSendKey(chat)),
    threadNavigationToken: () => openThreadToken,
    invalidateThreadNavigation: () => {
      ++openThreadToken
      pendingSelection = undefined
    },
  }
}
