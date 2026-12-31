import { t, translateMessage } from '../../protocol/src/i18n'
import { UNFINISHED_TURN_MESSAGE } from '../../protocol/src/messages'
import { isCompactionItem } from './compaction'
import type { ItemView, ThreadView, TurnMeta } from './conversation'
import { formatDuration, isTimedItem } from './stepTiming'
import { isContinuePrompt } from './turnPoints'
import { workTime, workTimeline, type WorkTime, type WorkTimeline } from './workTime'

type MessageEntry = { kind: 'item'; key: string; item: ItemView }

type StoppedTurnEntry = { kind: 'stopped'; key: string; durationMs: number | null }

/** 被中断的轮次所附说明的标题：进程意外退出，或中断前尚未恢复的错误。 */
export function interruptedErrorTitle(error: string | undefined): string {
  return error === UNFINISHED_TURN_MESSAGE || error === translateMessage(UNFINISHED_TURN_MESSAGE)
    ? t('对话意外中断') : t('中断前的错误')
}

type TurnErrorEntry = { kind: 'turnError'; key: string; error: string; interrupted: boolean }

export function currentTurnError(thread: ThreadView | undefined): string | undefined {
  if (thread?.activity !== 'interrupted') return thread?.error
  if (thread.error === UNFINISHED_TURN_MESSAGE) return translateMessage(thread.error)
}

export function currentTurnErrorEntryKey(thread: ThreadView | undefined): string | undefined {
  const turn = thread?.turns?.at(-1)
  if (thread?.activity === 'interrupted' && turn?.outcome === 'interrupted' && turn.error === UNFINISHED_TURN_MESSAGE) return `error-${turn.id}`
  if (turn?.outcome === 'failed' && turn.error && turn.error === thread?.error) return `error-${turn.id}`
}

export function latestStoppedEntryKey(entries: readonly { kind: string; key: string }[], turns: readonly TurnMeta[] | undefined): string | undefined {
  const latestTurn = turns?.at(-1)
  if (latestTurn?.outcome === 'interrupted') {
    const key = `stopped-${latestTurn.id}`
    if (entries.some((entry) => entry.kind === 'stopped' && entry.key === key)) return key
  }
  // 最新一轮没有可见条目时，复用末尾合并后的中断提示。
  const lastEntry = entries.findLast((entry) => entry.kind !== 'turnError')
  return lastEntry?.kind === 'stopped' ? lastEntry.key : undefined
}
type TimelineEntry = MessageEntry | StoppedTurnEntry | TurnErrorEntry

export type FlowEntry = MessageEntry | { kind: 'tools'; key: string; items: ItemView[] }

/** 只有最新一条正在输出的正文变化时，已完成轮次和工具分组可原样复用。 */
export function changedStreamingReply(items: readonly ItemView[], previous: readonly ItemView[]) {
  const last = items.at(-1)
  const before = previous.at(-1)
  if (items.length !== previous.length || last?.kind !== 'agent' || before?.kind !== 'agent' || last.id !== before.id ||
      !last.streaming || !before.streaming || last.asyncQuestions !== before.asyncQuestions) return
  for (let index = 0; index < items.length - 1; index++) if (items[index] !== previous[index]) return
  return last
}

export type TurnEntry =
  | FlowEntry
  | StoppedTurnEntry
  | TurnErrorEntry
  /** 已结束一轮的过程（思考、工具、中间说明）收成"工作了 4m 56s"，只露出最终回复。time 和 timeline 仅在步骤计时齐全时提供。 */
  | { kind: 'work'; key: string; tokenSpeed?: TurnMeta['tokenSpeed']; durationMs: number | null; time?: WorkTime; timeline?: WorkTimeline; entries: FlowEntry[]; reply?: { id: string; completedAtMs?: number } }

/** 分页起点落在最终回复时，让对应的工作摘要和回复一起显示。 */
export function includeWorkSummary(
  timeline: readonly { kind: string; key: string; reply?: { id: string } }[], start: number,
): number {
  // Compaction rows can sit between the summary and its reply.
  const work = timeline.findLastIndex((entry, index) => index < start && entry.kind === 'work')
  const first = timeline[start]
  return work >= 0 && first && timeline[work]!.reply?.id === first.key ? work : start
}

export function isEmptyReasoning(item: ItemView): boolean {
  return item.kind === 'reasoning' && !item.streaming && !item.summary.trim()
}

export function streamingReplyId(thread: ThreadView | undefined): string | undefined {
  if (thread?.status !== 'running') return
  const itemIds = thread.turns?.findLast((turn) => turn.id === thread.activeTurnId)?.itemIds
  if (itemIds?.length === 0) return
  // 命令或新回复会接管指示，异步到达的任务通知不影响正在输出的回复。
  const last = thread.items.findLast((item) => item.kind !== 'backgroundTask' && (!itemIds || itemIds.includes(item.id)))
  if (last?.kind === 'agent' && last.streaming && last.text.trim()) return last.id
}

/**
 * 两条停止提示之间没有可见内容时只留一条：停掉还没有回复的一轮会让提示挨在一起。
 * 保留靠后那条的 key（页面按它识别最近一次停止），用时累加。
 */
export function mergeAdjacentStops<T extends { kind: string }>(entries: readonly T[]): T[] {
  const merged: T[] = []
  for (const entry of entries) {
    const previous = merged.at(-1)
    if (entry.kind !== 'stopped' || previous?.kind !== 'stopped') {
      merged.push(entry)
      continue
    }
    const before = (previous as unknown as StoppedTurnEntry).durationMs
    const after = (entry as unknown as StoppedTurnEntry).durationMs
    const durationMs = before === null && after === null ? null : (before ?? 0) + (after ?? 0)
    merged[merged.length - 1] = { ...entry, durationMs }
  }
  return merged
}

export function turnTimeline(items: readonly ItemView[], turns: readonly TurnMeta[] | undefined): TimelineEntry[] {
  const messages = items.map((item): MessageEntry => ({ kind: 'item', key: item.id, item }))
  if (!turns?.some((turn) => turn.outcome === 'interrupted' || (turn.outcome === 'failed' && turn.error))) return messages

  const positions = new Map(items.map((item, index) => [item.id, index]))
  const afterTurns = new Map<number, (StoppedTurnEntry | TurnErrorEntry)[]>()
  const stopByItem = new Map<string, StoppedTurnEntry>()
  const errorByItem = new Map<string, string>()
  let nextStart = items.length
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!
    let first = items.length
    let last = -1
    for (const id of turn.itemIds) {
      const position = positions.get(id)
      if (position === undefined) continue
      first = Math.min(first, position)
      last = Math.max(last, position)
    }
    // 尚未有条目的轮次放在下一轮之前，未加载条目的历史轮次等翻页后再显示。
    if (last >= 0 || turn.itemIds.length === 0) {
      const position = last >= 0 ? last + 1 : nextStart
      const entries = afterTurns.get(position) ?? []
      const interrupted = turn.outcome === 'interrupted'
      if ((turn.outcome === 'failed' || interrupted) && turn.error &&
          !turn.itemIds.some((id) => errorByItem.get(id) === turn.error)) {
        for (const id of turn.itemIds) errorByItem.set(id, turn.error)
        const error = turn.error === UNFINISHED_TURN_MESSAGE ? translateMessage(turn.error) : turn.error
        entries.push({ kind: 'turnError', key: `error-${turn.id}`, error, interrupted })
      }
      if (interrupted) {
        // 同一轮可能同时留有实时记录和历史记录（轮次 ID 不同、条目相同），只提示一次。
        const same = turn.itemIds.map((id) => stopByItem.get(id)).find(Boolean)
        if (same) same.durationMs ??= turn.durationMs
        else {
          const entry: StoppedTurnEntry = { kind: 'stopped', key: `stopped-${turn.id}`, durationMs: turn.durationMs }
          for (const id of turn.itemIds) stopByItem.set(id, entry)
          entries.push(entry)
        }
      }
      if (entries.length) afterTurns.set(position, entries)
    }
    if (last >= 0) nextStart = first
  }

  const timeline: TimelineEntry[] = []
  messages.forEach((message, index) => {
    timeline.push(...(afterTurns.get(index)?.reverse() ?? []), message)
  })
  timeline.push(...(afterTurns.get(items.length)?.reverse() ?? []))
  return mergeAdjacentStops(timeline)
}

/** 按用户消息切轮；进行中的那一轮保持展开，方便看实时进度。 */
export function groupTurns(
  items: readonly ItemView[], turns: readonly TurnMeta[] | undefined, running: boolean,
  { includeSubagents = false, estimateDurationFromMessages = false }: {
    includeSubagents?: boolean
    estimateDurationFromMessages?: boolean
  } = {},
): TurnEntry[] {
  // 多轮共用一个条目索引，避免长会话的每个折叠组都扫描整份历史。
  const turnsByItem = new Map<string, TurnMeta[]>()
  const speeds = new Map<string, TurnMeta>()
  const replies = turns?.some((turn) => turn.tokenSpeed && turn.outcome === 'completed')
    ? new Set(items.filter((item) => item.kind === 'agent' && !item.streaming && item.text.trim()).map((item) => item.id)) : undefined
  for (const turn of turns ?? []) {
    if (replies && turn.tokenSpeed && turn.outcome === 'completed') {
      const reply = turn.itemIds.findLast((id) => replies.has(id))
      if (reply) speeds.set(reply, turn)
    }
    if (turn.durationMs === null) continue
    for (const id of turn.itemIds) {
      const matches = turnsByItem.get(id)
      if (matches) matches.push(turn)
      else turnsByItem.set(id, [turn])
    }
  }
  const steps = new Map(items.filter(isTimedItem).map((item) => [item.id, item]))
  const out: TurnEntry[] = []
  let itemsInSegment: ItemView[] = []
  // 不在时间线里显示的子代理，仍要计入本段用时。
  let hiddenInSegment: ItemView[] = []
  // 压缩、切换模型、引导和答题会把一轮切成几段。记住最初的提问时间，整轮耗时只显示在最后一个工作摘要上。
  let turnSentAt: number | undefined
  let turnWork: Extract<TurnEntry, { kind: 'work' }> | undefined
  let turnSteps: ItemView[] = []
  const flush = (live: boolean) => {
    if (itemsInSegment.length === 0) return
    const segment = itemsInSegment
    const hidden = hiddenInSegment
    itemsInSegment = []
    hiddenInSegment = []
    const head = segment[0]!.kind === 'user' ? segment[0]! : null
    const rest = head ? segment.slice(1) : segment
    if (head) out.push({ kind: 'item', key: head.id, item: head })
    if (head?.kind === 'user' && head.steering !== 'currentTurn' && !head.answeredQuestions?.length) {
      turnSentAt = head.sentAt
      turnWork = undefined
      turnSteps = []
    }
    turnSteps.push(...segment.filter(isTimedItem))
    let finalIndex = -1
    for (let i = rest.length - 1; i >= 0; i--) {
      const item = rest[i]!
      if (item.kind === 'agent' && item.text.trim()) {
        finalIndex = i
        break
      }
    }
    const process = finalIndex >= 0 ? rest.slice(0, finalIndex) : rest
    const finalReply = rest[finalIndex]
    const reply = finalReply?.kind === 'agent' && !finalReply.streaming
      ? { id: finalReply.id, completedAtMs: finalReply.completedAtMs } : undefined
    // 终端历史可能从轮次中间开始，或者在最后一条正文之后还有工具步骤。
    // 只有已加载原始提问并以回复结束时，才用两条消息的时间估算耗时。
    const completedAt = reply?.completedAtMs
    const elapsed = estimateDurationFromMessages && !live && finalIndex === rest.length - 1 &&
      turnSentAt !== undefined && completedAt !== undefined ? completedAt - turnSentAt : NaN
    const estimated = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null
    const estimate = (work: Extract<TurnEntry, { kind: 'work' }>) => {
      work.durationMs = estimated
      const range = estimated === null ? undefined : { startMs: turnSentAt!, endMs: completedAt! }
      setWorkTime(work, range && workTime(turnSteps, estimated, range), range && workTimeline(turnSteps, range))
    }
    const measured = reply && speeds.get(reply.id)
    const tokenSpeed = measured?.tokenSpeed
    if (live || !process.some((item) => isTool(item) && !isEmptyReasoning(item))) {
      // 后续只有正文时没有新的工作摘要，由前一段显示整轮耗时。仍在运行时先不显示。
      if (estimateDurationFromMessages && turnWork && rest.length) estimate(turnWork)
      // 简单问答也显示行内速度，原有中间消息仍保持可见。
      if (!live && reply && measured && tokenSpeed?.output && tokenSpeed.generationMs) {
        out.push(...groupFlow(process), { kind: 'work', key: `work-speed-${reply.id}`, durationMs: measured.durationMs,
          entries: [], tokenSpeed, reply }, ...groupFlow(rest.slice(finalIndex)))
        return
      }
      out.push(...groupFlow(rest))
      return
    }
    const matching = matchingTurns(segment, turnsByItem)
    // Compaction rows stay visible after the steps collapse, without splitting the turn duration.
    const visibleSteps = process.filter((item) => !isCompactionItem(item))
    const compactions = process.filter(isCompactionItem)
    const work: Extract<TurnEntry, { kind: 'work' }> = {
      kind: 'work',
      key: `work-${visibleSteps[0]!.id}`,
      durationMs: turnDuration(matching),
      entries: groupFlow(visibleSteps),
      ...(tokenSpeed && { tokenSpeed }),
      ...(reply ? { reply } : {}),
    }
    if (work.durationMs !== null) {
      // 没有提问的第一段可能是翻页截断的，前面还有没加载的步骤。
      const included = head || out.length ? turnWorkSteps(matching, steps, [...segment, ...hidden]) : undefined
      // Codex 的轮次开始时间只有秒级精度，统计时前后各放宽一秒，时间轴仍用原来的范围。
      if (included) setWorkTime(work, workTime(included.items, work.durationMs,
        { startMs: included.startMs - 1000, endMs: included.endMs + 1000 }), workTimeline(included.items, included))
    } else if (estimateDurationFromMessages) estimate(work)
    if (estimateDurationFromMessages) {
      if (turnWork) {
        turnWork.durationMs = null
        setWorkTime(turnWork)
      }
      turnWork = work
    }
    out.push(work, ...groupFlow(compactions))
    if (finalIndex >= 0) out.push(...groupFlow(rest.slice(finalIndex)))
  }
  // 主对话在页头集中展示子代理，保留它们在时间线中的位置以定位停止提示。
  const liveItems = new Set(running ? turns?.findLast((turn) => turn.outcome === undefined)?.itemIds : [])
  const flushSegment = () => flush(itemsInSegment.some((item) => liveItems.has(item.id)))
  for (const entry of turnTimeline(items, turns)) {
    if (entry.kind !== 'item') {
      flush(false)
      out.push(entry)
    } else if (includeSubagents || entry.item.kind !== 'subagent') {
      if (isContinuePrompt(entry.item)) continue
      if (entry.item.kind === 'notice') {
        flushSegment()
        // 中断和接口错误会结束本轮，之后自动续跑的内容不沿用原提问时间。
        if (entry.item.persistent) {
          turnSentAt = undefined
          turnWork = undefined
          turnSteps = []
        }
        out.push(entry)
        continue
      }
      // 异步提问在轮次结束后仍可回答，需要留在可见消息流里。
      if (entry.item.kind === 'backgroundTask' || (entry.item.kind === 'agent' && entry.item.asyncQuestions?.length)) {
        flushSegment()
        out.push(entry)
        continue
      }
      if (isCompactionItem(entry.item)) {
        const user = itemsInSegment[0]
        const insideUserTurn = user?.kind === 'user' && turns?.some((turn) =>
          turn.itemIds.includes(user.id) && turn.itemIds.includes(entry.item.id))
        if (!insideUserTurn) {
          flushSegment()
          out.push(entry)
          continue
        }
      }
      if (entry.item.kind === 'user' && itemsInSegment.length > 0) flushSegment()
      itemsInSegment.push(entry.item)
    } else hiddenInSegment.push(entry.item)
  }
  flush(running)
  // 空推理等不显示的条目过滤掉后，提示也可能变成相邻。
  return mergeAdjacentStops(out)
}

function matchingTurns(segment: readonly ItemView[], turnsByItem: ReadonlyMap<string, TurnMeta[]>): Set<TurnMeta> {
  const matching = new Set<TurnMeta>()
  for (const item of segment) {
    for (const turn of turnsByItem.get(item.id) ?? []) matching.add(turn)
  }
  return matching
}

function setWorkTime(work: Extract<TurnEntry, { kind: 'work' }>, time?: WorkTime, timeline?: WorkTimeline): void {
  if (time) work.time = time
  else delete work.time
  if (time && timeline) work.timeline = timeline
  else delete work.timeline
}

/** 显示的是整轮用时。引导等把一轮切成几段时，单独一段的步骤不能代表整轮，不拆分。 */
function turnWorkSteps(
  matching: ReadonlySet<TurnMeta>, steps: ReadonlyMap<string, ItemView>, segment: readonly ItemView[],
): { items: ItemView[]; startMs: number; endMs: number } | undefined {
  const own = new Set(segment.map((item) => item.id))
  const included = new Map<string, ItemView>()
  let startMs = Infinity
  let endMs = -Infinity
  for (const { itemIds, startedAtMs, durationMs } of matching) {
    for (const id of itemIds) {
      const step = steps.get(id)
      if (!step) continue
      if (!own.has(id)) return undefined
      included.set(id, step)
    }
    startMs = startedAtMs === null ? -Infinity : Math.min(startMs, startedAtMs)
    endMs = startedAtMs === null ? Infinity : Math.max(endMs, startedAtMs + (durationMs ?? 0))
  }
  return { items: [...included.values()], startMs, endMs }
}

function turnDuration(matching: ReadonlySet<TurnMeta>): number | null {
  let total = 0
  // 一条用户消息可能对应多轮（重试、续跑），累加起来。
  for (const turn of matching) total += turn.durationMs ?? 0
  return matching.size ? total : null
}

const isTool = (item: ItemView): boolean =>
  item.kind === 'command' || item.kind === 'fileChange' || item.kind === 'reasoning' || (item.kind === 'other' && !isCompactionItem(item))

/** 至少 2 个连续工具条目才分组；单个工具条目保持原样，免得多点一次才能看到。 */
export function groupFlow(items: ItemView[]): FlowEntry[] {
  const entries: FlowEntry[] = []
  let run: ItemView[] = []
  const flush = () => {
    // 还没有摘要的思考结束后可能整条消失。旁边有其他步骤时先不计入，免得单条命令和工具组来回切换。
    const steps = run.filter((item) => item.kind !== 'reasoning' || item.summary.trim())
    if (steps.length) run = steps
    if (run.length >= 2) entries.push({ kind: 'tools', key: `tools-${run[0]!.id}`, items: run })
    else for (const item of run) entries.push({ kind: 'item', key: item.id, item })
    run = []
  }
  for (const item of items) {
    if (isEmptyReasoning(item)) continue
    if (isTool(item)) {
      run.push(item)
    } else {
      flush()
      entries.push({ kind: 'item', key: item.id, item })
    }
  }
  flush()
  return entries
}

export function workSummaryLabel(durationMs: number | null): string {
  return durationMs === null ? t('工作过程') : t('工作了 {duration}', { duration: formatDuration(durationMs) })
}
