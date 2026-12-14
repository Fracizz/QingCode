import type { TerminalTranscriptEntry } from '../../protocol/src/terminalTranscript'
import type { ConfirmedTerminalSteer, TerminalChatState } from './terminalChat'

type HistoryView = Pick<TerminalChatState, 'items' | 'history' | 'subagents' | 'tokenUsage'>

export type TerminalChatHistorySnapshot = {
  version: number
  entries: TerminalTranscriptEntry[]
  before?: string
  after?: string
  subagentCursor?: string
  confirmedSteers: ConfirmedTerminalSteer[]
  view: HistoryView
}

const MAX_SESSIONS = 12
const MAX_CHARS = 12 * 1024 * 1024
const snapshots = new Map<string, TerminalChatHistorySnapshot & { chars: number }>()
let totalChars = 0

export function terminalChatHistorySnapshot(key: string) {
  return snapshots.get(key)
}

function historyChars({ entries, view, confirmedSteers }: TerminalChatHistorySnapshot) {
  let chars = JSON.stringify(view.subagents ?? []).length
  for (const { item } of confirmedSteers) chars += item.text.length * 2
  for (const entry of entries) {
    // 内嵌图像可能占数 MB，直接计数，切换时无需重新序列化。
    const { images, ...message } = entry.kind === 'user' ? entry : { ...entry, images: undefined }
    chars += JSON.stringify(message).length + (images?.reduce((size, image) => size + image.length, 0) ?? 0)
    if (chars > MAX_CHARS) break
  }
  return chars
}

export function rememberTerminalChatHistory(key: string, snapshot: TerminalChatHistorySnapshot) {
  const previous = snapshots.get(key)
  if (previous && previous.version > snapshot.version) return
  const chars = previous && previous.entries === snapshot.entries && previous.view.subagents === snapshot.view.subagents &&
    previous.confirmedSteers === snapshot.confirmedSteers
    ? previous.chars : historyChars(snapshot)
  if (previous) totalChars -= previous.chars
  snapshots.delete(key)
  if (chars > MAX_CHARS) return
  snapshots.set(key, { ...snapshot, chars })
  totalChars += chars
  for (const [oldest, old] of snapshots) {
    if (snapshots.size <= MAX_SESSIONS && totalChars <= MAX_CHARS) break
    snapshots.delete(oldest)
    totalChars -= old.chars
  }
}
