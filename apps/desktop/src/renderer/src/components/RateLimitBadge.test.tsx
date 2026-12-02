// @vitest-environment jsdom
import { pickAccountUsage } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { call } from '../lib/backend'
import { useCodex } from '../store/codex'
import { useRateLimits } from '../store/rateLimits'
import { useTargets } from '../store/targets'
import { RateLimitDetails } from './RateLimitBadge'

vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  call: vi.fn(),
}))

it('刷新后将缺少账号当天记录的今日用量切换为 ccusage 报表', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 2, 12))
  const previousTargets = useTargets.getState()
  const previousCodex = useCodex.getState()
  const previousLimits = useRateLimits.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  const request = vi.mocked(call)
  const day = { date: '2026-12-02', totalTokens: 50, inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }
  request.mockResolvedValueOnce({}).mockResolvedValueOnce({ codex: { source: 'ccusage', readAt: Date.now(), daily: [day] } })
  useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } })
  useCodex.setState({ ensureOpen: vi.fn().mockResolvedValue(false) })
  useRateLimits.setState({ byTarget: { local: {
    snapshot: null, account: null, updatedAt: null, loading: false, error: null, costByThread: {},
    usage: pickAccountUsage({ summary: { lifetimeTokens: 100 }, dailyUsageBuckets: [{ startDate: '2026-12-01', tokens: 100 }] }),
  } } })
  try {
    await act(() => root.render(<RateLimitDetails agent="codex" targetId="local" />))
    const usage = host.querySelector('section[aria-label="总用量"]')!
    expect(usage.textContent).toContain('今日用量—')
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === '刷新')!
    await act(() => button.click())
    expect(request).toHaveBeenLastCalledWith('usageReports.list', { targetId: 'local', agent: 'codex', preferLive: true, refresh: true, timeZone: expect.any(String) })
    expect(usage.textContent).toContain('目标机今日用量50tokens来源 ccusage')
    expect(usage.textContent).toContain('累计100tokens')
  } finally {
    await act(() => root.unmount())
    useTargets.setState(previousTargets, true)
    useCodex.setState(previousCodex, true)
    useRateLimits.setState(previousLimits, true)
    request.mockReset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each(['claude', 'pi'] as const)('选择 %s 后读取对应目标的历史用量，刷新时重查', async (agent) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 2, 12))
  const previousTargets = useTargets.getState()
  const previousCodex = useCodex.getState()
  const ensureOpen = vi.fn()
  const host = document.createElement('div')
  const root = createRoot(host)
  const request = vi.mocked(call)
  const day = { date: '2026-12-02', totalTokens: 41, inputTokens: 30, outputTokens: 11, cacheReadTokens: 0, cacheCreationTokens: 0 }
  const report = { source: 'ccusage', readAt: Date.now(), daily: [day] }
  request.mockResolvedValueOnce({ [agent]: report })
    .mockResolvedValueOnce({ [agent]: { ...report, daily: [{ ...day, totalTokens: 87 }] } })
  useTargets.setState({ states: { windev: { id: 'windev', state: 'ready' } } })
  useCodex.setState({ sessions: {}, ensureOpen })
  try {
    await act(() => root.render(<RateLimitDetails agent={agent} targetId="windev" />))
    expect(request).toHaveBeenLastCalledWith('usageReports.list', { targetId: 'windev', agent, preferLive: true, timeZone: expect.any(String) })
    const history = host.querySelector('[aria-label="目标机历史用量"]')
    expect(history?.textContent).toContain('来源 ccusage')
    expect(history?.textContent).toContain('今日用量41tokens')
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === '刷新')
    await act(() => button?.click())
    expect(request).toHaveBeenLastCalledWith('usageReports.list', { targetId: 'windev', agent, preferLive: true, refresh: true, timeZone: expect.any(String) })
    expect(history?.textContent).toContain('今日用量87tokens')
    expect(ensureOpen).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    useTargets.setState(previousTargets, true)
    useCodex.setState(previousCodex, true)
    request.mockReset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
