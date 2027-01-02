import { agentChatEnabled } from '@qn/protocol'
import { create } from 'zustand'
import {
  AGENT_CAPABILITIES, applyBackgroundTaskList, approvalResponse, archiveThread, clearDraftThread, DRAFT_THREAD_ID,
  CodexRpcError, completedPlanExit, deleteThread, forkThread, interruptTurnIdOf, isActiveThread, listBackgroundTasks, loadThread,
  openThreadHistory, rewindFiles, sessionStatus, setThreadName, stopBackgroundTask, t, userAnswerResponse, type ApprovalView,
  type RequestId, type ServerNotification,
} from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { friendlyError } from '../lib/errors'
import { isThreadInProgress, threadKey, type ThreadSummary } from '../lib/threads'
import { DEFAULT_AGENT, sessionKey } from '../lib/agents'
import {
  emptyAccessMemory, inheritBranchAccess, leavePlanMode, rememberAccessMode, resetDraftAccess, sessionAccessOptions,
} from '../features/access/accessModel'
import { releaseThreadTerminals } from '../features/terminal/dockState'
import { useSettings } from '../features/settings/settingsStore'
import { useDock } from './dock'
import { useModels } from './models'
import { isCwdUntrusted } from './projectTrust'
import { useThreadPrefs } from './threadPrefs'
import { readingThread } from '../features/agentctl/viewingConversation'
import { markThreadUnread } from './unreadSync'
import {
  currentChatKey, currentSideChat, currentSideKey, currentThreads, draftTranslationKey, failureFor, forkedThreadTitle, isMainChat, isOpeningChat,
  parentAddress, pendingSendKey, threadCwd, threadListFor, type ChatAddress, type CodexState,
  type TargetSession, type ThreadRemovalFailure, type ThreadRemovalOptions,
} from './codexState'
import { createCodexSessions } from './codexSessions'
import { createCodexThreads } from './codexThreads'
import { createCodexSideChats } from './codexSideChats'
import { createCodexSending } from './codexSending'

export type { SendMode } from '@qn/codex-client'
export type { PendingDraftThread } from './codexState'
export {
  composerDraftKey, currentChatKey, currentSideApprovals, currentSideChat, currentSideKey, currentThreadApprovals,
  currentThreads, isMainChat, pendingDraftFor, pendingSendKey, runningSideKey, sideChatActivity, sideChatStatus, sideKeysOf, threadListFor,
} from './codexState'

export const useCodex = create<CodexState>((set, get) => {
  const sessions = createCodexSessions({ get, set }, {
    onNotification: onSessionNotification,
    resetThreadLists: (targetId) => threads.resetThreadLists(targetId),
    expireSides: (targetId, agent) => expireSides(targetId, agent),
    flushPending: (chat) => flushPending(chat),
    pausePending: (chat, message) => sending.pausePending(chat, message),
    archiveInactiveLocalThreads: (days, isCurrent) => archiveInactiveLocalThreads(days, isCurrent),
  })
  const { patchSession, ensureOpen, defaultFor, configDirFor, probeAgents, interruptFor, requireThreadSession, withSession, init } = sessions
  const submitting = new Set<string>()
  const threads = createCodexThreads({ get, set }, {
    sessions, resetForNavigation,
    threadHasWork: (chat) => sending.threadHasWork(chat),
    pausePending: (chat, error) => sending.pausePending(chat, error),
    flushPending: (chat) => sending.flushPending(chat),
  })
  const { setThreadChange, refreshThreadListsFor, removeFromThreadLists, archiveInactiveLocalThreads,
    onThreadUnarchived, threadNavigationToken, invalidateThreadNavigation } = threads
  const sides = createCodexSideChats({ get, set }, {
    sessions, submitting,
    interruptAndWait: async (session, threadId, turnId, mode) => { await sending.interruptAndWait(session, threadId, turnId, mode) },
    updatePending: (chat, update) => sending.updatePending(chat, update),
    pausePending: (chat, error) => sending.pausePending(chat, error),
    inheritThreadPrefs: (source, threadId) => sending.inheritThreadPrefs(source, threadId),
  })
  const { patchSide, expireSides, dropSide, sideHasWork } = sides
  const sending = createCodexSending({ get, set }, { sessions, threads, sides, submitting })
  const { threadHasWork, flushPending } = sending

  function onSessionNotification({ key, targetId, agent, rpc }: TargetSession, notification: ServerNotification) {
    if (notification.method === 'thread/closed') expireSides(targetId, agent, notification.params.threadId)
    // Claude 和 pi 的会话进程就绪后会广播新的模型表，替换先前的别名或缓存。
    if ((notification as { method: string }).method === 'qingcode/models/updated' && get().sessions[key]?.opened) {
      void useModels.getState().load(targetId, agent, rpc, true)
    }
    sending.observeSteerNotification({ targetId, agent }, notification)
    // 等工具结果确认计划已获批准，再同步访问模式。
    const planExit = completedPlanExit(notification)
    if (planExit) {
      const exitKey = JSON.stringify([key, planExit.threadId, planExit.itemId])
      if (!handledPlanExits.has(exitKey)) {
        handledPlanExits.add(exitKey)
        exitPlanMode({ targetId, agent, threadId: planExit.threadId })
      }
    }
    // 归档状态存在目标机上：手机或其他窗口归档/恢复后，这里同步移出或刷新列表。
    if (notification.method === 'thread/archived') removeFromThreadLists({ targetId, agent, threadId: notification.params.threadId })
    if (notification.method === 'thread/unarchived') onThreadUnarchived(targetId, agent, notification.params.threadId)
    if (notification.method === 'turn/completed' && notification.params?.threadId && notification.params.turn) {
      const chat = { targetId, agent, threadId: notification.params.threadId }
      const state = get()
      if (state.sessions[key]?.state.threads[chat.threadId]?.status !== 'running') {
        if (!readingThread(state, chat)) {
          // 新版 daemon 会自行标记并广播；这里仅本地补记，兼容旧版 daemon。
          useThreadPrefs.getState().setUnread(targetId, threadKey(agent, chat.threadId), true)
        } else {
          // daemon 在 turn 完成时已标记未读；正在查看就回写已读，手机端随之同步。
          markThreadUnread(targetId, agent, chat.threadId, false)
        }
        sending.turnFinished(chat, notification.params.turn.status === 'completed')
      }
    }
    if (
      notification.method === 'turn/completed' ||
      notification.method === 'thread/started' ||
      notification.method === 'thread/name/updated'
    ) {
      const params = notification.params
      if ('thread' in params) refreshThreadListsFor(targetId, agent, params.thread.id, params.thread.cwd)
      else refreshThreadListsFor(targetId, agent, params.threadId)
    }
  }

  /** 只提交当前可见会话里仍未决的请求，收到 Agent 确认后由会话 reducer 移除卡片。 */
  const replyServerRequest = async (chat: ChatAddress, requestId: RequestId, build: (approval: ApprovalView) => unknown): Promise<boolean> => {
    const state = get()
    const main = isMainChat(state, chat)
    const side = currentSideChat(state)
    const inSide = side?.open && !side.expired && !side.ending && side.targetId === chat.targetId
      && side.agent === chat.agent && side.threadId === chat.threadId
    // 旧卡片可能在切换会话后才触发事件，审批仍须来自当前可见会话。
    if (state.openingThread || (!main && !inSide)) return false

    const sideKey = currentSideKey(state)
    const report = (error: string | null) => {
      if (main) {
        if (isMainChat(get(), chat) && !get().openingThread) set({ error })
      } else if (get().sideChats[sideKey]?.threadId === chat.threadId) {
        patchSide(sideKey, { error })
      }
    }
    const key = sessionKey(chat.targetId, chat.agent)
    const session = state.sessions[key]
    const approval = session?.state.threads[chat.threadId]?.pendingApprovals.find((item) => item.requestId === requestId)
    if (!session || !approval) {
      report(t('该审批请求已失效'))
      return false
    }
    if (session.approvalSubmissions?.has(requestId)) return false
    const token = Symbol()
    patchSession(key, (current) => ({
      ...current,
      approvalSubmissions: new Map(current.approvalSubmissions).set(requestId, { threadId: chat.threadId, token }),
    }))
    report(null)
    try {
      await session.transport.respond(requestId, build(approval))
      return true
    } catch (err) {
      const current = get().sessions[key]
      const submissions = current?.approvalSubmissions
      const active = submissions?.get(requestId)
      if (submissions && active?.token === token) {
        const remaining = new Map(submissions)
        remaining.delete(requestId)
        patchSession(key, (current) => ({ ...current, approvalSubmissions: remaining.size ? remaining : undefined }))
      }
      // 重连可能先释放提交状态，再返回发送失败。仍是原卡片时应给出错误提示。
      if ((!active || active.token === token) && current?.state.threads[chat.threadId]?.pendingApprovals.includes(approval)) {
        report(friendlyError(err, t('提交审批失败')))
      }
      return false
    }
  }

  /** 已处理的退出计划模式条目，避免重放通知后覆盖用户的新选择。 */
  const handledPlanExits = new Set<string>()
  const exitPlanMode = (chat: ChatAddress) => set((state) => {
    const access = leavePlanMode(state.access, chat)
    return access === state.access ? state : { access }
  })

  /** 草稿占位与导航一次更新。没有占位时不复制已打开的各 Agent 的对话表。 */
  function resetForNavigation() {
    useModels.getState().clearDraftPrefs()
    const state = get()
    let sessions: CodexState['sessions'] | undefined
    for (const [key, session] of Object.entries(state.sessions)) {
      if (!session.state.threads[DRAFT_THREAD_ID]) continue
      const next = clearDraftThread(session.state)
      if (next === session.state) continue
      sessions ??= { ...state.sessions }
      sessions[key] = { ...session, state: next }
    }
    return {
      draftTerminalScope: undefined,
      sessions: sessions ?? state.sessions,
      access: resetDraftAccess(state.access),
      draftAgentExplicit: false,
      composerDraftRevision: state.composerDraftRevision + 1,
    }
  }

  async function removeParentThread(
    chat: ChatAddress,
    action: 'archive' | 'delete',
    { batch, allowRunning = false, closeTerminal }: {
      batch?: { cwd: string; thread: ThreadSummary; refreshCwds: Set<string | null> }
      allowRunning?: boolean
      closeTerminal?: () => Promise<void>
    } = {},
  ): Promise<ThreadRemovalFailure | null> {
    const { targetId, agent, threadId } = chat
    const key = pendingSendKey(chat)
    if (get().threadChanges.has(key)) return { message: t('正在更新该对话，请稍后重试'), notice: true }
    if (isOpeningChat(get(), chat)) {
      return { message: t('请等待对话打开后重试'), notice: true }
    }
    const hasWork = () => {
      const state = get()
      const view = state.sessions[sessionKey(targetId, agent)]?.state.threads[threadId]
      if (allowRunning) {
        // 单个会话经用户确认后可移除，仍须保留未发出的消息。
        return submitting.has(key) || !!state.pendingSends[key]?.length ||
          !!view?.items.some((item) => item.kind === 'user' && item.pendingSteer)
      }
      if (threadHasWork(chat)) return true
      if (!batch) return false
      const entry = threadListFor(state, targetId, batch.cwd)?.threads.find((thread) => thread.id === threadId && thread.agent === agent)
      return isThreadInProgress(entry ?? batch.thread, view)
    }
    const busyMessage = allowRunning ? t('请先处理待发送的消息') : t('请先停止对话并处理审批或排队消息')
    if (hasWork()) return { message: busyMessage, notice: true }
    const sides = Object.entries(get().sideChats).filter(([, side]) => !side.forked && pendingSendKey(parentAddress(side)) === key)
    if (sides.some(([, side]) => sideHasWork(side))) {
      return { message: t('请先停止侧聊并处理审批或排队消息'), notice: true }
    }
    setThreadChange(key, action)
    try {
      // 等终端停止写入再归档或删除。关闭失败时保留会话。
      if (closeTerminal) {
        try {
          await closeTerminal()
        } catch (error) {
          return { message: friendlyError(error, t('关闭终端失败')), notice: true }
        }
      }
      const session = await requireThreadSession(targetId, agent)
      if (hasWork()) throw new Error(busyMessage)
      if (action === 'delete' && allowRunning && agent === 'claude') {
        // Claude SDK 删除前要求轮次停止。侧栏会话可能只加载过列表，必要时从目标读取进行中的轮次。
        const cached = get().sessions[session.key]?.state.threads[threadId]
        const turnId = interruptTurnIdOf(cached) || (await openThreadHistory(session.rpc, threadId, 'read'))
          .thread.turns.findLast((turn) => turn.status === 'inProgress')?.id
        if (turnId) await sending.interruptAndWait(session, threadId, turnId, 'end')
      }
      // Claude 与 pi 的归档也由目标机 server 记录（archiveStore），与 Codex 一样电脑和手机同步。
      for (const [sideKey] of sides) {
        const side = get().sideChats[sideKey]
        if (!side?.threadId || side.expired) continue
        if (sideHasWork(side)) throw new Error(t('请先停止侧聊并处理审批或排队消息'))
        await session.rpc.request('thread/unsubscribe', { threadId: side.threadId })
        patchSide(sideKey, { expired: true, error: t('侧聊已结束，可重新开始。') })
      }
      if (hasWork()) throw new Error(busyMessage)
      await (action === 'archive' ? archiveThread : deleteThread)(session.rpc, threadId)
      releaseThreadTerminals(targetId, agent, threadId)
      for (const [sideKey, side] of sides) dropSide(sideKey, side)
      for (const [sideKey, side] of Object.entries(get().sideChats)) {
        if (side.forked && side.targetId === targetId && side.agent === agent && (side.parentThreadId === threadId || side.threadId === threadId)) {
          dropSide(sideKey, side)
        }
      }
      // 未接回的侧聊记录只在本机，主聊或分支移除后一并清掉。
      useThreadPrefs.getState().dropSideBranches(targetId, agent, threadId)
      if (action === 'archive') useThreadPrefs.getState().setArchived(targetId, agent, threadId, true)
      // 当前会话被移除后回到草稿态，其他主机或会话保持打开。
      if (isMainChat(get(), chat)) set({ currentThreadId: null, currentAgent: defaultFor(targetId), draftAgentExplicit: false })
      refreshThreadListsFor(targetId, agent, threadId, batch?.cwd, batch?.refreshCwds)
      removeFromThreadLists(chat)
      return null
    } catch (error) {
      return { message: friendlyError(error, action === 'archive' ? t('归档失败') : t('删除失败')) }
    } finally {
      setThreadChange(key, null)
    }
  }

  async function removeThread(threadId: string, agent: AgentKind, action: 'archive' | 'delete',
    options?: ThreadRemovalOptions,
  ): Promise<boolean> {
    const targetId = options?.targetId ?? get().currentTargetId
    if (!targetId) {
      set({ error: t('请先选择目标') })
      return false
    }
    const chat = { targetId, agent, threadId }
    const failure = await removeParentThread(chat, action, options)
    if (!failure) return true
    set((state) => failure.notice ? { notice: failure.message } : failureFor(state, chat, failure.message))
    return false
  }

  return {
    sessions: {},
    agents: {},
    currentTargetId: null,
    currentCwd: null,
    currentThreadId: null,
    currentAgent: DEFAULT_AGENT,
    draftAgentExplicit: false,
    threadLists: {},
    threadChanges: new Map(),
    sending: false,
    sendingMessage: null,
    access: emptyAccessMemory,
    composerDraftRevision: 0,
    pendingSends: {},
    compacting: {},
    error: null,
    notice: null,
    sideChats: {},
    activeSides: {},

    openingThread: null,
    missingThread: null,

    init,
    ...threads.actions,
    ...sides.actions,
    ...sending.actions,

    setContext: (targetId, cwd, refresh = false) => {
      invalidateThreadNavigation()
      set({
        ...resetForNavigation(),
        currentTargetId: targetId,
        currentCwd: cwd,
        currentThreadId: null,
        openingThread: null,
        missingThread: null,
        currentAgent: targetId ? defaultFor(targetId) : DEFAULT_AGENT,
        error: null,
      })
      if (refresh && targetId) void get().refreshThreads(undefined, { navigation: true, quiet: true })
    },

    ensureOpen,
    probeAgents,

    defaultAgentFor: (targetId) => defaultFor(targetId),

    startDraft: (agent) => {
      const dock = useDock.getState()
      if (dock.view !== 'preview') dock.setView('chat')
      invalidateThreadNavigation()
      const { currentTargetId: targetId, currentAgent } = get()
      // 显式指定的普通草稿可直接编辑。默认项走终端时，欢迎页提供启动入口。
      const picked = agent && agentChatEnabled(agent, targetId ? useSettings.getState().settings.agents[targetId]?.[agent] : undefined) ? agent : undefined
      set({
        ...resetForNavigation(),
        currentThreadId: null,
        openingThread: null,
        missingThread: null,
        currentAgent: picked ?? (targetId ? defaultFor(targetId) : AGENT_CAPABILITIES[currentAgent].chat ? currentAgent : DEFAULT_AGENT),
        draftAgentExplicit: picked !== undefined,
        error: null,
      })
    },

    setDraftAgent: (agent) => {
      set((state) => {
        if (state.currentThreadId || state.sending || !agentChatEnabled(agent, state.currentTargetId ? useSettings.getState().settings.agents[state.currentTargetId]?.[agent] : undefined)) return state
        if (state.currentAgent === agent) return state.draftAgentExplicit ? state : { draftAgentExplicit: true }
        return { currentAgent: agent, draftAgentExplicit: true, error: null, access: resetDraftAccess(state.access) }
      })
    },

    setDraftSkipTranslation: (skip, sideKey) => set((state) => {
      if (sideKey === undefined) return { draftSkipTranslation: skip ? draftTranslationKey(state) : undefined }
      const side = state.sideChats[sideKey]
      if (!side || side.threadId || side.busy) return state
      return { sideChats: { ...state.sideChats, [sideKey]: { ...side, draftSkipTranslation: skip || undefined } } }
    }),

    setAccessMode: (address, draftRevision, mode, sideKey) => {
      set((state) => {
        const { targetId, agent, threadId } = address
        const session = state.sessions[sessionKey(targetId, agent)]
        const side = sideKey === currentSideKey(state) ? state.sideChats[sideKey] : undefined
        const activeSide = side?.open && !side.expired && !side.busy && side.targetId === targetId &&
          side.agent === agent && side.threadId === threadId
        // 重连时保留已打开对话的本地选择。发送前仍由 ensureOpen 和 startTurn 复核配置与能力。
        const reconnecting = threadId !== null && session?.state.threads[threadId] && session.openedConfig &&
          session.openedConfig.directory === configDirFor(targetId, agent)
        if (
          (sideKey ? !activeSide : state.currentTargetId !== targetId || state.currentAgent !== agent || state.currentThreadId !== threadId) ||
          (!session?.opened && !reconnecting) || (mode !== 'default' && mode !== 'inherit' && session?.openedConfig?.accessModes !== true) ||
          isCwdUntrusted(targetId, side ? side.cwd : state.currentCwd) ||
          (threadId && isCwdUntrusted(targetId, threadCwd(state, targetId, agent, threadId))) ||
          // 运行中允许修改，新档位从下一轮 turn/start 开始生效。
          state.sending || (threadId === null && state.access.draftRevision !== draftRevision)
        ) return state
        if (sideKey && side && threadId === null) {
          // 侧聊首发才创建会话，暂存三档权限并避免改写主聊草稿。
          if (mode === 'plan' || (mode !== 'inherit' && !sessionAccessOptions(agent).some((option) => option.mode === mode))) return state
          return { sideChats: { ...state.sideChats, [sideKey]: { ...side, draftAccess: mode } } }
        }
        return { access: rememberAccessMode(state.access, address, mode) }
      })
    },

    interrupt: async () => {
      const state = get()
      const { currentTargetId, currentThreadId, currentAgent } = state
      if (!currentTargetId || !currentThreadId) {
        set({ notice: t('当前没有运行中的 turn') })
        return
      }
      if (isOpeningChat(state, { targetId: currentTargetId, agent: currentAgent, threadId: currentThreadId })) return
      await interruptFor(currentTargetId, currentAgent, currentThreadId)
    },

    respondApproval: (chat, requestId, decision) =>
      replyServerRequest(chat, requestId, (approval) => approvalResponse(approval, decision)),

    refreshBackgroundTasks: async (chat) => {
      const key = sessionKey(chat.targetId, chat.agent)
      const session = get().sessions[key]
      if (!session?.opened || !(session.openedConfig?.backgroundTasks ?? AGENT_CAPABILITIES[chat.agent].backgroundTasks)) return
      const before = session.state.threads[chat.threadId]?.backgroundTasks
      try {
        const tasks = await listBackgroundTasks(session.rpc, chat.threadId)
        patchSession(key, (value) => {
          if (value.rpc !== session.rpc) return value
          const state = applyBackgroundTaskList(value.state, chat.threadId, tasks, before)
          return state === value.state ? value : { ...value, state }
        })
      } catch {
        // 旧版目标服务没有这个方法，等实时通知即可。
      }
    },

    stopBackgroundTask: async (chat, taskId) => {
      const state = get()
      const session = state.sessions[sessionKey(chat.targetId, chat.agent)]
      if (isOpeningChat(state, chat) || !session?.opened ||
        !(session.openedConfig?.backgroundTasks ?? AGENT_CAPABILITIES[chat.agent].backgroundTasks)) return false
      try {
        await stopBackgroundTask(session.rpc, chat.threadId, taskId)
        return true
      } catch (error) {
        const message = friendlyError(error, t('停止后台任务失败'))
        set((state) => failureFor(state, chat, message))
        // 任务可能刚好结束，重新读一次列表。
        void get().refreshBackgroundTasks(chat)
        return false
      }
    },

    rewindFiles: async (chat, turnId, dryRun) => {
      const key = pendingSendKey(chat)
      const state = get()
      const session = state.sessions[sessionKey(chat.targetId, chat.agent)]
      if (isOpeningChat(state, chat)) throw new Error(t('请等待对话打开后重试'))
      if (!AGENT_CAPABILITIES[chat.agent].rewindFiles) throw new Error(t('当前对话不支持回滚文件'))
      if (!session?.opened || session.openedConfig?.directory !== configDirFor(chat.targetId, chat.agent)) {
        throw new Error(t('连接未就绪或配置目录已切换，请重新打开对话'))
      }
      if (session.state.threads[chat.threadId]?.status === 'running' || submitting.has(key)) {
        throw new Error(t('请先停止当前轮次'))
      }
      if (dryRun) return rewindFiles(session.rpc, chat.threadId, turnId, true)
      // 回滚期间暂不派发排队消息，目标服务会拒绝同时开始新一轮。
      submitting.add(key)
      try {
        return await rewindFiles(session.rpc, chat.threadId, turnId, false)
      } finally {
        submitting.delete(key)
        void flushPending(chat)
      }
    },

    respondUserInput: (chat, requestId, answers) =>
      replyServerRequest(chat, requestId, (approval) => userAnswerResponse(approval, answers)),

    renameThread: async (threadId, agent, name) => {
      const targetId = get().currentTargetId
      const saved = await withSession(agent, threadId, t('重命名失败'), async (session) => {
        try {
          await setThreadName(session.rpc, threadId, name)
          return 'native' as const
        } catch (err) {
          // 目标机上的旧版 server 没有 Claude / pi 重命名，退回只在本机记录。
          if (agent !== 'codex' && err instanceof CodexRpcError && err.code === -32601) return 'local' as const
          throw err
        }
      })
      if (saved === null) return false
      if (targetId) {
        useThreadPrefs.getState().setLocalName(targetId, threadKey(agent, threadId), saved === 'local' ? name : null)
        refreshThreadListsFor(targetId, agent, threadId)
      }
      return true
    },

    archiveThread: (threadId, agent, options) => removeThread(threadId, agent, 'archive', options),

    archiveMissingThread: async () => {
      const missing = get().missingThread
      if (!missing) return
      const chat = { targetId: missing.targetId, agent: missing.agent, threadId: missing.threadId }
      const failure = await removeParentThread(chat, 'archive')
      if (failure?.notice) {
        set({ notice: failure.message })
        return
      }
      if (failure) {
        // Codex 归档同样要按 id 找 rollout，找不到会失败；改为本机归档，之后加载列表时再补写到目标机。
        useThreadPrefs.getState().hideLocally(chat.targetId, threadKey(chat.agent, chat.threadId))
        removeFromThreadLists(chat)
        set({ notice: t('目标机上找不到这条对话，已在本机归档') })
      }
      set((state) => state.missingThread === missing ? { missingThread: null } : state)
    },

    dismissMissingThread: () => set({ missingThread: null }),

    archiveProjectThreads: async (targetId, cwd, threads) => {
      const failures = new Map<string, string>()
      const refreshCwds = new Set<string | null>()
      // 逐项提交，避免中途失败影响其余会话。受影响的列表只在归档完成后刷新一次。
      for (const thread of threads) {
        const failure = await removeParentThread({ targetId, agent: thread.agent, threadId: thread.id }, 'archive', { batch: { cwd, thread, refreshCwds } })
        if (failure) failures.set(threadKey(thread.agent, thread.id), failure.message)
      }
      for (const path of refreshCwds) void get().refreshThreads({ targetId, cwd: path })
      return failures
    },

    deleteThread: (threadId, agent, options) => removeThread(threadId, agent, 'delete', options),

    forkThread: async (threadId, agent, lastTurnId, opened) => {
      const { currentTargetId: targetId, currentCwd: cwd } = get()
      const token = threadNavigationToken()
      const listed = currentThreads(get()).find((thread) => thread.id === threadId && thread.agent === agent)
      const result = await withSession(agent, threadId, t('创建分支失败'), async (session) => {
        const view = get().sessions[session.key]?.state.threads[threadId]
        if (agent === 'codex' || lastTurnId || !isActiveThread(sessionStatus(view, listed?.activity))) {
          return forkThread(session.rpc, threadId, lastTurnId)
        }
        // Claude 和 pi 需要一个已结束的轮次作为分支边界，未打开的会话从目标读取历史。
        const cached = view?.turns?.findLast((turn) => turn.outcome)?.id
        const boundary = cached ?? (await openThreadHistory(session.rpc, threadId, 'read'))
          .thread.turns.findLast((turn) => turn.status !== 'inProgress')?.id
        if (!boundary) throw new Error(t('请等待首轮对话结束后再创建分支'))
        return forkThread(session.rpc, threadId, boundary)
      })
      if (!result?.thread?.id || result.thread.id === threadId || !targetId) return false
      useThreadPrefs.getState().setForkedFrom(targetId, threadKey(agent, result.thread.id), threadId)
      set((state) => ({ access: inheritBranchAccess(state.access, { targetId, agent, threadId }, result.thread.id,
        useSettings.getState().settings.general.globalAccessModes) }))
      patchSession(sessionKey(targetId, agent), (value) => ({
        ...value,
        state: loadThread(value.state, result.thread),
      }))
      sending.inheritThreadPrefs({ targetId, agent, threadId }, result.thread.id)
      // 分支会复制原标题，自动加 (n) 后缀区分；改名失败只保留原标题。
      const title = forkedThreadTitle(get(), targetId, agent, threadId)
      const session = get().sessions[sessionKey(targetId, agent)]
      if (title && session) await setThreadName(session.rpc, result.thread.id, title).catch(() => undefined)
      if (token === threadNavigationToken()) {
        set({ currentThreadId: result.thread.id, currentAgent: agent, error: null, notice: t('已创建聊天分支') })
        opened?.(result.thread.id)
      }
      void get().refreshThreads({ targetId, cwd })
      return true
    },

    clearError: () => set({ error: null }),
    clearNotice: () => set({ notice: null }),
  }
})
