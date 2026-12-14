import { expect, it, vi } from 'vitest'
import type { ServerNotification } from './codex-types'
import { applyNotification, emptyState } from './conversation'
import { runningTurnStartedAtMs, subscribeToElapsedTick, turnElapsedDuration, turnElapsedLabel } from './turnDiagnostics'

const note = (method: string, params: Record<string, unknown>) => ({ method, params } as unknown as ServerNotification)

it('运行中的轮次按客户端观察到的开始时刻计时，结束后不再计时', () => {
  vi.useFakeTimers()
  try {
    vi.setSystemTime(1_000_000)
    const threadId = 'thread'
    // 三个 Agent 都经同一组 turn/started、turn/completed 通知，计时口径一致。
    const turn = { id: 'turn-1', status: 'inProgress', items: [] }
    const started = applyNotification(emptyState(), note('turn/started', { threadId, turn }))
    expect(runningTurnStartedAtMs(started.threads[threadId])).toBe(1_000_000)

    vi.advanceTimersByTime(107_000)
    expect(turnElapsedLabel(runningTurnStartedAtMs(started.threads[threadId]))).toBe('工作了 1m 47s')

    const done = applyNotification(started, note('turn/completed', { threadId, turn: { ...turn, status: 'completed' } }))
    expect(runningTurnStartedAtMs(done.threads[threadId])).toBeUndefined()
    expect(runningTurnStartedAtMs(undefined)).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

it('已用时沿用折叠头的格式，异常时间不显示', () => {
  expect(turnElapsedDuration(1_000, 5_200)).toBe('4s')
  expect(turnElapsedDuration(1_000, 297_000)).toBe('4m 56s')
  expect(turnElapsedLabel(1_000, 5_200)).toBe('工作了 4s')
  expect(turnElapsedDuration(undefined, 5_000)).toBeNull()
  expect(turnElapsedDuration(Number.NaN, 5_000)).toBeNull()
  // 时钟回拨时宁可不显示，也不显示负数。
  expect(turnElapsedLabel(9_000, 5_000)).toBeNull()
})

it('多行计时共用一个每秒心跳，全部退订后停表', () => {
  vi.useFakeTimers()
  try {
    const first = vi.fn()
    const second = vi.fn()
    const stopFirst = subscribeToElapsedTick(first)
    const stopSecond = subscribeToElapsedTick(second)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(2_000)
    expect(first).toHaveBeenCalledTimes(2)
    expect(second).toHaveBeenCalledTimes(2)
    stopFirst()
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(1_000)
    expect(first).toHaveBeenCalledTimes(2)
    expect(second).toHaveBeenCalledTimes(3)
    stopSecond()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
