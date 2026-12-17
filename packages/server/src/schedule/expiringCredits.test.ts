import { describe, expect, it, vi } from 'vitest'
import { expiringCredits, ExpiringCreditChecker, nextCreditExpiry, redeemKey, RedeemUnconfirmedError } from './expiringCredits'

const NOW = 1_800_000_000_000
const card = (id: string, secondsLeft: number | null, extra: object = {}) => ({
  id, resetType: 'codexRateLimits', status: 'available', grantedAt: 1,
  expiresAt: secondsLeft === null ? null : NOW / 1000 + secondsLeft, title: null, description: null, ...extra,
})

function setup(credits: unknown[], outcome: () => unknown = () => ({ outcome: 'reset' })) {
  const state = { credits }
  const open = vi.fn(async () => undefined)
  const request = vi.fn(async (method: string, _params: unknown) => method === 'account/rateLimits/read'
    ? { rateLimitResetCredits: { availableCount: state.credits.length, credits: state.credits } } : outcome())
  const checker = new ExpiringCreditChecker({ open, request }, () => NOW)
  const consumed = () => request.mock.calls.filter(([method]) => method === 'account/rateLimitResetCredit/consume').map(([, params]) => params)
  return { state, open, checker, consumed }
}

describe('即将过期的重置卡', () => {
  it('只取可用、会过期且尚未过期的卡，快过期的在前', () => {
    const credits = [
      card('later', 900), card('forever', null), card('used', 10, { status: 'redeemed' }),
      card('other', 10, { resetType: 'unknown' }), card('gone', -1), card('soon', 90),
    ]
    expect(expiringCredits({ rateLimitResetCredits: { availableCount: 3, credits } }, NOW).map(({ id }) => id)).toEqual(['soon', 'later'])
    expect(expiringCredits({ rateLimitResetCredits: { availableCount: 3, credits: null } }, NOW)).toEqual([])
    expect(expiringCredits(null, NOW)).toEqual([])
  })

  it('后端只给张数时不当作没有卡', () => {
    const next = (rateLimitResetCredits: unknown) => nextCreditExpiry({ rateLimitResetCredits }, NOW)
    expect(next({ availableCount: 1, credits: null })).toBeUndefined()
    expect(next(undefined)).toBeUndefined()
    expect(next({ availableCount: 0, credits: null })).toBeNull()
    expect(next({ availableCount: 1, credits: [card('forever', null)] })).toBeNull()
    expect(next({ availableCount: 1, credits: [card('a', 90)] })).toBe(NOW + 90_000)
  })

  it('离过期超过一分钟时只报告时间，不用卡', async () => {
    const { checker, consumed } = setup([card('a', 61)])
    await expect(checker.check({})).resolves.toEqual({ nextExpiresAt: NOW + 61_000 })
    expect(consumed()).toEqual([])
  })

  it('过期前一分钟内指定这张卡兑换，并给出下一张的过期时间', async () => {
    const { checker, consumed, open } = setup([card('a', 60), card('b', 50_000)])
    await expect(checker.check({ codexHome: '/home' })).resolves.toEqual({ outcome: 'reset', nextExpiresAt: NOW + 50_000_000 })
    expect(open).toHaveBeenCalledWith({ codexHome: '/home' })
    expect(consumed()).toEqual([{ creditId: 'a', idempotencyKey: redeemKey('a') }])
    expect(redeemKey('a')).toMatch(/^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-a[\da-f]{3}-[\da-f]{12}$/)
    expect(redeemKey('a')).not.toBe(redeemKey('b'))
  })

  it.each([['nothingToReset', 'notNeeded'], ['noCredit', 'unavailable'], ['alreadyRedeemed', 'reset']])('%s 记为 %s', async (outcome, expected) => {
    const { checker } = setup([card('a', 30)], () => ({ outcome }))
    await expect(checker.check({})).resolves.toEqual({ outcome: expected, nextExpiresAt: null })
  })

  it('结果未知时用同一幂等键重试，卡已不在列表里也能确认', async () => {
    let fail = true
    const { checker, consumed, state } = setup([card('a', 30)], () => {
      if (fail) throw new Error('连接中断')
      return { outcome: 'alreadyRedeemed' }
    })
    await expect(checker.check({})).rejects.toBeInstanceOf(RedeemUnconfirmedError)
    fail = false
    state.credits = []
    // 其他账号的核对不会带上这张卡。
    await expect(checker.check({ codexHome: '/other' })).resolves.toEqual({ nextExpiresAt: null })
    await expect(checker.check({})).resolves.toEqual({ outcome: 'reset', nextExpiresAt: null })
    expect(consumed()).toEqual([1, 2].map(() => ({ creditId: 'a', idempotencyKey: redeemKey('a') })))
  })
})
