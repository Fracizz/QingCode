import {
  applyRateLimitsUpdate,
  claudeQuotaBlocked,
  codexQuotaBlocked,
  createResetCreditRedeemer,
  pickAccount,
  pickAccountUsage,
  pickClaudeSnapshot,
  pickResetCredits,
  pickSnapshot,
  QuotaRefreshPolicy,
  t,
  type AccountSummary,
  type AccountUsage,
  type ClaudeRateLimitSnapshot,
  type QuotaRefreshReason,
  type RateLimitSnapshot,
  type ResetCreditNotice,
  type ResetCredits,
} from '@qn/codex-client'
import type { StoreApi } from 'zustand'
import { sessionKey } from '../agents'
import { friendlyError, makeId } from '../state'
import type { AgentSession, AppState } from '../store'

const ACCOUNT_USAGE_MIN_INTERVAL_MS = 60_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export type RateLimitEntry = {
  snapshot: RateLimitSnapshot | null
  account: AccountSummary | null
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

export type QuotaActions = {
  refreshRateLimits: (targetId: string, reason?: QuotaRefreshReason) => Promise<void>
  refreshClaudeRateLimits: (targetId: string, reason?: QuotaRefreshReason) => Promise<boolean>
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
}

export function createMobileQuota({
  getState: get, setState: set, desktopEpoch, eventStreamEpoch, targetLinkEpoch, inBackground, pauseQueues,
}: QuotaContext) {
  const rateRefresh = new Map<string, Promise<void>>()
  const redeemResetCredit = createResetCreditRedeemer(makeId)
  const usageRefresh = new Map<string, Promise<void>>()
  const claudeQuotaEpochs = new Map<string, number>()
  const quotaRefreshPolicy = new QuotaRefreshPolicy()

  const patchRate = (targetId: string, changes: Partial<RateLimitEntry>): void => {
    set((state) => ({
      rateLimits: {
        ...state.rateLimits,
        [targetId]: { ...(state.rateLimits[targetId] ?? emptyRateLimit()), ...changes },
      },
    }))
  }

  const handleRateLimitNotification = (targetId: string, msg: unknown): void => {
    const record = isRecord(msg) ? msg : null
    if (!record) return
    if (record.method === 'account/rateLimits/updated') {
      const current = get().rateLimits[targetId]?.snapshot ?? null
      patchRate(targetId, {
        snapshot: applyRateLimitsUpdate(current, msg),
        updatedAt: Date.now(),
        error: null,
      })
      const activeId = get().activeId
      const snapshot = get().rateLimits[targetId]?.snapshot
      if (activeId && codexQuotaBlocked(snapshot)) {
        // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
        pauseQueues([activeId, targetId, 'codex'], '当前额度已用完，队列已暂停')
      }
    }
  }

  const applyClaudeQuota = (desktopId: string, targetId: string, snapshot: ClaudeRateLimitSnapshot): void => {
    set((state) => ({ claudeRateLimits: { ...state.claudeRateLimits, [targetId]: snapshot } }))
    // i18n-ignore: 随发送队列持久化，展示时用 translateMessage 翻译
    if (claudeQuotaBlocked(snapshot)) pauseQueues([desktopId, targetId, 'claude'], '当前额度已用完，队列已暂停')
  }

  const clearCodexQuota = (targetId: string): void => {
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

  const readClaudeRateLimits = async (session: AgentSession, reason: QuotaRefreshReason = 'automatic'): Promise<boolean> => {
    const { key, targetId, rpc } = session
    const epoch = desktopEpoch()
    const streamEpoch = eventStreamEpoch()
    const quotaEpoch = claudeQuotaEpochs.get(targetId)
    const linkEpoch = targetLinkEpoch(targetId)
    const { activeId, claudeRateLimits, eventsConnected } = get()
    if (!activeId || !eventsConnected) return false
    if (!quotaRefreshPolicy.begin(key, 'claude', reason, !inBackground())) return true
    const previous = claudeRateLimits[targetId]
    try {
      // 只读取目标机缓存，读取期间可能收到新推送或切换连接。
      const snapshot = pickClaudeSnapshot(await rpc.request('account/rateLimits/read', {}))
      const state = get()
      if (!snapshot || epoch !== desktopEpoch() || streamEpoch !== eventStreamEpoch() || quotaEpoch !== claudeQuotaEpochs.get(targetId)
        || linkEpoch !== targetLinkEpoch(targetId)
        || !state.sessions[key]?.opened || state.sessions[key].rpc !== rpc) return false
      if (state.claudeRateLimits[targetId] === previous) applyClaudeQuota(activeId, targetId, snapshot)
      return true
    } catch {
      // 旧版 daemon 或暂时断线时仍可等待下一次限额事件。
      return false
    }
  }

  const actions: QuotaActions = {
    refreshRateLimits: async (targetId, reason = 'automatic') => {
      const busy = rateRefresh.get(targetId)
      if (busy) return busy
      const { sessions, eventsConnected } = get()
      const session = sessions[sessionKey(targetId, 'codex')]
      if (!eventsConnected || !session?.opened || session.linkInterrupted
        || !quotaRefreshPolicy.begin(session.key, 'codex', reason, !inBackground())) return
      const epoch = desktopEpoch()
      const isCurrent = () => epoch === desktopEpoch() && rateRefresh.get(targetId) === task && get().sessions[session.key]?.rpc === session.rpc
      patchRate(targetId, { loading: true })
      const task: Promise<void> = Promise.resolve().then(async () => {
        try {
          // 账号读取失败不应挡住额度显示，两个请求彼此独立。
          const [limits, account] = await Promise.allSettled([
            session.rpc.request('account/rateLimits/read', {}),
            session.rpc.request('account/read', {}),
          ])
          if (!isCurrent()) return
          const snapshot = limits.status === 'fulfilled' ? pickSnapshot(limits.value) : null
          const accountInfo = account.status === 'fulfilled' ? pickAccount(account.value) : null
          const changes: Partial<RateLimitEntry> = {
            loading: false,
            error: limits.status === 'rejected' ? friendlyError(limits.reason, t('读取额度失败')) : null,
          }
          if (snapshot) changes.snapshot = snapshot
          if (accountInfo) changes.account = accountInfo
          if (limits.status === 'fulfilled') changes.resetCredits = pickResetCredits(limits.value)
          if (snapshot || accountInfo) changes.updatedAt = Date.now()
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
      if (busy) return busy
      const { sessions, eventsConnected } = get()
      const session = sessions[sessionKey(targetId, 'codex')]
      // 不为读用量单独启动 Codex（Agent 适配规范 R9），未打开时保持现状。
      if (!eventsConnected || !session?.opened || session.linkInterrupted
        || !quotaRefreshPolicy.allows(session.key, 'codex', reason, !inBackground())) return
      // Agent 适配规范 §4：账号接口刷新间隔不少于 60 秒，期间沿用已读到的结果。
      const last = get().rateLimits[targetId]?.usageUpdatedAt
      if (last != null && Date.now() - last < ACCOUNT_USAGE_MIN_INTERVAL_MS) return
      const epoch = desktopEpoch()
      const rpc = session.rpc
      const isCurrent = () => epoch === desktopEpoch() && usageRefresh.get(targetId) === task && get().sessions[session.key]?.rpc === rpc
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
          if (usageRefresh.get(targetId) === task) usageRefresh.delete(targetId)
        }
      })
      usageRefresh.set(targetId, task)
      return task
    },

    consumeResetCredit: async (targetId, creditId) => {
      const session = get().sessions[sessionKey(targetId, 'codex')]
      if (!session?.opened || !get().eventsConnected || get().rateLimits[targetId]?.resetting) return
      const epoch = desktopEpoch()
      patchRate(targetId, { resetting: true, resetNotice: null })
      // 幂等键按电脑和目标区分，切换电脑后不串用。
      const resetNotice = await redeemResetCredit(session.rpc, JSON.stringify([get().activeId, targetId]), creditId)
      if (epoch !== desktopEpoch()) return
      patchRate(targetId, { resetNotice })
      // 兑换前发起的读取结果已过时，等它结束后再读一次；读完才恢复按钮。
      await rateRefresh.get(targetId)
      await get().refreshRateLimits(targetId, 'manual')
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
    clear: () => {
      rateRefresh.clear()
      usageRefresh.clear()
      claudeQuotaEpochs.clear()
      quotaRefreshPolicy.clear()
    },
  }
}
