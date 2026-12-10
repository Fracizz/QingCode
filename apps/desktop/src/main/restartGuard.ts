/**
 * 滑动窗口计数：窗口内最多放行 max 次，超出后拒绝，直到旧记录滑出窗口。
 * 拒绝时不记录，所以持续失败不会把窗口无限续期。
 */
export class SlidingWindow {
  private stamps: number[] = []

  constructor(
    private readonly windowMs: number,
    private readonly max: number,
  ) {}

  tryAcquire(now: number): boolean {
    this.prune(now)
    if (this.stamps.length >= this.max) return false
    this.stamps.push(now)
    return true
  }

  count(now: number): number {
    this.prune(now)
    return this.stamps.length
  }

  reset(): void {
    this.stamps = []
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs
    this.stamps = this.stamps.filter((stamp) => stamp > cutoff)
  }
}

/** renderer 崩溃自动重载熔断：60 秒内最多 3 次。 */
export const RENDERER_RELOAD_WINDOW_MS = 60_000
export const RENDERER_RELOAD_MAX = 3

export class RendererReloadBreaker {
  private readonly window = new SlidingWindow(RENDERER_RELOAD_WINDOW_MS, RENDERER_RELOAD_MAX)

  /** 允许自动重载则记一次并返回 true；熔断后返回 false，需 reset 才恢复。 */
  allow(now = Date.now()): boolean {
    return this.window.tryAcquire(now)
  }

  count(now = Date.now()): number {
    return this.window.count(now)
  }

  reset(): void {
    this.window.reset()
  }
}

/** backend 进程重启节流：60 秒内最多快速重启 5 次，超出后退避 30 秒再试。 */
export const BACKEND_RESTART_WINDOW_MS = 60_000
export const BACKEND_RESTART_MAX = 5
export const BACKEND_RESTART_DELAY_MS = 500
export const BACKEND_RESTART_BACKOFF_MS = 30_000

export interface RestartDecision {
  delayMs: number
  /** 窗口内已计入的快速重启次数（含本次）。 */
  count: number
  throttled: boolean
}

export class BackendRestartThrottle {
  private readonly window = new SlidingWindow(BACKEND_RESTART_WINDOW_MS, BACKEND_RESTART_MAX)

  decide(now = Date.now()): RestartDecision {
    if (this.window.tryAcquire(now)) {
      return { delayMs: BACKEND_RESTART_DELAY_MS, count: this.window.count(now), throttled: false }
    }
    return { delayMs: BACKEND_RESTART_BACKOFF_MS, count: this.window.count(now), throttled: true }
  }
}
