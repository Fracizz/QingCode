import {
  accountSignedOut,
  staleCodexAccount,
  clearOpenCodeGoQuota,
  ACCOUNT_USAGE_MIN_INTERVAL_MS,
  applyRateLimitsUpdate,
  cachedQuotaReadAt,
  claudeQuotaBlocked,
  codexQuotaBlocked,
  createResetCreditRedeemer,
  hasQuotaReading,
  needsClaudeQuotaFollowup,
  parseQuotaReadings,
  openCodeGoProvider,
  refreshOpenCodeGoQuota,
  pickAccount,
  pickAccountUsage,
  pickClaudeSnapshot,
  nextQuotaReading,
  pickResetCredits,
  pickSnapshot,
  QuotaRefreshPolicy,
  requestClaudeRateLimits,
  t,
  type AgentKind,
  type AccountSummary,
  type AccountUsage,
  type ClaudeRateLimitSnapshot,
  type ClaudeQuotaRefreshReason,
  type QuotaReading,
  type QuotaRefreshReason,
  type RateLimitSnapshot,
  type ResetCreditNotice,
  type ResetCredits,
} from '@qn/codex-client'
import type { StoreApi } from 'zustand'
import { sessionKey } from '../agents'
import { prefsFor, resolveSelection } from '../models'
import { getGateway } from '../client'
import { useMobilePreferences } from '../mobilePreferences'
import { friendlyError, isRecord, makeId, parseStoredRecord, parseTargets } from '../state'
import type { AgentSession, AppState } from '../store'
import type { Connection } from '../types'
import { activeConnection } from './chatState'

export type RateLimitEntry = {
  snapshot: RateLimitSnapshot | null
  account: AccountSummary | null
  accountUpdatedAt?: number
  updatedAt: number | null
  loading: boolean
  error: string | null
  /** Codex 账号级 token 总用量，仅在用户打开详情或点刷新时读取。 */
  usage?: AccountUsage | null
  usageLoading?: boolean
  usageError?: string | null
  usageUpdatedAt?: number | null
  /** Codex 重置卡与最近一次兑换结果。 */
  resetCredits?: ResetCredits | null
  resetting?: boolean
  resetNotice?: ResetCreditNotice | null
}

const emptyRateLimit = (): RateLimitEntry => ({
  snapshot: null,
  account: null,
  updatedAt: null,
  loading: false,
  error: null,
})

const quotaStorageKey = (desktopId: string): string => `quotaReadings.${desktopId}`

function currentQuota(state: AppState, targetId: string, agent: 'codex' | 'claude') {
  return agent === 'codex' ? state.rateLimits[targetId]?.snapshot : state.claudeRateLimits[targetId]
}

export function cachedQuotaReading(state: AppState, targetId: string, agent: 'codex' | 'claude'): QuotaReading | undefined {
  if (!hasQuotaReading(currentQuota(state, targetId, agent))) return state.quotaReadings[sessionKey(targetId, agent)]
}

export function displayedQuota(state: AppState, targetId: string, agent: 'codex' | 'claude') {
  return cachedQuotaReading(state, targetId, agent)?.snapshot ?? currentQuota(state, targetId, agent) ?? undefined
}

/** 所显示读数产生的时间，实时与缓存读数都由 quotaPace 判断是否过久。 */
export function quotaReadAt(state: AppState, targetId: string, agent: 'codex' | 'claude'): number | null {
  const cached = cachedQuotaReading(state, targetId, agent)
  if (cached) return cachedQuotaReadAt(agent, cached)
  return (agent === 'codex' ? state.rateLimits[targetId]?.updatedAt : state.claudeRateLimits[targetId]?.observedAt) ?? null
}

export function piAccountModel(s: AppState, targetId: string) {
  const key = sessionKey(targetId, 'pi')
  const models = s.models[key]?.models ?? []
  const selected = s.selectedAgent === 'pi' && s.selectedTargetId === targetId
  const threadId = selected ? s.selectedThreadId : null
  const thread = threadId ? s.sessions[key]?.state.threads[threadId] : undefined
  const draft = selected && s.selectedLocalDraftId ? s.localDrafts[s.selectedLocalDraftId] : undefined
  const prefs = prefsFor(s.modelPrefs, 'pi', key, threadId, models, thread?.lastTurnConfig ?? thread?.savedConfig)
  const model = draft?.prefs?.model ?? draft?.preset?.model ?? prefs.model ?? resolveSelection(models, prefs).model?.model
  return model
}

export function piQuotaProvider(s: AppState, targetId: string) {
  return openCodeGoProvider(piAccountModel(s, targetId))
}

export type QuotaActions = {
  clearAccount: (targetId: string, agent: AgentKind, provider?: string) => void
  refreshPiQuota: (targetId: string) => Promise<void>
  refreshRateLimits: (targetId: string, reason?: QuotaRefreshReason) => Promise<void>
  refreshClaudeRateLimits: (targetId: string, reason?: ClaudeQuotaRefreshReason) => Promise<boolean>
  refreshAccountUsage: (targetId: string, reason?: QuotaRefreshReason) => Promise<void>
  /** 兑换一张 Codex 重置卡，只能在用户确认后调用；creditId 为 null 时由 Codex 选卡。 */
  consumeResetCredit: (targetId: string, creditId: string | null) => Promise<void>
}

type QuotaContext = Pick<StoreApi<AppState>, 'getState' | 'setState'> & {
  desktopEpoch: () => number
  eventStreamEpoch: () => number
  targetLinkEpoch: (targetId: string) => number | undefined
  inBackground: () => boolean
  pauseQueues: (scope: string[], message: string) => void
  queueStorageWrite: (key: string, write: () => Promise<void>) => Promise<void>
}

export function createMobileQuota({
  getState: get, setState: set, desktopEpoch, eventStreamEpoch, targetLinkEpoch, inBackground, pauseQueues, queueStorageWrite,
}: QuotaContext) {
  const rateRefresh = new Map<string, Promise<void>>()
  const redeemResetCredit = createResetCreditRedeemer(makeId)
  const usageRefresh = new Map<string, { startedAt: number; task?: Promise<void> }>()
  const claudeRefresh = new Map<string, { reason: ClaudeQuotaRefreshReason; task: Promise<boolean>; isCurrent: () => boolean }>()
  const claudeQuotaEpochs = new Map<string, number>()
  const quotaRefreshPolicy = new QuotaRefreshPolicy(() => useMobilePreferences.getState().codexQuotaRefreshMinutes)

  const restoreReadings = async (conn: Connection): Promise<Pick<AppState, 'quotaReadings' | 'cachedQuotaTargets'>> => {
    const gateway = getGateway()
    const key = quotaStorageKey(conn.id)
    const cache: Pick<AppState, 'quotaReadings' | 'cachedQuotaTargets'> = { quotaReadings: {}, cachedQuotaTargets: [] }
    try {
      // 切回这台电脑时，等这台电脑尚未完成的缓存写入。
      await queueStorageWrite(key, async () => {
        const cached = parseStoredRecord(await gateway.storageGet(key))
        if (cached.fingerprint === conn.fp) {
          cache.quotaReadings = parseQuotaReadings(cached.readings)
          cache.cachedQuotaTargets = parseTargets(cached.targets)
        }
      })
    } catch {
      // 本地缓存读取失败时仍可连接电脑。
    }
    return cache
  }

  const removeReadings = (desktopId: string): void => {
    const gateway = getGateway()
    const key = quotaStorageKey(desktopId)
    void queueStorageWrite(key, () => gateway.storageSet(key, null))
  }

  const remember = (targetId: string, agent: 'codex' | 'claude', reading: QuotaReading | null): void => {
    const state = get()
    const conn = activeConnection(state)
    if (!conn) return
    const readings = { ...state.quotaReadings }
    if (reading) readings[sessionKey(targetId, agent)] = reading
    else delete readings[sessionKey(targetId, agent)]
    // 离线用量页只需要主机的显示信息。
    const targets = (state.targets.length > 0 ? state.targets : state.cachedQuotaTargets)
      .filter(({ id }) => readings[sessionKey(id, 'codex')] || readings[sessionKey(id, 'claude')])
      .map((target) => {
        const { id, kind, name } = target
        return target.kind === 'local' ? { id, kind, name } : { id, kind, name, host: target.host, port: target.port }
      })
    set({ quotaReadings: readings })
    const gateway = getGateway()
    const key = quotaStorageKey(conn.id)
    const value = JSON.stringify({ fingerprint: conn.fp, readings, targets })
    void queueStorageWrite(key, () => gateway.storageSet(key, value))
  }

  const patchRate = (targetId: string, changes: Partial<RateLimitEntry>): void => {
    set((state) => ({
      rateLimits: {
        ...state.rateLimits,
        [targetId]: { ...(state.rateLimits[targetId] ?? emptyRateLimit()), ...changes },
      },
    }))
    const reading = nextQuotaReading(get().quotaReadings[sessionKey(targetId, 'codex')], changes)
    if (reading) remember(targetId, 'codex', reading)
  }

  const handleRateLimitNotification = (targetId: string, msg: unknown): void => {
    const record = isRecord(msg) ? msg : null
    if (!record) return
    if (record.method === 'account/rateLimits/updated') {
      if (staleCodexAccount(get().sessions[sessionKey(targetId, 'codex')]?.rpc)) return
      const current = get().rateLimits[targetId]?.snapshot ?? null
      const snapshot = applyRateLimitsUpdate(current, msg)
      if (snapshot === current) return
      patchRate(targetId, {
        snapshot,
        updatedAt: Date.now(),
        error: null,
      })
      const activeId = get().activeId
      if (activeId && codexQuotaBlocked(snapshot)) {
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        pauseQueues([activeId, targetId, 'codex'], '当前额度已用完，队列已暂停')
      }
    }
  }

  const applyClaudeQuota = (desktopId: string, targetId: string, snapshot: ClaudeRateLimitSnapshot): void => {
    set((state) => ({ claudeRateLimits: { ...state.claudeRateLimits, [targetId]: snapshot } }))
    if (hasQuotaReading(snapshot)) remember(targetId, 'claude', { snapshot, updatedAt: snapshot.observedAt ?? Date.now() })
    // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
    if (claudeQuotaBlocked(snapshot)) pauseQueues([desktopId, targetId, 'claude'], '当前额度已用完，队列已暂停')
  }

  const clearCodexQuota = (targetId: string, accountChanged = false): void => {
    if (accountChanged) remember(targetId, 'codex', null)
    rateRefresh.delete(targetId)
    usageRefresh.delete(targetId)
    set((state) => {
      if (!state.rateLimits[targetId]) return state
      const rateLimits = { ...state.rateLimits }
      delete rateLimits[targetId]
      return { rateLimits }
    })
  }

  const clearClaudeQuota = (targetId: string): void => {
    claudeQuotaEpochs.set(targetId, (claudeQuotaEpochs.get(targetId) ?? 0) + 1)
    set((state) => {
      if (!state.claudeRateLimits[targetId]) return state
      const claudeRateLimits = { ...state.claudeRateLimits }
      delete claudeRateLimits[targetId]
      return { claudeRateLimits }
    })
  }

  const readClaudeRateLimits = async (session: AgentSession, reason: ClaudeQuotaRefreshReason = 'automatic'): Promise<boolean> => {
    const { key, targetId, rpc } = session
    const epoch = desktopEpoch()
    const streamEpoch = eventStreamEpoch()
    const quotaEpoch = claudeQuotaEpochs.get(targetId)
    const linkEpoch = targetLinkEpoch(targetId)
    const { activeId, claudeRateLimits, eventsConnected } = get()
    if (!activeId || !eventsConnected) return false
    const isCurrent = () => {
      const current = get().sessions[key]
      return epoch === desktopEpoch() && streamEpoch === eventStreamEpoch() && quotaEpoch === claudeQuotaEpochs.get(targetId)
        && linkEpoch === targetLinkEpoch(targetId) && current?.opened === true && current.rpc === rpc
    }
    if (!isCurrent()) return false
    const busy = claudeRefresh.get(key)
    if (busy?.isCurrent()) {
      if (!needsClaudeQuotaFollowup(reason, busy.reason)) return busy.task
      await busy.task
      return isCurrent() && readClaudeRateLimits(session, reason)
    }
    if (!quotaRefreshPolicy.begin(key, 'claude', reason, !inBackground())) return true
    const previous = claudeRateLimits[targetId]
    const task = (async () => {
      try {
        const result = await requestClaudeRateLimits(rpc, reason, displayedQuota(get(), targetId, 'claude'))
        if (!isCurrent()) return false
        if (result === undefined) return true
        const snapshot = pickClaudeSnapshot(result)
        if (!snapshot) return false
        if (get().claudeRateLimits[targetId] === previous) applyClaudeQuota(activeId, targetId, snapshot)
        return true
      } catch {
        // 旧版 daemon 或暂时断线时仍可等待下一次限额事件。
        return false
      }
    })().finally(() => {
      if (claudeRefresh.get(key)?.task === task) claudeRefresh.delete(key)
    })
    claudeRefresh.set(key, { reason, task, isCurrent })
    return task
  }

  const actions: QuotaActions = {
    clearAccount: (targetId, agent, provider) => {
      if (agent === 'codex') clearCodexQuota(targetId, true)
      if (agent === 'claude') {
        clearClaudeQuota(targetId)
        remember(targetId, 'claude', null)
      }
      if (agent === 'pi') {
        const rpc = get().sessions[sessionKey(targetId, agent)]?.rpc
        if (rpc) clearOpenCodeGoQuota(rpc, provider)
      }
    },
    refreshPiQuota: async (targetId) => {
      const state = get()
      const session = state.sessions[sessionKey(targetId, 'pi')]
      if (!state.eventsConnected || !session?.opened || session.linkInterrupted
        || !quotaRefreshPolicy.allows(session.key, 'pi', 'automatic', !inBackground())) return
      const provider = piQuotaProvider(state, targetId)
      if (provider) await refreshOpenCodeGoQuota(session.rpc, provider, useMobilePreferences.getState().codexQuotaRefreshMinutes)
    },
    refreshRateLimits: async (targetId, reason = 'automatic') => {
      const busy = rateRefresh.get(targetId)
      if (busy) return busy
      const { sessions, eventsConnected } = get()
      const session = sessions[sessionKey(targetId, 'codex')]
      if (!eventsConnected || !session?.opened || session.linkInterrupted
        || staleCodexAccount(session.rpc) || !quotaRefreshPolicy.begin(session.key, 'codex', reason, !inBackground())) return
      const epoch = desktopEpoch()
      const previous = get().rateLimits[targetId]?.snapshot
      const isCurrent = () => epoch === desktopEpoch() && rateRefresh.get(targetId) === task && get().sessions[session.key]?.rpc === session.rpc
      patchRate(targetId, { loading: true })
      const task: Promise<void> = Promise.resolve().then(async () => {
        try {
          // 账号读取失败不应挡住额度显示，两个请求彼此独立。
          const [limits, account] = await Promise.allSettled([
            session.rpc.request('account/rateLimits/read', {}),
            session.rpc.request('account/read', { refreshToken: false }),
          ])
          if (!isCurrent()) return
          const unchanged = (get().rateLimits[targetId]?.snapshot ?? null) === (previous ?? null)
          const snapshot = limits.status === 'fulfilled' && unchanged ? pickSnapshot(limits.value) : null
          if (account.status === 'fulfilled' && accountSignedOut(account.value)) {
            clearCodexQuota(targetId, true)
            return
          }
          const accountInfo = account.status === 'fulfilled' ? pickAccount(account.value) : null
          const changes: Partial<RateLimitEntry> = {
            loading: false,
            error: limits.status === 'rejected' ? friendlyError(limits.reason, t('读取额度失败')) : null,
          }
          if (snapshot) changes.snapshot = snapshot
          if (accountInfo) {
            changes.account = accountInfo
            changes.accountUpdatedAt = Date.now()
          }
          if (limits.status === 'fulfilled') changes.resetCredits = pickResetCredits(limits.value)
          if (hasQuotaReading(snapshot)) changes.updatedAt = Date.now()
          patchRate(targetId, changes)
        } catch (err) {
          if (isCurrent()) patchRate(targetId, { loading: false, error: friendlyError(err, t('读取额度失败')) })
        } finally {
          if (rateRefresh.get(targetId) === task) rateRefresh.delete(targetId)
        }
      })
      rateRefresh.set(targetId, task)
      return task
    },

    refreshAccountUsage: async (targetId, reason = 'automatic') => {
      const busy = usageRefresh.get(targetId)
      if (busy?.task) return busy.task
      const { sessions, eventsConnected } = get()
      const session = sessions[sessionKey(targetId, 'codex')]
      // 不为读用量单独启动 Codex（Agent 适配规范 R9），未打开时保持现状。
      if (!eventsConnected || !session?.opened || session.linkInterrupted
        || staleCodexAccount(session.rpc) || !quotaRefreshPolicy.allows(session.key, 'codex', reason, !inBackground())) return
      const startedAt = Date.now()
      if (busy && startedAt - busy.startedAt < ACCOUNT_USAGE_MIN_INTERVAL_MS) return
      const epoch = desktopEpoch()
      const rpc = session.rpc
      const request: { startedAt: number; task?: Promise<void> } = { startedAt }
      const isCurrent = () => epoch === desktopEpoch() && usageRefresh.get(targetId) === request && get().sessions[session.key]?.rpc === rpc
      patchRate(targetId, { usageLoading: true })
      const task: Promise<void> = Promise.resolve().then(async () => {
        try {
          const usage = pickAccountUsage(await rpc.request('account/usage/read', {}))
          if (!isCurrent()) return
          patchRate(targetId, { usage, usageLoading: false, usageError: null, usageUpdatedAt: Date.now() })
        } catch (err) {
          // 旧版 Codex 没有该方法时同样落到这里，界面提示读取失败即可。
          if (isCurrent()) patchRate(targetId, { usageLoading: false, usageError: friendlyError(err, t('读取总用量失败')) })
        } finally {
          request.task = undefined
        }
      })
      request.task = task
      usageRefresh.set(targetId, request)
      return task
    },

    consumeResetCredit: async (targetId, creditId) => {
      const session = get().sessions[sessionKey(targetId, 'codex')]
      if (!session?.opened || staleCodexAccount(session.rpc) || !get().eventsConnected || get().rateLimits[targetId]?.resetting) return
      const epoch = desktopEpoch()
      patchRate(targetId, { resetting: true, resetNotice: null })
      // 幂等键按电脑和目标区分，切换电脑后不串用。
      const resetNotice = await redeemResetCredit(session.rpc, JSON.stringify([get().activeId, targetId]), creditId)
      if (epoch !== desktopEpoch()) return
      patchRate(targetId, { resetNotice })
      // 兑换前发起的读取结果已过时，等它结束后再读一次；读完才恢复按钮。
      await rateRefresh.get(targetId)
      await get().refreshRateLimits(targetId, 'revalidate')
      if (epoch === desktopEpoch()) patchRate(targetId, { resetting: false })
    },

    refreshClaudeRateLimits: async (targetId, reason) => {
      const session = get().sessions[sessionKey(targetId, 'claude')]
      return session?.opened && !session.linkInterrupted ? readClaudeRateLimits(session, reason) : false
    },
  }

  return {
    actions,
    policy: quotaRefreshPolicy,
    onCodexNotification: handleRateLimitNotification,
    applyClaude: applyClaudeQuota,
    clearCodex: clearCodexQuota,
    clearClaude: clearClaudeQuota,
    readClaude: readClaudeRateLimits,
    restoreReadings,
    removeReadings,
    clear: () => {
      rateRefresh.clear()
      usageRefresh.clear()
      claudeRefresh.clear()
      claudeQuotaEpochs.clear()
      quotaRefreshPolicy.clear()
    },
  }
}
