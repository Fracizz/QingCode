// 终端附件历史：记录每个终端最近粘贴、拖入或上传的文件路径，供工具栏「附件」面板查看图片、
// 重新粘贴路径或复制路径。只存在内存里，按目标、终端和 Agent 会话区分；文件本身仍在目标机上。
import { basename, isImagePath } from '@qn/codex-client'
import { create } from 'zustand'

export type TerminalAttachmentRecord = {
  /** 目标机上的绝对路径 */
  path: string
  name: string
  image: boolean
  /** 剪贴板截图或存成文件的大段文本，没有用户可辨认的原始文件名 */
  pasted: boolean
  addedAt: number
}

/** 每个终端最多保留的条目；超出时丢弃最旧的。 */
export const MAX_TERMINAL_ATTACHMENTS = 30

export function terminalAttachmentKey(targetId: string, termId: string, sessionId?: string): string {
  // /clear 和 /resume 可在同一 PTY 内更换会话，普通 Shell 仍按终端保留附件。
  return JSON.stringify([targetId, termId, sessionId])
}

/** 新条目排在最前；同一路径只保留最新一次。 */
export function mergeTerminalAttachments(
  previous: readonly TerminalAttachmentRecord[],
  added: ReadonlyArray<{ path: string; pasted?: boolean }>,
  now: number,
  max = MAX_TERMINAL_ATTACHMENTS,
): TerminalAttachmentRecord[] {
  const fresh: TerminalAttachmentRecord[] = []
  const seen = new Set<string>()
  // 同一批按输入顺序排列，整体位于旧条目之前。
  for (const item of added) {
    if (!item.path || seen.has(item.path)) continue
    seen.add(item.path)
    fresh.push({ path: item.path, name: basename(item.path) || item.path, image: isImagePath(item.path), pasted: item.pasted === true, addedAt: now })
  }
  return [...fresh, ...previous.filter((item) => !seen.has(item.path))].slice(0, max)
}

const EMPTY: readonly TerminalAttachmentRecord[] = []

type HistoryState = {
  byTerminal: Record<string, readonly TerminalAttachmentRecord[]>
  record: (key: string, added: ReadonlyArray<{ path: string; pasted?: boolean }>) => void
  remove: (key: string, path: string) => void
  clear: (key: string) => void
}

export const useTerminalAttachments = create<HistoryState>((set) => ({
  byTerminal: {},
  record: (key, added) => {
    if (!added.length) return
    set((state) => ({ byTerminal: { ...state.byTerminal, [key]: mergeTerminalAttachments(state.byTerminal[key] ?? EMPTY, added, Date.now()) } }))
  },
  remove: (key, path) => set((state) => {
    const list = state.byTerminal[key]
    if (!list) return state
    return { byTerminal: { ...state.byTerminal, [key]: list.filter((item) => item.path !== path) } }
  }),
  clear: (key) => set((state) => {
    if (!(key in state.byTerminal)) return state
    const { [key]: _removed, ...rest } = state.byTerminal
    return { byTerminal: rest }
  }),
}))

export function useTerminalAttachmentList(key: string): readonly TerminalAttachmentRecord[] {
  return useTerminalAttachments((state) => state.byTerminal[key] ?? EMPTY)
}
