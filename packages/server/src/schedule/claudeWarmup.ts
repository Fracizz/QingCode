// Claude 额度预热的执行：在隐藏终端里跑一轮官方交互式 CLI，再从状态栏缓存读取对齐到的窗口。
import type { ScheduleRun, ScheduleRuntime, ScheduleWarmupResult } from '@qn/protocol'
import type { ClaudeWarmupOptions, ClaudeWarmupOutcome } from '../terminal/prewarm'
import { limitReset, runtimeConfig, warmupWindows } from './runner'

/** 回复后 CLI 才刷新状态栏并上报额度，最多等这么久。 */
const QUOTA_WAIT_MS = 8_000
const QUOTA_POLL_MS = 250

export type ClaudeWarmupRun = Pick<ScheduleRun, 'status' | 'reason'> & {
  warmup?: ScheduleWarmupResult
  resetAt?: number | null
}
export type ClaudeWarmup = (options: { runtime: ScheduleRuntime; prompt: string; signal: AbortSignal }) => Promise<ClaudeWarmupRun>

export interface ClaudeWarmupDeps {
  run: (options: ClaudeWarmupOptions) => Promise<ClaudeWarmupOutcome>
  /** 配置目录对应的额度缓存快照；不启动进程 */
  quota: (directory?: string) => Record<string, unknown> | undefined
  log: (message: string) => void
  now?: () => number
}

const FAILURES: Record<Exclude<ClaudeWarmupOutcome, 'completed' | 'rateLimited'>, ScheduleRun['reason']> = {
  unavailable: 'agentUnavailable', needsUser: 'startFailed', unconfirmed: 'startFailed',
  turnFailed: 'turnFailed', timeout: 'timeout', exited: 'agentExited',
}

export function createClaudeWarmup({ run, quota, log, now = Date.now }: ClaudeWarmupDeps): ClaudeWarmup {
  return async ({ runtime, prompt, signal }) => {
    const directory = runtimeConfig('claude', runtime)
    const startedAt = now()
    const observed = () => {
      const at = quota(directory)?.observedAt
      return typeof at === 'number' && at >= startedAt
    }
    const outcome = await run({
      runtime, prompt, signal,
      async onCompleted() {
        for (let waited = 0; waited < QUOTA_WAIT_MS && !observed() && !signal.aborted; waited += QUOTA_POLL_MS) {
          await new Promise((resolve) => setTimeout(resolve, QUOTA_POLL_MS))
        }
      },
    })
    if (outcome === 'completed') {
      // 已过重置时间的读数不在快照里，缓存中的旧读数仍属于当前窗口。
      const warmup = warmupWindows(quota(directory))
      return { status: 'succeeded', ...(warmup ? { warmup } : { reason: 'quotaUnavailable' }) }
    }
    if (!signal.aborted) log(`schedule.warmup agent=claude outcome=${outcome}`)
    if (outcome === 'rateLimited') return { status: 'rateLimited', resetAt: limitReset(quota(directory) ?? {}) }
    return { status: 'failed', reason: FAILURES[outcome] }
  }
}
