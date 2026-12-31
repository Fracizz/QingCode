import { t } from '@qn/codex-client'
import { create } from 'zustand'
import {
  accountSignedOut,
  staleCodexAccount,
  clearOpenCodeGoQuota,
  ACCOUNT_USAGE_MIN_INTERVAL_MS,
  applyRateLimitsUpdate,
  codexQuotaResetDue,
  createResetCreditRedeemer,
  hasQuotaReading,
  needsClaudeQuotaFollowup,
  parseQuotaReadings,
  openCodeGoProvider,
  refreshOpenCodeGoQuota,
  resolveModelSelection,
  pickAccount,
  pickAccountUsage,
  pickClaudeSnapshot,
  nextQuotaReading,
  pickResetCredits,
  pickSnapshot,
  QUOTA_ACTIVITY_EVENT,
  QUOTA_POLL_CHECK_MS,
  QuotaRefreshPolicy,
  readQuotaActivity,
  requestClaudeRateLimits,
  type ClaudeQuotaRefreshReason,
  type QuotaReading,
  type QuotaRefreshReason,
} from '@qn/codex-client'
import type { AgentKind } from '../../../shared/backendApi'
import { agentPrefs } from '../features/settings/settingsModel'
import { useSettings } from '../features/settings/settingsStore'
import { on } from '../lib/backend'
import { sessionsOf, sessionScope, type RpcLike } from '../lib/codexSessions'
import { friendlyError } from '../lib/errors'
import { notificationKind } from '../lib/rateLimitView'
import { costFromNotification } from '../lib/claudeUsage'
import type { RateLimitEntry } from '../lib/rateLimitsEntry'
import { DEFAULT_AGENT, exitedAgentOf, parseSessionKey, sessionKey } from '../lib/agents'
import { prefsFor, useModels } from './models'
import { useCodex } from './codex'

export function piAccountModel(models: ReturnType<typeof useModels.getState>, targetId: string, threadId: string | null) {
  const prefs = prefsFor(models, targetId, 'pi', threadId)
  const options = models.lists[sessionKey(targetId, 'pi')]?.models ?? []
  return prefs.model ?? resolveModelSelection(options, prefs).model?.model
}

export function piQuotaProvider(models: ReturnType<typeof useModels.getState>, targetId: string, threadId: string | null) {
  return openCodeGoProvider(piAccountModel(models, targetId, threadId))
}

export type TargetRateLimits = RateLimitEntry

type RateLimitsState = {
  /** T13 的目标列表行内提示继续读取这里（Codex）。 */
  byTarget: Record<string, TargetRateLimits>
  /** 每个目标 × agent 各自一份，键与 codex store 的会话键一致。 */
  byAgent: Record<string, TargetRateLimits>
  quotaReadings: Record<string, QuotaReading>
  activeTargetId: string | null
  init: () => () => void
  setActiveTarget: (targetId: string | null) => void
  refresh: (targetId: string, agent?: AgentKind, reason?: ClaudeQuotaRefreshReason) => Promise<void>
  refreshAccountUsage: (targetId: string, reason?: QuotaRefreshReason) => Promise<void>
  confirmExpiredQuota: (targetId: string, agent: AgentKind) => Promise<void> | undefined
  /** 兑换一张 Codex 重置卡，只能在用户确认后调用；creditId 为 null 时由 Codex 选卡。 */
  consumeResetCredit: (targetId: string, creditId: string | null) => Promise<void>
  handleNotification: (targetId: string, agent: AgentKind, msg: unknown) => void
  clearAccount: (targetId: string, agent: AgentKind, provider?: string) => void
  reset: (targetId: string, agent?: AgentKind) => void
}

function emptyTarget(): TargetRateLimits {
  return {
    snapshot: null,
    account: null,
    updatedAt: null,
    loading: false,
    error: null,
    costByThread: {},
  }
}

const STORAGE_KEY = 'qn-quota-readings'
const isVisible = (): boolean => typeof document === 'undefined' || document.visibilityState !== 'hidden'
let subscribed = false

export function quotaReadingKey(targetId: string, agent: AgentKind, configDir: string | null | undefined): string {
  return JSON.stringify([targetId, agent, configDir?.trim() || null])
}

function currentQuotaReadingKey(targetId: string, agent: AgentKind): string {
  const session = useCodex.getState().sessions[sessionKey(targetId, agent)]
  const configDir = session?.openedConfig
    ? session.openedConfig.directory
    : agentPrefs(useSettings.getState().settings, targetId, agent).configDir
  return quotaReadingKey(targetId, agent, configDir)
}

function readQuotaCache(): Record<string, QuotaReading> {
  try {
    return parseQuotaReadings(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'))
  } catch {
    return {}
  }
}

function saveQuotaCache(readings: Record<string, QuotaReading>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(readings))
  } catch {
    // 本地存储不可用时仍显示本次运行的额度。
  }
}

export const useRateLimits = create<RateLimitsState>((set, get) => {
  const inFlight = new Map<string, { task: Promise<void>; reason: ClaudeQuotaRefreshReason }>()
  const usageRequests = new Map<string, { startedAt: number; task?: Promise<void> }>()
  const refreshPolicy = new QuotaRefreshPolicy(() => useSettings.getState().settings.general.codexQuotaRefreshMinutes)
  const redeemResetCredit = createResetCreditRedeemer(() => globalThis.crypto.randomUUID())

  const patch = (
    targetId: string,
    agent: AgentKind,
    changes: Partial<TargetRateLimits>,
  ): void => {
    const key = sessionKey(targetId, agent)
    const cacheKey = currentQuotaReadingKey(targetId, agent)
    const reading = nextQuotaReading(get().quotaReadings[cacheKey], changes)
    set((state) => {
      const prev =
        state.byAgent[key] ??
        (agent === DEFAULT_AGENT ? state.byTarget[targetId] : undefined) ??
        emptyTarget()
      const next: TargetRateLimits = { ...prev, ...changes }
      return {
        byAgent: { ...state.byAgent, [key]: next },
        byTarget:
          agent === DEFAULT_AGENT
            ? { ...state.byTarget, [targetId]: next }
            : state.byTarget,
        ...(reading ? { quotaReadings: { ...state.quotaReadings, [cacheKey]: reading } } : {}),
      }
    })
    if (reading) saveQuotaCache(get().quotaReadings)
  }

  const refresh = async (
    targetId: string, agent: AgentKind = DEFAULT_AGENT, reason: ClaudeQuotaRefreshReason = 'automatic',
  ): Promise<void> => {
    const key = sessionKey(targetId, agent)
    const session = useCodex.getState().sessions[key]
    if (!session?.opened || (agent === 'codex' && staleCodexAccount(session.rpc))) return
    if (agent === 'pi') {
      if (!refreshPolicy.allows(key, agent, reason, isVisible())) return
      const state = useCodex.getState()
      const threadId = state.currentTargetId === targetId && state.currentAgent === agent ? state.currentThreadId : null
      const provider = piQuotaProvider(useModels.getState(), targetId, threadId)
      if (provider) await refreshOpenCodeGoQuota(session.rpc, provider, useSettings.getState().settings.general.codexQuotaRefreshMinutes)
      return
    }
    const busy = inFlight.get(key)
    if (busy) {
      if (agent !== 'claude' || !needsClaudeQuotaFollowup(reason, busy.reason)) return busy.task
      // 缓存读取在途时，打开详情或手动刷新仍要按各自的规则执行。
      await busy.task
      if (useCodex.getState().sessions[key]?.rpc !== session.rpc) return
      return refresh(targetId, agent, reason)
    }
    if (!refreshPolicy.begin(key, agent, reason, isVisible())) return

    const previous = get().byAgent[key]?.snapshot ?? null
    const isCurrent = () => {
      const current = useCodex.getState().sessions[key]
      return inFlight.get(key)?.task === task && current?.opened && current.rpc === session.rpc
    }
    patch(targetId, agent, { loading: true })
    const task: Promise<void> = Promise.resolve().then(async () => {
      try {
        if (agent === 'claude') {
          const reading = hasQuotaReading(previous) ? previous : get().quotaReadings[currentQuotaReadingKey(targetId, agent)]?.snapshot
          const result = await requestClaudeRateLimits(session.rpc, reason, reading)
          if (!isCurrent()) return
          if (result === undefined) {
            patch(targetId, agent, { loading: false })
            return
          }
          const snapshot = pickClaudeSnapshot(result)
          if (!snapshot) throw new Error(t('读取额度失败'))
          // 推送可能先于读取返回。已经收到了更新时，保留推送的快照。
          const changes = (get().byAgent[key]?.snapshot ?? null) === previous
            ? { snapshot, updatedAt: snapshot.observedAt ?? null }
            : {}
          patch(targetId, agent, { ...changes, loading: false, error: null })
          return
        }
        // Codex 的账号与额度可以独立返回。
        const [limits, account] = await Promise.allSettled([
          session.rpc.request('account/rateLimits/read', {}),
          session.rpc.request('account/read', { refreshToken: false }),
        ])
        if (!isCurrent()) return
        const unchanged = (get().byAgent[key]?.snapshot ?? null) === previous
        const snapshot = limits.status === 'fulfilled' && unchanged ? pickSnapshot(limits.value) : null
        if (account.status === 'fulfilled' && accountSignedOut(account.value)) {
          get().clearAccount(targetId, 'codex')
          return
        }
        const accountInfo = account.status === 'fulfilled' ? pickAccount(account.value) : null
        const error =
          limits.status === 'rejected'
            ? friendlyError(limits.reason, t('读取额度失败'))
            : account.status === 'rejected' && snapshot === null
              ? friendlyError(account.reason, t('读取账号失败'))
              : null
        const changes: Partial<TargetRateLimits> = { loading: false, error }
        if (snapshot) changes.snapshot = snapshot
        if (accountInfo) changes.account = accountInfo
        if (limits.status === 'fulfilled') changes.resetCredits = pickResetCredits(limits.value)
        if (hasQuotaReading(snapshot)) changes.updatedAt = Date.now()
        patch(targetId, agent, changes)
      } catch (err) {
        if (isCurrent()) {
          patch(targetId, agent, { loading: false, error: friendlyError(err, t('读取额度失败')) })
        }
      } finally {
        if (inFlight.get(key)?.task === task) inFlight.delete(key)
      }
    })
    inFlight.set(key, { task, reason })
    return task
  }

  const refreshAccountUsage = async (targetId: string, reason: QuotaRefreshReason = 'automatic'): Promise<void> => {
    const key = sessionKey(targetId, 'codex')
    const previous = usageRequests.get(key)
    if (previous?.task) return previous.task
    const session = useCodex.getState().sessions[key]
    // 只由详情触发，沿用当前 Codex 会话和活动规则。
    if (!session?.opened || staleCodexAccount(session.rpc) || session.opening || !refreshPolicy.allows(key, 'codex', reason, isVisible())) return
    const startedAt = Date.now()
    if (previous && startedAt - previous.startedAt < ACCOUNT_USAGE_MIN_INTERVAL_MS) return

    const request: { startedAt: number; task?: Promise<void> } = { startedAt }
    const isCurrent = () => {
      const current = useCodex.getState().sessions[key]
      return request.task && current?.opened && current.rpc === session.rpc
    }
    request.task = Promise.resolve().then(async () => {
      try {
        if (!isCurrent()) return
        const usage = pickAccountUsage(await session.rpc.request('account/usage/read', {}))
        if (isCurrent()) {
          patch(targetId, 'codex', { usage, usageLoading: false, usageError: null, usageUpdatedAt: Date.now() })
        }
      } catch (err) {
        if (isCurrent()) patch(targetId, 'codex', { usageLoading: false, usageError: friendlyError(err, t('读取总用量失败')) })
      } finally {
        request.task = undefined
      }
    })
    usageRequests.set(key, request)
    patch(targetId, 'codex', { usageLoading: true, usageError: null })
    return request.task
  }

  const cancelUsageRead = (key: string): void => {
    const request = usageRequests.get(key)
    // 丢弃旧会话返回的数据，保留同一目标的请求间隔。
    if (request) request.task = undefined
  }

  const consumeResetCredit = async (targetId: string, creditId: string | null): Promise<void> => {
    const key = sessionKey(targetId, 'codex')
    const session = useCodex.getState().sessions[key]
    if (!session?.opened || staleCodexAccount(session.rpc) || get().byAgent[key]?.resetting) return
    patch(targetId, 'codex', { resetting: true, resetNotice: null })
    const resetNotice = await redeemResetCredit(session.rpc, targetId, creditId)
    patch(targetId, 'codex', { resetNotice })
    // 兑换前发起的读取结果已过时，等它结束后再读一次；读完才恢复按钮。
    await inFlight.get(key)?.task
    await refresh(targetId, 'codex', 'revalidate')
    patch(targetId, 'codex', { resetting: false })
  }

  return {
    byTarget: {},
    byAgent: {},
    quotaReadings: {},
    activeTargetId: null,

    init: () => {
      if (subscribed) return () => undefined
      subscribed = true
      set((state) => ({ quotaReadings: { ...readQuotaCache(), ...state.quotaReadings } }))

      const listeners = new Map<string, { rpc: RpcLike; off: () => void }>()
      const syncSessions = (state: unknown, prev: unknown): void => {
        const current = sessionsOf(state)
        const before = sessionsOf(prev)
        for (const [key, session] of Object.entries(current)) {
          const { targetId, agent } = sessionScope(key)
          const registered = listeners.get(key)
          if (!registered || registered.rpc !== session.rpc) {
            registered?.off()
            if (registered && agent === 'claude') get().reset(targetId, agent)
            if (registered && agent === 'codex') {
              cancelUsageRead(key)
              patch(targetId, agent, { usage: undefined, usageLoading: false, usageError: null, usageUpdatedAt: undefined })
            }
            listeners.set(key, {
              rpc: session.rpc,
              off: session.rpc.onNotification((msg) =>
                get().handleNotification(targetId, agent, msg),
              ),
            })
          }
          // 打开后按活动状态读取。临时断线保留最后一次读数，等 daemon 补发活动状态。
          if (session.opened && (before[key]?.opened !== true || before[key]?.rpc !== session.rpc)) {
            void get().refresh(targetId, agent)
          }
          if (!session.opened && before[key]?.opened === true) {
            refreshPolicy.detach(key)
            inFlight.delete(key)
            if (get().byAgent[key]?.loading) patch(targetId, agent, { loading: false })
            if (agent === 'codex') {
              cancelUsageRead(key)
              if (get().byTarget[targetId]?.usageLoading) patch(targetId, agent, { usageLoading: false })
            }
          }
        }
        for (const key of [...listeners.keys()]) {
          if (!current[key]) {
            const { targetId, agent } = sessionScope(key)
            listeners.get(key)?.off()
            listeners.delete(key)
            if (agent !== 'codex') get().reset(targetId, agent)
            if (agent === 'codex') {
              cancelUsageRead(key)
              patch(targetId, agent, { usage: undefined, usageLoading: false, usageError: null, usageUpdatedAt: undefined })
            }
          }
        }
      }

      const unsubscribe = useCodex.subscribe((state, prev) => syncSessions(state, prev))
      syncSessions(useCodex.getState(), { sessions: {} })

      const refreshVisible = (): void => {
        if (!isVisible()) return
        for (const [key, session] of Object.entries(sessionsOf(useCodex.getState()))) {
          if (!session.opened) continue
          const { targetId, agent } = sessionScope(key)
          if (agent !== 'claude') void get().refresh(targetId, agent)
        }
      }
      // 定时检查与焦点切换共用自动查询间隔，由目标各自的上次读取时间决定是否请求。
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', refreshVisible)
        window.addEventListener('focus', refreshVisible)
      }
      const timer = setInterval(refreshVisible, QUOTA_POLL_CHECK_MS)

      const offTargetState = on('target.state', (payload) => {
        if (payload.state === 'ready' && get().activeTargetId === payload.id) {
          for (const agent of ['codex', 'claude', 'pi'] as const) void get().refresh(payload.id, agent)
        }
      })
      const offServerEvt = on('server.evt', (payload) => {
        if (payload.name === QUOTA_ACTIVITY_EVENT) {
          const event = readQuotaActivity(payload.payload)
          if (!event) return
          refreshPolicy.observe(sessionKey(payload.targetId, event.agent), event)
          if (event.agent !== 'claude' || event.attached) void refresh(payload.targetId, event.agent)
          return
        }
        if (payload.name === 'server.restarted') {
          get().reset(payload.targetId)
          return
        }
        const agent = exitedAgentOf(payload.name, payload.payload)
        if (agent === 'codex' && (payload.payload as { accountChanged?: boolean } | null)?.accountChanged) {
          const quotaReadings = { ...get().quotaReadings }
          delete quotaReadings[currentQuotaReadingKey(payload.targetId, agent)]
          set({ quotaReadings })
          saveQuotaCache(quotaReadings)
        }
        if (agent) get().reset(payload.targetId, agent)
      })

      return () => {
        unsubscribe()
        for (const listener of listeners.values()) listener.off()
        listeners.clear()
        clearInterval(timer)
        offTargetState()
        offServerEvt()
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', refreshVisible)
          window.removeEventListener('focus', refreshVisible)
        }
        subscribed = false
      }
    },

    setActiveTarget: (targetId) => {
      set({ activeTargetId: targetId })
      if (targetId) {
        for (const agent of ['codex', 'claude', 'pi'] as const) void get().refresh(targetId, agent)
      }
    },

    refresh,
    refreshAccountUsage,
    confirmExpiredQuota: (targetId, agent) => {
      if (agent === 'codex' && codexQuotaResetDue(get().byTarget[targetId]?.snapshot)) return refresh(targetId, agent, 'revalidate')
    },
    consumeResetCredit,

    handleNotification: (targetId, agent, msg) => {
      if (agent === 'pi') {
        if (refreshPolicy.observeLegacyTurn(sessionKey(targetId, agent), msg)) void refresh(targetId, agent)
        return
      }
      const kind = notificationKind(msg)
      if (kind === 'updated') {
        const key = sessionKey(targetId, agent)
        if (agent === 'claude') {
          const snapshot = pickClaudeSnapshot(msg)
          if (snapshot) patch(targetId, agent, { snapshot, updatedAt: snapshot.observedAt ?? null, error: null })
          return
        }
        if (staleCodexAccount(useCodex.getState().sessions[key]?.rpc)) return
        const prev = get().byAgent[key]?.snapshot ?? get().byTarget[targetId]?.snapshot ?? null
        const snapshot = applyRateLimitsUpdate(prev, msg)
        if (snapshot !== prev) patch(targetId, agent, { snapshot, updatedAt: Date.now(), error: null })
        return
      }
      if (kind === 'tokenUsage') {
        const cost = costFromNotification(msg)
        if (!cost) return
        const key = sessionKey(targetId, agent)
        const costs = get().byAgent[key]?.costByThread ?? {}
        patch(targetId, agent, {
          costByThread: {
            ...costs,
            [cost.threadId]: cost.usd,
          },
        })
        return
      }
      if (agent === 'codex' && refreshPolicy.observeLegacyTurn(sessionKey(targetId, agent), msg)) {
        void refresh(targetId, agent)
      }
    },

    clearAccount: (targetId, agent, provider) => {
      const key = sessionKey(targetId, agent)
      if (agent === 'pi') {
        const rpc = useCodex.getState().sessions[key]?.rpc
        if (rpc) clearOpenCodeGoQuota(rpc, provider)
        return
      }
      const quotaReadings = { ...get().quotaReadings }
      delete quotaReadings[currentQuotaReadingKey(targetId, agent)]
      set({ quotaReadings })
      saveQuotaCache(quotaReadings)
      inFlight.delete(key)
      if (agent === 'codex') cancelUsageRead(key)
      patch(targetId, agent, { ...emptyTarget(), costByThread: get().byAgent[key]?.costByThread ?? {},
        usage: undefined, usageLoading: false, usageError: null, usageUpdatedAt: undefined,
        resetCredits: undefined, resetNotice: null, resetting: false })
    },

    reset: (targetId, agent) => {
      if (!agent || agent === 'codex') cancelUsageRead(sessionKey(targetId, 'codex'))
      for (const kind of agent ? [agent] : ['codex', 'claude', 'pi'] as const) refreshPolicy.reset(sessionKey(targetId, kind))
      const keys = Object.keys(get().byAgent).filter((key) => {
        const scope = parseSessionKey(key)
        return scope.targetId === targetId && (!agent || scope.agent === agent)
      })
      for (const key of keys) inFlight.delete(key)
      set((state) => {
        const byAgent = { ...state.byAgent }
        for (const key of keys) delete byAgent[key]
        const byTarget =
          agent === undefined || agent === DEFAULT_AGENT
            ? { ...state.byTarget, [targetId]: emptyTarget() }
            : state.byTarget
        return { byAgent, byTarget }
      })
    },
  }
})
