import type { TerminalTaskEnd, TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import type { ConfirmedTerminalSteer, TerminalChatState } from './terminalChat'
import { terminalBackgroundTasks } from './terminalBackgroundTasks'
import { terminalHistory } from './terminalHistory'
import { terminalTranscriptItems } from './terminalTranscript'

type HistoryView = Pick<TerminalChatState, 'items' | 'history' | 'subagents' | 'backgroundTasks' | 'tokenUsage'>

/** 向前补读的一页：条数，以及读取比它更早记录的游标。 */
export type TerminalChatHistoryPage = { count: number; before?: string }

export type TerminalChatHistorySnapshot = {
  version: number
  entries: TerminalTranscriptEntry[]
  before?: string
  /** 最近一页（含之后的增量）之前的游标。 */
  baseBefore?: string
  /** 最近一页之前补读的各页，从旧到新，对应 entries 开头的同样条数。 */
  earlierPages?: TerminalChatHistoryPage[]
  after?: string
  subagentCursor?: string
  confirmedSteers: ConfirmedTerminalSteer[]
  /** 已收到的后台任务结束通知，翻到更早的启动记录时据此判断是否仍在运行。 */
  taskEnds?: readonly TerminalTaskEnd[]
  view: HistoryView
}

const MAX_SESSIONS = 16
const MAX_CHARS = 16 * 1024 * 1024
// 单个会话的常规上限：超出时从最旧的一侧整页舍去，留下最近的记录和对应游标。
// 长会话或图片多的会话因此仍能留在缓存里，来回切换不必整份重读，更早的部分按需再翻页。
const SESSION_CHARS = 4 * 1024 * 1024
const snapshots = new Map<string, TerminalChatHistorySnapshot & { chars: number }>()
let totalChars = 0

export function terminalChatHistorySnapshot(key: string) {
  return snapshots.get(key)
}

function entryChars(entry: TerminalTranscriptEntry) {
  // 内嵌图像可能占数 MB，直接计数，切换时无需重新序列化。
  if (entry.kind !== 'user' || !entry.images?.length) return JSON.stringify(entry).length
  const { images, ...message } = entry
  return JSON.stringify(message).length + images.reduce((size, image) => size + image.length, 0)
}

/** 按单会话上限从最旧的页开始舍去；仍超过总上限时不缓存。 */
export function fitTerminalChatHistory(snapshot: TerminalChatHistorySnapshot):
  { snapshot: TerminalChatHistorySnapshot; chars: number } | undefined {
  const { entries, view, confirmedSteers } = snapshot
  let chars = JSON.stringify(view.subagents ?? []).length
  for (const { item } of confirmedSteers) chars += item.text.length * 2
  const sizes = entries.map(entryChars)
  for (const size of sizes) chars += size
  const pages = snapshot.earlierPages ?? []
  let dropped = 0
  let droppedEntries = 0
  // 页数与条目对不上时不裁剪，避免拿错游标漏掉中间的记录。
  const consistent = pages.reduce((sum, page) => sum + page.count, 0) <= entries.length
  while (consistent && chars > SESSION_CHARS && dropped < pages.length) {
    const count = pages[dropped]!.count
    for (let index = droppedEntries; index < droppedEntries + count; index++) chars -= sizes[index]!
    droppedEntries += count
    dropped++
  }
  if (chars > MAX_CHARS) return
  if (!dropped) return { snapshot, chars }
  const kept = entries.slice(droppedEntries)
  const earlierPages = pages.slice(dropped)
  return {
    chars,
    snapshot: {
      ...snapshot, entries: kept, earlierPages, before: earlierPages[0]?.before ?? snapshot.baseBefore,
      view: { ...view, items: terminalTranscriptItems(kept, view.subagents, snapshot.taskEnds),
        backgroundTasks: terminalBackgroundTasks(kept, snapshot.taskEnds ?? []), history: terminalHistory(kept) },
    },
  }
}

export function rememberTerminalChatHistory(key: string, snapshot: TerminalChatHistorySnapshot) {
  const previous = snapshots.get(key)
  if (previous && previous.version > snapshot.version) return
  const unchanged = previous && previous.entries === snapshot.entries && previous.view.subagents === snapshot.view.subagents &&
    previous.confirmedSteers === snapshot.confirmedSteers && previous.earlierPages === snapshot.earlierPages &&
    previous.taskEnds === snapshot.taskEnds
  const fitted = unchanged ? { snapshot, chars: previous.chars } : fitTerminalChatHistory(snapshot)
  if (previous) totalChars -= previous.chars
  snapshots.delete(key)
  if (!fitted) return
  snapshots.set(key, { ...fitted.snapshot, chars: fitted.chars })
  totalChars += fitted.chars
  for (const [oldest, old] of snapshots) {
    if (snapshots.size <= MAX_SESSIONS && totalChars <= MAX_CHARS) break
    snapshots.delete(oldest)
    totalChars -= old.chars
  }
}
