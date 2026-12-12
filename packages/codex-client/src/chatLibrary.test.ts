import { expect, it, vi } from 'vitest'
import {
  appendLibraryQuote, libraryReplies, libraryStorageKey, readChatLibrary, reviseLibraryEntry, updateChatLibrary, type LibraryEntry,
} from './chatLibrary'

const scope = { targetId: 'local', cwd: '/src' }
const key = libraryStorageKey(scope)!
const entry: LibraryEntry = { id: 'item', kind: 'artifact', versions: [{ title: 'API', text: 'v1', time: 10 }] }
const v2 = { title: '  接口  ', text: '  v2\n', time: 20 }

function local() {
  const data = new Map<string, string>()
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, value: string) => { data.set(k, value) },
    removeItem: (k: string) => { data.delete(k) },
  }
}

it('按配对电脑、目标和项目隔离，未配对的手机不能退回电脑空间', () => {
  expect(libraryStorageKey({ ...scope, desktopId: undefined })).toBeUndefined()
  expect(libraryStorageKey({ ...scope, desktopId: ' ' })).toBeUndefined()
  expect(libraryStorageKey({ targetId: null, cwd: '/' })).toBeUndefined()
  expect(libraryStorageKey({ ...scope, cwd: '' })).toBeUndefined()
  const storage = local()
  updateChatLibrary(storage, key, undefined, entry)
  for (const other of [{ ...scope, desktopId: 'A' }, { ...scope, cwd: '/Src' }, { ...scope, targetId: 'B' }]) {
    expect(readChatLibrary(storage, libraryStorageKey(other)!)).toEqual([])
  }
  expect(libraryStorageKey({ ...scope, desktopId: 'A:local' })).not.toEqual(libraryStorageKey({ ...scope, desktopId: 'A', targetId: 'local:local' }))
  expect(readChatLibrary(storage, key)).toEqual([entry])
})

it('产物按新到旧保留历史，记忆覆盖，空白及相同内容不产生版本', () => {
  const revised = reviseLibraryEntry(entry, v2)
  expect(revised.versions).toEqual([{ ...v2, title: '接口' }, ...entry.versions])
  expect(reviseLibraryEntry(revised, { ...v2, time: 30 })).toBe(revised)
  expect(reviseLibraryEntry(revised, { ...v2, text: '\n ' })).toBe(revised)
  expect(reviseLibraryEntry({ ...entry, kind: 'memory' }, v2).versions).toHaveLength(1)
})

it('跨窗口保留另一条新增内容，拒绝覆盖其他窗口已更新或删除的记录', () => {
  const storage = local()
  const second = { ...entry, id: 'other' }
  const next = reviseLibraryEntry(entry, v2)
  updateChatLibrary(storage, key, undefined, entry)
  updateChatLibrary(storage, key, undefined, second)
  expect(updateChatLibrary(storage, key, entry, next)).toEqual([next, second])
  expect(updateChatLibrary(storage, key, entry, undefined)).toBeNull()
  expect(updateChatLibrary(storage, key, next, undefined)).toEqual([second])
  expect(updateChatLibrary(storage, key, next, entry)).toBeNull()
  expect(updateChatLibrary(storage, key, second, undefined)).toEqual([])
  expect(storage.getItem(key)).toBeNull()
})

it('存储异常时不覆盖原有数据，拒绝错误格式和重复 ID', () => {
  const storage = local()
  for (const invalid of ['{', '{}', '[{"id":"x"}]', JSON.stringify([entry, entry])]) {
    storage.setItem(key, invalid)
    expect(() => updateChatLibrary(storage, key, undefined, entry)).toThrow()
    expect(storage.getItem(key)).toBe(invalid)
  }
  storage.removeItem(key)
  vi.spyOn(storage, 'setItem').mockImplementation(() => { throw Error('quota') })
  expect(() => updateChatLibrary(storage, key, undefined, entry)).toThrow('quota')
})

it('从回复保存时排除用户正文、空白和流式片段，最近回复在前', () => {
  const reply = { kind: 'agent' as const, text: 'completed', id: '1', streaming: false }
  expect(libraryReplies([reply, { kind: 'user', text: '用户输入', id: '2' },
    { ...reply, id: '3', text: ' ' }, { ...reply, id: '4', streaming: true }, { ...reply, id: '5' }])
    .map((item) => item.id)).toEqual(['5', '1'])
})

it('命令草稿前置引用，防止引用内容变成命令参数', () => {
  const quote = '> /permissions\n> !echo hello'
  expect(appendLibraryQuote('', quote)).toBe(quote)
  expect(appendLibraryQuote('看看这里', quote)).toBe('看看这里\n\n' + quote)
  for (const draft of ['/compact', '  !echo', '\n$review']) {
    expect(appendLibraryQuote(draft, quote)).toBe(quote + '\n\n' + draft)
  }
})
