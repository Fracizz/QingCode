import { describe, expect, it } from 'vitest'
import { QUOTA_IDLE_MS, QuotaRefreshPolicy, readQuotaActivity } from './quotaRefresh'

describe('自动读取额度', () => {
  it('只在支持额度的 Agent 活跃且界面可见时自动读取', () => {
    const policy = new QuotaRefreshPolicy()
    const now = 2_000_000
    const event = { agent: 'claude', active: true, idleForMs: null, attached: false } as const
    expect(policy.begin('local:codex', 'codex', 'automatic', true, now)).toBe(false)
    policy.observe('local:claude', event, now)
    expect(policy.begin('local:claude', 'claude', 'automatic', false, now)).toBe(false)
    expect(policy.begin('local:claude', 'claude', 'automatic', true, now)).toBe(true)
    expect(policy.begin('local:codex', 'codex', 'automatic', true, now)).toBe(false)
    expect(policy.begin('remote:claude', 'claude', 'automatic', true, now)).toBe(false)
    expect(policy.begin('local:pi', 'pi', 'manual', true, now)).toBe(false)
    expect(policy.begin('local:codex', 'codex', 'manual', true, now)).toBe(true)
    expect(policy.begin('local:claude', 'claude', 'automatic', true, now + 59_999)).toBe(false)
    expect(policy.begin('local:claude', 'claude', 'automatic', true, now + QUOTA_IDLE_MS + 1)).toBe(true)
  })

  it('接入返回原有空闲时长，10 分钟边界不会被重连延长', () => {
    const policy = new QuotaRefreshPolicy()
    const key = 'local:codex'
    const now = 2_000_000
    const event = { agent: 'codex', active: false, idleForMs: QUOTA_IDLE_MS - 1, attached: true } as const
    expect(readQuotaActivity(event)).toEqual(event)
    policy.observe(key, event, now)
    expect(policy.allows(key, 'codex', 'automatic', true, now)).toBe(true)
    expect(policy.allows(key, 'codex', 'automatic', true, now + 1)).toBe(false)
    policy.observe(key, { ...event, idleForMs: QUOTA_IDLE_MS }, now + 1)
    expect(policy.allows(key, 'codex', 'automatic', true, now + 1)).toBe(false)
    expect(policy.allows(key, 'codex', 'manual', false, now + 1)).toBe(true)
    expect(readQuotaActivity({ ...event, idleForMs: -1 })).toBeNull()
  })

  it('旧目标只以真实轮次时间提供近期活动，没有时间的回放不会激活读取', () => {
    const policy = new QuotaRefreshPolicy()
    const key = 'local:codex'
    const now = 2_000_000
    const completion = (completedAt: unknown) => ({ method: 'turn/completed', params: { turn: { completedAt } } })
    expect(policy.observeLegacyTurn(key, completion(undefined), now)).toBe(false)
    expect(policy.observeLegacyTurn(key, completion((now - QUOTA_IDLE_MS) / 1000), now)).toBe(false)
    expect(policy.observeLegacyTurn(key, completion(now / 1000), now)).toBe(true)
    expect(policy.allows(key, 'codex', 'automatic', true, now)).toBe(true)
    policy.observe(key, { agent: 'codex', active: false, idleForMs: null, attached: true }, now)
    expect(policy.observeLegacyTurn(key, completion(now / 1000), now)).toBe(false)
    expect(policy.allows(key, 'codex', 'automatic', true, now)).toBe(false)
  })
})
