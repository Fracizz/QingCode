import { agentChatEnabled } from '@qn/protocol'
import { addDraftQuote, forkLatestHistory, isThreadHistoryMissing, loadRecentThreadHistory, loadThread, mergeDraftInput, openThreadHistory, readLatestEndedTurnId, setThreadName, startThread, t, takeSkillTokens, userItemFromInput } from '@qn/codex-client'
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
import { sideChatQuestionTitle } from './chatTitle'
import { useModels } from './models'
import {
  activeSideKey, currentChatKey, currentSideChat, currentSideKey, currentThreads, isBlankDraft, isBlankSide, isOpeningChat, isUnsentSide, newSideChat, nextSideKey, openSideKeysOf, parentAddress, pendingSendKey,
  showSideState, sideChatStatus, sideKeysOf, sideOwnerKey, sidePromotionBlock,
  type ChatAddress, type CodexState, type CodexStore, type SideChatState,
  type TargetSession,
} from './codexState'
import type { createCodexSessions } from './codexSessions'
import { useThreadPrefs } from './threadPrefs'
import { markThreadUnread } from './unreadSync'

// 把任务范围交给会话配置，避免提示词进入用户气泡、重发正文和后续引用。
const codexSideInstructions = '这是独立的侧聊。只处理用户在本侧聊提出的请求。主聊历史和引用仅供参考，不要主动继续主聊任务。后续追问以本侧聊为准。' // i18n-ignore: 发给模型

/** 为侧聊创建一个保存在会话列表的会话，用首个问题命名，并记到主聊名下。 */
export async function openSideThread(session: TargetSession, sourceId: string, cwd: string | null, question: string) {
  const { agent, rpc, targetId } = session
  const source = session.state.threads[sourceId]
  const instructions = agent === 'codex' ? { developerInstructions: codexSideInstructions } : {}
  const lastTurnId = source?.turns?.findLast((turn) => turn.outcome)?.id ??
    (agent !== 'codex' || source?.historyCursor ? await readLatestEndedTurnId(rpc, sourceId) : null)
  // 首轮未结束时没有可继承的边界，改开独立会话。旧的 Codex 会话没有轮次记录，仍可直接复制已保存历史。
  const inheritedContext = !!lastTurnId || (agent === 'codex' && source?.status !== 'running')
  // 侧聊只加载追问后的新消息，继承的历史留给 Agent。
  const { thread } = inheritedContext
    ? await forkLatestHistory(rpc, sourceId, lastTurnId ?? undefined, { excludeTurns: true, ...instructions })
    : await startThread(rpc, { cwd, ...instructions })
  if (!thread?.id || thread.ephemeral || thread.id === sourceId) throw new Error(t('创建侧边对话失败'))
  const prefs = useThreadPrefs.getState()
  if (inheritedContext) prefs.setForkedFrom(targetId, threadKey(agent, thread.id), sourceId)
  prefs.addSideBranch(targetId, threadKey(agent, sourceId), thread.id)
  // 分支默认沿用主聊标题，保留多个侧聊时无法区分。改名失败不影响发送。
  const name = sideChatQuestionTitle(question)?.slice(0, 80)
  const named = !!name && await setThreadName(rpc, thread.id, name).then(() => true, () => false)
  return { thread: named ? { ...thread, name } : thread, inheritedContext }
}

export function createCodexSideChats({ get, set }: CodexStore, {
  sessions, submitting, pausePending, inheritThreadPrefs,
}: {
  sessions: Pick<ReturnType<typeof createCodexSessions>, 'ensureOpen' | 'interruptFor' | 'patchSession'>
  submitting: Set<string>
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
        patchSide(key, { expired: true, error: t('分支已断开，可重新打开。') })
        pausePending({ targetId, agent, threadId: side.threadId }, t('分支已断开，重新打开后可继续发送'))
      }
    }
  }

  let nextSideAnnotationId = 0
  const sideAnnotation = (quote: string, comment = ''): Annotation =>
    ({ id: `side-${++nextSideAnnotationId}`, quote, comment })

  /** 一个侧聊让出标签后，选中相邻的一个。showNext 表示面板保持展开，由相邻侧聊接着显示。 */
  function leaveSide(state: CodexState, key: string, sideChats: CodexState['sideChats'], showNext: boolean): Partial<CodexState> {
    const ownerKey = sideOwnerKey(key)
    if (activeSideKey(state, ownerKey) !== key) return { sideChats }
    const keys = openSideKeysOf(state, ownerKey)
    const index = keys.indexOf(key)
    const { [ownerKey]: _left, ...activeSides } = state.activeSides
    const next = keys[index + 1] ?? keys[index - 1]
    if (!next) return { sideChats, activeSides }
    return showNext && state.sideChats[key]?.open ? showSideState({ sideChats, activeSides }, next)
      : { sideChats, activeSides: { ...activeSides, [ownerKey]: next } }
  }

  /** 从主聊名下移除侧聊，会话本身不受影响。 */
  function dropSide(key: string, side: SideChatState, showNext = false): void {
    if (side.threadId) {
      useThreadPrefs.getState().removeSideBranch(side.targetId, threadKey(side.agent, side.parentThreadId), side.threadId)
    }
    set((state) => {
      const { [key]: _dropped, ...sideChats } = state.sideChats
      return leaveSide(state, key, sideChats, showNext)
    })
    if (showNext) resumeShownSide()
  }

  /** 接回的侧聊等到首次显示时才读取历史。 */
  function resumeShownSide(): void {
    const key = currentSideKey(get())
    const side = get().sideChats[key]
    if (side?.open && side.restoring && !side.busy && side.threadId) void resumeSide(key, { ...side, threadId: side.threadId })
  }

  function showSide(key: string): void {
    const show = () => {
      set((state) => {
        const side = state.sideChats[key]
        const parent = side && parentAddress(side)
        if (!parent || isOpeningChat(state, parent) || state.threadChanges.has(pendingSendKey(parent))) return state
        // 关闭期间断开的侧聊，重新打开时自动接回。
        const sideChats = side.closed && side.expired
          ? { ...state.sideChats, [key]: { ...side, restoring: true as const, error: null } } : state.sideChats
        return showSideState({ sideChats, activeSides: state.activeSides }, key)
      })
      const shown = get().sideChats[key]
      if (shown?.open && shown.threadId) useThreadPrefs.getState().setSideClosed(shown.targetId, threadKey(shown.agent, shown.threadId), false)
      resumeShownSide()
    }
    // 面板已展开时只是换内容，不需要布局过渡。
    if (sideKeysOf(get(), sideOwnerKey(key)).some((item) => get().sideChats[item]?.open)) show()
    else transitionLayout('side-chat', show)
  }

  async function createSideThread(side: SideChatState, question: string) {
    const key = sessionKey(side.targetId, side.agent)
    if (!await ensureOpen(side.targetId, side.agent)) throw new Error(get().sessions[key]?.openError ?? t('连接失败'))
    const session = get().sessions[key]!
    const source = parentAddress(side)
    // 继承主聊配置要先有模型列表：列表未就绪时历史配置落不成偏好，首轮也带不上模型，
    // Codex 的 thread/fork 不继承父会话模型，分支会退回默认模型。加载失败时照常创建。
    const modelsReady = useModels.getState().load(side.targetId, side.agent, session.rpc)
    const { thread, inheritedContext } = await openSideThread(session, source.threadId, side.cwd, question)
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
      const access = inheritBranchAccess(state.access, source, thread.id, useSettings.getState().settings.general.globalAccessModes)
      return {
        access: draftAccess ? rememberAccessMode(access, { ...source, threadId: thread.id }, draftAccess) : access,
      }
    })
    void get().refreshThreads({ targetId: side.targetId, cwd: side.cwd })
    return { threadId: thread.id, inheritedContext }
  }

  /** 重新订阅侧聊的会话并读取最近历史。调用方须先确认会话已断开且侧聊空闲。 */
  async function resumeSide(key: string, side: SideChatState & { threadId: string }): Promise<void> {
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
      const latest = get().sideChats[key]
      if (latest && isThreadHistoryMissing(err) && isBlankDraft(latest) && !get().pendingSends[oldKey]?.length) {
        // 会话已在别处删除，不再留在主聊名下。
        dropSide(key, latest, true)
        set({ notice: t('这个侧聊的会话已不存在，已从列表移除') })
        return
      }
      patchSide(key, { error: friendlyError(err, t('重新打开分支失败')) })
    } finally {
      submitting.delete(oldKey)
      patchSide(key, { busy: false, restoring: undefined })
    }
  }

  /** 内存里没有侧聊时，按本机记录接回主聊名下的侧聊（例如重启之后），逐个显示时再读取历史。 */
  function restoreSavedSides(chat: ChatAddress, ownerKey: string, cwd: string | null): void {
    if (sideKeysOf(get(), ownerKey).length) return
    const prefs = useThreadPrefs.getState().byTarget[chat.targetId]
    const branches = prefs?.sideBranches?.[threadKey(chat.agent, chat.threadId)] ?? []
    set((state) => {
      const sideChats = { ...state.sideChats }
      for (const branch of branches) {
        // 同一分支已挂在别处（例如同一主聊在另一个项目目录下打开）时不重复接回。
        if (branch === chat.threadId || Object.values(sideChats).some((side) =>
          side.targetId === chat.targetId && side.agent === chat.agent && side.threadId === branch)) continue
        sideChats[nextSideKey({ sideChats }, ownerKey)] = {
          ...newSideChat(chat, cwd),
          threadId: branch, expired: true, restoring: true,
          ...(prefs?.closedSides?.[threadKey(chat.agent, branch)] && { closed: true as const }),
        }
      }
      return { sideChats }
    })
  }

  /** 正在看的侧聊关闭后，已显示的结果不再在会话列表标为新结果。 */
  function acknowledgeSide(chat: ChatAddress): void {
    patchSession(sessionKey(chat.targetId, chat.agent), (session) => {
      const view = session.state.threads[chat.threadId]
      const latest = view?.turns?.at(-1)
      if (!view || !latest?.outcome) return session
      const thread = { ...view, acknowledgedTurnId: latest.promptSuggestionTurnId ?? latest.id }
      return { ...session, state: { ...session.state, threads: { ...session.state.threads, [chat.threadId]: thread } } }
    })
    markThreadUnread(chat.targetId, chat.agent, chat.threadId, false)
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
    'sendSide' | 'setSideDraft' | 'updateSideDraft' | 'clearSideError' | 'closeSideChat' | 'restartSideChat' | 'dismissSideChat' | 'interruptSide' |
    'promoteSideChat'> = {
    openSideChat: (quote, threadId) => {
      const parent = sideParent()
      if (!parent) return
      const { chat, ownerKey, cwd } = parent
      restoreSavedSides(chat, ownerKey, cwd)
      const state = get()
      const keys = sideKeysOf(state, ownerKey)
      const wanted = threadId && keys.find((key) => state.sideChats[key]?.threadId === threadId)
      // 没有打开的侧聊时，先展开在等用户处理的那个，顶栏的待处理提示才有去处。
      const waiting = !quote?.trim() && !currentSideChat(state) &&
        keys.find((key) => ['input', 'pending'].includes(sideChatStatus(state, state.sideChats[key]!)))
      const key = wanted || waiting || (currentSideChat(state) ? currentSideKey(state) : nextSideKey(state, ownerKey))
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
      if (side && quote.trim()) {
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
          const created = await createSideThread(side, buildAnnotatedMessage(annotations, stripAttachmentPlaceholders(text, attachments)))
          threadId = created.threadId
          patchSide(key, { threadId, draftModel: undefined, draftAccess: undefined })
          // 没有继承主聊历史时，用户没有附引用就补上主聊摘录。Codex 侧聊只发送自己的任务。
          if (!created.inheritedContext && agent !== 'codex' && !annotations.length) {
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
      if (submitting.has(pendingSendKey({ ...side, threadId: side.threadId }))) return
      await resumeSide(currentSideKey(state), { ...side, threadId: side.threadId })
    },
    dismissSideChat: (sideKey) => {
      const state = get()
      const key = sideKey ?? currentSideKey(state)
      const side = state.sideChats[key]
      if (!side || side.closed || sideOwnerKey(key) !== currentChatKey(state)) return
      const { targetId, agent, threadId } = side
      // 首条消息还在建立会话，等有结果再关闭。
      if (!threadId && side.busy) return
      const dismiss = () => {
        if (!threadId) dropSide(key, side, true)
        else {
          useThreadPrefs.getState().setSideClosed(targetId, threadKey(agent, threadId), true)
          if (side.open) acknowledgeSide({ targetId, agent, threadId })
          set((latest) => {
            const current = latest.sideChats[key]
            return current ? leaveSide(latest, key, { ...latest.sideChats, [key]: { ...current, open: false, closed: true } }, true) : latest
          })
          resumeShownSide()
        }
      }
      // 还有其他侧聊接着显示时只是换内容，不需要布局过渡。
      if (!side.open || openSideKeysOf(state, sideOwnerKey(key)).length > 1) dismiss()
      else transitionLayout('side-chat', dismiss)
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

  return { actions, patchSide, expireSides, dropSide, restoreSavedSides }
}
