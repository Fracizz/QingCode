import { expect, it, vi } from 'vitest'
import { createAgentAuthCache } from './agentAuth'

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
