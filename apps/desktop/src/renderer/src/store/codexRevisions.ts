import {
  AGENT_CAPABILITIES, branchPoint, forkThread, interruptedTurnUserId, loadRecentThreadHistory, loadThread, openThreadHistory,
  prependThreadHistory, readThreadHistoryPage, revisionOutcomeUnconfirmed, setThreadName, startThread, t, turnOpeningMessages,
  userItemFromInput, type UserInput,
} from '@qn/codex-client'
import { friendlyError } from '../lib/errors'
import { sessionKey } from '../lib/agents'
import { toTimestamp } from '../lib/threads'
import { useSettings } from '../features/settings/settingsStore'
import { adaptTurnInput } from '../features/composer/agentInput'
import { turnInputSizeProblem } from '../features/composer/images'
import { inheritBranchAccess } from '../features/access/accessModel'
import { overridesFor, prefsFor, useModels } from './models'
import { markThreadUnread } from './unreadSync'
import {
  failureFor, forkedThreadTitle, isMainChat, pendingSendKey, threadCwd, type ChatAddress,
  type CodexState, type CodexStore, type PendingSend, type TargetSession,
} from './codexState'
import type { createCodexSessions } from './codexSessions'
import type { createCodexThreads } from './codexThreads'
import type { createCodexTurns } from './codexTurns'

export function createCodexRevision({ get, set }: CodexStore, {
  sessions, threads, turns, changingParentThreads, submitting, updatePending, nextQueueId, flushPending,
}: {
  sessions: Pick<ReturnType<typeof createCodexSessions>, 'configDirFor' | 'patchSession'>
  threads: Pick<ReturnType<typeof createCodexThreads>, 'refreshThreadListsFor' | 'rememberLocalThread' | 'threadNavigationToken'>
  turns: Pick<ReturnType<typeof createCodexTurns>, 'addPendingUser' | 'removePendingUser' | 'startTurn'>
  changingParentThreads: Set<string>
  submitting: Set<string>
  updatePending: (chat: ChatAddress, update: (list: PendingSend[]) => PendingSend[]) => void
  nextQueueId: () => number
  flushPending: (chat: ChatAddress) => Promise<void>
}): CodexState['sendRevision'] {
  const { configDirFor, patchSession } = sessions
  const { refreshThreadListsFor, rememberLocalThread, threadNavigationToken } = threads
  const { addPendingUser, removePendingUser, startTurn } = turns

  /** 不能原地回退的 Agent：从上一轮分出新会话发送修改后的消息，原会话保留。 */
  async function resendInBranch(
    chat: ChatAddress, session: TargetSession, itemId: string, input: UserInput[],
    guard: { isCurrent: () => boolean; isSessionCurrent: () => boolean; report: (error: string | null) => void },
  ): Promise<boolean> {
    const { targetId, agent, threadId } = chat
    const key = pendingSendKey(chat)
    const cwd = threadCwd(get(), targetId, agent, threadId)
    const prefs = prefsFor(useModels.getState(), targetId, agent, threadId)
    const overrides = overridesFor(targetId, agent, threadId)
    const text = input.find((item) => item.type === 'text')
    const message = { text: text?.type === 'text' ? text.text : '', input, overrides }
    const pendingUser = userItemFromInput(globalThis.crypto.randomUUID(), input)
    const view = () => get().sessions[session.key]?.state.threads[threadId]
    let branch: ChatAddress | null = null
    let submitted = false
    submitting.add(key)
    try {
      let point = branchPoint(view(), itemId)
      // 上一轮还没加载时向前翻页，直到能确定分支位置。
      while (point?.kind === 'earlier') {
        const cursor = view()?.historyCursor
        if (!cursor) break
        const page = await readThreadHistoryPage(session.rpc, threadId, cursor, guard.isSessionCurrent)
        patchSession(session.key, (value) => ({ ...value, state: prependThreadHistory(value.state, threadId, page) }))
        point = branchPoint(view(), itemId)
      }
      if (!point || point.kind === 'earlier') throw new Error(t('无法确定上一轮的位置，请重新打开对话后再试'))
      if (!guard.isCurrent()) return false
      const { thread } = point.kind === 'turn'
        ? await forkThread(session.rpc, threadId, point.turnId)
        : await startThread(session.rpc, cwd ? { cwd } : {})
      if (!thread?.id || thread.id === threadId) throw new Error(t('未确认新对话已创建，修改后的消息未发送'))
      branch = { targetId, agent, threadId: thread.id }
      submitting.add(pendingSendKey(branch))
      patchSession(session.key, (value) => ({ ...value, state: loadThread(value.state, thread) }))
      useModels.getState().rememberThreadPrefs(targetId, agent, thread.id, prefs)
      set((state) => ({ access: inheritBranchAccess(state.access, chat, thread.id, useSettings.getState().settings.general.globalAccessModes) }))
      // 分支会复制原标题，自动加 (n) 后缀区分；改名失败不影响发送。
      const title = point.kind === 'turn' ? forkedThreadTitle(get(), targetId, agent, threadId) : null
      if (title) await setThreadName(session.rpc, thread.id, title).catch(() => undefined)
      rememberLocalThread(pendingSendKey(branch), targetId, {
        id: thread.id,
        title: title || thread.name || message.text.split('\n')[0]?.trim() || t('未命名对话'),
        preview: thread.preview || message.text,
        cwd: thread.cwd || cwd || '',
        createdAt: toTimestamp(thread.createdAt) || undefined,
        updatedAt: Date.now(),
        agent,
      })
      addPendingUser(session.key, thread.id, pendingUser)
      if (guard.isCurrent()) {
        set({
          currentThreadId: thread.id, error: null,
          notice: point.kind === 'turn' ? t('已从上一轮分出新对话发送，原对话保留') : t('已开新对话发送，原对话保留'),
        })
      }
      submitted = true
      await startTurn(session, thread.id, input, overrides, pendingUser)
      return true
    } catch (error) {
      const detail = friendlyError(error, t('发送修订失败'))
      if (!branch) {
        guard.report(detail)
        return false
      }
      // 新会话已经建好：消息留在它的队列里，由用户确认后再发。
      removePendingUser(session.key, [branch.threadId], pendingUser.id)
      const failed = submitted && revisionOutcomeUnconfirmed(error) ? t('上次发送结果未确认，请核对对话后再继续')
        : t('新对话已创建但消息未发送，修改后的消息已放入队列')
      const id = nextQueueId()
      updatePending(branch, (list) => [{ id, ...message, error: failed }, ...list])
      const address = branch
      set((state) => failureFor(state, address, `${failed} · ${detail}`))
      return false
    } finally {
      submitting.delete(key)
      if (branch) {
        submitting.delete(pendingSendKey(branch))
        void flushPending(branch)
        void get().refreshThreads({ targetId, cwd })
      }
      void flushPending(chat)
    }
  }

  return async (chat, itemId, input) => {
    const { targetId, agent, threadId } = chat
    const state = get()
    const key = pendingSendKey(chat)
    const session = state.sessions[sessionKey(targetId, agent)]
    const view = session?.state.threads[threadId]
    const { revert, fork } = AGENT_CAPABILITIES[agent]
    if ((!revert && !fork) || !isMainChat(state, chat) || !input.length || state.sending ||
      submitting.has(key) || changingParentThreads.has(key)) return false
    const token = threadNavigationToken()
    const isCurrent = () => token === threadNavigationToken() && isMainChat(get(), chat)
    const report = (error: string | null) => { if (isCurrent()) set({ error }) }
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
    const interruptedOpening = interruptedTurnUserId(view) === itemId
    const turn = interruptedOpening ? view?.turns?.at(-1) : view?.turns?.find((item) => item.itemIds.includes(itemId))
    if (!turn || !view?.items.some((item) => item.id === itemId && item.kind === 'user' && (!item.pending || interruptedOpening))) {
      report(t('未找到原消息的轮次，请重新打开对话后再试'))
      return false
    }
    if (!revert && !interruptedOpening && !turnOpeningMessages(view).has(itemId)) {
      report(t('只能从开启一轮的消息分支重发'))
      return false
    }
    report(null)
    // 修订沿用原会话的模型与推理强度。
    useModels.getState().seedFromHistory(targetId, agent, threadId, view.lastTurnConfig ?? view.savedConfig)
    useModels.getState().rememberThreadPrefs(targetId, agent, threadId, prefsFor(useModels.getState(), targetId, agent, threadId))
    if (!revert) return resendInBranch(chat, session, itemId, input, { isCurrent, isSessionCurrent, report })
    const overrides = overridesFor(targetId, agent, threadId)
    const pendingUser = userItemFromInput(globalThis.crypto.randomUUID(), input)
    let revertRequested = false
    let reverted = false
    let submitted = false
    submitting.add(key)
    try {
      // 与 Codex app 一致：在原会话里删掉这条消息所在轮次及之后的历史，再发送修改后的内容。
      // thread/revert 只改对话历史，不回退文件改动。
      revertRequested = true
      const result = await session.rpc.request('thread/revert', { threadId, beforeTurnId: turn.id })
      if (result?.thread?.id !== threadId) throw new Error(t('返回的对话与所选对话不一致，请重试'))
      reverted = true
      if (!isSessionCurrent()) throw new Error(t('连接或配置目录已切换，请重新打开对话'))
      const history = await openThreadHistory(session.rpc, threadId, 'read', isSessionCurrent)
      if (!isSessionCurrent()) throw new Error(t('连接或配置目录已切换，请重新打开对话'))
      patchSession(session.key, (value) => {
        const live = value.state.threads[threadId]
        // 清空本地条目与轮次，避免被截掉的历史与新历史合并。
        const cleared = live ? { ...live, items: [], turns: [], plan: undefined } : undefined
        const base = cleared ? { threads: { ...value.state.threads, [threadId]: cleared } } : value.state
        return { ...value, state: loadRecentThreadHistory(base, history.thread, history.earlier, cleared) }
      })
      if (!isCurrent()) throw new Error(t('对话已切换，请重新打开后发送'))
      addPendingUser(session.key, threadId, pendingUser)
      submitted = true
      await startTurn(session, threadId, input, overrides, pendingUser)
      if (isCurrent()) markThreadUnread(targetId, agent, threadId, false)
      refreshThreadListsFor(targetId, agent, threadId, history.thread.cwd || undefined)
      return true
    } catch (error) {
      removePendingUser(session.key, [threadId], pendingUser.id)
      const message = friendlyError(error, t('发送修订失败'))
      const revertUnconfirmed = revertRequested && !reverted && revisionOutcomeUnconfirmed(error)
      if (reverted || revertUnconfirmed) {
        const text = input.find((item) => item.type === 'text')?.text ?? ''
        const reason = revertUnconfirmed ? t('历史回退结果未确认，请核对对话后再继续')
          : submitted && revisionOutcomeUnconfirmed(error) ? t('上次发送结果未确认，请核对对话后再继续')
            : t('历史已回退，修改后的消息已放入队列')
        updatePending(chat, (list) => [{ id: nextQueueId(), text, input, overrides, error: reason }, ...list])
      }
      report(reverted ? t('历史已回退，但修改后的消息未确认发送成功。{message}', { message }) : message)
      return false
    } finally {
      submitting.delete(key)
      void flushPending(chat)
    }
  }
}
