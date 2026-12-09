import type { ProcessUsage } from '@qn/protocol'
import type { AppMetrics } from './backendApi'

// app.metrics 的纯逻辑：把 Electron 的 getAppMetrics() 按进程类型分组并换算成 ProcessUsage。
// 与 electron 解耦便于单测；取数与回包见 appMetrics.ts。

/** app.getAppMetrics() 里用到的字段子集。 */
export type ElectronProcessMetric = {
  type: string
  cpu: { percentCPUUsage: number }
  /** 单位 KiB */
  memory: { workingSetSize: number }
}

export type AppMetricsRequest = { type: 'app.metrics'; id: string }

export type AppMetricsResult =
  | { type: 'app.metrics.result'; id: string; ok: true; metrics: AppMetrics }
  | { type: 'app.metrics.result'; id: string; ok: false; error: string }

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)

export function isAppMetricsRequest(x: unknown): x is AppMetricsRequest {
  return isRecord(x) && x.type === 'app.metrics' && typeof x.id === 'string'
}

const isUsage = (x: unknown): x is ProcessUsage =>
  isRecord(x) && (x.cpu === null || typeof x.cpu === 'number') && (x.memory === null || typeof x.memory === 'number') &&
  typeof x.processes === 'number'

export function isAppMetricsResult(x: unknown): x is AppMetricsResult {
  if (!isRecord(x) || x.type !== 'app.metrics.result' || typeof x.id !== 'string') return false
  if (x.ok === false) return typeof x.error === 'string'
  return x.ok === true && isRecord(x.metrics) && isUsage(x.metrics.main) && isUsage(x.metrics.renderer) && isUsage(x.metrics.other)
}

type Group = 'main' | 'renderer' | 'other'

/** Browser 是主进程，Tab 是渲染进程，其余（GPU、Utility 含 backend、Zygote 等）归 other。 */
export function metricGroup(type: string): Group {
  if (type === 'Browser') return 'main'
  if (type === 'Tab') return 'renderer'
  return 'other'
}

/**
 * percentCPUUsage 是单核口径（多核满载可超过 100），除以核数换成整机百分比。
 * Electron 的 CPU 取自两次 getAppMetrics 之间，所以首次调用（baseline=false）cpu 一律为 null。
 */
export function summarizeAppMetrics(metrics: readonly ElectronProcessMetric[], cores: number, baseline: boolean): AppMetrics {
  const sums: Record<Group, { cpu: number; memory: number; processes: number }> = {
    main: { cpu: 0, memory: 0, processes: 0 },
    renderer: { cpu: 0, memory: 0, processes: 0 },
    other: { cpu: 0, memory: 0, processes: 0 },
  }
  for (const metric of metrics) {
    const sum = sums[metricGroup(metric.type)]
    sum.cpu += metric.cpu.percentCPUUsage
    sum.memory += metric.memory.workingSetSize * 1024
    sum.processes += 1
  }
  const usage = (sum: { cpu: number; memory: number; processes: number }): ProcessUsage => sum.processes === 0
    ? { cpu: null, memory: null, processes: 0 }
    : {
      cpu: baseline && cores > 0 ? Math.min(100, Math.max(0, sum.cpu / cores)) : null,
      memory: sum.memory,
      processes: sum.processes,
    }
  return { main: usage(sums.main), renderer: usage(sums.renderer), other: usage(sums.other) }
}
