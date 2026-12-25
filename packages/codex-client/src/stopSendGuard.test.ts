import { describe, expect, it } from 'vitest'
import { ignoreReplacedStopClick } from './stopSendGuard'

describe('stop button replacement', () => {
  it.each([[true, 450], [false, 350]] as const)('guards a pointer click after a turn ends (stopped=%s)', (stopped, limit) => {
    expect(ignoreReplacedStopClick(-1, stopped, true)).toBe(false)
    expect(ignoreReplacedStopClick(0, stopped, true)).toBe(true)
    expect(ignoreReplacedStopClick(limit - 1, stopped, true)).toBe(true)
    expect(ignoreReplacedStopClick(limit, stopped, true)).toBe(false)
    expect(ignoreReplacedStopClick(0, stopped, false)).toBe(false)
  })
})
