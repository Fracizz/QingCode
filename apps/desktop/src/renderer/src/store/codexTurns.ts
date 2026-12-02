import {
  addOptimisticUser, applyNotification, confirmedModelConfig, dropOptimisticUsers, inheritedModelPrefs,
  interruptTurn, linkOptimisticUserToTurn, loadRecentThreadHistory, noteTurnConfig, openThreadHistory, sendInput, sentModelPrefs,
  t, turnModelNote, type TurnOverrides, type UserInput,
} from '@qn/codex-client'
import { sessionKey } from '../lib/agents'
import { useSettings } from '../features/settings/settingsStore'
import { useRateLimits } from './rateLimits'
import { adaptTurnInput } from '../features/composer/agentInput'
import { getAccessMode, turnAccessOverride } from '../features/access/accessModel'
import { prefsFor, useModels } from './models'
import { EMPTY_PREFS, resolveSelection, triggerLabel } from '../lib/models'
import { isCwdUntrusted } from './projectTrust'
import {
  threadCwd, type ChatAddress, type CodexStore, type PendingUser, type TargetSession,
} from './codexState'
import type { createCodexSessions } from './codexSessions'

export function createCodexTurns({ get }: CodexStore, {
  patchSession, pausePending,
}: {
  patchSession: ReturnType<typeof createCodexSessions>['patchSession']
  pausePending: (chat: ChatAddress, error: string, afterSending: boolean) => void
}) {
  const addPendingUser = (key: string, threadId: string, item: PendingUser) => {
    patchSession(key, (value) => ({
      ...value,
      state: addOptimisticUser(value.state, threadId, item),
    }))
  }

  const removePendingUser = (key: string, threadIds: string[], id: string) => {
    patchSession(key, (value) => ({ ...value, state: dropOptimisticUsers(value.state, threadIds, id) }))
  }

  async function reopenThreadForSending(session: TargetSession, threadId: string, pendingUser?: PendingUser) {
    if (get().sessions[session.key]?.threadsAwaitingResume.has(threadId)) {
      const before = get().sessions[session.key]?.state.threads[threadId]
      const isCurrent = () => get().sessions[session.key]?.rpc === session.rpc
      const { thread, earlier } = await openThreadHistory(session.rpc, threadId, 'resume', isCurrent)
      if (!isCurrent()) throw new Error(t('连接已切换，请重新打开对话'))
      patchSession(session.key, (value) => {
        const threadsAwaitingResume = new Set(value.threadsAwaitingResume)
        threadsAwaitingResume.delete(threadId)
        const state = loadRecentThreadHistory(value.state, thread, earlier, before)
        return {
          ...value,
          threadsAwaitingResume,
          state: pendingUser ? addOptimisticUser(state, threadId, pendingUser) : state,
        }
      })
      if (get().sessions[session.key]?.state.threads[threadId]?.status === 'running') {
        throw new Error(t('对话已有正在执行的轮次，请等待完成后再发送'))
      }
    }
  }

  async function startTurn(
    session: TargetSession, threadId: string, input: UserInput[], overrides: TurnOverrides, pendingUser: PendingUser,
    onSubmit?: () => void,
  ) {
    const quotaCheck = useRateLimits.getState().confirmExpiredQuota(session.targetId, session.agent)
    if (quotaCheck) await quotaCheck
    if (get().sessions[session.key]?.threadsAwaitingResume.has(threadId)) {
      await reopenThreadForSending(session, threadId, pendingUser)
    }
    const observed = new Set<string>()
    const unsubscribe = session.rpc.onNotification((note) => {
      if ((note.method === 'turn/started' || note.method === 'turn/completed') && note.params?.threadId === threadId) {
        if (note.params.turn?.id) observed.add(note.params.turn.id)
      }
    })
    try {
      // 未信任项目里 Agent 只能用默认权限，忽略总控与会话档位。
      const mode = isCwdUntrusted(session.targetId, threadCwd(get(), session.targetId, session.agent, threadId))
        ? 'default'
        : getAccessMode(get().access, { targetId: session.targetId, agent: session.agent, threadId },
          useSettings.getState().settings.general.globalAccessModes)
      const access = turnAccessOverride(session.agent, mode)
      if (access && session.openedConfig?.accessModes !== true) {
        throw new Error(t('目标服务暂不支持当前访问模式，请升级目标服务后重试'))
      }
      // 文件类 mention 对 Codex 改成正文里的路径说明（Codex 的 mention 只认 app/plugin）。
      const adaptedInput = adaptTurnInput(session.agent, input)
      const clientUserMessageId = pendingUser.id
      // 与上一轮相比换了模型或强度时，在本轮消息前留一行提示（参考 Codex）。
      const models = useModels.getState().lists[session.key]?.models ?? []
      const view = get().sessions[session.key]?.state.threads[threadId]
      const config = view?.lastTurnConfig ?? view?.savedConfig
      const sent = sentModelPrefs(session.agent, models, overrides, config)
      const confirmed = confirmedModelConfig(sent, overrides, config)
      const modelNote = turnModelNote(session.agent, models, view, confirmed ?? {}, clientUserMessageId,
        (config) => triggerLabel(resolveSelection(models, { ...EMPTY_PREFS, model: config.model, effort: config.effort })))
      addPendingUser(session.key, threadId, pendingUser)
      onSubmit?.()
      const { turn } = access
        ? await session.rpc.request('turn/start', {
          threadId, input: adaptedInput, ...overrides, ...access, clientUserMessageId,
        })
        : await sendInput(session.rpc, threadId, adaptedInput, overrides, clientUserMessageId)
      if (confirmed) {
        patchSession(session.key, (value) => ({
          ...value,
          state: noteTurnConfig(value.state, threadId, confirmed, modelNote?.notice),
        }))
      }
      useModels.getState().markThreadSent(session.targetId, session.agent, threadId, sent, confirmed)
      // 快速完成的轮次可能在 RPC 回包前已收到事件，不要把它重新标成运行中。
      if (!observed.has(turn.id)) {
        const method = turn.status === 'inProgress' ? 'turn/started' : 'turn/completed'
        patchSession(session.key, (value) => ({
          ...value,
          state: applyNotification(value.state, { method, params: { threadId, turn } }),
        }))
        if (turn.status === 'failed' || turn.status === 'interrupted') {
          pausePending({ targetId: session.targetId, agent: session.agent, threadId }, t('上一轮未完成，队列已暂停'), true)
        }
      }
      patchSession(session.key, (value) => {
        if (value.rpc !== session.rpc) return value
        const state = linkOptimisticUserToTurn(value.state, threadId, turn.id, clientUserMessageId)
        return state === value.state ? value : { ...value, state }
      })
      return turn.id
    } finally {
      unsubscribe()
    }
  }

  async function interruptAndWait(session: TargetSession, threadId: string, turnId: string, mode: 'replace' | 'end' = 'replace') {
    let unsubscribe = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const finished = new Promise<boolean>((resolve) => {
      unsubscribe = session.rpc.onNotification((note) => {
        if (mode === 'end' && note.method === 'thread/closed' && note.params.threadId === threadId) {
          stopped = true
          resolve(true)
        }
        if (note.method === 'turn/completed' && note.params?.threadId === threadId && note.params.turn?.id === turnId) {
          stopped = mode === 'end' || note.params.turn.status === 'completed' || note.params.turn.status === 'interrupted'
          resolve(stopped)
        }
      })
      timer = setTimeout(() => resolve(false), 30_000)
    })
    try {
      try {
        await interruptTurn(session.rpc, threadId, turnId)
      } catch (err) {
        // 轮次可能在中断请求到达前自然结束。
        if (!stopped) throw err
      }
      if (!(await finished)) throw new Error(t('未确认当前一轮已停止，请检查对话后重试'))
    } finally {
      clearTimeout(timer)
      unsubscribe()
    }
  }

  /** 从原会话开出的新会话沿用它的模型与推理强度；overrides 为首轮实际发送的配置。 */
  function inheritThreadPrefs({ targetId, agent, threadId: sourceId }: ChatAddress, threadId: string, overrides?: TurnOverrides) {
    const threads = get().sessions[sessionKey(targetId, agent)]?.state.threads
    const source = threads?.[sourceId]
    useModels.getState().seedFromHistory(targetId, agent, sourceId, source?.lastTurnConfig ?? source?.savedConfig)
    const prefs = inheritedModelPrefs(prefsFor(useModels.getState(), targetId, agent, sourceId), overrides)
    // 记下新会话开出时的配置，避免首轮发送前被当成另一端换过模型。
    const saved = threads?.[threadId]?.savedConfig
    useModels.getState().rememberThreadPrefs(targetId, agent, threadId,
      saved ? { ...prefs, seen: { ...saved } } : prefs)
  }

  return { addPendingUser, removePendingUser, reopenThreadForSending, startTurn, interruptAndWait, inheritThreadPrefs }
}
