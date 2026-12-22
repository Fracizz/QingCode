/** 只保存离开底部时的消息 ID 和相对视口的偏移，不保存消息内容或易变的页码。 */
export type ChatReadingPosition = { key: string; offset: number }
const STORAGE_KEY = 'qn-chat-reading-positions'
const LIMIT = 50

function readPositions() {
  const positions = new Map<string, ChatReadingPosition>()
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    if (Array.isArray(saved)) {
      for (const row of saved.slice(-LIMIT)) {
        if (!Array.isArray(row)) continue
        const [chat, key, offset] = row
        if (typeof chat === 'string' && typeof key === 'string' && Number.isFinite(offset)) {
          positions.set(chat, { key, offset })
        }
      }
    }
  } catch {
    // 旧数据损坏或禁用本地存储时，仍可在当前窗口切换对话。
  }
  return positions
}

const positions = readPositions()
let pending: ReturnType<typeof setTimeout> | undefined

export function hasReadingPosition(chatKey: string): boolean {
  return positions.has(chatKey)
}

export function readingPosition(chatKey: string): ChatReadingPosition | undefined {
  return positions.get(chatKey)
}

export function flushReadingPositions() {
  if (pending === undefined) return
  clearTimeout(pending)
  pending = undefined
  try {
    if (positions.size) localStorage.setItem(STORAGE_KEY, JSON.stringify(
      Array.from(positions, ([chat, { key, offset }]) => [chat, key, offset]),
    ))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 空间不足时不打断阅读。
  }
}

export function rememberReadingPosition(chatKey: string, position?: ChatReadingPosition) {
  if (!positions.delete(chatKey) && !position) return
  if (position) {
    positions.set(chatKey, position)
    if (positions.size > LIMIT) positions.delete(positions.keys().next().value!)
  }
  // 内存立即生效，连续滚动合并写入。退出窗口时由主聊补写最后的位置。
  clearTimeout(pending)
  pending = setTimeout(flushReadingPositions, 250)
}
