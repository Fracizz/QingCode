import { describe, expect, it } from 'vitest'
import { isAppMetricsRequest, isAppMetricsResult, metricGroup, summarizeAppMetrics } from './appMetricsLogic'

const m = (type: string, cpu: number, kib: number) => ({ type, cpu: { percentCPUUsage: cpu }, memory: { workingSetSize: kib } })

describe('summarizeAppMetrics', () => {
  it('按类型分组，CPU 除以核数，内存 KiB 换字节', () => {
    const result = summarizeAppMetrics([
      m('Browser', 8, 1000), m('Tab', 20, 2000), m('Tab', 12, 3000), m('GPU', 4, 500), m('Utility', 4, 500),
    ], 4, true)
    expect(result.main).toEqual({ cpu: 2, memory: 1000 * 1024, processes: 1 })
    expect(result.renderer).toEqual({ cpu: 8, memory: 5000 * 1024, processes: 2 })
    expect(result.other).toEqual({ cpu: 2, memory: 1000 * 1024, processes: 2 })
  })

  it('首次调用没有基线时 cpu 为 null，缺失的组为空', () => {
    const result = summarizeAppMetrics([m('Browser', 0, 10)], 4, false)
    expect(result.main).toEqual({ cpu: null, memory: 10 * 1024, processes: 1 })
    expect(result.renderer).toEqual({ cpu: null, memory: null, processes: 0 })
  })

  it('超过整机上限时截断到 100', () => {
    expect(summarizeAppMetrics([m('Tab', 900, 1)], 4, true).renderer.cpu).toBe(100)
  })

  it('Browser、Tab 之外的类型都归 other', () => {
    expect(['Browser', 'Tab', 'GPU', 'Utility', 'Zygote', 'Unknown'].map(metricGroup))
      .toEqual(['main', 'renderer', 'other', 'other', 'other', 'other'])
  })
})

describe('消息守卫', () => {
  it('识别请求与结果', () => {
    expect(isAppMetricsRequest({ type: 'app.metrics', id: 'a' })).toBe(true)
    expect(isAppMetricsRequest({ type: 'app.metrics' })).toBe(false)
    const usage = { cpu: null, memory: 1, processes: 1 }
    expect(isAppMetricsResult({ type: 'app.metrics.result', id: 'a', ok: true, metrics: { main: usage, renderer: usage, other: usage } })).toBe(true)
    expect(isAppMetricsResult({ type: 'app.metrics.result', id: 'a', ok: true, metrics: { main: usage } })).toBe(false)
    expect(isAppMetricsResult({ type: 'app.metrics.result', id: 'a', ok: false, error: 'x' })).toBe(true)
  })
})
