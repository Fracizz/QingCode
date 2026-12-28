// @vitest-environment jsdom
import { CodexRpc, emptyState, pickAccountUsage, pickClaudeSnapshot, toModelOptions } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { sessionKey } from '../lib/agents'
import { call } from '../lib/backend'
import { BackendCodexTransport } from '../lib/codexTransport'
import { useCodex } from '../store/codex'
import { useModels } from '../store/models'
import { quotaReadingKey, useRateLimits } from '../store/rateLimits'
import { useSettings } from '../features/settings/settingsStore'
import { useTargets } from '../store/targets'
import { RateLimitBadge, RateLimitDetails } from './RateLimitBadge'

vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(),
  call: vi.fn(),
}))

it('刷新读到 ccusage 报表后只显示目标机历史用量并以分割线区分', async () => {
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
  let finishReport!: () => void
  const pendingReport = new Promise<Record<string, never>>((resolve) => { finishReport = () => resolve({}) })
  request.mockReturnValueOnce(pendingReport).mockResolvedValueOnce({ codex: { source: 'ccusage', readAt: Date.now(), daily: [day] } })
  useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } })
  const refreshAccountUsage = vi.fn().mockResolvedValue(undefined)
  const key = sessionKey('local', 'codex')
  const transport = new BackendCodexTransport('local', 'codex')
  const rpc = new CodexRpc(transport)
  useCodex.setState({ sessions: { [key]: {
    key, targetId: 'local', agent: 'codex', rpc, transport, state: emptyState(), threadsAwaitingResume: new Set(),
    opened: true, openedConfig: null, opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
  } } })
  useRateLimits.setState({ refreshAccountUsage, refresh: vi.fn().mockResolvedValue(undefined), byTarget: { local: {
    snapshot: null, account: null, updatedAt: null, loading: false, error: null, costByThread: {},
    usageUpdatedAt: new Date(2026, 11, 2, 11, 45, 12).getTime(),
    usage: pickAccountUsage({
      summary: { lifetimeTokens: 100, currentStreakDays: 19, longestStreakDays: 19 },
      dailyUsageBuckets: [{ startDate: '2026-12-01', tokens: 100 }],
    }),
  } } })
  try {
    await act(() => root.render(<RateLimitDetails agent="codex" targetId="local" />))
    expect(host.textContent).toContain('正在处理用量报表…')
    expect(host.querySelector('section[aria-label="账号总用量"]')).toBeNull()
    expect(refreshAccountUsage).not.toHaveBeenCalled()
    await act(() => finishReport())
    expect(refreshAccountUsage).toHaveBeenCalledExactlyOnceWith('local', 'automatic')
    const usage = host.querySelector('section[aria-label="账号总用量"]')!
    expect(usage.textContent).toContain('账号今日用量—')
    expect(usage.textContent).toContain('11:45:12')
    const streak = [...usage.querySelectorAll('dt')].find((label) => label.textContent === '连续使用')
    expect(streak?.nextElementSibling?.textContent).toBe('19天')
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === '刷新')!
    await act(() => button.click())
    expect(request).toHaveBeenLastCalledWith('usageReports.list', { targetId: 'local', agent: 'codex', preferLive: true, refresh: true, timeZone: expect.any(String) })
    expect(host.querySelector('section[aria-label="账号总用量"]')).toBeNull()
    const history = host.querySelector('section[aria-label="目标机历史用量"]')!
    expect(history.parentElement?.className).toContain('border-t')
    expect(history.textContent).toContain('来源 ccusage')
    expect(history.textContent).toContain('目标机今日用量50tokens')
    expect(refreshAccountUsage).toHaveBeenCalledTimes(1)
    request.mockResolvedValueOnce({})
    await act(() => button.click())
    expect(refreshAccountUsage).toHaveBeenNthCalledWith(2, 'local', 'manual')
    expect(host.querySelector('section[aria-label="目标机历史用量"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    rpc.dispose()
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
    expect(history?.textContent).toContain('目标机今日用量41tokens')
    // Claude 有额度区，用分割线隔开；此处 pi 未选择 OpenCode，仅显示历史用量。
    expect(history?.parentElement?.classList.contains('border-t')).toBe(agent === 'claude')
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === '刷新')
    await act(() => button?.click())
    expect(request).toHaveBeenLastCalledWith('usageReports.list', { targetId: 'windev', agent, preferLive: true, refresh: true, timeZone: expect.any(String) })
    expect(history?.textContent).toContain('目标机今日用量87tokens')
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

it('Claude 额度条标出剩余时间并预测用完时间，目标机未上报读数时间时不显示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previousTargets = useTargets.getState()
  const previousLimits = useRateLimits.getState()
  const previousSettings = useSettings.getState()
  const host = document.createElement('div')
  const root = createRoot(host)
  vi.mocked(call).mockResolvedValue({})
  const now = Date.now()
  const snapshot = pickClaudeSnapshot({ rateLimits: {
    limitId: 'claude-statusline',
    primary: { usedPercent: 60, windowDurationMins: 300, resetsAt: now / 1000 + 3 * 3600 },
    secondary: { usedPercent: 10, windowDurationMins: 10_080, resetsAt: now / 1000 + 84 * 3600 },
  } })
  const show = (updatedAt: number | null) => act(() => useRateLimits.setState({ byTarget: {}, ...entry(updatedAt) }))
  const entry = (updatedAt: number | null) => {
    const value = { snapshot, account: null, updatedAt, loading: false, error: null, costByThread: {} }
    return { byAgent: { [sessionKey('local', 'claude')]: value } }
  }
  try {
    await show(now)
    await act(() => root.render(<RateLimitDetails agent="claude" targetId="local" />))
    const ticks = [...host.querySelectorAll<HTMLElement>('[data-quota-time]')].map((tick) => Math.round(parseFloat(tick.style.left)))
    expect(ticks).toEqual([60, 50])
    expect(host.textContent).toMatch(/剩余时间 60%按目前用量约 1 小时 (20|19) 分后用完/)
    expect(host.textContent).toContain('剩余时间 50%按目前用量可用到重置')
    await show(null)
    expect(host.textContent).toContain('剩余 40%')
    expect(host.querySelector('[data-quota-time]')).toBeNull()
    expect(host.textContent).not.toContain('按目前用量')
    // 没有实时读数时用缓存：5 小时窗口 30 分钟内、每周窗口 2 小时内仍标出剩余时间。
    const showCached = (minutesAgo: number) => act(() => {
      const observedAt = now - minutesAgo * 60_000
      useSettings.setState({ loaded: true })
      useRateLimits.setState({ byTarget: {}, byAgent: {}, quotaReadings: {
        [quotaReadingKey('local', 'claude', undefined)]: { snapshot: { ...snapshot!, observedAt }, updatedAt: observedAt },
      } })
    })
    await showCached(5)
    expect(host.textContent).toContain('上次读取')
    expect(host.querySelectorAll('[data-quota-time]')).toHaveLength(2)
    await showCached(31)
    expect(host.querySelectorAll('[data-quota-time]')).toHaveLength(1)
    await showCached(121)
    expect(host.querySelector('[data-quota-time]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    useSettings.setState(previousSettings, true)
    useTargets.setState(previousTargets, true)
    useRateLimits.setState(previousLimits, true)
    vi.mocked(call).mockReset()
    vi.unstubAllGlobals()
  }
})

it('pi 按侧聊模型查询 OpenCode Go，刷新失败与切换提供方后撤下旧读数', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const previous = [useTargets.getState(), useCodex.getState(), useModels.getState()] as const
  const host = document.createElement('div')
  const root = createRoot(host)
  const transport = new BackendCodexTransport('local', 'pi')
  const rpc = new CodexRpc(transport)
  const request = vi.spyOn(rpc, 'request').mockResolvedValueOnce({ windows: [
    { period: 'rolling', usedPercent: 10, resetsAt: null, limited: false },
    { period: 'weekly', usedPercent: 8, resetsAt: null, limited: false },
    { period: 'monthly', usedPercent: 34, resetsAt: null, limited: false },
  ] }).mockResolvedValueOnce({ error: 'auth' })
  const key = sessionKey('local', 'pi')
  const models = toModelOptions(['other/model', 'opencode-go-zen/hy4'].map((model) => ({ id: model, model, displayName: model })), 'pi')
  vi.mocked(call).mockResolvedValue({})
  useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } })
  useCodex.setState({ sessions: { [key]: {
    key, targetId: 'local', agent: 'pi', rpc, transport, state: emptyState(), threadsAwaitingResume: new Set(),
    opened: true, openedConfig: null, opening: false, openError: null, openFailure: null, agentVersion: null, lastSeq: null,
  } } })
  useModels.setState({ lists: { [key]: { models, loading: false, error: null } },
    threadPrefs: { [key + '#side']: { model: 'opencode-go-zen/hy4', effort: null, serviceTier: null } } })
  try {
    useCodex.setState({ currentTargetId: 'local', currentAgent: 'pi', currentThreadId: 'side' })
    const badge = <RateLimitBadge agent="pi" targetId="local" />
    await act(() => root.render(badge))
    expect(request).not.toHaveBeenCalled()
    expect(host.textContent).toContain('用量')
    await act(() => root.render(<>{badge}<RateLimitDetails agent="pi" targetId="local" threadId="side" /></>))
    const trigger = host.querySelector('[aria-label="查看 Pi 用量详情"]')!
    expect(trigger.textContent).toBe('5h 剩 90%·周 剩 92%·月 剩 66%')
    expect(trigger.querySelector('circle[pathLength]')?.getAttribute('stroke-dasharray')).toBe('66 100')
    expect(request).toHaveBeenCalledExactlyOnceWith('qingcode/pi/quota/read', { provider: 'opencode-go-zen' })
    for (const value of ['5 小时 · 已用 10%', '每周 · 已用 8%', '每月 · 已用 34%', '剩余 66%']) expect(host.textContent).toContain(value)
    await act(() => host.querySelectorAll('button')[1]!.click())
    expect(trigger.textContent).toBe('用量')
    expect(host.textContent).toContain('认证失败')
    expect(host.textContent).not.toContain('剩余 66%')
    await act(() => root.render(<RateLimitDetails agent="pi" targetId="local" threadId="main" />))
    expect(request).toHaveBeenCalledTimes(2)
    expect(host.textContent).not.toContain('OpenCode Go')
  } finally {
    await act(() => root.unmount())
    rpc.dispose()
    useTargets.setState(previous[0], true)
    useCodex.setState(previous[1], true)
    useModels.setState(previous[2], true)
    vi.mocked(call).mockReset()
    vi.unstubAllGlobals()
  }
})
