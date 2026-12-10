import { describe, expect, it } from 'vitest'
import {
  BACKEND_RESTART_BACKOFF_MS, BACKEND_RESTART_DELAY_MS, BackendRestartThrottle, RendererReloadBreaker, SlidingWindow,
} from './restartGuard'

describe('SlidingWindow', () => {
  it('窗口内超过上限即拒绝，旧记录滑出后恢复', () => {
    const window = new SlidingWindow(1000, 2)
    expect(window.tryAcquire(0)).toBe(true)
    expect(window.tryAcquire(100)).toBe(true)
    expect(window.tryAcquire(200)).toBe(false)
    // 拒绝不占名额，也不延长窗口。
    expect(window.count(200)).toBe(2)
    expect(window.tryAcquire(1000)).toBe(true)
    expect(window.count(1000)).toBe(2)
  })
})

describe('RendererReloadBreaker', () => {
  it('60 秒内第 4 次崩溃熔断，reset 后恢复', () => {
    const breaker = new RendererReloadBreaker()
    expect([0, 1000, 2000].map((at) => breaker.allow(at))).toEqual([true, true, true])
    expect(breaker.allow(3000)).toBe(false)
    expect(breaker.allow(59_000)).toBe(false)
    breaker.reset()
    expect(breaker.allow(60_000)).toBe(true)
  })

  it('崩溃间隔拉开后不会熔断', () => {
    const breaker = new RendererReloadBreaker()
    const results = [0, 30_000, 61_000, 92_000, 123_000].map((at) => breaker.allow(at))
    expect(results).toEqual([true, true, true, true, true])
  })
})

describe('BackendRestartThrottle', () => {
  it('前 5 次 500ms 快速重启，之后退避 30 秒', () => {
    const throttle = new BackendRestartThrottle()
    const decisions = Array.from({ length: 7 }, (_, index) => throttle.decide(index * 1000))
    expect(decisions.slice(0, 5).map((d) => d.delayMs)).toEqual(Array(5).fill(BACKEND_RESTART_DELAY_MS))
    expect(decisions.slice(0, 5).map((d) => d.count)).toEqual([1, 2, 3, 4, 5])
    expect(decisions[5]).toEqual({ delayMs: BACKEND_RESTART_BACKOFF_MS, count: 5, throttled: true })
    expect(decisions[6]?.throttled).toBe(true)
  })

  it('窗口滑过后恢复快速重启', () => {
    const throttle = new BackendRestartThrottle()
    for (let i = 0; i < 6; i++) throttle.decide(i * 1000)
    // 退避 30 秒后最早的几条记录已滑出窗口。
    const later = throttle.decide(5000 + 56_000)
    expect(later).toMatchObject({ throttled: false, delayMs: BACKEND_RESTART_DELAY_MS })
  })
})
