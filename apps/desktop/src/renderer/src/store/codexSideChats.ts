import { agentChatEnabled } from '@qn/protocol'
import { addDraftQuote, AGENT_CAPABILITIES, forkLatestHistory, forkThread, loadRecentThreadHistory, loadThread, mergeDraftInput, openThreadHistory, readLatestEndedTurnId, startThread, t, takeSkillTokens, userItemFromInput } from '@qn/codex-client'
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
  activeSideKey, currentChatKey, currentSideChat, currentSideKey, currentThreads, isBlankSide, isOpeningChat, isUnsentSide, newSideChat, nextSideKey, parentAddress, pendingSendKey,
  showSideState, sideKeysOf, sideOwnerKey, sidePromotionBlock,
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

// 把任务范围交给会话配置，避免提示词进入用户气泡、重发正文和后续引用。
const codexSideInstructions = '这是独立的侧聊。只处理用户在本侧聊提出的请求。主聊历史和引用仅供参考，不要主动继续主聊任务。后续追问以本侧聊为准。' // i18n-ignore: 发给模型

export async function openSideThread(session: TargetSession, sourceId: string, cwd: string | null) {
  const { agent, rpc } = session
  const source = session.state.threads[sourceId]
  const instructions = agent === 'codex' ? { developerInstructions: codexSideInstructions } : {}
  if (usesPersistentSideFork(agent)) {
    const lastTurnId = source?.turns?.findLast((turn) => turn.outcome)?.id ?? await readLatestEndedTurnId(rpc, sourceId)
    if (lastTurnId) {
      // 继承原生会话历史，侧栏只加载追问后的新消息。
      const { thread } = await forkThread(rpc, sourceId, lastTurnId, { excludeTurns: true })
      if (!thread?.id || thread.ephemeral || thread.id === sourceId) throw new Error(t('创建侧边对话失败'))
      useThreadPrefs.getState().setForkedFrom(session.targetId, threadKey(agent, thread.id), sourceId)
      return { thread, inheritedContext: true, forked: true as const }
    }
    // 首轮未结束时没有可继承的保存边界，退回附带摘录的独立临时会话。
  } else if (supportsTemporarySideFork(agent, session)) {
    const lastTurnId = source?.turns?.findLast((turn) => turn.outcome)?.id ??
      (source?.historyCursor ? await readLatestEndedTurnId(rpc, sourceId) : null)
    // 首轮还在运行时不把未完成内容带进分支。旧的 Codex 会话仍可直接复制已保存历史。
    if (lastTurnId || (agent === 'codex' && source?.status !== 'running')) {
      const { thread } = await forkLatestHistory(rpc, sourceId, lastTurnId ?? undefined, { ephemeral: true, ...instructions })
      if (!thread?.id || thread.ephemeral !== true || thread.id === sourceId) throw new Error(t('创建侧边对话失败'))
      return { thread, inheritedContext: true }
    }
  }
  const { thread } = await startThread(rpc, { cwd, ephemeral: true, ...instructions })
  if (!thread?.id || thread.ephemeral !== true || thread.id === sourceId) throw new Error(t('创建侧边对话失败'))
  return { thread, inheritedContext: false }
}

export function createCodexSideChats({ get, set }: CodexStore, {
  sessions, submitting, interruptAndWait, updatePending, pausePending, inheritThreadPrefs,
}: {
  sessions: Pick<ReturnType<typeof createCodexSessions>, 'ensureOpen' | 'interruptFor' | 'patchSession'>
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

  function forgetSideBranch(side: SideChatState): void {
    if (!side.forked || !side.threadId) return
    useThreadPrefs.getState().removeSideBranch(side.targetId, threadKey(side.agent, side.parentThreadId), side.threadId)
  }

  /** 卸下侧聊并选中相邻的一个。showNext 表示面板保持展开，由相邻侧聊接着显示。 */
  function dropSide(key: string, side: SideChatState, showNext = false): void {
    if (!side.forked) forgetSideTranscript(side)
    forgetSideBranch(side)
    set((state) => {
      const ownerKey = sideOwnerKey(key)
      const keys = sideKeysOf(state, ownerKey)
      const index = keys.indexOf(key)
      const sideChats = { ...state.sideChats }
      delete sideChats[key]
      if (activeSideKey(state, ownerKey) !== key) return { sideChats }
      const { [ownerKey]: _dropped, ...activeSides } = state.activeSides
      const next = keys[index + 1] ?? keys[index - 1]
      if (!next) return { sideChats, activeSides }
      return showNext && state.sideChats[key]?.open ? showSideState({ sideChats, activeSides }, next)
        : { sideChats, activeSides: { ...activeSides, [ownerKey]: next } }
    })
  }

  /** 接回的持久分支等到首次显示时才读取历史。 */
  function resumeShownSide(): void {
    const key = currentSideKey(get())
    const side = get().sideChats[key]
    if (side?.open && side.restoring && !side.busy && side.threadId) void resumeForkedSide(key, { ...side, threadId: side.threadId })
  }

  function showSide(key: string): void {
    const show = () => {
      set((state) => {
        const side = state.sideChats[key]
        const parent = side && parentAddress(side)
        if (!parent || side.ending || isOpeningChat(state, parent) || state.threadChanges.has(pendingSendKey(parent))) return state
        return showSideState(state, key)
      })
      resumeShownSide()
    }
    // 面板已展开时只是换内容，不需要布局过渡。
    if (sideKeysOf(get(), sideOwnerKey(key)).some((item) => get().sideChats[item]?.open)) show()
    else transitionLayout('side-chat', show)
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
    // 继承主聊配置要先有模型列表：列表未就绪时历史配置落不成偏好，首轮也带不上模型，
    // Codex 的 thread/fork 不继承父会话模型，分支会退回默认模型。加载失败时照常创建。
    const modelsReady = useModels.getState().load(side.targetId, side.agent, session.rpc)
    const { thread, inheritedContext, forked } = await openSideThread(session, source.threadId, side.cwd)
    await modelsReady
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
    if (forked) {
      // 侧聊状态只在内存，记下分支以便重启后接回同一个侧聊。
      useThreadPrefs.getState().addSideBranch(side.targetId, threadKey(side.agent, side.parentThreadId), thread.id)
      void get().refreshThreads({ targetId: side.targetId, cwd: side.cwd })
    }
    return { threadId: thread.id, inheritedContext, forked }
  }

  /** 重新订阅持久分支并读取最近历史。调用方须先确认分支已断开且侧聊空闲。 */
  async function resumeForkedSide(key: string, side: SideChatState & { threadId: string }): Promise<void> {
    const { targetId, agent, threadId } = side
    const oldKey = pendingSendKey({ targetId, agent, threadId })
    submitting.add(oldKey)
    patchSide(key, { busy: true, error: null })
    try {
      if (!(await ensureOpen(targetId, agent))) throw new Error(t('连接未就绪'))
      const session = get().sessions[sessionKey(targetId, agent)]
      if (!session?.opened) throw new Error(t('连接未就绪'))
      const { thread, earlier } = await openThreadHistory(session.rpc, threadId, 'resume', undefined, 'short', { includeFirstPage: true })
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
      patchSide(key, { busy: false, restoring: undefined })
    }
  }

  /** 内存里没有侧聊时，按本机记录接回上次挂着的持久分支（例如重启之后），逐个显示时再读取历史。 */
  function restoreSavedSides(chat: ChatAddress, ownerKey: string, cwd: string | null): void {
    if (!usesPersistentSideFork(chat.agent) || sideKeysOf(get(), ownerKey).length) return
    const branches = useThreadPrefs.getState().byTarget[chat.targetId]?.sideBranches?.[threadKey(chat.agent, chat.threadId)] ?? []
    set((state) => {
      const sideChats = { ...state.sideChats }
      for (const branch of branches) {
        // 同一分支已挂在别处（例如同一主聊在另一个项目目录下打开）时不重复接回。
        if (branch === chat.threadId || Object.values(sideChats).some((side) =>
          side.targetId === chat.targetId && side.agent === chat.agent && side.threadId === branch)) continue
        sideChats[nextSideKey({ sideChats }, ownerKey)] = {
          ...newSideChat(chat, cwd),
          threadId: branch, forked: true, inheritedContext: true, expired: true, restoring: true,
        }
      }
      return { sideChats }
    })
  }

  /** 当前主聊可以打开侧聊时返回其地址、键和工作目录。 */
  function sideParent() {
    const state = get()
    // 侧聊沿用主聊的 Agent；不提供对话的 Agent（如 Claude）没有侧聊。
    if (!state.currentTargetId || !state.currentThreadId || !agentChatEnabled(state.currentAgent, useSettings.getState().settings.agents[state.currentTargetId]?.[state.currentAgent])) return null
    const chat = { targetId: state.currentTargetId, agent: state.currentAgent, threadId: state.currentThreadId }
    if (isOpeningChat(state, chat) || state.threadChanges.has(pendingSendKey(chat))) return null
    const parent = currentThreads(state).find((thread) => thread.id === chat.threadId && thread.agent === chat.agent)
    return { chat, ownerKey: currentChatKey(state), cwd: parent?.cwd || state.currentCwd }
  }

  const actions: Pick<CodexState, 'openSideChat' | 'addSideChat' | 'selectSideChat' | 'toggleSideChat' | 'addSideAnnotation' | 'editSideAnnotation' | 'removeSideAnnotation' |
    'sendSide' | 'setSideDraft' | 'updateSideDraft' | 'clearSideError' | 'closeSideChat' | 'restartSideChat' | 'endSideChat' | 'interruptSide' |
    'promoteSideChat'> = {
    openSideChat: (quote, threadId) => {
      const parent = sideParent()
      if (!parent) return
      const { chat, ownerKey, cwd } = parent
      restoreSavedSides(chat, ownerKey, cwd)
      const wanted = threadId && sideKeysOf(get(), ownerKey).find((key) => get().sideChats[key]?.threadId === threadId)
      const key = wanted || currentSideKey(get())
      if (get().sideChats[key]?.ending) return
      set((state) => {
        const side = state.sideChats[key] ?? newSideChat(chat, cwd)
        const annotations = quote?.trim() ? [...side.annotations, sideAnnotation(quote)] : side.annotations
        return { sideChats: { ...state.sideChats, [key]: { ...side, annotations } } }
      })
      showSide(key)
    },

    addSideChat: (quote) => {
      const parent = sideParent()
      if (!parent) return
      const { chat, ownerKey, cwd } = parent
      restoreSavedSides(chat, ownerKey, cwd)
      const blank = sideKeysOf(get(), ownerKey).find((key) => isBlankSide(get().sideChats[key]!))
      const current = currentSideKey(get())
      const unsent = quote?.trim() && get().sideChats[current] && isUnsentSide(get().sideChats[current]!) ? current : blank
      const key = unsent ?? nextSideKey(get(), ownerKey)
      if (!unsent) set((state) => ({ sideChats: { ...state.sideChats, [key]: newSideChat(chat, cwd) } }))
      if (quote?.trim()) patchSide(key, { annotations: [...get().sideChats[key]!.annotations, sideAnnotation(quote)] })
      showSide(key)
    },

    selectSideChat: (key) => {
      const state = get()
      if (state.sideChats[key] && sideOwnerKey(key) === currentChatKey(state)) showSide(key)
    },

    toggleSideChat: () => {
      const state = get()
      if (!state.currentTargetId || !state.currentThreadId) return
      if (currentSideChat(state)?.open) state.closeSideChat()
      else state.openSideChat()
    },

    addSideAnnotation: (quote, comment) => {
      const state = get()
      const side = currentSideChat(state)
      if (side && !side.ending && quote.trim()) {
        patchSide(currentSideKey(state), { annotations: addDraftQuote(side.annotations, sideAnnotation(quote, comment)) })
      }
    },
    editSideAnnotation: (id, change) => {
      const state = get()
      const side = currentSideChat(state)
      if (side && !side.busy) {
        patchSide(currentSideKey(state), {
          annotations: side.annotations.map((annotation) => annotation.id === id ? { ...annotation, ...change } : annotation),
        })
      }
    },
    removeSideAnnotation: (id) => {
      const state = get()
      const side = currentSideChat(state)
      if (side && !side.busy) {
        patchSide(currentSideKey(state), { annotations: side.annotations.filter((annotation) => annotation.id !== id) })
      }
    },

    sendSide: async (text, mode, knownSkills = []) => {
      const state = get()
      const key = currentSideKey(state)
      const side = state.sideChats[key]
      if (!side || side.busy || side.expired || isOpeningChat(state, parentAddress(side)) ||
        state.threadChanges.has(pendingSendKey(parentAddress(side)))) return false
      const attachments = side.attachments ?? []
      const body = composeMessageText(text, attachments)
      let annotations = side.annotations
      let message = buildAnnotatedMessage(annotations, body)
      const { skills } = takeSkillTokens(text, knownSkills)
      let input = buildUserInput(message, attachments, skills)
      const attachmentError = attachmentsBlocking(attachments) ?? turnInputSizeProblem(adaptTurnInput(side.agent, input))
      if (attachmentError) {
        patchSide(key, { error: attachmentError })
        return false
      }
      if (!input.length) return false
      const initialSend = side.threadId ? undefined : userItemFromInput(globalThis.crypto.randomUUID(), input)
      patchSide(key, { busy: true, error: null, initialSend, draft: '', annotations: [], attachments: [], skills: [] })
      const { targetId, agent } = side
      let sent = false
      const restoredAnnotations = [...side.annotations]
      const onLateDelivery = () => {
        const latest = get().sideChats[key]
        if (latest?.draftId === side.draftId && latest.draft === text && latest.annotations === restoredAnnotations &&
          latest.attachments === attachments && latest.skills === side.skills) {
          patchSide(key, { draft: '', annotations: [], attachments: [], skills: [] })
        }
      }
      try {
        let threadId = side.threadId
        if (!threadId) {
          const created = await createSideThread(side)
          threadId = created.threadId
          patchSide(key, { ...created, draftModel: undefined, draftAccess: undefined })
          // 持久分支退回临时会话时不带主聊历史，用户没有附引用就补上主聊摘录。
          if (!created.inheritedContext && usesPersistentSideFork(agent) && !annotations.length) {
            const parent = get().sessions[sessionKey(targetId, agent)]?.state.threads[side.parentThreadId]
            const excerpt = sideChatThreadExcerpt(parent)
            if (excerpt) {
              const withExcerpt = [sideAnnotation(excerpt)]
              const nextMessage = buildAnnotatedMessage(withExcerpt, body)
              const nextInput = buildUserInput(nextMessage, attachments, skills)
              if (!turnInputSizeProblem(adaptTurnInput(agent, nextInput))) {
                annotations = withExcerpt
                message = nextMessage
                input = nextInput
              }
            }
          }
        }
        if (get().sending) throw new Error(t('正在提交另一条消息，请稍后重试'))
        if (get().sideChats[key]?.expired) {
          patchSide(key, { initialSend: initialSend && { ...initialSend, sendError: 'failed' } })
          return false
        }
        const sending = get().send(message, { targetId, agent, threadId, sideKey: key, mode, input, onLateDelivery,
          skipTranslation: get().sideChats[key]?.draftSkipTranslation })
        patchSide(key, { initialSend: undefined, draftSkipTranslation: undefined })
        sent = await sending
        const latest = get().sideChats[key]
        if (sent && latest) {
          patchSide(key, {
            firstMessage: latest.firstMessage || buildAnnotatedMessage(annotations, stripAttachmentPlaceholders(text, attachments)),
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
        const latest = get().sideChats[key]
        if (latest?.draftId === side.draftId && !sent) {
          if (!latest.draft && !latest.attachments?.length && !latest.annotations.length && !latest.skills?.length) {
            patchSide(key, { busy: false, draft: text, attachments, annotations: restoredAnnotations, skills: side.skills })
          } else {
            const restored = mergeDraftInput({ text, attachments }, { text: latest.draft, attachments: latest.attachments ?? [] })
            patchSide(key, { busy: false, draft: restored.text, attachments: restored.attachments,
              annotations: [...side.annotations, ...latest.annotations], skills: [...new Set([...(side.skills ?? []), ...(latest.skills ?? [])])] })
          }
        } else if (latest?.draftId === side.draftId) patchSide(key, { busy: false })
      }
    },

    setSideDraft: (draft) => patchSide(currentSideKey(get()), { draft }),
    updateSideDraft: (key, draftId, update) => set((state) => {
      const side = state.sideChats[key]
      if (!side || side.draftId !== draftId) return state
      return { sideChats: { ...state.sideChats, [key]: { ...side, ...update(side) } } }
    }),
    clearSideError: () => patchSide(currentSideKey(get()), { error: null }),
    closeSideChat: () => {
      const state = get()
      const key = currentSideKey(state)
      if (state.sideChats[key]?.open) transitionLayout('side-chat', () => patchSide(key, { open: false }))
    },
    restartSideChat: async () => {
      const state = get()
      const side = currentSideChat(state)
      if (!side?.expired || !side.threadId || side.busy || isOpeningChat(state, parentAddress(side)) ||
        state.threadChanges.has(pendingSendKey(parentAddress(side)))) return
      const key = currentSideKey(state)
      const oldKey = pendingSendKey({ ...side, threadId: side.threadId })
      if (submitting.has(oldKey)) return
      if (side.forked) {
        await resumeForkedSide(key, { ...side, threadId: side.threadId })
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
    endSideChat: async (discardUnsent = false, branch = 'keep', sideKey) => {
      const state = get()
      const key = sideKey ?? currentSideKey(state)
      if (sideOwnerKey(key) !== currentChatKey(state)) return
      const side = state.sideChats[key]
      if (!side || state.threadChanges.has(pendingSendKey(parentAddress(side)))) return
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
      let ended = false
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
        dropSide(key, side, true)
        resumeShownSide()
        ended = true
      } catch (err) {
        if (chat) pausePending(chat, t('结束侧聊失败，队列已暂停'))
        patchSide(key, { busy: false, ending: false, error: friendlyError(err, t('结束侧聊失败')) })
      } finally {
        if (chatKey) submitting.delete(chatKey)
      }
      if (ended && branch === 'remove' && side.forked && chat) {
        // 侧聊已卸下，按普通会话移除，失败时由会话移除流程提示，分支仍留在会话列表。
        const { delete: canDelete, archive: canArchive } = AGENT_CAPABILITIES[agent]
        const options = { targetId, allowRunning: true }
        if (canDelete) await get().deleteThread(chat.threadId, agent, options)
        else if (canArchive) await get().archiveThread(chat.threadId, agent, options)
      }
    },

    promoteSideChat: async () => {
      const state = get()
      const key = currentSideKey(state)
      const side = state.sideChats[key]
      if (!side?.threadId || sidePromotionBlock(side) || state.threadChanges.has(pendingSendKey(parentAddress(side)))) return false
      const { targetId, agent, threadId } = side
      // 主聊和侧聊共用同一会话视图与发送队列，运行中的轮次、审批和排队消息随分支一起到主区。
      await get().openThread(threadId, agent)
      const latest = get()
      if (latest.currentTargetId !== targetId || latest.currentAgent !== agent || latest.currentThreadId !== threadId) return false
      const current = latest.sideChats[key]
      if (current?.threadId === threadId) dropSide(key, current)
      return true
    },

    interruptSide: async () => {
      const key = currentSideKey(get())
      const side = get().sideChats[key]
      if (side?.threadId) await interruptFor(side.targetId, side.agent, side.threadId, (error) => {
        if (get().sideChats[key]?.threadId === side.threadId) patchSide(key, { error })
      })
    },

  }

  return { actions, patchSide, expireSides, dropSide, sideHasWork, restoreSavedSides }
}
