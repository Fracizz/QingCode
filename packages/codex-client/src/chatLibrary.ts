import type { ItemView } from './conversationState'

export type LibraryKind = 'memory' | 'artifact'
export type LibraryVersion = { title: string; text: string; time: number }
export type LibraryEntry = { id: string; kind: LibraryKind; versions: LibraryVersion[] }
export type LibraryScope = {
  targetId?: string | null
  cwd?: string | null
  desktopId?: string | null
}

type Storage = { getItem(key: string): string | null; setItem(key: string, data: string): void; removeItem(key: string): void }

export function libraryStorageKey(scope: LibraryScope): string | undefined {
  // 手机切换配对电脑时桌面 ID 会暂时为空。不能误读桌面或其他配对电脑的收藏。
  if (!scope.cwd?.trim() || !scope.targetId?.trim() || ('desktopId' in scope && !scope.desktopId?.trim())) return
  return 'qn-chat-library-v1:' + JSON.stringify([scope.desktopId, scope.targetId, scope.cwd])
}

function validVersion(value: LibraryVersion | null) {
  return value && typeof value.text === 'string' && typeof value.title === 'string' && Number.isSafeInteger(value.time)
}

/** 不能把格式损坏或不支持的资料当作空列表保存，否则会覆盖原始记录。 */
export function readChatLibrary(storage: Storage, key: string): LibraryEntry[] {
  const raw = storage.getItem(key)
  if (raw === null) return []
  const entries: unknown = JSON.parse(raw)
  const ids = new Set<string>()
  if (!Array.isArray(entries)) throw new Error('invalid-library')
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id) ||
      (entry.kind !== 'memory' && entry.kind !== 'artifact') ||
      !Array.isArray(entry.versions) || !entry.versions.length || !entry.versions.every(validVersion)) {
      throw new Error('invalid-entry')
    }
    ids.add(entry.id)
  }
  return entries
}

/** 保存前重读，只替换正在编辑的这一项。旧窗口不得覆盖或复活另一窗口已改写、删除的项目。 */
export function updateChatLibrary(storage: Storage, key: string, previous: LibraryEntry | undefined, next: LibraryEntry | undefined) {
  const entries = readChatLibrary(storage, key)
  const id = previous?.id ?? next?.id
  if (!id || (next && id !== next.id) ||
    JSON.stringify(entries.find((entry) => entry.id === id)) !== JSON.stringify(previous)) return null
  const result = entries.filter((entry) => entry.id !== id)
  if (next) result.unshift(next)
  if (result.length) storage.setItem(key, JSON.stringify(result))
  else storage.removeItem(key)
  return result
}

export function reviseLibraryEntry(entry: LibraryEntry, version: LibraryVersion): LibraryEntry {
  const current = entry.versions[0]
  const title = version.title.trim()
  if (!title || !version.text.trim() || (current?.title === title && current.text === version.text)) return entry
  const next = { ...version, title }
  return { ...entry, versions: entry.kind === 'memory' ? [next] : [next, ...entry.versions] }
}

export function libraryReplies(items: readonly ItemView[]) {
  return items.filter((item): item is Extract<ItemView, { kind: 'agent' }> =>
    item.kind === 'agent' && !item.streaming && !!item.text.trim()).reverse()
}

export function appendLibraryQuote(draft: string, quote: string): string {
  // 已有的命令不能把插入的引文当作参数。保留原草稿，将引文放在命令前。
  if (!quote) return draft
  if (/^\s*[/!$]/u.test(draft)) return quote + '\n\n' + draft
  return draft ? draft + '\n\n' + quote : quote
}
