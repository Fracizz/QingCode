import { describe, expect, it, vi } from 'vitest'
import { QUOTA_IDLE_MS, QuotaRefreshPolicy, readQuotaActivity, requestClaudeRateLimits } from './quotaRefresh'
import { pickClaudeSnapshot } from './rateLimits'
import { CodexRpcError } from './rpc'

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

  it('Claude 详情可在空闲时补读，和缓存读取分别节流', () => {
    const policy = new QuotaRefreshPolicy()
    const key = 'local:claude'
    const now = 2_000_000
    expect(policy.begin(key, 'claude', 'detail', false, now)).toBe(false)
    expect(policy.begin(key, 'claude', 'detail', true, now)).toBe(true)
    policy.observe(key, { agent: 'claude', active: true, idleForMs: null, attached: true }, now)
    expect(policy.begin(key, 'claude', 'automatic', true, now)).toBe(true)
    expect(policy.begin(key, 'claude', 'detail', true, now + 119_999)).toBe(false)
    expect(policy.begin(key, 'claude', 'detail', true, now + 120_000)).toBe(true)
  })

  it.each([
    new CodexRpcError('Method not found', -32601),
    new CodexRpcError('Unsupported gateway method', -32000, { code: 'forbidden' }),
  ])('兼容旧 daemon 或手机网关，缺读数的详情沿用旧刷新方法', async (unsupported) => {
    const request = vi.fn()
    const rpc = { request }
    const reading = { rateLimits: { primary: { usedPercent: 23, resetsAt: Date.now() / 1000 + 60 } } }
    request.mockRejectedValueOnce(unsupported)
    await expect(requestClaudeRateLimits(rpc, 'automatic', undefined)).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledExactlyOnceWith('qingcode/claude/quota/read', { mode: 'cache' })

    request.mockRejectedValueOnce(unsupported)
    await expect(requestClaudeRateLimits(rpc, 'detail', pickClaudeSnapshot(reading))).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledTimes(2)

    request.mockRejectedValueOnce(unsupported).mockResolvedValueOnce(reading)
    await expect(requestClaudeRateLimits(rpc, 'detail', undefined)).resolves.toEqual(reading)
    expect(request.mock.calls.slice(2)).toEqual([
      ['qingcode/claude/quota/read', { mode: 'detail' }], ['account/rateLimits/read', {}],
    ])

    request.mockResolvedValueOnce(reading)
    await expect(requestClaudeRateLimits(rpc, 'manual', undefined)).resolves.toEqual(reading)
    expect(request).toHaveBeenLastCalledWith('account/rateLimits/read', {})
  })
})
