/** 防休眠租约的默认时长：renderer 活跃期间每 2 分钟重发一次 true，漏发 10 分钟视为 renderer 已失联。 */
export const KEEP_AWAKE_LEASE_MS = 10 * 60_000

export interface KeepAwakeDeps<Id> {
  /** 开始阻止系统休眠，返回句柄。 */
  start(): Id
  stop(handle: Id): void
  /** 租约到期自动释放时回调，供记录日志。 */
  onLeaseExpired?(): void
}

/**
 * 防休眠持有状态机 + 安全租约。纯逻辑，Electron 的 powerSaveBlocker 由调用方注入。
 * 租约保证 renderer 崩溃、被杀或忘记发 false 时，主进程不会永久阻止系统休眠。
 */
export class KeepAwake<Id> {
  private handle: Id | undefined
  private held = false
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly deps: KeepAwakeDeps<Id>,
    private readonly leaseMs = KEEP_AWAKE_LEASE_MS,
  ) {}

  get active(): boolean {
    return this.held
  }

  /** true 续租（已持有则不重复 start），false 立即释放。 */
  set(active: boolean): void {
    if (!active) {
      this.release()
      return
    }
    if (!this.held) {
      this.handle = this.deps.start()
      this.held = true
    }
    this.arm()
  }

  release(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.held) return
    this.held = false
    const handle = this.handle as Id
    this.handle = undefined
    try {
      this.deps.stop(handle)
    } catch {
      // 句柄可能已被系统回收，释放失败不影响后续状态。
    }
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.release()
      this.deps.onLeaseExpired?.()
    }, this.leaseMs)
    this.timer.unref?.()
  }
}
