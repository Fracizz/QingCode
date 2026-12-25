// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseMobileAgents, sessionKey } from './agents'
import { createGateway, setGateway } from './client'
import { prepareHistory, takeHistory } from './historyPreload'
import type { AppState } from './store'

const thread = { id: 't', targetId: 'local', agent: 'codex' as const }
const gateway = createGateway()
const rpc = vi.spyOn(gateway, 'rpc')
let state: AppState
beforeEach(() => {
  vi.useFakeTimers()
  setGateway(gateway)
  rpc.mockResolvedValue({ thread: { id: 't' }, resumed: false })
  state = {
    activeId: 'desktop', eventsConnected: true, needsRepair: {}, targetStates: { local: { state: 'ready' } },
    connections: [{ id: 'desktop', fp: 'test' }],
    agentSettings: parseMobileAgents({ agents: {}, historyPreload: true, fastHistoryRead: true }),
    sessions: { [sessionKey('local', 'codex')]: { opened: true, loadedThreads: new Set(), queueHistoryPending: new Set(), state: { threads: {} } } },
  } as unknown as AppState
})
afterEach(() => {
  vi.advanceTimersByTime(2500)
  vi.useRealTimers()
  setGateway(null)
  rpc.mockReset()
  vi.unstubAllGlobals()
})
it('shares exactly one read and does not activate or mark the conversation', async () => {
  prepareHistory(() => state, thread)
  vi.advanceTimersByTime(39)
  expect(rpc).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(rpc).toHaveBeenCalledWith(state.connections[0], 'mobile.history.read', expect.objectContaining({ threadId: 't' }))
  expect(await takeHistory(state, 'local', 'codex', 't')).toMatchObject({ resumed: false })
  expect(takeHistory(state, 'local', 'codex', 't')).toBeUndefined()
  expect(rpc).toHaveBeenCalledOnce()
  expect(state.sessions['codex:local']?.loadedThreads.size).toBe(0)
})
it('drops swipes, scrolls, offline, data saver and pi', () => {
  prepareHistory(() => state, thread)?.()
  prepareHistory(() => state, thread)
  document.dispatchEvent(new Event('scroll'))
  expect(prepareHistory(() => state, { ...thread, agent: 'pi' })).toBeUndefined()
  expect(prepareHistory(() => ({ ...state, eventsConnected: false }), thread)).toBeUndefined()
  vi.stubGlobal('navigator', { connection: { saveData: true } })
  expect(prepareHistory(() => state, thread)).toBeUndefined()
  vi.advanceTimersByTime(2001)
  expect(rpc).not.toHaveBeenCalled()
})
it('expires unclaimed work, cancels in flight and never crosses a desktop boundary', () => {
  rpc.mockImplementation(() => new Promise(() => {}))
  prepareHistory(() => state, thread)
  vi.advanceTimersByTime(2001)
  expect(rpc).toHaveBeenLastCalledWith(state.connections[0], 'mobile.history.cancel', expect.anything())
  expect(takeHistory(state, 'local', 'codex', 't')).toBeUndefined()
  prepareHistory(() => state, thread)
  vi.advanceTimersByTime(40)
  expect(takeHistory({ ...state, activeId: 'other' }, 'local', 'codex', 't')).toBeUndefined()
  expect(rpc).toHaveBeenCalledTimes(4)
})
