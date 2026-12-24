import type { ItemView } from './conversationState'
import { positive } from './conversationPayload'

/** 步骤计时。时间戳来自目标机，只用来相减和比较先后，不与本机时钟对照。 */
export type StepTiming = {
  startedAtMs?: number
  completedAtMs?: number
  durationMs?: number
  /** 起止时间里含等待审批的时间。终端记录不写何时批准，分不开。 */
  includesApproval?: true
}

/** 文件改动瞬间完成，起止时间里几乎都是等待审批，不计时。 */
export type TimedItem = Extract<ItemView, { kind: 'command' | 'other' | 'subagent' }>

export function isTimedItem(item: ItemView): item is TimedItem {
  return item.kind === 'command' || item.kind === 'other' || item.kind === 'subagent'
}

/** 条目已有的计时优先，缺的从 source 补上。source 可以是原始条目、通知参数或同一条目的旧视图。 */
export function withStepTiming<T extends ItemView>(item: T, source: object | null | undefined): T {
  if (!source || !isTimedItem(item)) return item
  const from = source as { startedAtMs?: unknown; completedAtMs?: unknown; durationMs?: unknown }
  const timing: StepTiming = {}
  const startedAtMs = positive(from.startedAtMs)
  const completedAtMs = positive(from.completedAtMs)
  if (item.startedAtMs === undefined && startedAtMs !== null) timing.startedAtMs = startedAtMs
  if (item.completedAtMs === undefined && completedAtMs !== null) timing.completedAtMs = completedAtMs
  if (item.durationMs === undefined && typeof from.durationMs === 'number' &&
      Number.isFinite(from.durationMs) && from.durationMs >= 0) timing.durationMs = from.durationMs
  return Object.keys(timing).length ? { ...item, ...timing } : item
}

/** 单个步骤常在一秒以内，按毫秒或一位小数显示。 */
export function formatStepDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  return ms < 9950 ? `${(ms / 1000).toFixed(1)}s` : formatDuration(ms)
}

export function formatDuration(ms: number): string {
  const seconds = ms === 0 ? 0 : Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** 这两个工具一直在等用户，时间不算工具执行。 */
export const USER_PACED_TOOLS: ReadonlySet<string> = new Set(['ExitPlanMode', 'AskUserQuestion'])

export function isUserPaced(item: ItemView): boolean {
  return item.kind === 'other' && USER_PACED_TOOLS.has(item.summary)
}

/** Agent 报告的用时不含等待审批，优先采用。没有时用起止时间相减。 */
export function itemDurationMs(item: ItemView): number | undefined {
  if (!isTimedItem(item) || isUserPaced(item)) return undefined
  if (item.durationMs !== undefined) return item.durationMs
  const { startedAtMs, completedAtMs } = item
  return startedAtMs !== undefined && completedAtMs !== undefined && completedAtMs >= startedAtMs
    ? completedAtMs - startedAtMs : undefined
}
