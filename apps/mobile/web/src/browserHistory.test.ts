import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BrowserHistory, browserReload, rememberBrowserPage } from './browserHistory'
import type { AppState } from './store'
import type { Connection } from './types'

const conn = { id: 'browser', fp: 'certificate' } as Connection
const key = btoa('a'.repeat(32))

beforeEach(() => {
  const data: Record<string, string> = {}
  vi.stubGlobal('sessionStorage', Object.assign(data, {
    getItem: (name: string) => data[name] ?? null,
    setItem: (name: string, value: string) => { data[name] = value },
    removeItem: (name: string) => { delete data[name] },
  }))
})

afterEach(() => vi.unstubAllGlobals())

it('restores encrypted history only with the same key and record name, and clears it on sign-out', async () => {
  const history = new BrowserHistory()
  await history.unlock(key)
  const text = '历史正文'.repeat(20000)
  await history.write('page', text)
  const page = Object.keys(sessionStorage).find((name) => name.endsWith(':page'))!
  expect(sessionStorage.getItem(page)).toBeTruthy()
  expect(sessionStorage.getItem(page)).not.toContain('历史正文')
  const reader = new BrowserHistory()
  await reader.unlock(key)
  expect(await reader.read('page')).toBe(text)
  sessionStorage.setItem(page + '2', sessionStorage.getItem(page)!)
  expect(await reader.read('page2')).toBeNull()
  await reader.unlock(btoa('b'.repeat(32)))
  expect(await reader.read('page')).toBeNull()
  history.clear()
  expect(await history.read('page')).toBeNull()
  expect(sessionStorage.getItem(page)).toBeNull()
})

it('keeps HTTP and quota-limited tabs usable in memory', async () => {
  const cache = new BrowserHistory()
  await cache.write('page', 'memory only')
  expect(await cache.read('page')).toBe('memory only')
  expect(JSON.stringify(sessionStorage)).toBe('{}')
  await cache.unlock(key)
  sessionStorage.setItem = () => { throw new Error('full') }
  await cache.write('page', 'still available')
  expect(await cache.read('page')).toBe('still available')
})

it('makes room for the latest snapshot while retaining older history in memory', async () => {
  const cache = new BrowserHistory()
  await cache.unlock(key)
  await cache.write('old', 'previous')
  const set = sessionStorage.setItem
  sessionStorage.setItem = (name, value) => {
    if (Object.keys(sessionStorage).some((item) => item.endsWith(':old'))) throw new DOMException('full', 'QuotaExceededError')
    set(name, value)
  }
  await cache.write('new', 'current', ['old'])
  expect(await cache.read('old')).toBe('previous')
  const reloaded = new BrowserHistory()
  await reloaded.unlock(key)
  expect(await reloaded.read('old')).toBeNull()
  expect(await reloaded.read('new')).toBe('current')
})

it('only restores a matching tab after a reload, excluding stale or revoked connections', () => {
  const state = { activeId: conn.id, connections: [conn], page: 'chat', selectedTargetId: 'local', selectedProjectId: null,
    selectedAgent: 'pi', selectedThreadId: 'thread', needsRepair: {} } as unknown as AppState
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] })
  rememberBrowserPage(state)
  expect(browserReload(conn)?.chat).toEqual({ targetId: 'local', projectId: null, agent: 'pi', threadId: 'thread' })
  expect(browserReload(conn)).toBeNull()
  rememberBrowserPage(state)
  expect(browserReload({ ...conn, fp: 'changed' })).toBeNull()
  rememberBrowserPage({ ...state, needsRepair: { [conn.id]: 'unauthorized' } })
  expect(browserReload(conn)).toBeNull()
  rememberBrowserPage({ ...state, page: 'workspace' })
  expect(browserReload(conn)).toEqual({})
  vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'navigate' }] })
  rememberBrowserPage(state)
  expect(browserReload(conn)).toBeNull()
})

it('reopens a tab snapshot through the gateway only after session verification, and purges it on logout', async () => {
  const { BrowserGateway } = await import('./browserGateway')
  const { createOfflineHistoryCache } = await import('./offlineHistory')
  const origin = new URL('https://hub.example.test')
  const session = { id: 'browser', desktopName: 'PC', version: '1', fingerprint: 'ab'.repeat(32), createdAt: 1, historyKey: key }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(session)))
  const writer = new BrowserGateway(origin)
  const identity = (await writer.browser.readSession())!
  const address = { targetId: 'local', agent: 'codex' as const, threadId: 'thread' }
  const cache = createOfflineHistoryCache(writer)
  expect(await cache.save(identity, address, {
    id: address.threadId, activeTurnId: null, status: 'idle', activity: 'idle', pendingApprovals: [], historyCursor: null,
    items: [{ kind: 'agent', id: 'reply', text: 'private text', streaming: false }], turns: [],
  })).toBe(true)
  await cache.position(identity, address, { firstKey: 'reply', top: 35 })
  expect(JSON.stringify(sessionStorage)).not.toContain('private text')
  expect(JSON.stringify(sessionStorage)).not.toContain(key)
  const reader = new BrowserGateway(origin)
  const reloaded = createOfflineHistoryCache(reader)
  expect(await reloaded.read(identity, address)).toBeNull()
  const { useApp } = await import('./store')
  const { releaseEventStream } = await import('./store/desktopConnection')
  const { setGateway } = await import('./client')
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  vi.stubGlobal('navigator', { onLine: true })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  const navigation = vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: 'reload' } as PerformanceNavigationTiming])
  rememberBrowserPage({ ...useApp.getState(), activeId: identity.id, connections: [identity], page: 'chat',
    selectedTargetId: address.targetId, selectedProjectId: null, selectedAgent: address.agent, selectedThreadId: address.threadId })
  vi.spyOn(reader, 'openEvents').mockImplementation(() => new Promise<string>(() => {}))
  vi.spyOn(reader, 'rpc').mockImplementation(() => new Promise<never>(() => {}))
  setGateway(reader)
  try {
    useApp.getState().init()
    await vi.waitFor(() => expect(useApp.getState()).toMatchObject({
      page: 'chat', selectedThreadId: address.threadId, eventsConnected: false,
      cachedConversation: { position: { firstKey: 'reply', top: 35 } },
    }))
  } finally {
    releaseEventStream()
    setGateway(null)
    navigation.mockRestore()
  }
  expect(await reloaded.read(identity, address)).toMatchObject({
    thread: { items: [{ text: 'private text' }] }, position: { firstKey: 'reply', top: 35 },
  })
  await reader.browser.signOut(identity)
  expect(await reloaded.read(identity, address)).toBeNull()
  expect(JSON.stringify(sessionStorage)).toBe('{}')
})
