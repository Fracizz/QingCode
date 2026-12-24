import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createProgressTimeout } from './progressTimeout'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('有进展就重新计时，停滞后触发一次，触发后不再续时', () => {
  const onTimeout = vi.fn()
  const timer = createProgressTimeout(1000, onTimeout)
  for (let i = 0; i < 5; i++) {
    vi.advanceTimersByTime(900)
    timer.extend()
  }
  expect(onTimeout).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1000)
  timer.extend()
  vi.advanceTimersByTime(5000)
  expect(onTimeout).toHaveBeenCalledOnce()
})

it('一直有进展也不超过总时长，清除后不触发', () => {
  const onTimeout = vi.fn()
  const timer = createProgressTimeout(1000, onTimeout, 5000)
  const cleared = createProgressTimeout(1000, () => { throw new Error('已清除的计时器不应触发') })
  cleared.clear()
  cleared.extend()
  for (let i = 0; i < 49; i++) {
    vi.advanceTimersByTime(100)
    timer.extend()
  }
  vi.advanceTimersByTime(100)
  expect(onTimeout).toHaveBeenCalledOnce()
})
