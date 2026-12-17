import { createHash } from 'node:crypto'
import type { ScheduleRuntime } from '@qn/protocol'

/** 在重置卡过期前多久使用。 */
export const REDEEM_LEAD = 60_000

type Json = Record<string, unknown>
export type ExpiringCredit = { id: string; expiresAt: number }
/** nextExpiresAt 是剩余卡里最早的过期时间（毫秒），没有会过期的卡时为 null，后端没给明细时省略。 */
export type CreditCheck = { outcome?: 'reset' | 'notNeeded' | 'unavailable'; nextExpiresAt?: number | null }

export interface CodexAccount {
  open(runtime: ScheduleRuntime): Promise<unknown>
  request(method: 'account/rateLimits/read' | 'account/rateLimitResetCredit/consume', params: Json): Promise<unknown>
}

/** 已向官方发出兑换请求，但没有拿到明确结果。 */
export class RedeemUnconfirmedError extends Error {
  constructor(readonly expiresAt: number) { super('Reset credit redemption unconfirmed') }
}

const asRecord = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}

/** 取出可用且会过期的 Codex 额度重置卡，快过期的在前。后端只给张数时无从得知过期时间，返回空。 */
export function expiringCredits(response: unknown, now: number): ExpiringCredit[] {
  const { credits } = asRecord(asRecord(response).rateLimitResetCredits)
  return (Array.isArray(credits) ? credits : []).map(asRecord).flatMap(({ id, status, resetType, expiresAt }) =>
    typeof id === 'string' && id && status === 'available' && resetType === 'codexRateLimits' &&
      typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt * 1000 > now
      ? [{ id, expiresAt: expiresAt * 1000 }] : [])
    .sort((a, b) => a.expiresAt - b.expiresAt)
}

/** 最近一张卡的过期时间；null 表示确实没有会过期的卡，undefined 表示后端没给明细，无从判断。 */
export function nextCreditExpiry(response: unknown, now: number): number | null | undefined {
  const next = expiringCredits(response, now)[0]
  if (next) return next.expiresAt
  const { credits, availableCount } = asRecord(asRecord(response).rateLimitResetCredits)
  return Array.isArray(credits) || availableCount === 0 ? null : undefined
}

/** 幂等键由卡 ID 推导：重试、daemon 重启或多个任务同时处理同一张卡时，都算同一次兑换。 */
export function redeemKey(creditId: string): string {
  const hex = createHash('sha256').update(`qingcode-expiring-credit:${creditId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/** 读取重置卡，并用掉剩余时间不足 REDEEM_LEAD 的那一张。 */
export class ExpiringCreditChecker {
  /** 结果未知的兑换，按配置目录（即账号）区分。重试时卡可能已不在可用列表里，要凭它确认结果。 */
  private readonly unconfirmed = new Map<string, ExpiringCredit>()

  constructor(private readonly codex: CodexAccount, private readonly now: () => number = Date.now) {}

  async check(runtime: ScheduleRuntime): Promise<CreditCheck> {
    await this.codex.open(runtime)
    const response = await this.codex.request('account/rateLimits/read', {})
    const credits = expiringCredits(response, this.now())
    const account = runtime.codexHome ?? ''
    const pending = this.unconfirmed.get(account)
    const credit = pending && pending.expiresAt > this.now() ? pending : credits[0]
    if (!credit) return { nextExpiresAt: nextCreditExpiry(response, this.now()) }
    if (credit.expiresAt - this.now() > REDEEM_LEAD) return { nextExpiresAt: credit.expiresAt }
    this.unconfirmed.set(account, credit)
    let result: unknown
    try {
      result = asRecord(await this.codex.request('account/rateLimitResetCredit/consume', {
        idempotencyKey: redeemKey(credit.id), creditId: credit.id,
      })).outcome
    } catch {
      throw new RedeemUnconfirmedError(credit.expiresAt)
    }
    const outcome = result === 'reset' || result === 'alreadyRedeemed' ? 'reset'
      : result === 'nothingToReset' ? 'notNeeded' : result === 'noCredit' ? 'unavailable' : undefined
    if (!outcome) throw new RedeemUnconfirmedError(credit.expiresAt)
    this.unconfirmed.delete(account)
    // 同一分钟内到期的其他卡不再处理：额度刚重置，再用也没有可重置的内容。
    const later = credits.find(({ id, expiresAt }) => id !== credit.id && expiresAt - this.now() > REDEEM_LEAD)
    return { outcome, nextExpiresAt: later?.expiresAt ?? null }
  }
}
