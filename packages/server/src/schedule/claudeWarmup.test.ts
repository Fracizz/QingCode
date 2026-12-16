import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClaudeWarmupOutcome } from '../terminal/prewarm'
import { createClaudeWarmup } from './claudeWarmup'

const primary = { usedPercent: 2, resetsAt: 1_800_018_000, windowDurationMins: 300 }

function setup(outcome: ClaudeWarmupOutcome, quota: () => Record<string, unknown> | undefined) {
  const log = vi.fn()
  const read = vi.fn(quota)
  const warmup = createClaudeWarmup({
    log, quota: read,
    run: async ({ onCompleted }) => {
      if (outcome === 'completed') await onCompleted?.()
      return outcome
    },
  })
  return { log, read, done: warmup({ runtime: { claudeConfigDir: process.cwd() }, prompt: 'ok', signal: new AbortController().signal }) }
}

afterEach(() => vi.useRealTimers())

describe('Claude 额度预热', () => {
  it('等到本轮之后的状态栏读数，写入对齐到的窗口', async () => {
    vi.useFakeTimers()
    let snapshot: Record<string, unknown> = { primary: null, secondary: null }
    const { done, read } = setup('completed', () => snapshot)
    await vi.advanceTimersByTimeAsync(1000)
    snapshot = { primary, secondary: null, observedAt: Date.now() }
    await vi.advanceTimersByTimeAsync(1000)
    expect(await done).toEqual({ status: 'succeeded', warmup: { primary, secondary: null } })
    expect(read).toHaveBeenCalledWith(process.cwd())
  })

  it('一直读不到额度时仍算成功', async () => {
    vi.useFakeTimers()
    const { done } = setup('completed', () => undefined)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await done).toEqual({ status: 'succeeded', reason: 'quotaUnavailable' })
  })

  it('限额带上重置时间，其余失败写日志并给出原因', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600
    expect(await setup('rateLimited', () => ({ primary: { ...primary, usedPercent: 100, resetsAt } })).done)
      .toEqual({ status: 'rateLimited', resetAt: resetsAt * 1000 })
    const { done, log } = setup('needsUser', () => undefined)
    expect(await done).toEqual({ status: 'failed', reason: 'startFailed' })
    expect(log).toHaveBeenCalledWith('schedule.warmup agent=claude outcome=needsUser')
  })
})
