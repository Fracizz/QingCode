// Agent 终端的运行状态判定：官方交互式 CLI 工作时持续刷新进度提示（转圈、计时），
// 空闲等待输入时不再输出，因此按"持续输出"判定运行中、按"静默"判定空闲。
// 只看输出时间，不解析屏幕内容，三种 Agent 共用。

/** 用户输入后这么久内的输出视为回显或补全重绘，不计为运行。 */
export const ACTIVITY_ECHO_MS = 300
/** 两次输出间隔超过此值时，重新开始计算连续输出。 */
export const ACTIVITY_GAP_MS = 1500
/** 连续输出这么久才判定运行中，避免一次性重绘（改尺寸、切换界面）误报。 */
export const ACTIVITY_BUSY_AFTER_MS = 1500
/** 运行中静默这么久判定空闲。 */
export const ACTIVITY_IDLE_AFTER_MS = 3000

export class TerminalActivity {
  busy = false
  private lastInputAt = Number.NEGATIVE_INFINITY
  private lastOutputAt = Number.NEGATIVE_INFINITY
  private streakStart: number | null = null

  input(now: number): void {
    this.lastInputAt = now
  }

  /** 记录一次输出；状态变化时返回新状态。 */
  output(now: number): boolean | null {
    if (now - this.lastInputAt < ACTIVITY_ECHO_MS) {
      // 工作途中连续输入或改尺寸时分不清回显与进度刷新，保持运行中，避免误报完成。
      if (this.busy) this.lastOutputAt = now
      return null
    }
    if (this.streakStart === null || now - this.lastOutputAt > ACTIVITY_GAP_MS) this.streakStart = now
    this.lastOutputAt = now
    if (this.busy || now - this.streakStart < ACTIVITY_BUSY_AFTER_MS) return null
    this.busy = true
    return true
  }

  /** 定时检查静默；状态变化时返回新状态。 */
  tick(now: number): boolean | null {
    if (!this.busy || now - this.lastOutputAt < ACTIVITY_IDLE_AFTER_MS) return null
    this.busy = false
    this.streakStart = null
    return false
  }
}
