import { expect, it, vi } from 'vitest'
import { cachedAccountDetails, createAgentAuthCache, forgetAccountDetails, saveAccountDetails, startAccountDetails } from './agentAuth'

it('同一认证查询合并并发，缓存到期或手动刷新时重查', async () => {
  vi.useFakeTimers()
  try {
    const check = createAgentAuthCache()
    const request = vi.fn(async () => ({ status: 'loggedIn' }))
    const original = check('codex', request)
    expect(check('codex', request)).toBe(original)
    await expect(original).resolves.toBe('loggedIn')
    await expect(check('codex', request)).resolves.toBe('loggedIn')
    expect(request).toHaveBeenCalledTimes(1)

    request.mockResolvedValue({ status: 'required' })
    await expect(check('codex', request, true)).resolves.toBe('required')
    await expect(check('codex', request)).resolves.toBe('required')
    expect(request).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(60_000)
    request.mockResolvedValue({ status: 'loggedIn' })
    await expect(check('codex', request)).resolves.toBe('loggedIn')
    expect(request).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

it('目标机命中的读数按剩余有效期复用，包含往返时间', async () => {
  vi.useFakeTimers()
  try {
    const check = createAgentAuthCache()
    const request = vi.fn(async () => {
      vi.advanceTimersByTime(500)
      return { status: 'loggedIn', cacheForMs: 2_000 }
    })
    await expect(check('codex', request)).resolves.toBe('loggedIn')
    vi.advanceTimersByTime(1_499)
    await check('codex', request)
    expect(request).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    await check('codex', request)
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it('账户缓存不接受早于登出的结果，并按提供方和运行中的连接区分', () => {
  const rpc = {}
  const details = { status: 'loggedIn', email: 'anna@example.test' } as const
  const early = startAccountDetails()
  saveAccountDetails('host', undefined, rpc, startAccountDetails(), details)
  expect(cachedAccountDetails('host', undefined, rpc)).toEqual({ details, fresh: true })
  expect(cachedAccountDetails('host', undefined, {})?.fresh).toBe(false)
  expect(cachedAccountDetails('host', 'openai', rpc)).toBeUndefined()

  forgetAccountDetails('host')
  expect(cachedAccountDetails('host', undefined, rpc)).toBeUndefined()
  saveAccountDetails('host', undefined, rpc, early, details)
  expect(cachedAccountDetails('host', undefined, rpc)).toBeUndefined()

  // 同一毫秒内发出的新查询仍然有效。未登录状态可先显示，但每次都要核对。
  saveAccountDetails('host', undefined, rpc, startAccountDetails(), { status: 'required' })
  expect(cachedAccountDetails('host', undefined, rpc)).toEqual({ details: { status: 'required' }, fresh: false })
})
