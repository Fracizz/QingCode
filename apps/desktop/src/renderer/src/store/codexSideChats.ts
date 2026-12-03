import { AGENT_CAPABILITIES, forkThread, loadRecentThreadHistory, loadThread, openThreadHistory, readLatestEndedTurnId, startThread, t, takeSkillTokens, userItemFromInput } from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { inheritBranchAccess, rememberAccessMode } from '../features/access/accessModel'
import { adaptTurnInput } from '../features/composer/agentInput'
import { turnInputSizeProblem } from '../features/composer/images'
import { useSettings } from '../features/settings/settingsStore'
import { friendlyError } from '../lib/errors'
import { sessionKey } from '../lib/agents'
import { buildAnnotatedMessage, sideChatThreadExcerpt, type Annotation } from '../lib/annotations'
import { attachmentsBlocking, buildUserInput, composeMessageText, stripAttachmentPlaceholders } from '../lib/attachments'
import { threadKey } from '../lib/threads'
import { transitionLayout } from '../lib/viewTransition'
import { useModels } from './models'
import {
  currentChatKey, currentSideChat, currentThreads, isOpeningChat, newSideChat, parentAddress, pendingSendKey,
  type ChatAddress, type CodexState, type CodexStore, type PendingSend, type SideChatState,
  type TargetSession,
} from './codexState'
import type { createCodexSessions } from './codexSessions'
import { useThreadPrefs } from './threadPrefs'
import { markThreadUnread } from './unreadSync'

export function supportsTemporarySideFork(agent: AgentKind, session: TargetSession | undefined): boolean {
  const { ephemeralFork, sideChatFork } = AGENT_CAPABILITIES[agent]
  // Codex 在旧版 daemon 已支持临时分支。
  return sideChatFork === 'temporary' && ephemeralFork && (session?.openedConfig?.ephemeralFork ?? agent === 'codex')
}

export function usesPersistentSideFork(agent: AgentKind): boolean {
  const { fork, sideChatFork } = AGENT_CAPABILITIES[agent]
  return fork && sideChatFork === 'persistent'
}

export async function openSideThread(session: TargetSession, sourceId: string, cwd: string | null) {
  const { agent, rpc } = session
  const source = session.state.threads[sourceId]
  if (usesPersistentSideFork(agent)) {
    const lastTurnId = source?.turns?.findLast((turn) => turn.outcome)?.id ?? await readLatestEndedTurnId(rpc, sourceId)
    if (!lastTurnId) throw new Error(t('主对话有已结束的轮次后才能开启分支侧聊'))
    // 继承原生会话历史，侧栏只加载追问后的新消息。
    const { thread } = await forkThread(rpc, sourceId, lastTurnId, { excludeTurns: true })
    if (!thread?.id || thread.ephemeral || thread.id === sourceId) throw new Error(t('创建侧边对话失败'))
    useThreadPrefs.getState().setForkedFrom(session.targetId, threadKey(agent, thread.id), sourceId)
    return { thread, inheritedContext: true, forked: true as const }
  }
  if (supportsTemporarySideFork(agent, session)) {
    const lastTurnId = source?.turns?.findLast((turn) => turn.outcome)?.id ??
      (source?.historyCursor ? await readLatestEndedTurnId(rpc, sourceId) : null)
    // 首轮还在运行时不把未完成内容带进分支。旧的 Codex 会话仍可直接复制已保存历史。
    if (lastTurnId || (agent === 'codex' && source?.status !== 'running')) {
      const { thread } = await forkThread(rpc, sourceId, lastTurnId ?? undefined, { ephemeral: true })
      if (!thread?.id || thread.ephemeral !== true || thread.id === sourceId) throw new Error(t('创建侧边对话失败'))
      return { thread, inheritedContext: true }
    }
  }
  const { thread } = await startThread(rpc, { cwd, ephemeral: true })
  if (!thread?.id || thread.ephemeral !== true || thread.id === sourceId) throw new Error(t('创建侧边对话失败'))
  return { thread, inheritedContext: false }
}

export function createCodexSideChats({ get, set }: CodexStore, {
  sessions, changingParentThreads, submitting, interruptAndWait, updatePending, pausePending, inheritThreadPrefs,
}: {
  sessions: Pick<ReturnType<typeof createCodexSessions>, 'ensureOpen' | 'interruptFor' | 'patchSession'>
  changingParentThreads: Set<string>
  submitting: Set<string>
  interruptAndWait: (session: TargetSession, threadId: string, turnId: string, mode: 'end') => Promise<void>
  updatePending: (chat: ChatAddress, update: (list: PendingSend[]) => PendingSend[]) => void
  pausePending: (chat: ChatAddress, error: string) => void
  inheritThreadPrefs: (source: ChatAddress, threadId: string) => void
}) {
  const { ensureOpen, interruptFor, patchSession } = sessions

  function patchSide(key: string, patch: Partial<SideChatState>) {
    set((state) => {
      const side = state.sideChats[key]
      return side ? { sideChats: { ...state.sideChats, [key]: { ...side, ...patch } } } : state
    })
  }

  function expireSides(targetId: string, agent: AgentKind, threadId?: string) {
    for (const [key, side] of Object.entries(get().sideChats)) {
      if (side.threadId && side.targetId === targetId && side.agent === agent && (!threadId || side.threadId === threadId)) {
        patchSide(key, { expired: true, error: side.forked ? t('分支已断开，可重新打开。') : t('侧聊已结束，可重新开始。') })
        pausePending({ targetId, agent, threadId: side.threadId }, side.forked ? t('分支已断开，重新打开后可继续发送') : t('侧聊已结束，重开后可继续发送'))
      }
    }
  }

  let nextSideAnnotationId = 0
  const sideAnnotation = (quote: string, comment = ''): Annotation =>
    ({ id: `side-${++nextSideAnnotationId}`, quote, comment })
  const forgetSideTranscript = (side: SideChatState) => {
    const { targetId, agent, threadId } = side
    if (!threadId) return
    patchSession(sessionKey(targetId, agent), (session) => {
      const threads = { ...session.state.threads }
      delete threads[threadId]
      return { ...session, state: { ...session.state, threads } }
    })
  }

  function dropSide(key: string, side: SideChatState): void {
    if (!side.forked) forgetSideTranscript(side)
    set((state) => {
      const sideChats = { ...state.sideChats }
      delete sideChats[key]
      return { sideChats }
    })
  }

  function sideHasWork(side: SideChatState): boolean {
    if (side.busy) return true
    if (!side.threadId) return false
    const key = pendingSendKey({ ...side, threadId: side.threadId })
    const view = get().sessions[sessionKey(side.targetId, side.agent)]?.state.threads[side.threadId]
    return submitting.has(key) || !!get().pendingSends[key]?.length ||
      (!side.expired && (view?.status === 'running' || !!view?.pendingApprovals.length))
  }

  async function createSideThread(side: SideChatState) {
    const key = sessionKey(side.targetId, side.agent)
    if (!await ensureOpen(side.targetId, side.agent)) throw new Error(get().sessions[key]?.openError ?? t('连接失败'))
    const session = get().sessions[key]!
    const source = parentAddress(side)
    const { thread, inheritedContext, forked } = await openSideThread(session, source.threadId, side.cwd)
    patchSession(key, (value) => ({ ...value, state: loadThread(value.state, thread) }))
    inheritThreadPrefs(source, thread.id)
    if (side.draftModel) {
      const saved = get().sessions[key]?.state.threads[thread.id]?.savedConfig
      useModels.getState().rememberThreadPrefs(side.targetId, side.agent, thread.id,
        { ...side.draftModel, seen: saved })
    }
    const draftAccess = side.draftAccess
    set((state) => {
      const access = inheritedContext
        ? inheritBranchAccess(state.access, source, thread.id, useSettings.getState().settings.general.globalAccessModes)
        : state.access
      return {
        access: draftAccess ? rememberAccessMode(access, { ...source, threadId: thread.id }, draftAccess) : access,
      }
    })
    if (forked) void get().refreshThreads({ targetId: side.targetId, cwd: side.cwd })
    return { threadId: thread.id, inheritedContext, forked }
  }

  const actions: Pick<CodexState, 'openSideChat' | 'toggleSideChat' | 'addSideAnnotation' | 'editSideAnnotation' | 'removeSideAnnotation' |
    'sendSide' | 'setSideDraft' | 'updateSideDraft' | 'clearSideError' | 'closeSideChat' | 'restartSideChat' | 'endSideChat' | 'interruptSide'> = {
    openSideChat: (quote) => {
      const state = get()
      if (!state.currentTargetId || !state.currentThreadId) return
      const chat = { targetId: state.currentTargetId, agent: state.currentAgent, threadId: state.currentThreadId }
      if (isOpeningChat(state, chat) || changingParentThreads.has(pendingSendKey(chat))) return
      const key = currentChatKey(state)
      const parent = currentThreads(state).find((thread) => thread.id === state.currentThreadId && thread.agent === state.currentAgent)
      const existing = state.sideChats[key]
      const side = existing ?? newSideChat({
        targetId: state.currentTargetId, agent: state.currentAgent, threadId: state.currentThreadId,
      }, parent?.cwd || state.currentCwd)
      if (side.ending) return
      const show = () => set((latest) => {
        const current = latest.sideChats[key] ?? side
        if (current.ending || isOpeningChat(latest, chat) || changingParentThreads.has(pendingSendKey(chat))) return latest
        const annotations = quote?.trim() ? [...current.annotations, sideAnnotation(quote)] : current.annotations
        return { sideChats: { ...latest.sideChats, [key]: { ...current, open: true, annotations } } }
      })
      if (side.open) show()
      else transitionLayout('side-chat', show)
    },

    toggleSideChat: () => {
      const state = get()
      const { currentTargetId, currentAgent, currentThreadId } = state
      if (!currentTargetId || !currentThreadId) return
      const side = currentSideChat(state)
      if (side?.open) state.closeSideChat()
      else {
        const thread = state.sessions[sessionKey(currentTargetId, currentAgent)]?.state.threads[currentThreadId]
        state.openSideChat(side || usesPersistentSideFork(currentAgent) ? undefined : sideChatThreadExcerpt(thread))
      }
    },

    addSideAnnotation: (quote, comment) => {
      const state = get()
      const side = currentSideChat(state)
      if (side && !side.ending && quote.trim()) {
        patchSide(currentChatKey(state), { annotations: [...side.annotations, sideAnnotation(quote, comment)] })
      }
    },
    editSideAnnotation: (id, quote) => {
      const state = get()
      const side = currentSideChat(state)
      if (side && !side.busy) {
        patchSide(currentChatKey(state), {
          annotations: side.annotations.map((annotation) => annotation.id === id ? { ...annotation, quote } : annotation),
        })
      }
    },
    removeSideAnnotation: (id) => {
      const state = get()
      const side = currentSideChat(state)
      if (side && !side.busy) {
        patchSide(currentChatKey(state), { annotations: side.annotations.filter((annotation) => annotation.id !== id) })
      }
    },

    sendSide: async (text, mode, knownSkills = []) => {
      const state = get()
      const key = currentChatKey(state)
      const side = state.sideChats[key]
      if (!side || side.busy || side.expired || isOpeningChat(state, parentAddress(side)) ||
        changingParentThreads.has(pendingSendKey(parentAddress(side)))) return false
      const attachments = side.attachments ?? []
      const body = composeMessageText(text, attachments)
      const annotations = side.annotations
      const message = buildAnnotatedMessage(annotations, body)
      const { skills } = takeSkillTokens(text, knownSkills)
      const input = buildUserInput(message, attachments, skills)
      const attachmentError = attachmentsBlocking(attachments) ?? turnInputSizeProblem(adaptTurnInput(side.agent, input))
      if (attachmentError) {
        patchSide(key, { error: attachmentError })
        return false
      }
      if (!input.length) return false
      const initialSend = side.threadId ? undefined : userItemFromInput(globalThis.crypto.randomUUID(), input)
      patchSide(key, { busy: true, error: null, initialSend })
      const { targetId, agent } = side
      try {
        let threadId = side.threadId
        if (!threadId) {
          const created = await createSideThread(side)
          threadId = created.threadId
          patchSide(key, { ...created, draftModel: undefined, draftAccess: undefined })
        }
        if (get().sending) throw new Error(t('正在提交另一条消息，请稍后重试'))
        if (get().sideChats[key]?.expired) {
          patchSide(key, { initialSend: initialSend && { ...initialSend, sendError: 'failed' } })
          return false
        }
        const sending = get().send(message, { targetId, agent, threadId, sideKey: key, mode, input })
        patchSide(key, { initialSend: undefined })
        const sent = await sending
        const latest = get().sideChats[key]
        if (sent && latest) {
          const sentAnnotations = new Set(annotations.map((annotation) => annotation.id))
          patchSide(key, {
            firstMessage: latest.firstMessage || buildAnnotatedMessage(annotations, stripAttachmentPlaceholders(text, attachments)),
            draft: latest.draft === text ? '' : stripAttachmentPlaceholders(latest.draft, attachments),
            attachments: latest.attachments?.filter((item) => !attachments.includes(item)),
            skills: latest.skills?.filter((item) => !side.skills?.includes(item)),
            annotations: latest.annotations.filter((annotation) => !sentAnnotations.has(annotation.id)),
          })
        }
        return sent
      } catch (err) {
        patchSide(key, {
          error: friendlyError(err, t('侧聊发送失败')),
          initialSend: initialSend && { ...initialSend, sendError: 'failed' },
        })
        return false
      } finally {
        patchSide(key, { busy: false })
      }
    },

    setSideDraft: (draft) => patchSide(currentChatKey(get()), { draft }),
    updateSideDraft: (key, draftId, update) => set((state) => {
      const side = state.sideChats[key]
      if (!side || side.draftId !== draftId) return state
      return { sideChats: { ...state.sideChats, [key]: { ...side, ...update(side) } } }
    }),
    clearSideError: () => patchSide(currentChatKey(get()), { error: null }),
    closeSideChat: () => {
      const state = get()
      const key = currentChatKey(state)
      if (state.sideChats[key]?.open) transitionLayout('side-chat', () => patchSide(key, { open: false }))
    },
    restartSideChat: async () => {
      const state = get()
      const side = currentSideChat(state)
      if (!side?.expired || !side.threadId || side.busy || isOpeningChat(state, parentAddress(side)) ||
        changingParentThreads.has(pendingSendKey(parentAddress(side)))) return
      const key = currentChatKey(state)
      const oldKey = pendingSendKey({ ...side, threadId: side.threadId })
      if (submitting.has(oldKey)) return
      if (side.forked) {
        const { targetId, agent, threadId } = side
        submitting.add(oldKey)
        patchSide(key, { busy: true, error: null })
        try {
          if (!(await ensureOpen(targetId, agent))) throw new Error(t('连接未就绪'))
          const session = get().sessions[sessionKey(targetId, agent)]
          if (!session?.opened) throw new Error(t('连接未就绪'))
          const { thread, earlier } = await openThreadHistory(session.rpc, threadId, 'resume')
          patchSession(session.key, (value) => {
            const threadsAwaitingResume = new Set(value.threadsAwaitingResume)
            threadsAwaitingResume.delete(threadId)
            return {
              ...value,
              threadsAwaitingResume,
              state: loadRecentThreadHistory(value.state, thread, earlier, value.state.threads[threadId]),
            }
          })
          patchSide(key, { expired: false })
        } catch (err) {
          patchSide(key, { error: friendlyError(err, t('重新打开分支失败')) })
        } finally {
          submitting.delete(oldKey)
          patchSide(key, { busy: false })
        }
        return
      }
      if (!state.pendingSends[oldKey]?.length) {
        forgetSideTranscript(side)
        patchSide(key, {
          threadId: null, inheritedContext: undefined, expired: false, error: null, firstMessage: '',
          draft: side.annotations.length ? side.draft : side.draft || side.firstMessage,
        })
        return
      }
      patchSide(key, { busy: true })
      try {
        // 保留提交顺序，并让用户决定何时在新的上下文里继续发送。
        const created = await createSideThread(side)
        const { threadId } = created
        const newKey = pendingSendKey({ ...side, threadId })
        set((state) => {
          const { [oldKey]: queue, ...pendingSends } = state.pendingSends
          if (queue?.length) {
            pendingSends[newKey] = queue.map((item, index) => index === 0
              ? { ...item, error: t('侧聊已重开，检查后可继续发送') }
              : item)
          }
          return { pendingSends }
        })
        if (side.threadId !== threadId) forgetSideTranscript(side)
        patchSide(key, { ...created, firstMessage: '', expired: false, busy: false, error: null })
      } catch (err) {
        patchSide(key, { busy: false, error: friendlyError(err, t('重新开始侧聊失败')) })
      }
    },
    endSideChat: async (discardUnsent = false) => {
      const state = get()
      const key = currentChatKey(state)
      const side = state.sideChats[key]
      if (!side || changingParentThreads.has(pendingSendKey(parentAddress(side)))) return
      const { targetId, agent, threadId } = side
      const chat = threadId ? { targetId, agent, threadId } : null
      const chatKey = chat ? pendingSendKey(chat) : null
      if (side.busy || (chatKey && submitting.has(chatKey))) return
      if (!discardUnsent && (side.draft.trim() || side.attachments?.length || side.annotations.length || (chatKey && state.pendingSends[chatKey]?.length))) {
        patchSide(key, { error: t('请先确认丢弃侧边对话中未发送的内容') })
        return
      }
      // 中断确认与取消订阅之间，阻止完成事件触发下一条排队消息。
      if (chatKey) submitting.add(chatKey)
      patchSide(key, { busy: true, ending: true, error: null })
      try {
        if (threadId && !side.expired) {
          const session = state.sessions[sessionKey(targetId, agent)]
          if (!session?.opened) throw new Error(t('侧聊连接已断开'))
          const view = session.state.threads[threadId]
          if (view?.status === 'running') {
            if (!view.activeTurnId) throw new Error(t('暂未收到当前轮次，请稍后重试'))
            await interruptAndWait(session, threadId, view.activeTurnId, 'end')
          }
          if (!get().sideChats[key]?.expired) {
            const current = get().sessions[session.key]
            if (!current?.opened || current.rpc !== session.rpc) throw new Error(t('侧聊连接已断开'))
            const live = current.state.threads[threadId]
            if (live?.status === 'running' || live?.pendingApprovals.length) {
              throw new Error(t('侧聊仍有活动轮次或待处理审批，请检查后重试'))
            }
            if (!side.forked) await session.rpc.request('thread/unsubscribe', { threadId })
          }
        }
        if (chat && chatKey && get().pendingSends[chatKey]?.length) updatePending(chat, () => [])
        if (side.forked && chat) {
          patchSession(sessionKey(targetId, agent), (session) => {
            const view = session.state.threads[chat.threadId]
            const latest = view?.turns?.at(-1)
            if (!view || !latest?.outcome) return session
            const thread = { ...view, acknowledgedTurnId: latest.promptSuggestionTurnId ?? latest.id }
            return { ...session, state: { ...session.state, threads: { ...session.state.threads, [chat.threadId]: thread } } }
          })
          markThreadUnread(targetId, agent, chat.threadId, false)
        }
        dropSide(key, side)
      } catch (err) {
        if (chat) pausePending(chat, t('结束侧聊失败，队列已暂停'))
        patchSide(key, { busy: false, ending: false, error: friendlyError(err, t('结束侧聊失败')) })
      } finally {
        if (chatKey) submitting.delete(chatKey)
      }
    },

    interruptSide: async () => {
      const side = currentSideChat(get())
      if (side?.threadId) await interruptFor(side.targetId, side.agent, side.threadId)
    },

  }

  return { actions, patchSide, expireSides, dropSide, sideHasWork }
}
