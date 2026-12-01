import {
  AGENT_CAPABILITIES, applyEarlierPlan, archiveThread, isCodexHistoryMissing, isOversizeHistoryResponse, listThreads,
  loadRecentThreadHistory, openThreadHistory, prependThreadHistory, projectPathKey, readEarlierPlan,
  readThreadHistoryPage, t, THREAD_LIST_PAGE_SIZE,
} from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { friendlyError, isActiveWriterError } from '../lib/errors'
import {
  mergeThreadSummaries, refreshThreadOrder, threadKey, toThreadSummaries, withLocalThreads,
  type ThreadSummary,
} from '../lib/threads'
import { archivedThreadSummaries, isInactiveForArchive } from '../lib/threadPrefs'
import { agentLabel, AGENTS, sessionKey } from '../lib/agents'
import { useDock } from './dock'
import { useThreadPrefs } from './threadPrefs'
import { markThreadUnread } from './unreadSync'
import {
  isMainChat, noThreads, parentAddress, pendingSendKey, threadListKey, type ChatAddress, type CodexState,
  type CodexStore,
} from './codexState'
import type { createCodexSessions } from './codexSessions'
// 旧版 server 会丢弃超长回包，请求永远等不到响应；超时后释放“打开中”并允许重试。
const OPEN_THREAD_TIMEOUT_MS = 30_000
const HOUR_MS = 60 * 60 * 1000

export function createCodexThreads({ get, set }: CodexStore, {
  sessions, changingParentThreads, clearAllDrafts, threadHasWork, pausePending, flushPending,
}: {
  sessions: Pick<ReturnType<typeof createCodexSessions>, 'configDirFor' | 'ensureOpen' | 'patchSession' | 'probeAgents' |
    'requireThreadSession' | 'statusFor'>
  changingParentThreads: Set<string>
  clearAllDrafts: () => void
  threadHasWork: (chat: ChatAddress) => boolean
  pausePending: (chat: ChatAddress, error: string) => void
  flushPending: (chat: ChatAddress) => Promise<void>
}) {
  const { configDirFor, ensureOpen, patchSession, probeAgents, requireThreadSession, statusFor } = sessions
  const threadListRequests = new Map<string, Promise<void>>()
  const threadListSlots = new Map<string, { active: number; waiting: Array<() => void> }>()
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
  /** 记下本地新建的会话，并立即插入已加载的匹配列表；不等 probe + thread/list 往返，侧栏马上可见。 */
  const rememberLocalThread = (key: string, targetId: string, summary: ThreadSummary) => {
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

  function removeFromThreadLists({ targetId, agent, threadId }: ChatAddress) {
    localThreads.delete(pendingSendKey({ targetId, agent, threadId }))
    set((state) => ({
      threadLists: Object.fromEntries(Object.entries(state.threadLists).map(([id, list]) => {
        if (list.targetId !== targetId) return [id, list]
        const threads = list.threads.filter((thread) => thread.id !== threadId || thread.agent !== agent)
        return [id, threads.length === list.threads.length ? list : { ...list, threads }]
      })),
    }))
  }

  async function loadThreadList(targetId: string, cwd: string | undefined, showFirstPage: (threads: ThreadSummary[]) => void) {
    const lists = await Promise.all(AGENTS.map(async (agent) => {
      if (agent === 'codex' && statusFor(targetId, agent)?.state !== 'unavailable') await ensureOpen(targetId, agent)
      const session = get().sessions[sessionKey(targetId, agent)]
      const status = statusFor(targetId, agent)
      if (status?.state !== 'ready' || !session?.opened) return { threads: [], error: null }
      let firstPage: ThreadSummary[] = []
      try {
        const result = await listThreads(session.rpc, cwd, undefined, {
          ...(agent === 'codex' ? { pageSize: THREAD_LIST_PAGE_SIZE } : {}),
          onPage: (page) => {
            if (firstPage.length || get().sessions[session.key]?.openedConfig !== session.openedConfig) return
            firstPage = toThreadSummaries(page, agent)
            showFirstPage(firstPage)
          },
        })
        const current = get().sessions[session.key]
        const threads = current?.opened && current.openedConfig === session.openedConfig ? toThreadSummaries(result, agent) : []
        void migrateLocalArchives(targetId, session, threads)
        return { threads, error: null }
      } catch (err) {
        return { threads: firstPage, error: t('{agent}：{detail}', { agent: agentLabel(agent), detail: friendlyError(err, t('加载对话列表失败')) }) }
      }
    }))
    return { threads: mergeThreadSummaries(lists.map(({ threads }) => threads)), error: lists.find(({ error }) => error)?.error ?? null }
  }

  /**
   * 只在本机记录的归档（旧版 Claude/pi，或目标机找不到历史时的 Codex）：补写到目标机，
   * 成功后清掉本地标记，手机端随之隐藏；目标机仍找不到时保留本地标记。
   */
  const migratingArchives = new Set<string>()
  function threadTitle({ targetId, agent, threadId }: ChatAddress): string | null {
    const local = useThreadPrefs.getState().byTarget[targetId]?.names[threadKey(agent, threadId)]
    if (local) return local
    for (const list of Object.values(get().threadLists)) {
      if (list.targetId !== targetId) continue
      const found = list.threads.find((thread) => thread.agent === agent && thread.id === threadId)
      if (found) return found.title
    }
    return null
  }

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
      if (agent === 'codex' && statusFor(targetId, agent)?.state !== 'unavailable') await ensureOpen(targetId, agent)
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
          if (!isInactiveForArchive(thread, prefs.byTarget[targetId], cutoff) || changingParentThreads.has(key) ||
            isMainChat(state, chat) || (state.openingThread && pendingSendKey(state.openingThread) === key) ||
            threadHasWork(chat) || Object.values(state.sideChats).some((side) => pendingSendKey(parentAddress(side)) === key)) continue
          changingParentThreads.add(key)
          try {
            await archiveThread(session.rpc, thread.id)
            changedDirectories.add(thread.cwd)
            removeFromThreadLists(chat)
            prefs.setArchived(targetId, agent, thread.id, true)
          } catch {
            // 单个会话归档失败时，下一轮检查会重新读取它的状态。
          } finally {
            changingParentThreads.delete(key)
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

  const actions: Pick<CodexState, 'refreshThreads' | 'listArchivedThreads' | 'restoreThread' | 'openThread' | 'loadEarlierHistory'> = {
    refreshThreads: (scope) => {
      const { targetId, cwd } = scope ?? { targetId: get().currentTargetId, cwd: get().currentCwd }
      if (!targetId) return Promise.resolve()
      const key = threadListKey({ targetId, cwd })
      const existing = threadListRequests.get(key)
      if (existing) return existing
      const update = (threads: ThreadSummary[], loading: boolean, error: string | null) => {
        set((state) => ({
          threadLists: { ...state.threadLists, [key]: { targetId, cwd, threads, loading, error } },
        }))
      }
      const request = Promise.resolve().then(async () => {
        update(get().threadLists[key]?.threads ?? noThreads, true, null)
        // 同一目标多个项目同时展开时，限制查历史的并发，给进行中的对话留出带宽。
        const slots = threadListSlots.get(targetId) ?? { active: 0, waiting: [] }
        threadListSlots.set(targetId, slots)
        if (slots.active >= 2) await new Promise<void>((resolve) => slots.waiting.push(resolve))
        else slots.active++
        try {
          await get().probeAgents(targetId)
          const { threads, error } = await loadThreadList(targetId, cwd ?? undefined, (page) => {
            const previous = get().threadLists[key]?.threads ?? noThreads
            update(refreshThreadOrder(previous, mergeThreadSummaries([page, previous])), true, null)
          })
          const merged = withLocalThreads(threads, localThreadsFor(targetId, threads), cwd)
          update(refreshThreadOrder(get().threadLists[key]?.threads ?? noThreads, merged), false, error)
        } catch (err) {
          update(get().threadLists[key]?.threads ?? noThreads, false, friendlyError(err, t('加载对话列表失败')))
        } finally {
          const next = slots.waiting.shift()
          if (next) next()
          else if (--slots.active === 0) threadListSlots.delete(targetId)
        }
      }).finally(() => { threadListRequests.delete(key) })
      threadListRequests.set(key, request)
      return request
    },

    listArchivedThreads: async (targetId, { signal, onProgress } = {}) => {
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
            await listThreads(session.rpc, undefined, undefined, {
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

    restoreThread: async (targetId, { agent, id: threadId, cwd }) => {
      const key = pendingSendKey({ targetId, agent, threadId })
      if (changingParentThreads.has(key)) throw new Error(t('正在更新该对话，请稍后重试'))
      changingParentThreads.add(key)
      try {
        const session = await requireThreadSession(targetId, agent)
        await session.rpc.request('thread/unarchive', { threadId })
        useThreadPrefs.getState().setArchived(targetId, agent, threadId, false)
        refreshThreadListsFor(targetId, agent, threadId, cwd)
      } finally {
        changingParentThreads.delete(key)
      }
    },

    openThread: async (threadId, agent) => {
      useDock.getState().setView('chat')
      const { currentTargetId: targetId, currentAgent, openingThread } = get()
      if (!targetId) {
        set({ error: t('请先选择目标') })
        return
      }
      const picked = agent ?? currentAgent
      if (openingThread?.targetId === targetId && openingThread.agent === picked && openingThread.threadId === threadId) return
      const chat = { targetId, agent: picked, threadId }
      if (changingParentThreads.has(pendingSendKey(chat))) {
        set({ error: t('正在更新该对话，请稍后重试') })
        return
      }
      const token = ++openThreadToken
      const isCurrent = () => token === openThreadToken
      const key = sessionKey(targetId, picked)
      clearAllDrafts()
      set({ openingThread: chat, error: null, missingThread: null })
      const timeout = new Error(t('打开对话超时，请检查目标连接后重试'))
      let timer: ReturnType<typeof setTimeout> | undefined
      const load = async (): Promise<void> => {
        const ready = await ensureOpen(targetId, picked)
        if (!isCurrent()) return
        const session = get().sessions[key]
        if (!ready || !session) {
          // 界面仍停在原对话，报错写进输入框会让原对话也显示这条错误。
          set({ notice: session?.openError ?? t('{agent} 未就绪', { agent: agentLabel(picked) }) })
          return
        }
        const before = session.state.threads[threadId]
        let result: Awaited<ReturnType<typeof openThreadHistory>>
        let readOnly = false
        let writerConflict = false
        try {
          result = await openThreadHistory(session.rpc, threadId, 'resume', isCurrent)
        } catch (err) {
          if (!isCurrent()) return
          if (picked !== 'codex' || isOversizeHistoryResponse(err)) throw err
          readOnly = true
          writerConflict = isActiveWriterError(err)
          result = await openThreadHistory(session.rpc, threadId, 'read', isCurrent)
        }
        if (!isCurrent()) return
        if (result.thread?.id !== threadId) throw new Error(t('返回的对话与所选对话不一致，请重试'))
        patchSession(key, (value) => {
          const threadsAwaitingResume = new Set(value.threadsAwaitingResume)
          if (readOnly) threadsAwaitingResume.add(threadId)
          else threadsAwaitingResume.delete(threadId)
          return {
            ...value, threadsAwaitingResume,
            state: loadRecentThreadHistory(value.state, result.thread, result.earlier, before),
          }
        })
        set({ currentThreadId: threadId, currentAgent: picked, error: null })
        markThreadUnread(targetId, picked, threadId, false)
        // 清单只挂在发生变化的轮次上，首页没有时到更早的页里找。
        if (AGENT_CAPABILITIES[picked].historyPlan && result.earlier && !get().sessions[key]?.state.threads[threadId]?.plan) {
          const isSameSession = () => get().sessions[key]?.rpc === session.rpc
          void readEarlierPlan(session.rpc, threadId, result.earlier, isSameSession).then((plan) => {
            if (plan && isSameSession()) {
              patchSession(key, (value) => ({ ...value, state: applyEarlierPlan(value.state, threadId, plan) }))
            }
          })
        }
        if (writerConflict) {
          const message = t('对话被另一个 Codex 进程占用，当前可查看历史。释放对话后可再次发送')
          pausePending(chat, message)
          set({ notice: message })
        } else {
          void flushPending(chat)
        }
      }
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeout), OPEN_THREAD_TIMEOUT_MS)
        })
        await Promise.race([load(), deadline])
      } catch (err) {
        if (isCurrent() && picked === 'codex' && isCodexHistoryMissing(err)) {
          // 重试同一目标也打不开，改在主区常驻横幅里给出归档等下一步，不用会自动消失的 Toast。
          set({ missingThread: { ...chat, title: threadTitle(chat) }, openingThread: null })
        } else if (isCurrent()) {
          set({ notice: err === timeout ? timeout.message : friendlyError(err, t('打开对话失败')), openingThread: null })
          // 迟到的回包不能再切换到这条会话。
          if (err === timeout) ++openThreadToken
        }
      } finally {
        clearTimeout(timer)
        if (isCurrent()) set({ openingThread: null })
      }
    },

    loadEarlierHistory: async (beforeApply) => {
      const { currentTargetId, currentAgent, currentThreadId, sessions } = get()
      if (!currentTargetId || !currentThreadId) return
      const key = sessionKey(currentTargetId, currentAgent)
      const session = sessions[key]
      const cursor = session?.state.threads[currentThreadId]?.historyCursor
      if (!session || !cursor) return
      const token = openThreadToken
      const isCurrent = () => {
        const state = get()
        const current = state.sessions[key]
        return token === openThreadToken && state.currentThreadId === currentThreadId && current?.rpc === session.rpc &&
          current.state.threads[currentThreadId]?.historyCursor === cursor
      }
      try {
        const page = await readThreadHistoryPage(session.rpc, currentThreadId, cursor, isCurrent)
        if (!isCurrent()) return
        beforeApply()
        patchSession(key, (value) => ({ ...value, state: prependThreadHistory(value.state, currentThreadId, page) }))
      } catch (error) {
        if (isCurrent()) throw error
      }
    },

  }

  return {
    actions, rememberLocalThread, refreshThreadListsFor, removeFromThreadLists, archiveInactiveLocalThreads,
    threadNavigationToken: () => openThreadToken,
    invalidateThreadNavigation: () => { ++openThreadToken },
  }
}
