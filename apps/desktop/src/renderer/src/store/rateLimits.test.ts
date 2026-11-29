import { QUOTA_ACTIVITY_EVENT, QUOTA_IDLE_MS } from '@qn/codex-client'
import { expect, it, vi } from 'vitest'
import { quotaReadingKey, useRateLimits } from './rateLimits'

const backend = vi.hoisted(() => {
  const request = vi.fn().mockResolvedValue({ rateLimits: { primary: { usedPercent: 30 } } })
  const session = { opened: true, rpc: { request, onNotification: () => () => undefined } }
  const sessions = { 'codex:local': session, 'claude:local': session }
  const listeners = new Map<string, (event: unknown) => void>()
  return { request, sessions, listeners }
})

vi.mock('./codex', () => ({
  useCodex: { getState: () => ({ sessions: backend.sessions }), subscribe: () => () => undefined },
}))

vi.mock('../lib/backend', () => ({
  on: (event: string, listener: (value: unknown) => void) => {
    backend.listeners.set(event, listener)
    return () => backend.listeners.delete(event)
  },
}))

it('桌面已打开的会话空闲时保留快照，活动恢复后只读取该 Agent', async () => {
  const store = useRateLimits.getState()
  const dispose = store.init()
  const observe = (agent: string, active: boolean, idleForMs: number | null, attached = false) =>
    backend.listeners.get('server.evt')?.({
      targetId: 'local', name: QUOTA_ACTIVITY_EVENT, payload: { agent, active, idleForMs, attached },
    })
  try {
    store.setActiveTarget('local')
    await store.refresh('local')
    expect(backend.request).not.toHaveBeenCalled()

    observe('codex', true, null)
    await store.refresh('local')
    expect(backend.request.mock.calls.map(([method]) => method)).toEqual(['account/rateLimits/read', 'account/read'])
    expect(useRateLimits.getState().byTarget.local?.snapshot?.primary?.usedPercent).toBe(30)

    observe('codex', false, QUOTA_IDLE_MS)
    await store.refresh('local')
    expect(backend.request).toHaveBeenCalledTimes(2)
    expect(useRateLimits.getState().byTarget.local?.snapshot?.primary?.usedPercent).toBe(30)

    observe('claude', true, null, true)
    await store.refresh('local', 'claude')
    expect(backend.request).toHaveBeenCalledTimes(3)
    expect(useRateLimits.getState().byAgent['claude:local']?.snapshot?.primary?.usedPercent).toBe(30)

    await store.refresh('local', 'codex', 'manual')
    expect(backend.request).toHaveBeenCalledTimes(5)
  } finally {
    dispose()
  }
})

it('桌面重开时从本地恢复最后一次有效读数，Agent 退出后仍可展示', () => {
  const store = useRateLimits.getState()
  const cacheKey = quotaReadingKey('cached-host', 'codex', undefined)
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  })
  const update = { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 42 } } } }
  backend.request.mockClear()
  try {
    store.handleNotification('cached-host', 'codex', update)
    const reading = useRateLimits.getState().quotaReadings[cacheKey]
    expect(reading?.snapshot.primary?.usedPercent).toBe(42)

    store.reset('cached-host', 'codex')
    useRateLimits.setState({ quotaReadings: {} })
    const dispose = store.init()
    try {
      expect(useRateLimits.getState().quotaReadings[cacheKey]).toEqual(reading)
      expect(backend.request).not.toHaveBeenCalled()
      backend.listeners.get('server.evt')?.({ targetId: 'cached-host', name: 'server.restarted' })
      expect(useRateLimits.getState().quotaReadings[cacheKey]).toEqual(reading)
      expect(useRateLimits.getState().byTarget['cached-host']?.snapshot).toBeNull()
    } finally {
      dispose()
    }
  } finally {
    useRateLimits.setState({ byAgent: store.byAgent, byTarget: store.byTarget, quotaReadings: store.quotaReadings })
    vi.unstubAllGlobals()
  }
})
