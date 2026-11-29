import { describe, expect, it } from 'vitest'
import {
  buildTurn,
  userMessageItem,
  type Json,
} from '../agentV2'
import { activeSdkWindows, emptyRateLimitsResponse, nextSdkWindowReset, rateLimitSnapshot } from './rateLimits'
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

  it('只保留未过期的 SDK 窗口，并给出下一次重置时间', () => {
    const snapshot = rateLimitSnapshot({
      status: 'allowed',
      unifiedWindows: {
        five_hour: { utilization: 0.2, resetsAt: 1_000 },
        seven_day: { utilization: 0.4, resetsAt: 2_000 },
      },
    })
    expect(nextSdkWindowReset(snapshot, 500_000)).toBe(1_000)
    const later = activeSdkWindows(snapshot, 1_500_000)
    expect(later?.primary).toBeNull()
    expect(later?.secondary).toMatchObject({ usedPercent: 40 })
    expect(nextSdkWindowReset(snapshot, 1_500_000)).toBe(2_000)
    expect(activeSdkWindows(snapshot, 2_000_000)).toBeNull()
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
