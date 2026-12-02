import { stripAttachmentPlaceholders } from './attachmentText'

const MAX_SCOPES = 32
const MAX_ENTRIES = 30
const EMPTY_ENTRIES: readonly string[] = []

function createInputHistory() {
  const histories = new Map<string, readonly string[]>()
  const listeners = new Set<() => void>()
  const getEntries = (scope: string | null) => scope !== null ? histories.get(scope) ?? EMPTY_ENTRIES : EMPTY_ENTRIES

  return {
    getEntries,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    record(scope: string, draft: string, attachments: readonly { name: string }[]) {
      const text = stripAttachmentPlaceholders(draft, attachments)
      if (!text.trim()) return
      const previous = getEntries(scope)
      histories.delete(scope)
      histories.set(scope, previous[0] === text ? previous : [text, ...previous.filter((item) => item !== text)].slice(0, MAX_ENTRIES))
      if (histories.size > MAX_SCOPES) {
        const oldest = histories.keys().next().value
        if (oldest !== undefined) histories.delete(oldest)
      }
      if (previous[0] !== text) listeners.forEach((listener) => listener())
    },
  }
}

// 每个客户端进程独立保留近期输入，切换对话时仍可以读取同一项目的历史。
export const inputHistory = createInputHistory()

type Direction = 'older' | 'newer'

export type InputHistoryPosition = { entries: readonly string[]; index: number }

export function inputHistoryDirection(event: {
  key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean
}): Direction | null {
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return null
  if (event.key === 'ArrowUp') return 'older'
  if (event.key === 'ArrowDown') return 'newer'
  return null
}

export function stepInputHistory(
  entries: readonly string[], position: InputHistoryPosition | null, draft: string, direction: Direction,
): { text: string; position: InputHistoryPosition | null } | null {
  if (position && position.entries[position.index] === draft) {
    const index = position.index + (direction === 'older' ? 1 : -1)
    if (index < 0) return { text: '', position: null }
    const text = position.entries[index]
    // 一次浏览使用同一份记录，另一处输入框提交时不会移动当前浏览位置。
    return text === undefined ? { text: draft, position } : { text, position: { entries: position.entries, index } }
  }
  const latest = entries[0]
  return direction === 'older' && draft === '' && latest !== undefined
    ? { text: latest, position: { entries, index: 0 } }
    : null
}
