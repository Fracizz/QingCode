import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_CHECK_GAP_MS, STALL_THRESHOLD_MS, formatStallMessage, shouldReportStall, startEventLoopProbe } from './eventLoopProbe'

describe('shouldReportStall', () => {
  it('最大延迟达到阈值且间隔正常时记录', () => {
    expect(shouldReportStall(STALL_THRESHOLD_MS, 60_000)).toBe(true)
    expect(shouldReportStall(5_000, 61_000)).toBe(true)
  })

  it('低于阈值不记录', () => {
    expect(shouldReportStall(STALL_THRESHOLD_MS - 1, 60_000)).toBe(false)
  })

  it('两次检查间隔超过 90 秒视为休眠，不记录', () => {
    expect(shouldReportStall(10_000, MAX_CHECK_GAP_MS)).toBe(true)
    expect(shouldReportStall(10_000, MAX_CHECK_GAP_MS + 1)).toBe(false)
  })

  it('时钟回拨或非法数值不记录', () => {
    expect(shouldReportStall(10_000, -1)).toBe(false)
    expect(shouldReportStall(Number.NaN, 60_000)).toBe(false)
  })
})

describe('formatStallMessage', () => {
  it('输出取整后的毫秒数', () => {
    expect(formatStallMessage({ maxMs: 2500.4, p99Ms: 30.6, meanMs: 21.2 }, 60_010)).toBe(
      '事件循环卡顿: max=2500ms p99=31ms mean=21ms 统计窗口=60010ms',
    )
  })
})

describe('startEventLoopProbe', () => {
  afterEach(() => vi.useRealTimers())

  function setup(maxNs: number) {
    vi.useFakeTimers()
    let clock = 1_000_000
    const histogram = {
      enable: vi.fn(), disable: vi.fn(), reset: vi.fn(),
      max: maxNs, mean: 25e6, percentile: vi.fn(() => 40e6),
    }
    const warn = vi.fn()
    const stop = startEventLoopProbe({ warn, now: () => clock, createHistogram: () => histogram })
    const tick = (ms: number, wall = ms) => {
      clock += wall
      vi.advanceTimersByTime(ms)
    }
    return { histogram, warn, stop, tick }
  }

  it('卡顿时记 warn 并重置采样，停止后关闭', () => {
    const { histogram, warn, stop, tick } = setup(3_000e6)
    expect(histogram.enable).toHaveBeenCalled()
    tick(60_000)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]![0]).toContain('max=3000ms')
    expect(histogram.reset).toHaveBeenCalledTimes(1)
    stop()
    expect(histogram.disable).toHaveBeenCalled()
    tick(60_000)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('墙钟大跳变（休眠）时不记录但仍重置', () => {
    const { histogram, warn, tick } = setup(3_000e6)
    tick(60_000, 600_000)
    expect(warn).not.toHaveBeenCalled()
    expect(histogram.reset).toHaveBeenCalledTimes(1)
  })

  it('延迟不足阈值时不记录', () => {
    const { warn, tick } = setup(500e6)
    tick(60_000)
    expect(warn).not.toHaveBeenCalled()
  })
})
