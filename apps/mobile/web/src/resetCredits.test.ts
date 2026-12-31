import { expect, it, vi } from 'vitest'
import { QUOTA_ACTIVITY_EVENT, QUOTA_IDLE_MS, type AgentKind } from '@qn/codex-client'
import { createGateway, setGateway } from './client'
import { useMobilePreferences } from './mobilePreferences'
import { MOCK_FP } from './mock'
import { useApp } from './store'
import { EventStreamController } from './transport'

it('使用重置卡后重新读取额度', async () => {
  const gateway = createGateway()
  const conn = {
    id: 'reset-desktop', name: '测试电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '测试电脑', createdAt: 0,
  }
  const state = useApp.getState
  const controller = new EventStreamController(gateway, () => conn, {
    onEvent: (event) => state().handleGatewayEvent(event),
    onOpen: () => useApp.setState({ eventsConnected: true }),
    onClose: () => useApp.setState({ eventsConnected: false }),
  })
  const entry = () => state().rateLimits.local
  const initialRefreshMinutes = useMobilePreferences.getState().codexQuotaRefreshMinutes

  vi.useFakeTimers()
  setGateway(gateway)
  useApp.setState({ connections: [conn] })
  try {
    const activated = state().activate(conn.id)
    await vi.advanceTimersByTimeAsync(90)
    await activated
    controller.start()
    await vi.advanceTimersByTimeAsync(20)
    const opened = state().ensureOpen('local', 'codex')
    await vi.advanceTimersByTimeAsync(500)
    await expect(opened).resolves.toBe(true)
    expect(entry()?.resetCredits).toBeUndefined()
    const refresh = state().refreshRateLimits('local', 'manual')
    await vi.advanceTimersByTimeAsync(500)
    await refresh
    expect(entry()?.resetCredits?.availableCount).toBe(2)

    const used = state().consumeResetCredit('local', 'reset-credit-1')
    expect(entry()?.resetting).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    await used
    expect(entry()?.resetting).toBe(false)
    expect(entry()?.resetNotice?.tone).toBe('ok')
    expect(entry()?.resetCredits?.credits.map((credit) => credit.id)).toEqual(['reset-credit-2'])

    const session = state().sessions['codex:local']!
    const request = vi.spyOn(session.rpc, 'request')
    const activity = (agent: AgentKind, active: boolean, idleForMs: number | null) => state().handleGatewayEvent({
      name: 'server.evt', payload: { targetId: 'local', name: QUOTA_ACTIVITY_EVENT, payload: { agent, active, idleForMs, attached: false } },
    })
    await vi.advanceTimersByTimeAsync(120_000)
    activity('claude', true, null)
    await state().refreshRateLimits('local')
    await state().refreshAccountUsage('local')
    expect(request).not.toHaveBeenCalled()

    activity('codex', true, null)
    await vi.advanceTimersByTimeAsync(200)
    expect(request).not.toHaveBeenCalled()

    // 保留当前目标的上次读数请求时间，改小间隔后按新档位允许自动读取。
    useMobilePreferences.setState({ codexQuotaRefreshMinutes: 5 })
    await vi.advanceTimersByTimeAsync(180_000)
    const automatic = state().refreshRateLimits('local')
    await vi.advanceTimersByTimeAsync(200)
    await automatic
    expect(request.mock.calls.filter(([method]) => method === 'account/rateLimits/read')).toHaveLength(1)
    activity('codex', false, QUOTA_IDLE_MS)
    await vi.advanceTimersByTimeAsync(120_000)
    await state().refreshRateLimits('local')
    expect(request.mock.calls.filter(([method]) => method === 'account/rateLimits/read')).toHaveLength(1)
    expect(entry()?.snapshot).toBeTruthy()
    expect(state().quotaReadings['codex:local']).toBeDefined()
    request.mockResolvedValueOnce({ rateLimits: { primary: { usedPercent: 80 } } })
      .mockResolvedValueOnce({ account: null, requiresOpenaiAuth: true })
    await state().refreshRateLimits('local', 'revalidate')
    expect(entry()).toBeUndefined()
    expect(state().quotaReadings['codex:local']).toBeUndefined()
  } finally {
    useMobilePreferences.setState({ codexQuotaRefreshMinutes: initialRefreshMinutes })
    controller.stop()
    const removed = state().removeConnection(conn.id)
    await vi.advanceTimersByTimeAsync(90)
    await removed
    vi.useRealTimers()
    setGateway(null)
  }
})
