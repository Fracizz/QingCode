import type { ThreadView } from '@qn/codex-client'
import { expect, it } from 'vitest'
import { createOfflineHistoryCache } from './offlineHistory'

const desktop = { id: 'paired-computer', fp: 'first-certificate' }
const address = { targetId: 'target', agent: 'codex' as const, threadId: 'thread' }
const position = { firstKey: 'user', top: 240, anchor: { key: 'agent', offset: -15 } }

function storedRecords() {
  const records = new Map<string, string>()
  return { records, storage: {
    storageGet: async (key: string) => records.get(key) ?? null,
    storageSet: async (key: string, value: string | null) => {
      if (value === null) records.delete(key)
      else records.set(key, value)
    },
  } }
}

function thread(id = address.threadId): ThreadView {
  return {
    id, activeTurnId: 'live', status: 'running', activity: 'pending', pendingApprovals: [], historyCursor: { turns: 'older' },
    items: [
      { kind: 'user', id: 'user', text: '历史提问', sendMode: 'insert', images: ['data:image/png;base64,private'], files: ['secret-file'] },
      { kind: 'command', id: 'tool', command: 'tool-with-credential', status: 'inProgress', output: 'private tool output' },
      { kind: 'agent', id: 'agent', text: 'Previous answer', replyTranslation: '历史回答', streaming: true },
      { kind: 'user', id: 'local-queue', text: '未确认发送', pending: true },
    ],
    turns: [{ id: 'live', startedAtMs: null, durationMs: null, itemIds: ['user', 'tool', 'agent', 'local-queue'] }],
  }
}

it('断网冷开可以读取已保存的对话和阅读位置，副本不含实时审批、队列或附件数据', async () => {
  const { storage, records } = storedRecords()
  const writer = createOfflineHistoryCache(storage, () => 100)
  expect(await writer.save(desktop, address, thread(), 'runtime')).toBe(true)
  await writer.position(desktop, address, position)
  const reader = createOfflineHistoryCache(storage, () => 200)
  expect(await reader.read(desktop, address)).toEqual({
    thread: {
      id: address.threadId, status: 'running', activity: 'pending', activeTurnId: null, historyCursor: null, pendingApprovals: [],
      items: [{ kind: 'user', id: 'user', text: '历史提问', sendMode: 'insert' }, { kind: 'agent', id: 'agent', text: 'Previous answer', replyTranslation: '历史回答', streaming: false }],
      turns: [{ id: 'live', startedAtMs: null, durationMs: null, itemIds: ['user', 'agent'] }],
    },
    syncedAt: 100, partial: true, position,
  })
  expect([...records.values()].join()).not.toMatch(/private|credential|secret-file|未确认发送/u)
  expect(await reader.read({ ...desktop, fp: 'new-cert' }, address)).toBeNull()
  expect(await reader.read(desktop, { ...address, targetId: 'other-target' })).toBeNull()
  expect(await reader.read(desktop, { ...address, agent: 'claude' })).toBeNull()
  expect(await reader.read(desktop, address, 'changed-runtime')).toBeNull()
  expect(await reader.read(desktop, address)).toBeNull()
})

it('并发保存保留独立的加密存储记录，并清理超过保留范围的正文', async () => {
  const { storage, records } = storedRecords()
  let now = 100
  const cache = createOfflineHistoryCache(storage, () => ++now)
  await Promise.all(Array.from({ length: 21 }, (_, index) => {
    const threadId = `history-${index}`
    return cache.save(desktop, { ...address, threadId }, thread(threadId))
  }))
  expect(records.size).toBe(21)
  expect(await cache.read(desktop, { ...address, threadId: 'history-0' })).toBeNull()
  expect(await cache.read(desktop, { ...address, threadId: 'history-1' })).toMatchObject({ thread: { id: 'history-1' } })
  now += 31 * 24 * 60 * 60_000
  expect(await cache.read(desktop, { ...address, threadId: 'history-20' })).toBeNull()
  expect(records.size).toBe(0)
})

it('悬挂的索引登记或失效配对无法读到正文', async () => {
  const { storage, records } = storedRecords()
  const cache = createOfflineHistoryCache({ ...storage, storageSet: async (key, value) => {
    if (key.includes('-page-') && value !== null) throw new Error('写入失败')
    await storage.storageSet(key, value)
  } })
  expect(await cache.save(desktop, address, thread())).toBe(false)
  expect(await cache.read(desktop, address)).toBeNull()
  expect(records.size).toBe(0)
  const working = createOfflineHistoryCache(storage)
  await working.save(desktop, address, thread())
  await working.clear(desktop.id)
  expect(await working.read(desktop, address)).toBeNull()
  expect(records.size).toBe(0)
})
