import { BrowserHistory } from './browserHistory'
import type { ItemView, ThreadView } from '@qn/codex-client'
import { getGateway, type Gateway } from './client'
import { isRecord, makeId, parseStoredRecord } from './state'
import type { AgentKind, Connection } from './types'

export type ReadingPosition = {
  firstKey: string
  top: number
  anchor?: { key: string; offset: number }
}

type Address = { targetId: string; agent: AgentKind; threadId: string }
type Identity = Pick<Connection, 'id' | 'fp'>
export type CachedHistory = { thread: ThreadView; syncedAt: number; partial: boolean; position?: ReadingPosition }
type Entry = { address: string; runtimeId?: string; page: string; syncedAt: number; readAt: number; position?: ReadingPosition }
type Index = { fp: string; entries: Entry[] }

const PAGE_PREFIX = 'offline-history-v1-page-'
const indexKey = (desktopId: string) => `offline-history-v1-index-${desktopId}`
const addressKey = ({ targetId, agent, threadId }: Address) => JSON.stringify([targetId, agent, threadId])
const MAX_ENTRIES = 20
const MAX_AGE = 30 * 24 * 60 * 60_000
const MAX_ITEM_BYTES = 512 * 1024
// 20 页连同 Android 加密后的 Base64 包装也控制在约 16 MiB 内。
const MAX_PAGE_BYTES = 600 * 1024
const MAX_TEXT = 64 * 1024
const MAX_ITEMS = 360
const encoder = new TextEncoder()
const openCaches = new WeakMap<Gateway, ReturnType<typeof createOfflineHistoryCache>>()

function cache() {
  const gateway = getGateway()
  const current = openCaches.get(gateway)
  if (current) return current
  const created = createOfflineHistoryCache(gateway)
  openCaches.set(gateway, created)
  return created
}

function readingPosition(value: unknown): ReadingPosition | undefined {
  if (!isRecord(value) || typeof value.firstKey !== 'string' || !Number.isFinite(value.top)) return
  const { firstKey, top, anchor } = value as ReadingPosition
  return { firstKey, top, ...(isRecord(anchor) && typeof anchor.key === 'string' && Number.isFinite(anchor.offset) ? { anchor } : {}) }
}

function readIndex(raw: string | null): Index {
  const { fp, entries } = parseStoredRecord(raw)
  if (typeof fp !== 'string' || !Array.isArray(entries)) return { fp: '', entries: [] }
  const index: Index = { fp, entries: [] }
  for (const row of entries) {
    if (isRecord(row) && typeof row.address === 'string' && typeof row.page === 'string'
        && /^offline-history-v1-page-[a-z0-9-]{1,80}$/.test(row.page)
        && typeof row.syncedAt === 'number' && typeof row.readAt === 'number') {
      index.entries.push({ address: row.address, page: row.page, syncedAt: row.syncedAt, readAt: row.readAt,
        ...(typeof row.runtimeId === 'string' ? { runtimeId: row.runtimeId } : {}), position: readingPosition(row.position) })
    }
  }
  return index
}

function shorten(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text
}

function cachedThread(value: unknown, id: string): value is ThreadView {
  if (!isRecord(value) || value.id !== id || (value.status !== 'idle' && value.status !== 'running' && value.status !== 'error')) return false
  return Array.isArray(value.items) && value.items.every((item) => isRecord(item) && typeof item.id === 'string' && (
    item.kind === 'reasoning' ? typeof item.summary === 'string' :
      (item.kind === 'user' || item.kind === 'agent') && typeof item.text === 'string'
  )) && (value.turns === undefined || Array.isArray(value.turns))
}

function offlineItem(item: ItemView): ItemView | undefined {
  const { id } = item
  if (item.kind === 'user' && !item.pending && !item.pendingSteer && !item.sendError) {
    const { sentAt, steering, sendMode } = item
    return { kind: 'user', id, text: shorten(item.text), sentAt, steering, sendMode }
  }
  if (item.kind === 'agent') {
    const { completedAtMs, review } = item
    return { kind: 'agent', id, text: shorten(item.text), streaming: false, completedAtMs, review,
      ...(item.replyTranslation && { replyTranslation: shorten(item.replyTranslation) }) }
  }
  if (item.kind === 'reasoning') return { kind: 'reasoning', id, summary: shorten(item.summary), streaming: false }
}

function serializeHistory(thread: ThreadView, fp: string, entry: Entry): string {
  const items: ItemView[] = []
  let partial = thread.historyCursor != null
  let bytes = 0
  for (let i = thread.items.length - 1; i >= 0; i--) {
    const item = offlineItem(thread.items[i]!)
    if (!item) continue
    bytes += encoder.encode(JSON.stringify(item)).length + 1
    if (bytes > MAX_ITEM_BYTES || items.length === MAX_ITEMS) {
      partial = true
      break
    }
    items.push(item)
  }
  const included = new Set(items.map(({ id }) => id))
  const turns = thread.turns?.flatMap((turn) => {
    const itemIds = turn.itemIds.filter((id) => included.has(id))
    return itemIds.length ? [{ ...turn, itemIds }] : []
  })
  const offline: ThreadView = {
    id: thread.id, status: thread.status, activity: thread.activity, activeTurnId: null,
    items: items.reverse(), turns, pendingApprovals: [], historyCursor: null,
  }
  const snapshot = { fp, address: entry.address, runtimeId: entry.runtimeId, syncedAt: entry.syncedAt, thread: offline, partial }
  let data = JSON.stringify(snapshot)
  if (encoder.encode(data).length > MAX_PAGE_BYTES) {
    delete offline.turns
    data = JSON.stringify(snapshot)
  }
  return data
}

export function createOfflineHistoryCache(gateway: Pick<Gateway, 'storageGet' | 'storageSet' | 'browser'>, now = Date.now) {
  const web = gateway.browser && (gateway.browser.history ?? new BrowserHistory())
  const read = (key: string) => web ? web.read(key) : gateway.storageGet(key)
  const write = (key: string, value: string | null, evict?: readonly string[]) =>
    web ? web.write(key, value, evict) : gateway.storageSet(key, value)
  const inFlight = new Map<string, Promise<unknown>>()

  function withIndex<T>(desktopId: string, action: (key: string, index: Index) => Promise<T>): Promise<T> {
    const key = indexKey(desktopId)
    const tail = inFlight.get(key) ?? Promise.resolve()
    const task = tail.catch(() => undefined).then(async () => action(key, readIndex(await read(key))))
    inFlight.set(key, task)
    void task.finally(() => { if (inFlight.get(key) === task) inFlight.delete(key) }).catch(() => undefined)
    return task
  }

  const expire = (entry: Entry) => entry.syncedAt < now() - MAX_AGE
  async function retain(key: string, index: Index, entries: Entry[]) {
    const keep = new Set(entries.map(({ page }) => page))
    // 先删除被淘汰的正文，进程在写索引前退出也不会留下不可回收的文件。
    for (const { page } of index.entries) if (!keep.has(page)) await write(page, null)
    await write(key, entries.length ? JSON.stringify({ ...index, entries }) : null)
  }

  return {
    read: (identity: Identity, address: Address, runtimeId?: string): Promise<CachedHistory | null> =>
      withIndex(identity.id, async (key, index) => {
        if (index.fp !== identity.fp) return null
        const id = addressKey(address)
        const entry = index.entries.find((row) => row.address === id)
        const recent = index.entries.filter((row) => !expire(row))
        if (recent.length !== index.entries.length) await retain(key, index, recent)
        if (!entry) return null
        if (!recent.includes(entry)) return null
        const retainOthers = () => retain(key, index, recent.filter((row) => row !== entry))
        if (runtimeId !== undefined && entry.runtimeId !== runtimeId) {
          await retainOthers()
          return null
        }
        const data = parseStoredRecord(await read(entry.page))
        const { thread } = data
        if (data.fp !== identity.fp || data.address !== id || data.runtimeId !== entry.runtimeId
            || !cachedThread(thread, address.threadId) || typeof data.syncedAt !== 'number') {
          await retainOthers()
          return null
        }
        return { thread: { ...thread, pendingApprovals: [], activeTurnId: null, historyCursor: null },
          syncedAt: data.syncedAt, partial: data.partial === true, position: entry.position }
      }).catch(() => null),

    save: (identity: Identity, address: Address, thread: ThreadView, runtimeId?: string): Promise<boolean> => {
      if (thread.id !== address.threadId) return Promise.resolve(false)
      return withIndex(identity.id, async (key, index) => {
        const sameDesktop = index.fp === identity.fp
        const id = addressKey(address)
        const previous = sameDesktop ? index.entries.find((row) => row.address === id) : undefined
        const page = previous && (runtimeId === undefined || runtimeId === previous.runtimeId) ? previous.page : PAGE_PREFIX + makeId()
        const syncedAt = now()
        const entry: Entry = { address: id, runtimeId: runtimeId ?? previous?.runtimeId, syncedAt, readAt: syncedAt,
          page, position: previous?.position }
        if (entry.runtimeId !== previous?.runtimeId) delete entry.position
        const data = serializeHistory(thread, identity.fp, entry)
        if (encoder.encode(data).length > MAX_PAGE_BYTES) return false
        const older = sameDesktop ? index.entries.filter((row) => row !== previous && !expire(row)) : []
        const entries = [entry, ...older.sort((a, b) => b.readAt - a.readAt).slice(0, MAX_ENTRIES - 1)]
        const keep = new Set(entries.map(({ page }) => page))
        for (const { page } of index.entries) if (!keep.has(page)) await write(page, null)
        // 分配页时先写入索引。进程中断后，下次读取会移除未完成的空页。
        const evict = web ? entries.slice(1).reverse().map((item) => item.page) : undefined
        if (page === previous?.page) await write(page, data, evict)
        await write(key, JSON.stringify({ fp: identity.fp, entries }), evict)
        if (page !== previous?.page) await write(page, data, evict)
        return true
      }).catch(() => false)
    },

    position: (identity: Identity, address: Address, position: ReadingPosition | undefined): Promise<void> =>
      withIndex(identity.id, async (key, index) => {
        if (index.fp !== identity.fp) return
        const entry = index.entries.find((row) => row.address === addressKey(address) && !expire(row))
        if (!entry || JSON.stringify(position) === JSON.stringify(entry.position)) return
        entry.position = position
        entry.readAt = now()
        await write(key, JSON.stringify(index))
      }).catch(() => undefined),

    clear: (desktopId: string): Promise<boolean> =>
      withIndex(desktopId, async (key, index) => {
        if (web) web.clearRecords()
        else await retain(key, index, [])
        return true
      }).catch(() => false),

    clearThread: (identity: Identity, address: Address): Promise<void> =>
      withIndex(identity.id, async (key, index) => {
        if (index.fp !== identity.fp) return
        await retain(key, index, index.entries.filter((row) => row.address !== addressKey(address) && !expire(row)))
      }).catch(() => undefined),
  }
}

export const readCachedHistory = (...args: Parameters<ReturnType<typeof cache>['read']>) => cache().read(...args)
export const saveCachedHistory = (...args: Parameters<ReturnType<typeof cache>['save']>) => cache().save(...args)
export const saveCachedHistoryPosition = (...args: Parameters<ReturnType<typeof cache>['position']>) => cache().position(...args)
export const clearCachedHistory = (...args: Parameters<ReturnType<typeof cache>['clear']>) => cache().clear(...args)
export const clearCachedThread = (...args: Parameters<ReturnType<typeof cache>['clearThread']>) => cache().clearThread(...args)
