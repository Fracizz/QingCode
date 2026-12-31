// @vitest-environment jsdom
import { pickAccountUsage, pickClaudeSnapshot, pickResetCredits, pickSnapshot, type ClaudeRateLimitSnapshot, type QuotaReading } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MobileAgentSettings } from '../agents'
import { setGateway, type Gateway } from '../client'
import type { RateLimitEntry } from '../store'
import type { Connection } from '../types'
import { AgentQuota, RateLimitDetails, TargetRateLimits } from './RateLimitView'

const state = vi.hoisted(() => ({
  rateLimits: {} as Record<string, RateLimitEntry>,
  claudeRateLimits: {} as Record<string, ClaudeRateLimitSnapshot>,
  quotaReadings: {} as Record<string, QuotaReading>,
  models: {},
  modelPrefs: {},
  agentSettings: null as MobileAgentSettings | null,
  sessions: {} as Record<string, { opened: boolean }>,
  ensureOpen: vi.fn(),
  refreshRateLimits: vi.fn(),
  refreshClaudeRateLimits: vi.fn(),
  refreshAccountUsage: vi.fn(),
  consumeResetCredit: vi.fn(),
  eventsConnected: true,
  activeId: '',
  connections: [] as Connection[],
  targets: [] as { id: string; kind: string }[],
  needsRepair: {},
  targetStates: {} as Record<string, { state: string }>,
}))

vi.mock('../store', () => ({
  useApp: Object.assign((select: (value: typeof state) => unknown) => select(state), { getState: () => state }),
}))
vi.mock('./ui', async (importOriginal) => ({
  ...await importOriginal<typeof import('./ui')>(),
  Dialog: ({ title, onClose, children }: React.ComponentProps<typeof import('./ui').Dialog>) => (
    <section aria-label={title}>{children}<button type="button" onClick={onClose}>关闭</button></section>
  ),
}))

afterEach(() => {
  state.rateLimits = {}
  state.claudeRateLimits = {}
  state.quotaReadings = {}
  state.agentSettings = null
  state.sessions = {}
  state.activeId = ''
  state.connections = []
  state.targetStates = {}
  setGateway(null)
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('手机目标额度展示', () => {
  it('离线时展示缓存，收到有效读数后显示新额度', () => {
    const snapshot = pickSnapshot({ primary: { usedPercent: 30 } })!
    state.quotaReadings = { 'codex:local': { snapshot, updatedAt: new Date(2026, 0, 2, 12).getTime() } }
    const render = () => renderToStaticMarkup(<RateLimitDetails targetId="local" available={false} />)
    expect(render()).toContain('最低剩余 70%')
    expect(render()).toMatch(/2026/)
    state.rateLimits = {
      local: { snapshot: pickSnapshot({ primary: { usedPercent: 50 } }), updatedAt: Date.now(), loading: false, error: null, account: null },
    }
    expect(render()).toContain('最低剩余 50%')
  })

  it('缓存的重置卡只能查看，没有读过时提示刷新', () => {
    const snapshot = pickSnapshot({ primary: { usedPercent: 30 } })!
    const render = () => renderToStaticMarkup(<RateLimitDetails targetId="local" available />)
    state.sessions['codex:local'] = { opened: true }
    state.quotaReadings = { 'codex:local': { snapshot, updatedAt: 1 } }
    expect(render()).toContain('重置卡需刷新后查看')
    const resetCredits = pickResetCredits({ rateLimitResetCredits: {
      availableCount: 1, credits: [{ id: 'card', status: 'available', expiresAt: null }],
    } })
    state.quotaReadings = { 'codex:local': { snapshot, updatedAt: 1, resetCredits } }
    expect(render()).toContain('可用 1 张')
    expect(render()).toContain('刷新后可使用')
    expect(render()).toMatch(/<button[^>]*disabled=""[^>]*>使用</)
  })

  it('状态栏推送分别显示 Claude 的 5 小时与每周额度', () => {
    const snapshot = pickClaudeSnapshot({ rateLimits: {
      limitId: 'claude-statusline',
      observedAt: new Date(2026, 10, 27, 8, 9, 10).getTime(),
      primary: { usedPercent: 0, windowDurationMins: 300 },
      secondary: { usedPercent: 58, windowDurationMins: 10_080 },
    } })
    if (!snapshot) throw new Error('缺少 Claude 状态栏额度')
    state.claudeRateLimits.local = snapshot
    const html = renderToStaticMarkup(<AgentQuota targetId="local" agent="claude" />)
    expect(html).toContain('5 小时')
    expect(html).toContain('每周')
    expect(html).toContain('剩余 100%')
    expect(html).toContain('剩余 42%')
    expect(html).toContain('来源为 Claude CLI 状态栏')
    expect(html).toContain('上报时间 11月27日 08:09:10')
  })

  it('Claude 未收到限额事件时在对话中说明状态，pi 没有账户额度入口', () => {
    const claude = renderToStaticMarkup(<AgentQuota targetId="local" agent="claude" />)
    expect(claude).toContain('等待 Claude CLI 上报')
    expect(claude).toContain('暂无上报时间')
    expect(renderToStaticMarkup(<AgentQuota targetId="local" agent="pi" />)).toBe('')
  })

  it('Claude 仅上报周额度时仍显示 5 小时窗口的缺失状态', () => {
    state.claudeRateLimits.local = pickClaudeSnapshot({ rateLimits: {
      limitId: 'claude-cli-usage', secondary: { usedPercent: 3, windowDurationMins: 10_080 },
    } })!
    const html = renderToStaticMarkup(<AgentQuota targetId="local" agent="claude" />)
    expect(html).toContain('5 小时')
    expect(html).toContain('暂无额度数据')
    expect(html).toContain('剩余 97%')
  })

  it('同一目标的 Codex 和 Claude 各自显示剩余额度，pi 提供用量入口', () => {
    state.agentSettings = { defaultAgent: 'pi', agents: {} }
    state.rateLimits.local = {
      snapshot: pickSnapshot({ rateLimits: {
        primary: { usedPercent: 32, windowDurationMins: 300 },
        secondary: { usedPercent: 12, windowDurationMins: 10080 },
      } }),
      account: null, loading: false, error: null, updatedAt: null,
    }
    const claude = pickSnapshot({ rateLimits: { primary: { usedPercent: 56 } } })
    if (!claude) throw new Error('缺少 Claude 限额样例')
    state.claudeRateLimits.local = claude

    const html = renderToStaticMarkup(<TargetRateLimits targetId="local" targetName="本机" available />)
    expect(html).toContain('Codex 剩余 5h 68% · 周 88%')
    expect(html).toContain('Claude 上报剩余 44%')
    expect(html).toContain('查看 Pi 用量详情')
    const remote = renderToStaticMarkup(<TargetRateLimits targetId="remote" targetName="远端" available />)
    expect(remote).toContain('Codex 额度详情')
    expect(remote).toContain('Claude 额度详情')
    expect(remote).not.toContain('剩余')
  })

  it('仅启用 pi 的目标不会显示其他 CLI 缓存的额度', () => {
    state.agentSettings = { defaultAgent: 'pi', agents: { remote: { codex: { enabled: false }, claude: { enabled: false } } } }
    state.rateLimits.remote = {
      snapshot: pickSnapshot({ rateLimits: { secondary: { usedPercent: 29 } } }),
      account: null, loading: false, error: null, updatedAt: null,
    }

    const html = renderToStaticMarkup(<TargetRateLimits targetId="remote" targetName="远端" available />)
    expect(html).toContain('查看 Pi 用量详情')
    expect(html).not.toMatch(/Codex|Claude|剩余/)
  })

  it('单窗口详情按剩余值画进度条，保留按用量判断的警告色', () => {
    state.rateLimits.local = {
      snapshot: pickSnapshot({ rateLimits: { secondary: { usedPercent: 81 } } }),
      account: null, loading: false, error: null, updatedAt: null,
    }

    const details = renderToStaticMarkup(<RateLimitDetails targetId="local" available />)
    expect(details).toContain('每周')
    expect(details).toContain('最低剩余 19%')
    expect(details).toContain('width:19%;background:var(--color-qn-warn)')
    expect(details).not.toContain('5 小时')
  })

  it('较新的读数标出剩余时间和用量预测，缓存过久、触顶或没有重置时间时不预测', () => {
    const now = Date.now()
    const window = { usedPercent: 60, windowDurationMins: 300, resetsAt: now / 1000 + 3 * 3600 }
    const render = () => renderToStaticMarkup(<RateLimitDetails targetId="local" available />)
    const live = (primary: object, extra: object = {}) => {
      state.rateLimits.local = {
        snapshot: pickSnapshot({ rateLimits: { primary, ...extra } }), account: null, loading: false, error: null, updatedAt: now,
      }
    }
    live(window)
    expect(render()).toContain('剩余时间 60%')
    expect(render()).toMatch(/class="qn-bar-time" style="left:(?:60|59\.9)/)
    expect(render()).toMatch(/data-pace="fast">按目前用量约 1 小时 (?:20|19) 分后用完/)
    live({ ...window, usedPercent: 10 })
    expect(render()).toContain('按目前用量可用到重置')
    live(window, { rateLimitReachedType: 'rate_limit_reached' })
    expect(render()).not.toContain('按目前用量')
    live({ ...window, resetsAt: null })
    expect(render()).not.toMatch(/剩余时间|按目前用量/)
    delete state.rateLimits.local
    const cache = (minutesAgo: number) => {
      state.quotaReadings = { 'codex:local': { snapshot: pickSnapshot({ primary: window })!, updatedAt: now - minutesAgo * 60_000 } }
    }
    cache(5)
    expect(render()).toContain('剩余时间 60%')
    expect(render()).toContain('按目前用量约')
    cache(31)
    expect(render()).toContain('最低剩余 40%')
    expect(render()).not.toMatch(/剩余时间|按目前用量/)
  })

  it('无额度数据时已连接目标仍可打开 Codex 额度详情并刷新', () => {
    state.rateLimits.local = {
      snapshot: null, account: null, loading: false, error: '读取额度失败', updatedAt: null,
    }

    expect(renderToStaticMarkup(<TargetRateLimits targetId="local" targetName="本机" available={false} />)).toBe('')
    expect(renderToStaticMarkup(<TargetRateLimits targetId="local" targetName="本机" available />)).toContain('Codex 额度详情')
    const details = renderToStaticMarkup(<RateLimitDetails targetId="local" available />)
    expect(details).toContain('读取额度失败')
    expect(details).toContain('>刷新</button>')
  })

  it('手动刷新 Claude 只读已有会话，Codex 仍可显式打开', async () => {
    state.agentSettings = { defaultAgent: 'pi', agents: {} }
    const claude = pickSnapshot({ rateLimits: { primary: { usedPercent: 75 } } })
    if (!claude) throw new Error('缺少 Claude 限额样例')
    state.claudeRateLimits.remote = claude
    state.sessions['claude:remote'] = { opened: true }
    state.refreshClaudeRateLimits.mockResolvedValueOnce(true).mockResolvedValueOnce(true)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const root = createRoot(host)
    async function click(label: string) {
      const button = [...host.querySelectorAll('button')].find((item) => item.getAttribute('aria-label') === label || item.textContent === label)
      if (!button) throw new Error(`缺少按钮 ${label}`)
      await act(async () => { button.click() })
    }

    try {
      await act(() => root.render(<TargetRateLimits targetId="remote" targetName="远端" available />))
      await click('Claude 额度详情，上报剩余 25%')
      expect(host.querySelector('[aria-label="远端 · Claude 用量"]')?.textContent).toContain('上报剩余 25%')
      expect(state.refreshClaudeRateLimits).toHaveBeenCalledExactlyOnceWith('remote', 'detail')
      await click('刷新')
      expect(state.refreshClaudeRateLimits).toHaveBeenLastCalledWith('remote', 'manual')
      await click('关闭')
      await click('Codex 额度详情')
      expect(host.querySelector('[aria-label="远端 · Codex 用量"]')).toBeTruthy()
      expect(state.ensureOpen).not.toHaveBeenCalled()
      expect(state.refreshRateLimits).not.toHaveBeenCalled()

      state.ensureOpen.mockImplementationOnce(async () => {
        state.sessions['codex:remote'] = { opened: true }
        return true
      })
      await click('刷新')
      expect(state.ensureOpen).toHaveBeenCalledExactlyOnceWith('remote', 'codex')
      expect(state.refreshRateLimits).toHaveBeenCalledExactlyOnceWith('remote', 'manual')

      await click('刷新')
      expect(state.ensureOpen).toHaveBeenCalledTimes(1)
      expect(state.refreshRateLimits).toHaveBeenCalledTimes(2)
    } finally {
      await act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })

  it.each([
    [19, '19 天'],
    [23, '19 天（最长 23 天）'],
    [null, '19 天'],
  ] as const)('对话额度详情展示 Codex 账号总用量，最长为 %s 时连续使用显示 %s', (longestStreakDays, streak) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 10, 27, 12))
    state.sessions['codex:local'] = { opened: true }
    state.rateLimits.local = {
      snapshot: null, account: null, updatedAt: null, loading: false, error: null,
      usageUpdatedAt: new Date(2026, 10, 27, 11, 45, 12).getTime(),
      usage: pickAccountUsage({
        summary: { lifetimeTokens: 18_640_000, peakDailyTokens: 452_000, currentStreakDays: 19, longestStreakDays },
        dailyUsageBuckets: [{ startDate: '2026-11-26', tokens: 100_000 }, { startDate: '2026-11-27', tokens: 20_000 }],
      }),
    }
    const html = renderToStaticMarkup(<AgentQuota targetId="local" agent="codex" showUsage />)
    expect(html).toContain('账号总用量')
    expect(html).toContain('11:45:12')
    expect(html).toContain('<dt>账号今日用量</dt><dd>2万 tokens</dd>')
    expect(html).toContain('1864万 tokens')
    expect(html).toContain('12万 tokens')
    expect(html).toContain('45.2万 tokens')
    expect(html).toContain(`<dt>连续使用</dt><dd>${streak}</dd>`)
    expect(html).toContain('近 2 天每日用量：11-26 10万, 11-27 2万')
  })

  it.each(['claude', 'pi'] as const)('对话用量详情读取并刷新 %s 的 ccusage 报表', async (agent) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 2, 12))
    const desktop: Connection = {
      id: 'paired', name: 'Desktop', desktopName: 'Desktop', host: 'example.invalid', port: 38500,
      fp: 'test', token: 'test', createdAt: Date.now(),
    }
    state.activeId = desktop.id
    state.connections = [desktop]
    state.targetStates = { remote: { state: 'ready' } }
    const daily = { date: '2026-12-02', totalTokens: 41, inputTokens: 30, outputTokens: 11, cacheReadTokens: 0, cacheCreationTokens: 0 }
    const report = { source: 'ccusage', readAt: Date.now(), daily: [daily] }
    const rpc = vi.fn().mockResolvedValueOnce({ [agent]: report })
      .mockResolvedValueOnce({ [agent]: { ...report, daily: [{ ...daily, totalTokens: 87 }] } })
    setGateway({ rpc: (conn: Connection, method: string, params: unknown) =>
      method === 'server.req' ? Promise.resolve({ status: 'configured' }) : rpc(conn, method, params) } as unknown as Gateway)
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      await act(() => root.render(<AgentQuota targetId="remote" agent={agent} showUsage />))
      expect(rpc).toHaveBeenLastCalledWith(desktop, 'usageReports.list', { targetId: 'remote', agent, preferLive: true, timeZone: expect.any(String) })
      const history = host.querySelector('[aria-label="目标机历史用量"]')
      expect(history?.textContent).toContain('来源 ccusage')
      expect(history?.textContent).toContain('目标机今日用量41tokens')
      const button = [...host.querySelectorAll('button')].find((item) => item.textContent === '刷新')
      await act(() => button?.click())
      expect(rpc).toHaveBeenLastCalledWith(desktop, 'usageReports.list', { targetId: 'remote', agent, preferLive: true, refresh: true, timeZone: expect.any(String) })
      expect(history?.textContent).toContain('目标机今日用量87tokens')
      expect(state.ensureOpen).not.toHaveBeenCalled()
    } finally {
      await act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })

  it('Codex 会话打开后才读取总用量，手动刷新同时重查 ccusage', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 2, 12))
    const desktop: Connection = {
      id: 'desktop', name: 'Desktop', desktopName: 'Desktop', host: 'example.invalid', port: 38500,
      fp: 'test', token: 'test', createdAt: Date.now(),
    }
    const day = { date: '2026-12-02', totalTokens: 50, inputTokens: 50, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 }
    let failReport!: (reason: Error) => void
    const pendingReport = new Promise<never>((_, reject) => { failReport = reject })
    const rpc = vi.fn().mockReturnValueOnce(pendingReport).mockResolvedValue({})
    setGateway({ rpc: (conn: Connection, method: string, params: unknown) =>
      method === 'server.req' ? Promise.resolve({ status: 'configured' }) : rpc(conn, method, params) } as unknown as Gateway)
    state.activeId = desktop.id
    state.connections = [desktop]
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      await act(() => root.render(<RateLimitDetails targetId="remote" available showUsage />))
      expect(host.textContent).toContain('正在读取历史用量…')
      expect(host.querySelector('[aria-label="Codex 总用量"]')).toBeNull()
      await act(() => failReport(new Error('offline')))
      expect(state.refreshAccountUsage).not.toHaveBeenCalled()
      expect(host.textContent).toContain('打开 Codex 后可查看')

      // 测试里的 useApp 不订阅变化，换 key 重新挂载来模拟会话打开后的重渲染。
      state.sessions['codex:remote'] = { opened: true }
      await act(() => root.render(<RateLimitDetails key="opened" targetId="remote" available showUsage />))
      expect(state.refreshAccountUsage).toHaveBeenCalledExactlyOnceWith('remote', 'automatic')

      rpc.mockResolvedValueOnce({ codex: { source: 'ccusage', readAt: Date.now(), daily: [day] } })
      const button = [...host.querySelectorAll('button')].find((item) => item.textContent === '刷新')
      await act(() => button?.click())
      expect(state.refreshRateLimits).toHaveBeenCalledExactlyOnceWith('remote', 'manual')
      expect(state.refreshAccountUsage).toHaveBeenCalledTimes(1)
      expect(rpc).toHaveBeenLastCalledWith(desktop, 'usageReports.list', { targetId: 'remote', agent: 'codex', preferLive: true, refresh: true, timeZone: expect.any(String) })
      // 有 ccusage 报表后只保留目标机历史用量。
      expect(host.querySelector('[aria-label="Codex 总用量"]')).toBeNull()
      const history = host.querySelector('[aria-label="目标机历史用量"]')
      expect(history?.textContent).toContain('来源 ccusage')
      expect(history?.textContent).toContain('目标机今日用量50tokens')
      await act(() => button?.click())
      expect(state.refreshAccountUsage).toHaveBeenNthCalledWith(2, 'remote', 'manual')
      expect(host.querySelector('[aria-label="目标机历史用量"]')).toBeNull()
    } finally {
      await act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })

  it.each([1, 4])('可用 %i 张重置卡时展示本地化明细，确认后才使用', async (count) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    state.sessions['codex:local'] = { opened: true }
    state.rateLimits.local = {
      snapshot: null, account: null, updatedAt: null, loading: false, error: null,
      resetCredits: pickResetCredits({ rateLimitResetCredits: {
        availableCount: count, credits: Array.from({ length: count }, (_, index) => ({
          id: `card-${index + 1}`, status: 'available', title: 'Full reset', expiresAt: null,
          description: "Thanks for using Codex! You've been granted one free rate limit reset.",
        })),
      } }),
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    const click = async (label: string) => {
      const button = [...host.querySelectorAll('button')].find((item) => item.textContent === label)
      if (!button) throw new Error(`缺少按钮 ${label}`)
      await act(() => button.click())
    }
    try {
      await act(() => root.render(<RateLimitDetails targetId="local" available />))
      expect(host.textContent).toContain(`可用 ${count} 张`)
      const toggle = host.querySelector<HTMLButtonElement>('section[aria-label="重置卡"] button[aria-expanded]')
      if (count > 1) {
        expect(toggle?.getAttribute('aria-expanded')).toBe('false')
        expect(host.textContent).not.toContain('完全重置')
        await act(() => toggle!.click())
        expect(toggle?.getAttribute('aria-expanded')).toBe('true')
      } else {
        expect(toggle).toBeNull()
      }
      expect(host.textContent).toContain('完全重置')
      expect(host.textContent).toContain('感谢使用 Codex！你获得了一次免费重置额度的机会。')
      expect(host.textContent).not.toContain('Full reset')
      await click('使用')
      expect(host.querySelector('[aria-label="使用重置卡？"]')?.textContent).toContain('完全重置')
      await click('关闭')
      expect(state.consumeResetCredit).not.toHaveBeenCalled()
      await click('使用')
      await click('确认使用')
      expect(state.consumeResetCredit).toHaveBeenCalledExactlyOnceWith('local', 'card-1')
      if (toggle) {
        await act(() => toggle.click())
        expect(toggle.getAttribute('aria-expanded')).toBe('false')
        expect(host.textContent).not.toContain('完全重置')
      }
    } finally {
      await act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })
})
