import {
  acceptOptimisticUser, addOptimisticUser, agentPresetModelAvailable, AGENT_CAPABILITIES, canSendAfterInterruption, chatUnavailableMessage, claudeQuotaBlocked, clearDraftThread, codexQuotaBlocked, DRAFT_THREAD_ID, forkLatestHistory, isActiveThread,
  isMessageDeliveryUnconfirmed, isQueuedTranslationFailure, isSteerRejected, loadRecentThreadHistory, loadThread, markOptimisticUserFailed, moveOptimisticUsers, moveQueuedMessage,
  editQueuedMessage, prepareQuietRetry, pendingSteerItem, planSteer, readLatestEndedTurnId,
  continuationMessageId, requestSubagents, sessionStatus,
  sendWithReceipt, setThreadName, startThread, startThreadCompaction, STEER_ECHO_GRACE_MS, steerOutcome, steerTurn,
  supportsSubagentRequests, t, userItemFromInput, withoutLeadingImages, type ServerNotification, type UserInput,
} from '@qn/codex-client'
import { agentChatEnabled } from '@qn/protocol'
import { canContinueQueued, isPendingBranch, replacePendingText } from './pendingQueue'
import { call } from '../lib/backend'
import { friendlyError } from '../lib/errors'
import { agentLabel, sessionKey } from '../lib/agents'
import { threadKey, toTimestamp } from '../lib/threads'
import { useThreadPrefs } from './threadPrefs'
import { agentPrefs } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { useRateLimits } from './rateLimits'
import { adaptTurnInput } from '../features/composer/agentInput'
import { turnInputSizeProblem } from '../features/composer/images'
import { quoteBlock, sideChatThreadExcerpt } from '../lib/annotations'
import {
  getAccessSelection, inheritBranchAccess, planReturnSelection, rememberAccessMode, resetDraftAccess,
} from '../features/access/accessModel'
import { overridesFor, prefsFor, useModels } from './models'
import {
  currentSideKey, currentThreads, draftTranslationKey, forkedThreadTitle, isBlankSide, isMainChat, isOpeningChat, newSideChat, nextSideKey, parentAddress,
  pendingSendKey, showSideState, sideKeysOf, type ChatAddress, type CodexState, type CodexStore, type PendingDraftThread,
  type PendingSend, type PendingUser, type SteerRecord, type TargetSession,
} from './codexState'
import type { createCodexSessions } from './codexSessions'
import type { createCodexThreads } from './codexThreads'
import { openSideThread, usesPersistentSideFork, type createCodexSideChats } from './codexSideChats'
import { createCodexTurns } from './codexTurns'
import { createCodexRevision } from './codexRevisions'

export function createCodexSending({ get, set }: CodexStore, {
  sessions, threads, sides, submitting,
}: {
  sessions: Pick<ReturnType<typeof createCodexSessions>, 'configDirFor' | 'ensureOpen' | 'flushDeltas' | 'patchSession' | 'sessionFor'>
  threads: Pick<ReturnType<typeof createCodexThreads>, 'checkingCachedHistory' | 'rememberHistory' | 'refreshThreadListsFor' | 'rememberLocalThread' | 'threadNavigationToken'>
  sides: Pick<ReturnType<typeof createCodexSideChats>, 'dropSide' | 'patchSide' | 'restoreSavedSides'>
  submitting: Set<string>
}) {
  const { configDirFor, ensureOpen, flushDeltas, patchSession, sessionFor } = sessions
  const { checkingCachedHistory, refreshThreadListsFor, rememberLocalThread, threadNavigationToken } = threads
  const { dropSide, patchSide, restoreSavedSides } = sides
  const turns = createCodexTurns({ get, set }, { patchSession, pausePending, ensureOpen })
  const { addPendingUser, removePendingUser, reopenThreadForSending, startTurn, interruptAndWait, inheritThreadPrefs } = turns

  const steers = new Map<string, SteerRecord>()
  let lastFailedSend: string | undefined
  const steerTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const steerKeys = (chat: ChatAddress) => [...steers.values()].filter((record) => pendingSendKey(record.chat) === pendingSendKey(chat))

  const scheduleSteerCheck = (chat: ChatAddress) => {
    if (!steerKeys(chat).some((record) => record.accepted && record.queuedId === undefined)) return
    const key = pendingSendKey(chat)
    clearTimeout(steerTimers.get(key))
    steerTimers.set(key, setTimeout(() => {
      steerTimers.delete(key)
      checkSteers(chat)
    }, STEER_ECHO_GRACE_MS))
  }

  const acceptSteer = (record: SteerRecord) => {
    // 回显可能早于请求回执。
    if (!steers.has(record.clientId)) return
    record.accepted = true
    const { targetId, agent, threadId } = record.chat
    patchSession(sessionKey(targetId, agent), (session) => ({
      ...session, state: acceptOptimisticUser(session.state, threadId, record.clientId),
    }))
    // 轮次可能在回执到达前就结束了。
    scheduleSteerCheck(record.chat)
  }

  /** 停止时被撤回的引导不会回显：放回队首暂停，等用户确认，不自动重发。 */
  function checkSteers(chat: ChatAddress): void {
    const sessionId = sessionKey(chat.targetId, chat.agent)
    flushDeltas(sessionId)
    const view = get().sessions[sessionId]?.state.threads[chat.threadId]
    const lost: SteerRecord[] = []
    let finished = false
    for (const record of steerKeys(chat)) {
      if (!record.accepted || record.queuedId !== undefined) continue
      const outcome = steerOutcome(view, record)
      if (outcome === 'delivered') steers.delete(record.clientId)
      else if (outcome === 'undelivered') lost.push(record)
      if (outcome !== 'waiting') finished = true
    }
    if (lost.length) {
      const queued = lost.map((record): PendingSend => {
        record.queuedId = ++nextPendingId
        removePendingUser(sessionId, [chat.threadId], record.clientId)
        return { id: record.queuedId, ...record.message, error: t('引导消息未送达，检查后可继续发送') }
      })
      updatePending(chat, (list) => [...queued, ...list])
      set({ notice: t('引导消息未送达，已放回发送队列') })
    }
    if (finished) void flushPending(chat)
  }

  const replacing = new Set<string>()
  /** 正在重新编辑或选择新会话的排队消息，自动发送要跳过，避免用户还在改时被发出。 */
  const holdingPending = new Set<number>()
  let nextPendingId = 0
  function threadHasWork(chat: ChatAddress): boolean {
    const state = get()
    const key = pendingSendKey(chat)
    const view = state.sessions[sessionKey(chat.targetId, chat.agent)]?.state.threads[chat.threadId]
    return submitting.has(key) || !!state.pendingSends[key]?.length || view?.status === 'running' ||
      view?.items.some((item) => item.kind === 'user' && item.pendingSteer) || isActiveThread(sessionStatus(view))
  }

  const updatePending = (chat: ChatAddress, update: (list: PendingSend[]) => PendingSend[]) => {
    const key = pendingSendKey(chat)
    set((state) => {
      const list = update(state.pendingSends[key] ?? [])
      const pendingSends = { ...state.pendingSends }
      if (list.length) pendingSends[key] = list
      else delete pendingSends[key]
      return { pendingSends }
    })
  }

  function pausePending(chat: ChatAddress, error: string, afterSending = false) {
    const list = get().pendingSends[pendingSendKey(chat)]
    const first = afterSending ? list?.find((item) => !item.sending) : list?.[0]
    if (!first) return
    updatePending(chat, (items) => items.map((item) => item.id === first.id ? { ...item, error } : item))
  }

  const setCompacting = (key: string, value: boolean) => set((state) => {
    const compacting = { ...state.compacting }
    if (value) compacting[key] = true
    else delete compacting[key]
    return { compacting }
  })

  /** 执行排到队首的压缩；返回时压缩轮次已经开始。 */
  async function startQueuedCompaction(session: TargetSession, threadId: string, instructions?: string): Promise<void> {
    if (session.threadsAwaitingResume.has(threadId)) {
      await reopenThreadForSending(session, threadId)
    }
    if (instructions && (!AGENT_CAPABILITIES[session.agent].compactInstructions || !session.state.threads[threadId]?.compactInstructions)) {
      throw new Error(t('当前目标服务不支持填写压缩重点'))
    }
    await startThreadCompaction(session.rpc, threadId, instructions)
  }

  // 迟到回执只消费原队列项。用户编辑或已重新发送时，不动新的内容。
  function lateQueue(chat: ChatAddress, sent: PendingSend) {
    return (message: string) => {
      const item = get().pendingSends[pendingSendKey(chat)]?.find(entry => entry.id === sent.id)
      if (item && item.input === sent.input && !item.sending && item.error === message) {
        get().removePendingSend(chat, sent.id)
      }
    }
  }

  function markSending(chat: ChatAddress, id: number, bubbleId?: string) {
    updatePending(chat, list => list.map(item => item.id === id ? { ...item, sending: true, bubbleId, error: undefined } : item))
  }

  async function flushPending(chat: ChatAddress, retry = false, originalId?: number): Promise<void> {
    const key = pendingSendKey(chat)
    const state = get()
    if (state.threadChanges.has(key)) return
    if (isOpeningChat(state, chat) || checkingCachedHistory(chat)) return
    if (Object.values(state.sideChats).some((side) => !side.forked && side.expired && side.targetId === chat.targetId &&
      side.agent === chat.agent && side.threadId === chat.threadId)) return
    const session = state.sessions[sessionKey(chat.targetId, chat.agent)]
    const view = session?.state.threads[chat.threadId]
    if (view?.items.some((item) => item.kind === 'user' && item.pendingSteer)) {
      // 重开对话可能只加载到历史中的回显；也给它一次确认机会。
      if (view && view.status !== 'running' && !steerTimers.has(key)) scheduleSteerCheck(chat)
      return
    }
    const next = state.pendingSends[key]?.[0]
    if (!session?.opened || !view || !next || submitting.has(key) || holdingPending.has(next.id)) return
    if (session.openedConfig?.directory !== configDirFor(chat.targetId, chat.agent)) return
    if (originalId !== undefined && (next.id !== originalId || !isQueuedTranslationFailure(next.error))) return
    // 因上一轮中断或失败暂停的队列，在之后有一轮正常完成（用户继续或会话恢复）时自动恢复。
    const resumed = next.error === t('上一轮未完成，队列已暂停') && view.status === 'idle' && view.activity === 'completed'
    if (view.status === 'running' || (!retry && !resumed && (view.status !== 'idle' || next.error))) return

    submitting.add(key)
    const pendingUser = next.compact ? null : userItemFromInput(globalThis.crypto.randomUUID(), next.input)
    markSending(chat, next.id, pendingUser?.id)
    if (pendingUser) addPendingUser(session.key, chat.threadId, pendingUser)
    else setCompacting(key, true)
    try {
      if (pendingUser) await startTurn(session, chat.threadId, next.input, next.overrides, pendingUser, undefined, lateQueue(chat, next), originalId !== undefined)
      else await startQueuedCompaction(session, chat.threadId, next.compactInstructions)
      updatePending(chat, (list) => list.filter((item) => item.id !== next.id))
    } catch (err) {
      if (pendingUser) removePendingUser(session.key, [chat.threadId], pendingUser.id)
      pausePending(chat, friendlyError(err, pendingUser ? t('排队消息未发送') : t('压缩对话失败')))
    } finally {
      submitting.delete(key)
      if (!pendingUser) setCompacting(key, false)
      updatePending(chat, (list) => list.map((item) => item.id === next.id ? { ...item, sending: false, bubbleId: undefined } : item))
    }
    if (!get().pendingSends[key]?.[0]?.error && get().sessions[session.key]?.state.threads[chat.threadId]?.status === 'idle') {
      void flushPending(chat)
    }
  }

  function observeSteerNotification({ targetId, agent }: Pick<TargetSession, 'targetId' | 'agent'>, notification: ServerNotification) {
    if (!steers.size) return
    if ((notification.method === 'item/started' || notification.method === 'item/completed') && notification.params) {
      const { item, threadId } = notification.params
      if (item?.type !== 'userMessage') return
      const record = steers.get(item.clientId ?? item.id) ?? steers.get(item.id)
      if (!record || record.chat.targetId !== targetId || record.chat.agent !== agent || record.chat.threadId !== threadId) return
      steers.delete(record.clientId)
      if (record.queuedId !== undefined) {
        // 迟到的回显已经确认送达，移除先前恢复的队列副本。
        updatePending(record.chat, (list) => list.filter((entry) => entry.id !== record.queuedId || entry.sending))
      } else if (record.accepted) {
        void flushPending(record.chat)
      }
      return
    }
    if (notification.method === 'turn/completed' && notification.params?.threadId) {
      scheduleSteerCheck({ targetId, agent, threadId: notification.params.threadId })
    }
  }

  function turnFinished(chat: ChatAddress, completed: boolean): void {
    if (completed) void flushPending(chat)
    else if (!replacing.has(pendingSendKey(chat))) pausePending(chat, t('上一轮未完成，队列已暂停'), true)
  }

  const actions: Pick<CodexState, 'send' | 'retryQuietTurn' | 'sendRevision' | 'removePendingSend' | 'movePendingSend' | 'retryPendingSend' | 'holdPendingSend' |
    'editPendingSend' | 'steerPendingSend' | 'interruptPendingSend' | 'sendPendingInNewThread' | 'compactConversation'> = {
    retryQuietTurn: async (chat, turnId, mode, sideKey) => {
      const { agent, targetId, threadId } = chat
      const key = pendingSendKey(chat)
      const session = get().sessions[sessionKey(targetId, agent)]
      const token = threadNavigationToken()
      if (agent !== 'codex' || !session?.opened || !session.openedConfig?.threadRecovery || get().sending || submitting.has(key)) return false
      const current = () => {
        const state = get()
        const live = state.sessions[session.key]
        const side = sideKey && state.sideChats[sideKey]
        if (token !== threadNavigationToken() || !live?.opened || live.rpc !== session.rpc ||
            live.openedConfig !== session.openedConfig || state.threadChanges.has(key) ||
            (sideKey ? !side || !side.open || !side.forked || side.threadId !== threadId || side.expired ||
              side.ending || side.restoring || side.busy || currentSideKey(state) !== sideKey
              : !isMainChat(state, chat) || isOpeningChat(state, chat))) return
        return live.state.threads[threadId]
      }
      flushDeltas(session.key)
      if (!current()) return false
      submitting.add(key)
      set({ sending: true, error: null })
      const pendingId = globalThis.crypto.randomUUID()
      let destination = threadId
      try {
        const { input, overrides } = await prepareQuietRetry(session.rpc, threadId, turnId, mode, current)
        if (mode === 'fork') {
          let branch: string | undefined
          await get().forkThread(threadId, agent, undefined, id => { branch = id })
          if (!branch) return false
          destination = branch
        }
        const valid = () => mode === 'fork'
          ? isMainChat(get(), { ...chat, threadId: destination }) && !isOpeningChat(get(), { ...chat, threadId: destination })
          : current()?.turns?.at(-1)?.id === turnId
        if (!valid()) return false
        await startTurn(session, destination, input, overrides, userItemFromInput(pendingId, input), undefined, undefined, false, valid)
        return true
      } catch (error) {
        removePendingUser(session.key, [destination], pendingId)
        const message = friendlyError(error, t('恢复对话失败，请重新打开对话后重试'))
        if (sideKey && current()) patchSide(sideKey, { error: message })
        else if (current() || isMainChat(get(), { ...chat, threadId: destination })) set({ error: message })
        return false
      } finally {
        submitting.delete(key)
        set({ sending: false })
        void flushPending(chat)
      }
    },
    sendRevision: createCodexRevision({ get, set }, {
      sessions, threads, turns, patchSide, submitting, updatePending, nextQueueId: () => ++nextPendingId, flushPending,
    }),
    send: async (text, options) => {
      const trimmed = text.trim()
      const userInput: UserInput[] = options?.input ?? (trimmed ? [{ type: 'text', text: trimmed, text_elements: [] }] : [])
      const context = get()
      if (userInput.length === 0 || context.sending) return false
      const side = options?.sideKey ? context.sideChats[options.sideKey] : undefined
      if (options?.sideKey && (!side || side.expired || side.ending || context.threadChanges.has(pendingSendKey(parentAddress(side))))) return false
      const targetId = options?.targetId ?? context.currentTargetId
      if (!targetId) {
        set({ error: t('请先选择目标') })
        return false
      }
      const agent = options?.agent ?? context.currentAgent
      const input = options?.delegate && supportsSubagentRequests(agent) ? requestSubagents(userInput) : userInput
      const key = sessionKey(targetId, agent)
      let threadId = options?.threadId ?? context.currentThreadId
      const draftMode = getAccessSelection(context.access, { targetId, agent, threadId: null })
      const draftReturn = planReturnSelection(context.access, { targetId, agent, threadId: null })
      let chat = threadId ? { targetId, agent, threadId } : null
      if ((chat && isOpeningChat(context, chat)) || (side && isOpeningChat(context, parentAddress(side)))) return false
      let chatKey = chat ? pendingSendKey(chat) : null
      const mode = options?.mode ?? 'queue'
      // 模型与推理强度按会话记：草稿从上次确认发送的设置开始，并能单独修改。
      // 本机没记录过的历史会话，先用会话历史里的配置（如侧边对话、排队等未经过模型选择器的路径）。
      const initialView = threadId ? context.sessions[key]?.state.threads[threadId] : undefined
      if (threadId) useModels.getState().seedFromHistory(targetId, agent, threadId, initialView?.lastTurnConfig ?? initialView?.savedConfig)
      const skipTranslation = options?.skipTranslation === true || (!threadId && !side && targetId === context.currentTargetId &&
        agent === context.currentAgent && context.draftSkipTranslation === draftTranslationKey(context))
      const usedPrefs = prefsFor(useModels.getState(), targetId, agent, threadId)
      const selectedPreset = useModels.getState().draftPreset
      const draftPreset = !threadId && !side && selectedPreset?.targetId === targetId && selectedPreset.preset.agent === agent
        ? selectedPreset.preset : undefined
      const needsModels = !useModels.getState().lists[key]?.models.length && !!(usedPrefs.model || usedPrefs.effort || usedPrefs.serviceTier)
      let overrides = overridesFor(targetId, agent, threadId, usedPrefs)
      if (threadId) useModels.getState().rememberThreadPrefs(targetId, agent, threadId, usedPrefs)
      const report = (error: string | null) => {
        if (options?.sideKey) {
          patchSide(options.sideKey, { error })
          return
        }
        // 发送可能在切换 Agent、项目或会话后才失败。
        set((state) => {
          if (state.currentTargetId !== targetId || state.currentAgent !== agent || state.currentThreadId !== threadId) return state
          if (threadId === null && state.composerDraftRevision !== context.composerDraftRevision) return state
          return { error }
        })
      }
      if (!threadId && !side) {
        const prefs = agentPrefs(useSettings.getState().settings, targetId, agent)
        if (!prefs.enabled) {
          report(t('{agent} 已在此目标的设置中停用', { agent: agentLabel(agent) }))
          return false
        }
        if (!agentChatEnabled(agent, prefs)) {
          report(chatUnavailableMessage())
          return false
        }
      }
      const sizeProblem = turnInputSizeProblem(adaptTurnInput(agent, input))
      if (sizeProblem) {
        report(sizeProblem)
        return false
      }
      if (chatKey && context.threadChanges.has(chatKey)) {
        report(t('正在更新该对话，请稍后重试'))
        return false
      }
      const compactionStarting = !!(chatKey && context.compacting[chatKey])
      // 引导不可用时的去向：轮次已结束就按普通消息发送，压缩中、会话操作等转入排队。
      const plan = mode === 'steer' && chat ? planSteer({ agent, view: initialView, input, compactionStarting }) : null
      report(null)

      const enqueue = (address: ChatAddress, error?: string) => {
        const item: PendingSend = { id: ++nextPendingId, text, input, overrides, ...(error ? { error } : {}) }
        // 带错误入队的是打断失败的消息，本来就要优先送出：放到队首并暂停，等用户确认。
        updatePending(address, (list) => error ? [item, ...list] : [...list, item])
        void flushPending(address)
        return true
      }

      if (chat && chatKey && context.sessions[key]?.openedConfig?.directory === configDirFor(targetId, agent)) {
        const busy = submitting.has(chatKey)
        const head = context.pendingSends[chatKey]?.[0]
        const waiting = busy || initialView?.status === 'running' ||
          (!!head && !canSendAfterInterruption(initialView, head)) || initialView?.items.some((item) => item.kind === 'user' && item.pendingSteer)
        if (compactionStarting || plan?.route === 'queue' || (plan?.route === 'steer' && busy) ||
          ((mode === 'queue' || plan?.route === 'send') && waiting)) return enqueue(chat)
      }
      if (chatKey && submitting.has(chatKey)) {
        report(t('正在发送另一条消息，请稍后重试'))
        return false
      }

      const messageId = globalThis.crypto.randomUUID()
      const pendingUser = userItemFromInput(options?.continuation ? continuationMessageId(messageId) : messageId, input)
      const pendingSteer = plan?.route === 'steer' ? pendingSteerItem(agent, pendingUser.id, input) : undefined
      // 准备连接或等待上一轮中断时，旧轮次的回显不能替换这条新消息。
      const insertPreview = mode === 'immediate' && initialView?.status === 'running'
        ? { ...pendingUser, sendMode: 'insert' as const } : undefined
      const preview = threadId ? pendingSteer ?? insertPreview ?? pendingUser : undefined
      // 新会话要等 Agent 启动和 thread/start 返回才有 id，冷启动可能数秒；先给侧栏一个占位行。
      const draft: PendingDraftThread | undefined = !threadId && !options?.sideKey
        ? { targetId, cwd: context.currentCwd, agent, title: trimmed.split('\n')[0]?.trim() || t('未命名对话') }
        : undefined
      set({
        sending: true,
        sendingMessage: { key: chatKey ?? pendingSendKey({ targetId, agent, threadId: DRAFT_THREAD_ID }), preview, draft },
      })
      if (chatKey) submitting.add(chatKey)
      sessionFor(targetId, agent)
      if (!preview) {
        patchSession(key, (session) => ({
          ...session, state: addOptimisticUser(clearDraftThread(session.state), DRAFT_THREAD_ID, pendingUser),
        }))
      }
      let committed = !preview
      let submitted = false
      let submittedSteer = false
      const late = (message: string) => {
        options?.onLateDelivery?.()
        if (lastFailedSend !== pendingUser.id) return
        if (options?.sideKey) {
          if (get().sideChats[options.sideKey]?.error === message) patchSide(options.sideKey, { error: null })
        } else if (get().error === message) report(null)
      }
      const commitPreview = (threadId: string, item = pendingUser) => {
        if (!preview) return
        committed = true
        flushDeltas(key)
        set((state) => {
          const session = state.sessions[key]
          if (!session) return state
          return {
            sendingMessage: { key: pendingSendKey({ targetId, agent, threadId }) },
            sessions: { ...state.sessions, [key]: {
              ...session,
              state: addOptimisticUser(session.state, threadId, item),
            } },
          }
        })
      }
      const rollback = () => {
        removePendingUser(key, [DRAFT_THREAD_ID, ...(threadId ? [threadId] : [])], pendingUser.id)
      }
      try {
        if (!(await ensureOpen(targetId, agent))) {
          throw new Error(get().sessions[key]?.openError ?? t('{agent} 未就绪', { agent: agentLabel(agent) }))
        }
        const session = get().sessions[key]
        if (!session) throw new Error(t('{agent} 未就绪', { agent: agentLabel(agent) }))
        const previousConfig = context.sessions[key]?.openedConfig
        if (threadId && previousConfig && previousConfig.directory !== session.openedConfig?.directory) {
          throw new Error(t('{agent} 配置目录已切换，请重新选择对话再发送', { agent: agentLabel(agent) }))
        }
        if (!threadId) {
          if (needsModels) {
            await useModels.getState().load(targetId, agent, session.rpc)
            overrides = overridesFor(targetId, agent, null, usedPrefs)
          }
          if (draftPreset && !agentPresetModelAvailable(draftPreset, useModels.getState().lists[key]?.models ?? [])) {
            throw new Error(t('此目标没有预设中的模型或推理强度'))
          }
          const created = await startThread(session.rpc, context.currentCwd ? { cwd: context.currentCwd } : {})
          const createdThreadId = created.thread.id
          // 本机新建的对话也有完整的实时记录，首次切回即可预览。
          if (session.openedConfig) threads.rememberHistory(session.openedConfig, createdThreadId)
          const isCurrentDraft = (state: CodexState) => state.currentTargetId === targetId && state.currentCwd === context.currentCwd
            && !state.currentThreadId && state.access.draftRevision === context.access.draftRevision
          flushDeltas(key)
          set((state) => {
            const value = state.sessions[key]
            const address = { targetId, agent, threadId: createdThreadId }
            return {
              access: rememberAccessMode(state.access, address, draftMode, draftReturn),
              sendingMessage: { key: pendingSendKey(address) },
              ...(value ? { sessions: { ...state.sessions, [key]: {
                ...value,
                state: moveOptimisticUsers(
                  loadRecentThreadHistory(value.state, created.thread, null, undefined), DRAFT_THREAD_ID, createdThreadId,
                ),
              } } } : {}),
            }
          })
          const modelState = useModels.getState()
          // 首轮用点击发送时的选择，等建会话期间的改选带到新会话供下一轮使用。
          const selected = (isCurrentDraft(get()) ? modelState.draftPrefs[agent] : undefined) ?? usedPrefs
          const saved = get().sessions[key]?.state.threads[createdThreadId]?.savedConfig
          modelState.rememberThreadPrefs(targetId, agent, createdThreadId,
            saved ? { ...selected, seen: { ...saved } } : selected)
          options?.onThreadCreated?.(createdThreadId)
          threadId = createdThreadId
          chat = { targetId, agent, threadId: createdThreadId }
          chatKey = pendingSendKey(chat)
          // 首轮结束前 thread/list 可能查不到新会话，先用本地摘要占位，侧栏能立即看到。
          if (!options?.sideKey) {
            rememberLocalThread(chatKey, targetId, {
              id: createdThreadId,
              title: trimmed.split('\n')[0]?.trim() || t('未命名对话'),
              preview: trimmed,
              cwd: created.thread.cwd || context.currentCwd || '',
              createdAt: toTimestamp(created.thread.createdAt) || undefined,
              updatedAt: Date.now(),
              agent,
            })
          }
          submitting.add(chatKey)
          const current = get()
          if (isCurrentDraft(current)) {
            useModels.getState().clearDraftPrefs()
            set({ currentThreadId: createdThreadId, currentAgent: agent, draftAgentExplicit: false, access: resetDraftAccess(current.access) })
          }
          // 用户已切走时也要刷新该目标下的项目列表，让新会话出现在侧栏。
          if (!options?.sideKey) refreshThreadListsFor(targetId, agent, createdThreadId, created.thread.cwd || context.currentCwd || undefined)
        }
        if (!threadId) return false
        let view = get().sessions[key]?.state.threads[threadId]
        if (plan?.route === 'steer') {
          // 等待连接期间轮次可能已结束或切换，按最新状态再判断一次。
          const latest = planSteer({ agent, view, input, expectedTurnId: plan.turnId })
          let rejected = false
          if (latest.route === 'steer') {
            commitPreview(threadId, pendingSteer)
            const record: SteerRecord = {
              chat: { targetId, agent, threadId }, clientId: pendingUser.id, turnId: latest.turnId,
              message: { text, input, overrides },
            }
            steers.set(record.clientId, record)
            try {
              submittedSteer = true
              const id = threadId
              await sendWithReceipt({ ...turns.delivery(session, id, pendingUser.id, late), steer: true },
                () => steerTurn(session.rpc, id, latest.turnId, adaptTurnInput(agent, input), pendingUser.id))
              acceptSteer(record)
              return true
            } catch (err) {
              if (!steers.delete(record.clientId)) return true
              // 只有明确拒绝才改走其他路径；结果未确认时保留草稿，避免重复发送。
              if (!isSteerRejected(err)) throw err
              rejected = true
              submittedSteer = false
              rollback()
            }
            view = get().sessions[key]?.state.threads[threadId]
          }
          if (chat && (view?.status === 'running' || get().pendingSends[pendingSendKey(chat)]?.length)) {
            rollback()
            if (rejected) set({ notice: t('当前无法引导，消息已排队') })
            return enqueue(chat)
          }
          // 轮次刚结束，继续按普通消息发送。
        }
        let inserted = false
        if (view?.status === 'running') {
          if (mode !== 'immediate' && chat) {
            rollback()
            return enqueue(chat)
          }
          try {
            const turnId = view.activeTurnId
            if (!turnId) throw new Error(t('暂未收到当前轮次，请稍后重试'))
            if (chatKey) replacing.add(chatKey)
            inserted = await interruptAndWait(session, threadId, turnId)
            if (chatKey) replacing.delete(chatKey)
            if (get().sessions[key]?.state.threads[threadId]?.status === 'running') {
              throw new Error(t('对话已开始另一轮，请检查后再发送'))
            }
          } catch (err) {
            if (!chat) throw err
            rollback()
            report(friendlyError(err, t('中断失败')))
            return enqueue(chat, t('打断未成功，消息已保留在队列'))
          }
        }
        const outgoing = inserted ? { ...pendingUser, sendMode: 'insert' as const } : pendingUser
        commitPreview(threadId, outgoing)
        await startTurn(session, threadId, input, overrides, outgoing, () => { submitted = true }, late, skipTranslation)
        return true
      } catch (err) {
        const id = threadId ?? DRAFT_THREAD_ID
        const sendError = submittedSteer || (submitted && isMessageDeliveryUnconfirmed(err))
          ? 'unconfirmed' : 'failed'
        // The draft is gone once its thread exists. Keep the choice on the thread for the retry.
        if (skipTranslation && threadId && sendError === 'failed') {
          void call('server.req', { targetId, method: 'translation.skip', params: { agent, threadId, skip: true } }).catch(() => {})
        }
        patchSession(key, (session) => {
          const state = committed ? session.state : addOptimisticUser(session.state, id, pendingUser)
          return { ...session, state: markOptimisticUserFailed(state, id, pendingUser.id, sendError) }
        })
        lastFailedSend = pendingUser.id
        report(friendlyError(err, t('发送消息失败')))
        if (chat && mode === 'immediate') pausePending(chat, t('立即发送未完成，队列已暂停'))
        else if (chat && submitted && sendError === 'unconfirmed') pausePending(chat, t('队列已暂停'))
        return false
      } finally {
        if (chatKey) {
          submitting.delete(chatKey)
          replacing.delete(chatKey)
        }
        set({ sending: false, sendingMessage: null })
        if (chat) void flushPending(chat)
      }
    },

    removePendingSend: (chat, id) => {
      updatePending(chat, (list) => {
        const head = list[0]
        const remaining = list.filter((item) => item.id !== id || item.sending)
        if (head?.id === id && head.error && remaining[0] && !head.sending) {
          remaining[0] = { ...remaining[0], error: t('队列已暂停') }
        }
        return remaining
      })
    },

    movePendingSend: (chat, id, anchorId, placement) => {
      const queuePauses = [t('上一轮未完成，队列已暂停'), t('Agent 已退出，队列已暂停'), t('队列已暂停')]
      updatePending(chat, (list) => moveQueuedMessage(list, id, anchorId, placement, {
        message: t('队列已暂停'), isQueuePause: (error) => queuePauses.includes(error),
      }))
      // 正在编辑的队首会挡住自动发送，换到队首的消息可能现在就能发。
      void flushPending(chat)
    },

    retryPendingSend: (chat, originalId) => {
      void ensureOpen(chat.targetId, chat.agent).then((ok) => {
        if (ok) void flushPending(chat, true, originalId)
        else pausePending(chat, t('连接未就绪，请重新连接后继续'))
      })
    },

    holdPendingSend: (chat, id) => {
      const item = get().pendingSends[pendingSendKey(chat)]?.find((entry) => entry.id === id)
      if (!item || item.sending || holdingPending.has(id)) return null
      holdingPending.add(id)
      return (resume = true) => {
        if (holdingPending.delete(id) && resume) void flushPending(chat)
      }
    },

    editPendingSend: (chat, id, draft, availableSkills, removedAttachments, added) => {
      const item = get().pendingSends[pendingSendKey(chat)]?.find((entry) => entry.id === id)
      if (!item || item.compact || item.sending || !holdingPending.has(id)) return false
      const edited = editQueuedMessage(item.text, draft, item.input, availableSkills, removedAttachments, added)
      const input = replacePendingText(edited.input, item.text, edited.text)
      if (!input || turnInputSizeProblem(adaptTurnInput(chat.agent, input))) return false
      updatePending(chat, (list) => list.map((entry) => entry.id === id ? { ...entry, text: edited.text, input } : entry))
      return true
    },

    steerPendingSend: async (chat, id) => {
      const key = pendingSendKey(chat)
      const state = get()
      if (isOpeningChat(state, chat)) return false
      const session = state.sessions[sessionKey(chat.targetId, chat.agent)]
      const view = session?.state.threads[chat.threadId]
      const item = state.pendingSends[key]?.find((entry) => entry.id === id)
      if (!session?.opened || !item || item.compact || item.sending ||
        submitting.has(key) || holdingPending.has(id)) return false
      const plan = planSteer({ agent: chat.agent, view, input: item.input, compactionStarting: !!state.compacting[key] })
      if (plan.route !== 'steer') {
        if (plan.route === 'queue') set({ notice: t('当前无法引导，消息继续排队') })
        return false
      }
      submitting.add(key)
      const pendingUser = pendingSteerItem(chat.agent, globalThis.crypto.randomUUID(), item.input)
      markSending(chat, id, pendingUser.id)
      addPendingUser(session.key, chat.threadId, pendingUser)
      const record: SteerRecord = {
        chat, clientId: pendingUser.id, turnId: plan.turnId,
        message: { text: item.text, input: item.input, overrides: item.overrides },
      }
      steers.set(record.clientId, record)
      try {
        await sendWithReceipt({ ...turns.delivery(session, chat.threadId, pendingUser.id, lateQueue(chat, item)), steer: true },
          () => steerTurn(session.rpc, chat.threadId, plan.turnId, adaptTurnInput(chat.agent, item.input), pendingUser.id))
        acceptSteer(record)
        updatePending(chat, (list) => list.filter((entry) => entry.id !== id))
        return true
      } catch (err) {
        if (!steers.delete(record.clientId)) {
          updatePending(chat, (list) => list.filter((entry) => entry.id !== id))
          return true
        }
        removePendingUser(session.key, [chat.threadId], pendingUser.id)
        if (isSteerRejected(err)) {
          // 被拒绝的消息照常排队；本轮若是被停止或失败结束，暂停等用户确认，不自动续发。
          const activity = get().sessions[session.key]?.state.threads[chat.threadId]?.activity
          const stopped = activity === 'interrupted' || activity === 'failed'
          const error = stopped ? t('上一轮未完成，队列已暂停') : item.error
          updatePending(chat, (list) => list.map((entry) => entry.id === id ? { ...entry, sending: false, bubbleId: undefined, error } : entry))
          set({ notice: t('当前无法引导，消息继续排队') })
          return false
        }
        const error = friendlyError(err, t('引导未成功，排队消息已保留'))
        updatePending(chat, (list) => list.map((entry) => entry.id === id ? { ...entry, sending: false, bubbleId: undefined, error } : entry))
        return false
      } finally {
        submitting.delete(key)
        void flushPending(chat)
      }
    },

    interruptPendingSend: async (chat, id) => {
      const key = pendingSendKey(chat)
      const state = get()
      if (isOpeningChat(state, chat)) return false
      const session = state.sessions[sessionKey(chat.targetId, chat.agent)]
      const view = session?.state.threads[chat.threadId]
      const item = state.pendingSends[key]?.find((entry) => entry.id === id)
      if (!session?.opened || view?.status !== 'running' || !item || item.compact || item.sending || state.compacting[key] ||
        submitting.has(key) || holdingPending.has(id) || state.threadChanges.has(key)) return false
      if (session.openedConfig?.directory !== configDirFor(chat.targetId, chat.agent)) return false
      const turnId = view.activeTurnId
      if (!turnId) {
        set({ notice: t('暂未收到当前轮次，请稍后重试') })
        return false
      }
      submitting.add(key)
      // 这次中断是为了换上新消息，不能按“上一轮未完成”暂停队列。
      replacing.add(key)
      const pendingUser = userItemFromInput(globalThis.crypto.randomUUID(), item.input)
      markSending(chat, id, pendingUser.id)
      let stopped = false
      try {
        if (await interruptAndWait(session, chat.threadId, turnId)) pendingUser.sendMode = 'insert'
        replacing.delete(key)
        if (get().sessions[session.key]?.state.threads[chat.threadId]?.status === 'running') {
          throw new Error(t('对话已开始另一轮，请检查后再发送'))
        }
        stopped = true
        addPendingUser(session.key, chat.threadId, pendingUser)
        await startTurn(session, chat.threadId, item.input, item.overrides, pendingUser, undefined, lateQueue(chat, item))
        updatePending(chat, (list) => list.filter((entry) => entry.id !== id))
        return true
      } catch (err) {
        removePendingUser(session.key, [chat.threadId], pendingUser.id)
        const error = friendlyError(err, stopped ? t('立即发送未完成，队列已暂停') : t('打断未成功，消息已保留在队列'))
        // 没送出的消息本来要优先发送：放到队首并暂停，等用户确认。
        updatePending(chat, (list) => {
          const failed = list.find((entry) => entry.id === id)
          return failed ? [{ ...failed, sending: false, bubbleId: undefined, error }, ...list.filter((entry) => entry.id !== id)] : list
        })
        return false
      } finally {
        submitting.delete(key)
        replacing.delete(key)
        void flushPending(chat)
      }
    },

    sendPendingInNewThread: async (chat, id, mode) => {
      const key = pendingSendKey(chat)
      const state = get()
      if (isOpeningChat(state, chat)) return false
      const session = state.sessions[sessionKey(chat.targetId, chat.agent)]
      const item = state.pendingSends[key]?.find((entry) => entry.id === id)
      const branching = isPendingBranch(mode)
      if ((branching && !canContinueQueued(chat.agent)) || !item || item.compact || item.sending ||
        submitting.has(key) || holdingPending.has(id) || state.threadChanges.has(key)) return false
      if (!session?.opened) {
        updatePending(chat, (list) => list.map((entry) => entry.id === id ? { ...entry, error: t('连接未就绪，请重新连接后再试') } : entry))
        return false
      }
      const token = threadNavigationToken()
      const cwd = currentThreads(state).find((thread) => thread.id === chat.threadId && thread.agent === chat.agent)?.cwd ||
        state.currentCwd
      const ownerKey = mode === 'side-continue'
        ? JSON.stringify([chat.targetId, isMainChat(state, chat) ? state.currentCwd : cwd, chat.agent, chat.threadId])
        : null
      if (ownerKey) restoreSavedSides(chat, ownerKey, cwd)
      // 每条消息各开一个侧聊，只复用还没写过内容的空白侧聊。
      const blankKey = ownerKey ? sideKeysOf(get(), ownerKey).find((key) => isBlankSide(get().sideChats[key]!)) : undefined
      const sideKey = ownerKey ? blankKey ?? nextSideKey(get(), ownerKey) : null
      const previousSide = blankKey ? get().sideChats[blankKey] : undefined
      let created: string | null = null
      let forked: true | undefined
      let pendingUser: PendingUser | null = null
      submitting.add(key)
      markSending(chat, id)
      if (sideKey) {
        const side = previousSide ?? newSideChat(chat, cwd)
        set((state) => ({ sideChats: { ...state.sideChats, [sideKey]: { ...side, busy: true } } }))
      }
      try {
        let thread
        let inheritedContext = false
        let input = item.input
        if (sideKey) {
          const source = get().sessions[session.key]?.state.threads[chat.threadId]
          ;({ thread, inheritedContext, forked } = await openSideThread(session, chat.threadId, cwd))
          const excerpt = !inheritedContext && usesPersistentSideFork(chat.agent) ? sideChatThreadExcerpt(source) : ''
          if (excerpt) {
            const withExcerpt: UserInput[] = [{ type: 'text', text: `${quoteBlock(excerpt)}\n`, text_elements: [] }, ...input]
            if (!turnInputSizeProblem(adaptTurnInput(chat.agent, withExcerpt))) input = withExcerpt
          }
        } else if (branching) {
          // 首轮尚未结束时省略轮次边界，由 Agent 复制已保存的历史。
          const source = get().sessions[session.key]?.state.threads[chat.threadId]
          const lastTurnId = source?.turns?.findLast((turn) => turn.outcome)?.id
            ?? ((!source || source.historyCursor) ? await readLatestEndedTurnId(session.rpc, chat.threadId) : null)
          ;({ thread } = await forkLatestHistory(session.rpc, chat.threadId, lastTurnId ?? undefined))
          if (thread?.id && thread.id !== chat.threadId) {
            useThreadPrefs.getState().setForkedFrom(chat.targetId, threadKey(chat.agent, thread.id), chat.threadId)
            // 持久分支沿用原标题并加 (n) 后缀，改名失败不影响发送。
            const title = forkedThreadTitle(get(), chat.targetId, chat.agent, chat.threadId)
            if (title && await setThreadName(session.rpc, thread.id, title).then(() => true, () => false)) {
              thread = { ...thread, name: title }
            }
          }
        } else {
          ;({ thread } = await startThread(session.rpc, cwd ? { cwd } : {}))
        }
        if (!thread?.id || thread.id === chat.threadId) throw new Error(t('未确认新对话已创建，排队消息已保留'))
        const threadId = thread.id
        created = threadId
        submitting.add(pendingSendKey({ ...chat, threadId }))
        patchSession(session.key, (value) => ({ ...value, state: loadThread(value.state, thread) }))
        inheritThreadPrefs(chat, threadId, item.overrides)
        pendingUser = userItemFromInput(globalThis.crypto.randomUUID(), input)
        addPendingUser(session.key, threadId, pendingUser)
        // 侧栏先显示新会话，不等首轮落盘后 thread/list 才列出。
        if (!sideKey || forked) {
          rememberLocalThread(pendingSendKey({ ...chat, threadId }), chat.targetId, {
            id: threadId,
            title: thread.name || withoutLeadingImages(pendingUser.text).trim().split('\n')[0]?.trim() || t('未命名对话'),
            preview: thread.preview || pendingUser.text,
            cwd: thread.cwd || cwd || '',
            createdAt: toTimestamp(thread.createdAt) || undefined,
            updatedAt: Date.now(),
            agent: chat.agent,
          })
        }
        if (sideKey) {
          patchSide(sideKey, {
            threadId, inheritedContext, forked, title: undefined,
            expired: false, error: null, firstMessage: '',
          })
          // 侧聊状态只在内存，记下分支以便重启后接回。
          if (forked) useThreadPrefs.getState().addSideBranch(chat.targetId, threadKey(chat.agent, chat.threadId), threadId)
          set((state) => state.sideChats[sideKey] ? showSideState(state, sideKey) : state)
        } else if (token === threadNavigationToken() && isMainChat(get(), chat)) {
          set({ currentThreadId: threadId, draftTerminalScope: undefined, error: null })
        }
        if (!sideKey || inheritedContext) {
          set((state) => ({ access: inheritBranchAccess(state.access, chat, threadId, useSettings.getState().settings.general.globalAccessModes) }))
        }
        await startTurn(session, threadId, input, item.overrides, pendingUser)
        if (sideKey) patchSide(sideKey, { firstMessage: item.text })
        updatePending(chat, (list) => list.filter((entry) => entry.id !== id))
        return true
      } catch (err) {
        if (created && pendingUser) removePendingUser(session.key, [created], pendingUser.id)
        const error = friendlyError(err, created ? t('新对话已创建但消息未发送，排队消息已保留') : t('新对话发送失败，排队消息已保留'))
        updatePending(chat, (list) => list.map((entry) => entry.id === id ? { ...entry, sending: false, bubbleId: undefined, error } : entry))
        if (created && sideKey) patchSide(sideKey, { error })
        else if (created && isMainChat(get(), { ...chat, threadId: created })) set({ error })
        return false
      } finally {
        if (sideKey) {
          const side = get().sideChats[sideKey]
          if (!created && !previousSide && side && !side.open && !side.draft && !side.annotations.length) {
            dropSide(sideKey, side)
          } else {
            patchSide(sideKey, { busy: false })
          }
        }
        submitting.delete(key)
        if (created) {
          const destination = { ...chat, threadId: created }
          submitting.delete(pendingSendKey(destination))
          void flushPending(destination)
          if (!sideKey || forked) void get().refreshThreads({ targetId: chat.targetId, cwd })
        }
        void flushPending(chat)
      }
    },

    compactConversation: async (instructions, sideKey) => {
      const initial = get()
      const side = sideKey ? initial.sideChats[sideKey] : undefined
      const activeSide = () => {
        const state = get()
        const current = sideKey ? state.sideChats[sideKey] : undefined
        return current?.open && sideKey === currentSideKey(state) && current.threadId === side?.threadId &&
          current.draftId === side?.draftId && !current.expired && !current.ending
      }
      if (sideKey && !activeSide()) return false
      const targetId = side?.targetId ?? initial.currentTargetId
      const threadId = side ? side.threadId : initial.currentThreadId
      const agent = side?.agent ?? initial.currentAgent
      if (!targetId || !threadId) return false
      const chat = { targetId, agent, threadId }
      const chatKey = pendingSendKey(chat)
      const key = sessionKey(targetId, agent)
      const session = initial.sessions[key]
      const view = session?.state.threads[threadId]
      const report = (error: string | null) => {
        if (sideKey) patchSide(sideKey, { error })
        else set({ error })
      }
      if (!session?.opened || !view || (!sideKey && initial.openingThread) || session.openedConfig?.directory !== configDirFor(targetId, agent)) {
        report(t('请先打开对话'))
        return false
      }
      if (initial.compacting[chatKey] || initial.pendingSends[chatKey]?.some((item) => item.compact)) return false
      const compactInstructions = instructions?.trim() || undefined
      if (compactInstructions && (!AGENT_CAPABILITIES[agent].compactInstructions || !view.compactInstructions)) {
        report(t('当前目标服务不支持填写压缩重点'))
        return false
      }
      if (initial.threadChanges.has(chatKey) || (side && initial.threadChanges.has(pendingSendKey(parentAddress(side))))) {
        report(t('正在更新该对话，请稍后重试'))
        return false
      }
      const quotas = useRateLimits.getState()
      const quota = (agent === 'codex' ? quotas.byTarget[targetId] : quotas.byAgent[key])?.snapshot
      if (agent === 'claude' ? claudeQuotaBlocked(quota) : codexQuotaBlocked(quota)) {
        report(t('当前额度已用完'))
        return false
      }
      // 会话在忙或前面还有排队内容时，压缩排到队尾。
      if (initial.sending || side?.busy || threadHasWork(chat) || view.pendingApprovals.length) {
        const item: PendingSend = { id: ++nextPendingId, text: '/compact', input: [], overrides: {}, compact: true,
          ...(compactInstructions ? { compactInstructions } : {}) }
        updatePending(chat, (list) => [...list, item])
        report(null)
        void flushPending(chat)
        return true
      }
      const token = threadNavigationToken()
      const isCurrent = () => (sideKey ? activeSide() : token === threadNavigationToken() && isMainChat(get(), chat))
        && get().sessions[key]?.rpc === session.rpc && get().sessions[key]?.opened === true
      submitting.add(chatKey)
      set((state) => ({ compacting: { ...state.compacting, [chatKey]: true } }))
      report(null)
      try {
        const quotaCheck = useRateLimits.getState().confirmExpiredQuota(targetId, agent)
        if (quotaCheck) {
          await quotaCheck
          if (codexQuotaBlocked(useRateLimits.getState().byTarget[targetId]?.snapshot)) throw new Error(t('当前额度已用完'))
        }
        if (agent === 'codex' && session.threadsAwaitingResume.has(threadId)) {
          await reopenThreadForSending(session, threadId)
        }
        if (!isCurrent()) return false
        const current = get().sessions[key]?.state.threads[threadId]
        if (!current || current.status === 'running' || current.pendingApprovals.length) {
          throw new Error(t('请先等待当前一轮结束'))
        }
        await startThreadCompaction(session.rpc, threadId, compactInstructions)
        return true
      } catch (error) {
        if (sideKey ? activeSide() : isMainChat(get(), chat)) report(friendlyError(error, t('压缩对话失败')))
        return false
      } finally {
        submitting.delete(chatKey)
        set((state) => {
          const compacting = { ...state.compacting }
          delete compacting[chatKey]
          return { compacting }
        })
        // 启动压缩期间发送的消息在排队；压缩没能开始时这里接着发送。
        void flushPending(chat)
      }
    },

  }

  return {
    actions, flushPending, pausePending, updatePending, interruptAndWait,
    inheritThreadPrefs, threadHasWork, observeSteerNotification, turnFinished,
  }
}
