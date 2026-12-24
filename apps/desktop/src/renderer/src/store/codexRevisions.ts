import {
  AGENT_CAPABILITIES, canSendAfterInterruption, loadRecentThreadHistory, messageRevisionModes, openThreadHistory,
  revisionOutcomeUnconfirmed, t, truncateThreadHistory,
  userItemFromInput, type UserInput,
} from '@qn/codex-client'
import { friendlyError } from '../lib/errors'
import { sessionKey } from '../lib/agents'
import { adaptTurnInput } from '../features/composer/agentInput'
import { turnInputSizeProblem } from '../features/composer/images'
import { overridesFor, prefsFor, useModels } from './models'
import { markThreadUnread } from './unreadSync'
import {
  currentSideKey, isMainChat, isOpeningChat, parentAddress, pendingSendKey, type ChatAddress,
  type CodexState, type CodexStore, type PendingSend,
} from './codexState'
import type { createCodexSessions } from './codexSessions'
import type { createCodexSideChats } from './codexSideChats'
import type { createCodexThreads } from './codexThreads'
import type { createCodexTurns } from './codexTurns'

export function createCodexRevision({ get, set }: CodexStore, {
  sessions, threads, turns, patchSide, submitting, updatePending, nextQueueId, flushPending,
}: {
  sessions: Pick<ReturnType<typeof createCodexSessions>, 'configDirFor' | 'patchSession'>
  threads: Pick<ReturnType<typeof createCodexThreads>, 'refreshThreadListsFor' | 'threadNavigationToken'>
  turns: Pick<ReturnType<typeof createCodexTurns>, 'removePendingUser' | 'startTurn'>
  patchSide: ReturnType<typeof createCodexSideChats>['patchSide']
  submitting: Set<string>
  updatePending: (chat: ChatAddress, update: (list: PendingSend[]) => PendingSend[]) => void
  nextQueueId: () => number
  flushPending: (chat: ChatAddress) => Promise<void>
}): CodexState['sendRevision'] {
  const { configDirFor, patchSession } = sessions
  const { refreshThreadListsFor, threadNavigationToken } = threads
  const { removePendingUser, startTurn } = turns

  return async (chat, itemId, input, { mode = 'revert', sideKey } = {}) => {
    const { targetId, agent, threadId } = chat
    const state = get()
    const key = pendingSendKey(chat)
    const session = state.sessions[sessionKey(targetId, agent)]
    const view = session?.state.threads[threadId]
    const caps = AGENT_CAPABILITIES[agent]
    const token = threadNavigationToken()
    const side = sideKey ? state.sideChats[sideKey] : undefined
    const isCurrent = () => {
      const current = get()
      if (token !== threadNavigationToken()) return false
      if (!sideKey) return isMainChat(current, chat) && !isOpeningChat(current, chat)
      const active = current.sideChats[sideKey]
      return !!active?.open && !active.expired && !active.ending && !active.restoring &&
        active.targetId === targetId && active.agent === agent && active.threadId === threadId &&
        active.draftId === side?.draftId && sideKey === currentSideKey(current) && !isOpeningChat(current, parentAddress(active))
    }
    if (!isCurrent() || side?.busy || !input.length || state.sending || submitting.has(key) ||
      state.threadChanges.has(key) || (side && state.threadChanges.has(pendingSendKey(parentAddress(side))))) return false
    const report = (error: string | null) => {
      if (!isCurrent()) return
      if (sideKey) patchSide(sideKey, { error })
      else set({ error })
    }
    const sizeProblem = turnInputSizeProblem(adaptTurnInput(agent, input))
    if (sizeProblem) {
      report(sizeProblem)
      return false
    }
    if (!session?.opened || session.openedConfig?.directory !== configDirFor(targetId, agent)) {
      report(t('连接未就绪或配置目录已切换，请重新打开对话'))
      return false
    }
    // 截断历史会打断进行中的轮次，必须先停止。
    if (view?.status === 'running') {
      report(t('当前轮次仍在运行，请先停止再修改消息'))
      return false
    }
    const isSessionCurrent = () => {
      const live = get().sessions[session.key]
      return !!live?.opened && live.rpc === session.rpc && live.openedConfig === session.openedConfig &&
        live.openedConfig?.directory === configDirFor(targetId, agent)
    }
    const turn = view?.turns?.findLast((item) => item.itemIds.includes(itemId))
    if (!view || messageRevisionModes(view, caps, !!side && !side.forked).get(itemId) !== mode) {
      report(t('未找到原消息的轮次，请重新打开对话后再试'))
      return false
    }
    if (mode !== 'revert' && !canSendAfterInterruption(view, state.pendingSends[key]?.[0])) {
      report(t('请先等待当前操作结束'))
      return false
    }
    report(null)
    // 修订沿用原会话的模型与推理强度。
    useModels.getState().seedFromHistory(targetId, agent, threadId, view.lastTurnConfig ?? view.savedConfig)
    useModels.getState().rememberThreadPrefs(targetId, agent, threadId, prefsFor(useModels.getState(), targetId, agent, threadId))
    const overrides = overridesFor(targetId, agent, threadId)
    const pendingUser = userItemFromInput(globalThis.crypto.randomUUID(), input)
    let revertRequested = false
    let reverted = false
    let submitted = false
    submitting.add(key)
    if (sideKey) patchSide(sideKey, { busy: true })
    try {
      let cwd = side?.cwd ?? state.currentCwd
      if (mode !== 'append' && turn) {
        // 从原会话移除选中轮次及其后续历史，再发送修改后的内容。
        revertRequested = true
        const result = await session.rpc.request('thread/revert', { threadId, beforeTurnId: turn.id }).catch((error: unknown) => {
          // 目标明确拒绝时历史没有变化，原消息保留，改为开启新一轮。
          if (mode !== 'replace' || revisionOutcomeUnconfirmed(error)) throw error
          revertRequested = false
          return null
        })
        if (revertRequested) {
          if (result?.thread?.id !== threadId) throw new Error(t('返回的对话与所选对话不一致，请重试'))
          reverted = true
          if (!isSessionCurrent()) throw new Error(t('连接或配置目录已切换，请重新打开对话'))
          const beforeItemId = turn.itemIds.find((id) => view.items.some((item) => item.id === id))
          patchSession(session.key, (value) => ({
            ...value,
            state: truncateThreadHistory(value.state, threadId, turn.id, beforeItemId),
          }))
          // 首条消息前没有可显示的历史。分支侧聊若重读，会把继承的主聊内容带进侧栏。
          if (mode === 'revert') {
            const before = get().sessions[session.key]?.state.threads[threadId]
            const history = await openThreadHistory(session.rpc, threadId, 'read', isSessionCurrent)
            if (!isSessionCurrent()) throw new Error(t('连接或配置目录已切换，请重新打开对话'))
            patchSession(session.key, (value) => ({
              ...value, state: loadRecentThreadHistory(value.state, history.thread, history.earlier, before),
            }))
            cwd = history.thread.cwd || cwd
          }
        }
      }
      if (!isCurrent()) throw new Error(t('对话已切换，请重新打开后发送'))
      await startTurn(session, threadId, input, overrides, pendingUser, () => { submitted = true })
      if (isCurrent()) markThreadUnread(targetId, agent, threadId, false)
      if (!side || side.forked) refreshThreadListsFor(targetId, agent, threadId, cwd || undefined)
      return true
    } catch (error) {
      removePendingUser(session.key, [threadId], pendingUser.id)
      const message = friendlyError(error, t('发送修订失败'))
      const revertUnconfirmed = revertRequested && !reverted && revisionOutcomeUnconfirmed(error)
      const sendUnconfirmed = submitted && revisionOutcomeUnconfirmed(error)
      if (reverted || revertUnconfirmed) {
        const text = input.find((item) => item.type === 'text')?.text ?? ''
        const reason = revertUnconfirmed ? t('历史回退结果未确认，请核对对话后再继续')
          : sendUnconfirmed ? t('上次发送结果未确认，请核对对话后再继续')
            : t('历史已回退，修改后的消息已放入队列')
        updatePending(chat, (list) => [{ id: nextQueueId(), text, input, overrides, error: reason }, ...list])
      }
      report(reverted ? t('历史已回退，但修改后的消息未确认发送成功。{message}', { message })
        : sendUnconfirmed ? t('上次发送结果未确认，请核对对话后再继续') : message)
      return false
    } finally {
      submitting.delete(key)
      if (sideKey && get().sideChats[sideKey]?.draftId === side?.draftId) patchSide(sideKey, { busy: false })
      void flushPending(chat)
    }
  }
}
