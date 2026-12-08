import { monitorEventLoopDelay } from 'node:perf_hooks'

// daemon 事件循环卡顿记录：每 60 秒检查一次采样，卡顿明显时记一条 warn，便于事后排查
// “界面偶发无响应”。系统休眠唤醒后定时器会补发，这类卡顿不是 daemon 的问题，需要排除。

const SAMPLE_RESOLUTION_MS = 20
const CHECK_INTERVAL_MS = 60_000
/** 单次最大延迟达到该值才记录。 */
export const STALL_THRESHOLD_MS = 2_000
/** 两次检查的实际间隔超过该值，说明期间系统休眠或时钟大跳变，丢弃本轮采样。 */
export const MAX_CHECK_GAP_MS = 90_000
const NS_PER_MS = 1e6

export type LoopSample = { maxMs: number; p99Ms: number; meanMs: number }

/** 纯判定：最大延迟达到阈值，且两次检查间隔正常（未跨休眠）时才算一次卡顿。 */
export function shouldReportStall(maxMs: number, elapsedMs: number): boolean {
  if (!Number.isFinite(maxMs) || !Number.isFinite(elapsedMs)) return false
  if (elapsedMs < 0 || elapsedMs > MAX_CHECK_GAP_MS) return false
  return maxMs >= STALL_THRESHOLD_MS
}

export function formatStallMessage(sample: LoopSample, elapsedMs: number): string {
  const ms = (value: number): string => String(Math.round(value))
  // i18n-ignore: 仅进日志
  return `事件循环卡顿: max=${ms(sample.maxMs)}ms p99=${ms(sample.p99Ms)}ms mean=${ms(sample.meanMs)}ms 统计窗口=${ms(elapsedMs)}ms`
}

export interface EventLoopProbeOptions {
  warn(message: string): void
  intervalMs?: number
  /** 测试注入，默认墙钟 */
  now?: () => number
  createHistogram?: () => Pick<ReturnType<typeof monitorEventLoopDelay>, 'enable' | 'disable' | 'reset' | 'max' | 'mean' | 'percentile'>
}

/** 启动采样，返回停止函数。定时器 unref，不阻止进程退出。 */
export function startEventLoopProbe(options: EventLoopProbeOptions): () => void {
  const now = options.now ?? Date.now
  const histogram = (options.createHistogram ?? (() => monitorEventLoopDelay({ resolution: SAMPLE_RESOLUTION_MS })))()
  histogram.enable()
  let lastCheck = now()
  const timer = setInterval(() => {
    const current = now()
    const elapsed = current - lastCheck
    lastCheck = current
    try {
      const maxMs = histogram.max / NS_PER_MS
      if (shouldReportStall(maxMs, elapsed)) {
        options.warn(formatStallMessage({
          maxMs,
          p99Ms: histogram.percentile(99) / NS_PER_MS,
          meanMs: histogram.mean / NS_PER_MS,
        }, elapsed))
      }
    } finally {
      histogram.reset()
    }
  }, options.intervalMs ?? CHECK_INTERVAL_MS)
  timer.unref()
  return () => {
    clearInterval(timer)
    histogram.disable()
  }
}
