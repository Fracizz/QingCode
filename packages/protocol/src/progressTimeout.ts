export interface ProgressTimeout {
  /** 有新进展，重新计时。总时长不超过 maxMs。 */
  extend(): void
  clear(): void
}

/** 防止其他传输的进展让一个丢失的请求永远等下去。 */
const DEFAULT_MAX_MS = 5 * 60_000

/** 停滞超过 idleMs 才触发的计时器，用于慢网下区分「还在传」和「没有响应」。 */
export function createProgressTimeout(idleMs: number, onTimeout: () => void, maxMs = DEFAULT_MAX_MS): ProgressTimeout {
  const startedAt = Date.now()
  let done = false
  const fire = (): void => {
    done = true
    onTimeout()
  }
  let timer = setTimeout(fire, idleMs)
  return {
    extend() {
      if (done) return
      const left = startedAt + maxMs - Date.now()
      // 已到上限时保留现有计时，不再延长。
      if (left <= idleMs) return
      clearTimeout(timer)
      timer = setTimeout(fire, idleMs)
    },
    clear() {
      done = true
      clearTimeout(timer)
    },
  }
}
