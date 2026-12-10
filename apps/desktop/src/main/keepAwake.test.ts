import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KEEP_AWAKE_LEASE_MS, KeepAwake } from './keepAwake'

function setup() {
  let next = 1
  const started: number[] = []
  const stopped: number[] = []
  const expired = vi.fn()
  const keepAwake = new KeepAwake<number>({
    start: () => {
      const id = next++
      started.push(id)
      return id
    },
    stop: (id) => { stopped.push(id) },
    onLeaseExpired: expired,
  })
  return { keepAwake, started, stopped, expired }
}

describe('KeepAwake', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('重复 true 只持有一次，false 释放', () => {
    const { keepAwake, started, stopped } = setup()
    keepAwake.set(true)
    keepAwake.set(true)
    expect(started).toEqual([1])
    expect(keepAwake.active).toBe(true)
    keepAwake.set(false)
    expect(stopped).toEqual([1])
    expect(keepAwake.active).toBe(false)
    keepAwake.set(false)
    expect(stopped).toEqual([1])
  })

  it('释放后再次 true 会重新持有', () => {
    const { keepAwake, started } = setup()
    keepAwake.set(true)
    keepAwake.set(false)
    keepAwake.set(true)
    expect(started).toEqual([1, 2])
  })

  it('10 分钟没有再收到 true 就自动释放', () => {
    const { keepAwake, stopped, expired } = setup()
    keepAwake.set(true)
    vi.advanceTimersByTime(KEEP_AWAKE_LEASE_MS - 1)
    expect(keepAwake.active).toBe(true)
    vi.advanceTimersByTime(1)
    expect(keepAwake.active).toBe(false)
    expect(stopped).toEqual([1])
    expect(expired).toHaveBeenCalledOnce()
  })

  it('每次 true 都会续租', () => {
    const { keepAwake, started } = setup()
    keepAwake.set(true)
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(2 * 60_000)
      keepAwake.set(true)
    }
    expect(keepAwake.active).toBe(true)
    expect(started).toEqual([1])
    vi.advanceTimersByTime(KEEP_AWAKE_LEASE_MS)
    expect(keepAwake.active).toBe(false)
  })

  it('主动释放后租约不再触发', () => {
    const { keepAwake, expired } = setup()
    keepAwake.set(true)
    keepAwake.release()
    vi.advanceTimersByTime(KEEP_AWAKE_LEASE_MS * 2)
    expect(expired).not.toHaveBeenCalled()
  })

  it('stop 抛错也会清除持有状态', () => {
    const keepAwake = new KeepAwake<number>({ start: () => 1, stop: () => { throw new Error('gone') } })
    keepAwake.set(true)
    expect(() => keepAwake.set(false)).not.toThrow()
    expect(keepAwake.active).toBe(false)
  })
})
