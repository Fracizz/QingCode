import { ACCOUNT_USAGE_MIN_INTERVAL_MS, QUOTA_ACTIVITY_EVENT, QUOTA_IDLE_MS, observeCodexAccount, toModelOptions } from '@qn/codex-client'
import { expect, it, vi } from 'vitest'
import { useSettings } from '../features/settings/settingsStore'
import { useModels } from './models'
import { quotaReadingKey, useRateLimits } from './rateLimits'

const backend = vi.hoisted(() => {
  const request = vi.fn().mockResolvedValue({ rateLimits: { primary: { usedPercent: 30 } } })
  const session = { opened: true, rpc: { request, onNotification: () => () => undefined } }
  const sessions: Record<string, typeof session> = { 'codex:local': session, 'claude:local': session }
  const listeners = new Map<string, (event: unknown) => void>()
  return { request, sessions, listeners }
})

vi.mock('./codex', () => ({
  useCodex: { getState: () => ({ sessions: backend.sessions }), subscribe: () => () => undefined },
}))

vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal(),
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
    expect(backend.request).toHaveBeenLastCalledWith('qingcode/claude/quota/read', { mode: 'cache' })
    expect(useRateLimits.getState().byAgent['claude:local']?.snapshot?.primary?.usedPercent).toBe(30)

    await store.refresh('local', 'codex', 'manual')
    expect(backend.request).toHaveBeenCalledTimes(3)
    await store.refresh('local', 'codex', 'revalidate')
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
      backend.listeners.get('server.evt')?.({ targetId: 'cached-host', name: 'codex.exited',
        payload: { agent: 'codex', restarting: true, accountChanged: true } })
      expect(useRateLimits.getState().quotaReadings[cacheKey]).toBeUndefined()
      expect(JSON.parse(storage.get('qn-quota-readings')!)[cacheKey]).toBeUndefined()
    } finally {
      dispose()
    }
  } finally {
    useRateLimits.setState({ byAgent: store.byAgent, byTarget: store.byTarget, quotaReadings: store.quotaReadings })
    vi.unstubAllGlobals()
  }
})

it('桌面定时检查和活动事件共用设置中的自动间隔', async () => {
  const targetId = 'polling-host'
  const key = `codex:${targetId}`
  const originalSettings = useSettings.getState().settings
  const store = useRateLimits.getState()
  const request = vi.fn().mockResolvedValue({ rateLimits: { primary: { usedPercent: 30 } } })
  backend.sessions[key] = { opened: true, rpc: { request, onNotification: () => () => undefined } }
  const observe = () => backend.listeners.get('server.evt')?.({
    targetId, name: QUOTA_ACTIVITY_EVENT, payload: { agent: 'codex', active: true, idleForMs: null, attached: true },
  })
  const countReads = () => request.mock.calls.filter(([method]) => method === 'account/rateLimits/read').length

  vi.useFakeTimers()
  const dispose = store.init()
  try {
    observe()
    await store.refresh(targetId)
    expect(countReads()).toBe(1)

    await vi.advanceTimersByTimeAsync(4 * 60_000)
    observe()
    expect(countReads()).toBe(1)
    useSettings.setState({ settings: { ...originalSettings, general: { ...originalSettings.general, codexQuotaRefreshMinutes: 5 } } })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(countReads()).toBe(2)
    observe()
    await store.refresh(targetId)
    expect(countReads()).toBe(2)
  } finally {
    dispose()
    store.reset(targetId)
    delete backend.sessions[key]
    useSettings.setState({ settings: originalSettings })
    vi.useRealTimers()
  }
})

it('Codex 总用量只读取已打开的目标，合并并发请求并对失败请求节流', async () => {
  const store = useRateLimits.getState()
  const targetId = 'usage-host'
  const key = `codex:${targetId}`
  const now = vi.spyOn(Date, 'now').mockReturnValue(100_000)
  const request = vi.fn()
  backend.sessions[key] = { opened: false, rpc: { request, onNotification: () => () => undefined } }
  const response = { summary: { lifetimeTokens: 42 } }
  try {
    await store.refreshAccountUsage(targetId, 'manual')
    backend.sessions[key].opened = true
    await store.refreshAccountUsage(targetId)
    expect(request).not.toHaveBeenCalled()

    request.mockResolvedValueOnce(response)
    await Promise.all([store.refreshAccountUsage(targetId, 'manual'), store.refreshAccountUsage(targetId, 'manual')])
    expect(request).toHaveBeenCalledExactlyOnceWith('account/usage/read', {})
    expect(useRateLimits.getState().byTarget[targetId]?.usage?.lifetimeTokens).toBe(42)
    expect(useRateLimits.getState().byTarget.local?.usage).toBeUndefined()

    now.mockReturnValue(100_000 + ACCOUNT_USAGE_MIN_INTERVAL_MS)
    request.mockRejectedValueOnce(new Error('Method not found'))
    await store.refreshAccountUsage(targetId, 'manual')
    await store.refreshAccountUsage(targetId, 'manual')
    expect(request).toHaveBeenCalledTimes(2)
    expect(useRateLimits.getState().byTarget[targetId]).toMatchObject({
      usage: { lifetimeTokens: 42 },
      usageLoading: false,
      usageError: 'Method not found',
    })

    now.mockReturnValue(100_000 + 2 * ACCOUNT_USAGE_MIN_INTERVAL_MS)
    let respond!: (value: unknown) => void
    request.mockReturnValueOnce(new Promise((resolve) => { respond = resolve }))
    const stale = store.refreshAccountUsage(targetId, 'manual')
    await Promise.resolve()
    expect(request).toHaveBeenCalledTimes(3)
    store.reset(targetId, 'codex')
    respond(response)
    await stale
    expect(useRateLimits.getState().byTarget[targetId]?.usage).toBeUndefined()
  } finally {
    store.reset(targetId, 'codex')
    delete backend.sessions[key]
    now.mockRestore()
  }
})

it('Claude 累计费用按最新快照更新，重复通知不叠加', () => {
  const { handleNotification } = useRateLimits.getState()
  for (const estimatedCostUsd of [0.1, 0.3, 0.3]) {
    handleNotification('usage-test', 'claude', { method: 'thread/tokenUsage/updated',
      params: { threadId: 't', tokenUsage: { estimatedCostUsd } } })
  }
  expect(useRateLimits.getState().byAgent['claude:usage-test']?.costByThread.t).toBe(0.3)
})

it('桌面 Pi 未打开详情时也随目标活动刷新，空闲后停止', async () => {
  vi.useFakeTimers()
  const key = 'pi:go'
  const request = vi.fn().mockResolvedValue({ windows: [] })
  backend.sessions[key] = { opened: true, rpc: { request, onNotification: () => () => undefined } }
  const previous = useModels.getState()
  const model = 'opencode-go/model'
  const models = toModelOptions([{ id: model, model, displayName: model }], 'pi')
  useModels.setState({ lists: { [key]: { models, loading: false, error: null } } })
  const store = useRateLimits.getState()
  const dispose = store.init()
  const observe = (active: boolean) => backend.listeners.get('server.evt')?.({
    targetId: 'go', name: QUOTA_ACTIVITY_EVENT, payload: { agent: 'pi', active, idleForMs: 0, attached: false },
  })
  try {
    expect(request).not.toHaveBeenCalled()
    observe(true)
    expect(request).toHaveBeenCalledExactlyOnceWith('qingcode/pi/quota/read', { provider: 'opencode-go' })
    await vi.advanceTimersByTimeAsync(useSettings.getState().settings.general.codexQuotaRefreshMinutes * 60_000)
    expect(request).toHaveBeenCalledTimes(2)
    observe(false)
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(request).toHaveBeenCalledTimes(2)
  } finally {
    dispose()
    delete backend.sessions[key]
    useModels.setState(previous, true)
    vi.useRealTimers()
  }
})

it('explicit logout clears persisted quota and cancels a late reply, but an unavailable status preserves the last account', async () => {
  const store = useRateLimits.getState()
  const key = quotaReadingKey('local', 'codex', undefined)
  store.reset('local')
  const quota = { rateLimits: { primary: { usedPercent: 30 } } }
  const refresh = () => store.refresh('local', 'codex', 'revalidate')
  backend.request.mockResolvedValueOnce(quota).mockResolvedValueOnce({
    account: { type: 'chatgpt', email: 'dev@example.test' }, requiresOpenaiAuth: true,
  })
  await refresh()
  expect(backend.request).toHaveBeenLastCalledWith('account/read', { refreshToken: false })
  expect(useRateLimits.getState().quotaReadings[key]).toBeTruthy()
  backend.request.mockResolvedValueOnce(quota).mockRejectedValueOnce(new Error('offline'))
  await refresh()
  expect(useRateLimits.getState().byTarget.local?.account?.email).toBe('dev@example.test')
  backend.request.mockResolvedValueOnce(quota).mockResolvedValueOnce({ account: null, requiresOpenaiAuth: true })
  await refresh()
  expect(useRateLimits.getState().byTarget.local).toMatchObject({ snapshot: null, account: null, loading: false })
  expect(useRateLimits.getState().quotaReadings[key]).toBeUndefined()
  let finish!: (value: unknown) => void
  backend.request.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    .mockResolvedValueOnce({ account: { type: 'chatgpt', email: 'old@example.test' } })
  const pending = refresh()
  await Promise.resolve()
  store.clearAccount('local', 'codex')
  finish(quota)
  await pending
  expect(useRateLimits.getState().byTarget.local?.account).toBeNull()
  expect(useRateLimits.getState().quotaReadings[key]).toBeUndefined()
})

it('drops old Codex quota pushes and reads until the account matches again', async () => {
  const rpc = backend.sessions['codex:local']!.rpc
  const store = useRateLimits.getState()
  store.clearAccount('local', 'codex')
  const push = () => store.handleNotification('local', 'codex', {
    method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 63 } } },
  })
  observeCodexAccount(rpc, { status: 'loggedIn', outOfSync: true })
  try {
    const before = backend.request.mock.calls.length
    push()
    await store.refresh('local', 'codex', 'revalidate')
    expect(backend.request).toHaveBeenCalledTimes(before)
    expect(useRateLimits.getState().byTarget.local?.snapshot).toBeNull()
  } finally {
    observeCodexAccount(rpc, { status: 'loggedIn' })
  }
  push()
  expect(useRateLimits.getState().byTarget.local?.snapshot?.primary?.usedPercent).toBe(63)
})
