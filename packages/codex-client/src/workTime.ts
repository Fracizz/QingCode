import type { ItemView } from './conversationState'
import { isTimedItem, itemDurationMs, isUserPaced, type TimedItem } from './stepTiming'

type StepKind = 'command' | 'tool' | 'subagent'

/** 一轮用时的去向，各项相加等于整轮用时。thinking 是其余时间：思考、写回复，也含等待审批和回答。 */
export type WorkTime = Record<'thinking' | StepKind, number> & {
  /** 步骤用时里含等待审批的时间，见 StepTiming。 */
  includesApproval?: true
}

/** 时间线上的一步。起止时间从本轮开始算起。 */
export type WorkStep = { item: TimedItem; kind: StepKind; startMs: number; endMs: number }
export type WorkTimeline = { totalMs: number; steps: WorkStep[] }

type Span = readonly [start: number, end: number]

/** 终端聊天只带最近的子代理详情，更早的委派是普通工具条目，只能按名称认出。 */
const DELEGATE_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task'])

function stepKind(item: ItemView): StepKind | undefined {
  if (item.kind === 'command') return item.status === 'declined' ? undefined : 'command'
  // 没有 toolCall 的子代理条目只是状态事件。
  if (item.kind === 'subagent') return item.toolCall ? 'subagent' : undefined
  if (item.kind !== 'other' || item.plan !== undefined || isUserPaced(item)) return undefined
  return DELEGATE_TOOLS.has(item.summary) ? 'subagent' : 'tool'
}

/** 压缩、联网搜索、看图等条目不一定有计时，缺了也不影响判断。 */
const mayLackTiming = (item: TimedItem): boolean =>
  item.kind === 'other' && (!item.toolDetails || (item.type !== 'dynamicToolCall' && item.type !== 'mcpToolCall'))

/** 重叠的区间只算一次。 */
function coveredMs(spans: readonly Span[]): number {
  let total = 0
  let covered = -Infinity
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (end <= covered) continue
    total += end - Math.max(start, covered)
    covered = end
  }
  return total
}

/**
 * 按步骤计时拆分一轮用时。命令和子代理可以并行，重叠部分按命令、其他工具、子代理的顺序只归一类。
 * 有工具步骤缺少计时的时候不返回结果，否则它的时间会被算成思考。
 */
export function workTime(items: readonly ItemView[], totalMs: number | null, turn?: { startMs: number; endMs: number }): WorkTime | undefined {
  if (!totalMs) return undefined
  const spans: Record<StepKind, Span[]> = { command: [], tool: [], subagent: [] }
  // 只有时长、没有时刻的步骤无法判断是否重叠，直接累加。
  const loose: Record<StepKind, number> = { command: 0, tool: 0, subagent: 0 }
  let timed = false
  let includesApproval = false
  for (const item of items) {
    const kind = stepKind(item)
    if (!kind || !isTimedItem(item)) continue
    const duration = itemDurationMs(item)
    if (duration === undefined) {
      if (mayLackTiming(item)) continue
      return undefined
    }
    timed = true
    if (item.includesApproval) includesApproval = true
    const end = item.completedAtMs ?? (item.startedAtMs === undefined ? undefined : item.startedAtMs + duration)
    if (end === undefined) {
      loose[kind] += duration
      continue
    }
    // 后台子代理可能在本轮结束后才完成，只算落在本轮里的部分。
    const from = Math.max(end - duration, turn?.startMs ?? -Infinity)
    const to = Math.min(end, turn?.endMs ?? Infinity)
    if (to > from) spans[kind].push([from, to])
  }
  if (!timed) return undefined
  let left = totalMs
  const take = (ms: number) => {
    const used = Math.min(left, Math.max(0, ms))
    left -= used
    return used
  }
  const commandMs = coveredMs(spans.command)
  const toolMs = coveredMs([...spans.command, ...spans.tool])
  const command = take(commandMs + loose.command)
  const tool = take(toolMs - commandMs + loose.tool)
  const subagent = take(coveredMs([...spans.command, ...spans.tool, ...spans.subagent]) - toolMs + loose.subagent)
  return { thinking: left, command, tool, subagent, ...(includesApproval ? { includesApproval } : {}) }
}

/**
 * 把一轮的步骤按开始时间排到同一条时间轴上，用来看并行和耗时长的步骤。
 * 少于两步，或有步骤只知道用时、不知道何时开始时不返回，否则画出来的先后关系是错的。
 */
export function workTimeline(items: readonly ItemView[], turn?: { startMs: number; endMs: number }): WorkTimeline | undefined {
  const spans: { item: TimedItem; kind: StepKind; from: number; to: number }[] = []
  for (const item of items) {
    const kind = stepKind(item)
    if (!kind || !isTimedItem(item)) continue
    const duration = itemDurationMs(item)
    if (duration === undefined) {
      if (mayLackTiming(item)) continue
      return undefined
    }
    const end = item.completedAtMs ?? (item.startedAtMs === undefined ? undefined : item.startedAtMs + duration)
    if (end === undefined) return undefined
    // 与 workTime 相同，只画落在本轮里的部分。Codex 的轮次时间只有秒级精度，相差一秒以内仍算本轮。
    if (turn && (end < turn.startMs - 1000 || end - duration > turn.endMs + 1000)) continue
    const to = Math.min(end, turn?.endMs ?? Infinity)
    const from = Math.min(to, Math.max(end - duration, turn?.startMs ?? -Infinity))
    spans.push({ item, kind, from, to })
  }
  if (spans.length < 2) return undefined
  const start = Math.min(...spans.map(({ from }) => from), turn && Number.isFinite(turn.startMs) ? turn.startMs : Infinity)
  const finish = Math.max(...spans.map(({ to }) => to), turn && Number.isFinite(turn.endMs) ? turn.endMs : -Infinity)
  if (finish <= start) return undefined
  return {
    totalMs: finish - start,
    steps: spans.sort((a, b) => a.from - b.from || a.to - b.to)
      .map(({ item, kind, from, to }) => ({ item, kind, startMs: from - start, endMs: to - start })),
  }
}
