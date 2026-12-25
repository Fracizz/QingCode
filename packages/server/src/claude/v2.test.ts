import { describe, expect, it, vi } from 'vitest'
import {
  buildTurn,
  userMessageItem,
  type Json,
} from '../agentV2'
import { ClaudeQuota, emptyRateLimitsResponse, rateLimitSnapshot } from './rateLimits'
import { ClaudeStatusLine } from './statusLine'
import { tokenUsage } from './tokenUsage'
import { buildClaudeThread } from './thread'

describe('v2 形状构造', () => {
  it('Thread 补齐 vendor 必填字段，秒级时间戳与 cwd 一致', () => {
    const thread = buildClaudeThread({ id: 's1', cwd: '/work', createdAt: 100, updatedAt: 200, preview: '摘要' })
    expect(thread).toMatchObject({
      id: 's1',
      sessionId: 's1',
      preview: '摘要',
      cwd: '/work',
      createdAt: 100,
      updatedAt: 200,
      status: { type: 'idle' },
      modelProvider: 'anthropic',
      historyMode: 'legacy',
      turns: [],
      forkedFromId: null,
      parentThreadId: null,
    })
  })

  it('Thread 可以带上当前生效的模型/推理强度', () => {
    const thread = buildClaudeThread({ id: 's1', cwd: '/work' }, [], { model: 'opus', reasoningEffort: 'high' })
    expect(thread).toMatchObject({ model: 'opus', reasoningEffort: 'high' })
    expect(buildClaudeThread({ id: 's2', cwd: '/work' })).toMatchObject({ model: null, reasoningEffort: null })
  })

  it('Turn 的 inProgress/failed 状态与 error 字段', () => {
    const active = buildTurn('t1', [userMessageItem('u1', 'hi')], 'inProgress')
    expect(active).toMatchObject({ id: 't1', status: 'inProgress', completedAt: null, error: null })
    expect((active.items as Json[])[0]?.type).toBe('userMessage')
    const failed = buildTurn('t2', [], 'failed', '出错了')
    expect(failed.error).toMatchObject({ message: '出错了' })
    expect(failed.status).toBe('failed')
  })

  it('无限额事件时 account/rateLimits/read 返回全 null 快照', () => {
    const response = emptyRateLimitsResponse()
    const snapshot = response.rateLimits as Json
    expect(snapshot.primary).toBeNull()
    expect(snapshot.secondary).toBeNull()
    expect(snapshot.limitId).toBeNull()
    expect(snapshot.limitName).toBeNull()
    expect(snapshot.rateLimitReachedType).toBeNull()
    expect((response.rateLimitsByLimitId as Json).claude).toEqual(snapshot)
    expect(rateLimitSnapshot()).toEqual(snapshot)
  })

  it('限额事件里有利用率与重置时间；rejected → rate_limit_reached', () => {
    const snapshot = rateLimitSnapshot({
      status: 'rejected',
      rateLimitType: 'seven_day',
      utilization: 1.05,
      resetsAt: 1_800_000_000_000,
    })
    expect(snapshot.primary).toEqual({
      usedPercent: 100,
      windowDurationMins: 10080,
      resetsAt: 1_800_000_000,
    })
    expect(snapshot.rateLimitReachedType).toBe('rate_limit_reached')
    expect(String(snapshot.limitName)).toContain('仅接近')
  })

  it('unifiedWindows 映射为 5h/每周两个窗口，优先于顶层字段', () => {
    const snapshot = rateLimitSnapshot({
      status: 'allowed',
      rateLimitType: 'five_hour',
      resetsAt: 1_795_791_600,
      unifiedWindows: {
        five_hour: { utilization: 0.15, resetsAt: 1_795_791_600, status: 'allowed' },
        seven_day: { utilization: 0.58, resetsAt: 1_796_090_400_000, status: 'allowed' },
      },
    })
    expect(snapshot.limitId).toBe('claude-sdk-windows')
    expect(snapshot.primary).toEqual({ usedPercent: 15, windowDurationMins: 300, resetsAt: 1_795_791_600 })
    expect(snapshot.secondary).toEqual({ usedPercent: 58, windowDurationMins: 10080, resetsAt: 1_796_090_400 })
    expect(snapshot.rateLimitReachedType).toBeNull()
  })

  it('unifiedWindows 缺失或格式不符时退回顶层 utilization', () => {
    const snapshot = rateLimitSnapshot({
      status: 'allowed_warning',
      rateLimitType: 'five_hour',
      utilization: 0.9,
      resetsAt: 1_800_000_000,
      unifiedWindows: { five_hour: { utilization: 'x' }, seven_day: { utilization: 0.5 } },
    })
    expect(snapshot.limitId).toBe('claude')
    expect(snapshot.primary).toEqual({ usedPercent: 90, windowDurationMins: 300, resetsAt: 1_800_000_000 })
    expect(snapshot.secondary).toBeNull()
  })

  it('只上报周额度的 SDK 保留 SDK 的五小时读数，两个窗口各自过期', () => {
    vi.useFakeTimers()
    vi.setSystemTime(500_000)
    const onChange = vi.fn()
    const statusLine = new ClaudeStatusLine(onChange)
    const quota = new ClaudeQuota(statusLine, onChange)
    try {
      quota.ingest({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.2, resetsAt: 1_000 })
      vi.advanceTimersByTime(1000)
      quota.ingest({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.03, resetsAt: 2_000 })
      expect(quota.snapshot()).toMatchObject({
        limitId: 'claude-sdk-windows',
        primary: { usedPercent: 20, resetsAt: 1_000 }, secondary: { usedPercent: 3, resetsAt: 2_000 },
      })
      vi.advanceTimersByTime(499_000)
      expect(onChange).toHaveBeenCalledTimes(3)
      expect(quota.snapshot()).toMatchObject({ primary: null, secondary: { usedPercent: 3 } })
      vi.advanceTimersByTime(1000)
      statusLine.ingest({ five_hour: { used_percentage: 0, resets_at: 1_400 } })
      expect(quota.snapshot()).toMatchObject({
        limitId: 'claude-statusline', mixedSources: true, primary: { usedPercent: 0 }, secondary: { usedPercent: 3 },
      })
      vi.advanceTimersByTime(999_000)
      expect(quota.snapshot()).toMatchObject({ primary: null, secondary: null })
    } finally {
      quota.close()
      statusLine.close()
      vi.useRealTimers()
    }
  })

  it('SDK 的无重置时间读数可以展示，下一次补查可用时失效', () => {
    vi.useFakeTimers()
    vi.setSystemTime(500_000)
    const quota = new ClaudeQuota(new ClaudeStatusLine(() => {}), () => {})
    try {
      quota.ingest({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0 })
      expect(quota.snapshot()).toMatchObject({ primary: { usedPercent: 0, resetsAt: null }, secondary: null })
      vi.advanceTimersByTime(15 * 60_000)
      expect(quota.snapshot()).toMatchObject({ primary: null, secondary: null })
    } finally {
      quota.close()
      vi.useRealTimers()
    }
  })

  it('SDK 已上报的五小时使用率没有重置时间时，仍与周额度一起展示', () => {
    vi.useFakeTimers()
    vi.setSystemTime(500_000)
    const quota = new ClaudeQuota(new ClaudeStatusLine(() => {}), () => {})
    try {
      quota.ingest({
        status: 'allowed', rateLimitType: 'five_hour', utilization: 0,
        unifiedWindows: { seven_day: { utilization: 0.01, resetsAt: 2_000 } },
      })
      expect(quota.snapshot()).toMatchObject({
        primary: { usedPercent: 0, resetsAt: null }, secondary: { usedPercent: 1 },
      })
      vi.advanceTimersByTime(1000)
      quota.ingest({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.02 })
      vi.advanceTimersByTime(1000)
      quota.ingest({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.03, resetsAt: 2_000 })
      expect(quota.snapshot()).toMatchObject({
        primary: { usedPercent: 2, resetsAt: null }, secondary: { usedPercent: 3 },
      })
      vi.advanceTimersByTime(899_000)
      expect(quota.snapshot()).toMatchObject({ primary: null, secondary: { usedPercent: 3 } })

      quota.ingest({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1, resetsAt: 1_500 })
      vi.advanceTimersByTime(1000)
      quota.ingest({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.11 })
      vi.advanceTimersByTime(1000)
      quota.ingest({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.12 })
      expect(quota.snapshot()).toMatchObject({ primary: { usedPercent: 12, resetsAt: 1_500 } })
      vi.advanceTimersByTime(97_000)
      expect(quota.snapshot()).toMatchObject({ primary: null, secondary: { usedPercent: 3 } })
      vi.advanceTimersByTime(500_000)
      expect(quota.snapshot()).toMatchObject({ primary: null, secondary: null })
    } finally {
      quota.close()
      vi.useRealTimers()
    }
  })

  it('按模型合并 SDK 累计快照，推理包含在输出里，单轮和最近一次各自保留', () => {
    const model = { inputTokens: 25, outputTokens: 15, cacheReadInputTokens: 50, cacheCreationInputTokens: 10 }
    const result = { usage: { input_tokens: 20, output_tokens: 10 }, total_cost_usd: 0.5,
      modelUsage: { main: { ...model, thinkingTokens: 5 }, child: model } }
    const last = { totalTokens: 12 }
    expect(tokenUsage(result, { last })).toMatchObject({
      last, total: { totalTokens: 30 }, sessionUsage: {
        totalTokens: 200, inputTokens: 170, cachedInputTokens: 100, cacheWriteInputTokens: 20,
        outputTokens: 30, reasoningOutputTokens: 5, estimatedCostUsd: 0.5,
      },
    })
    expect(tokenUsage({ ...result, modelUsage: { main: model, child: {} } }).sessionUsage).toEqual({ estimatedCostUsd: 0.5 })
    expect(tokenUsage({ usage: {} }).estimatedCostUsd).toBeUndefined()
    expect(tokenUsage({ usage: {} }).sessionUsage).toBeUndefined()
  })

  it('tokenUsage 汇总 token 并把成本标为估算', () => {
    const usage = tokenUsage({
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 3,
      },
      total_cost_usd: 0.5,
    })
    expect(usage.total).toEqual({
      totalTokens: 128,
      inputTokens: 108,
      cachedInputTokens: 5,
      cacheWriteInputTokens: 3,
      outputTokens: 20,
      reasoningOutputTokens: 0,
    })
    expect(usage.estimatedCostUsd).toBe(0.5)
    expect(usage.estimated).toBe(true)
    expect(tokenUsage(null).total).toMatchObject({ totalTokens: 0 })
  })
})
