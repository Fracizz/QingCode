// @vitest-environment jsdom
import { formatReset, pickClaudeSnapshot, pickSnapshot } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LOCAL_TARGET } from '../../../../shared/backendApi'
import { call } from '../../lib/backend'
import { useCodex } from '../../store/codex'
import { quotaReadingKey, useRateLimits } from '../../store/rateLimits'
import { useTargets } from '../../store/targets'
import { UsageReportsSection } from './UsageReportsSection'
import { useSettings } from './settingsStore'

vi.mock('../../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/backend')>(),
  call: vi.fn(),
}))

it('额度跟随目标和 Agent，离线可看缓存，刷新额度不重读报表', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 30, 12))
  const previousTargets = useTargets.getState()
  const previousSettings = useSettings.getState()
  const previousLimits = useRateLimits.getState()
  const previousCodex = useCodex.getState()
  const remote = { id: 'remote', kind: 'ssh', name: '远程主机', host: 'example.test', port: 22, username: 'dev', auth: { kind: 'agent' } } as const
  const now = Date.now()
  const resetsAt = Math.floor(now / 1000) + 3600
  const window = { windowDurationMins: 300, resetsAt }
  const claude = pickClaudeSnapshot({ rateLimits: {
    limitId: 'claude-statusline', primary: { ...window, usedPercent: 18 },
  } })!
  const codex = pickSnapshot({ rateLimits: { primary: { ...window, usedPercent: 43 } } })!
  const refresh = vi.fn().mockResolvedValue(undefined)
  const ensureOpen = vi.fn().mockResolvedValue(true)
  vi.mocked(call).mockImplementation(async (method) => method === 'usageReports.list' ? {} : null)
  useTargets.setState({ targets: [LOCAL_TARGET, remote], selectedId: 'local', states: { remote: { id: 'remote', state: 'ready' } } })
  useSettings.setState({ loaded: true })
  useCodex.setState({ ensureOpen, sessions: {} })
  useRateLimits.setState({ refresh, byTarget: {}, byAgent: {}, quotaReadings: {
    [quotaReadingKey('local', 'claude', undefined)]: { snapshot: claude, updatedAt: now },
    [quotaReadingKey('remote', 'codex', undefined)]: { snapshot: codex, updatedAt: now },
  } })

  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const quota = () => host.querySelector<HTMLElement>('section[aria-label="订阅额度"]')!
  const refreshButton = () => [...quota().querySelectorAll('button')].find((button) => button.textContent?.trim() === '刷新额度')!
  async function select(label: string, option: string) {
    const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    const choice = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((item) => item.textContent === option)!
    await act(async () => choice.click())
  }

  try {
    await act(async () => root.render(<UsageReportsSection visible={() => true} />))
    expect(quota().textContent).toContain('剩余 82%')
    expect(quota().textContent).toContain('上次读取')
    expect(quota().textContent).toContain(formatReset(resetsAt, now))
    expect(refreshButton().disabled).toBe(true)
    expect(ensureOpen).not.toHaveBeenCalled()

    await select('目标机', remote.name)
    expect(quota().textContent).not.toContain('剩余 82%')
    expect(refreshButton().disabled).toBe(true)
    await select('智能体', 'Codex')
    expect(quota().textContent).toContain('剩余 57%')
    expect(quota().textContent).not.toContain('剩余 82%')
    expect(ensureOpen).not.toHaveBeenCalled()
    expect(call).toHaveBeenCalledWith('usageReports.read', { targetId: 'remote', agent: 'codex', timeZone: expect.any(String) })

    vi.mocked(call).mockClear()
    await act(async () => refreshButton().click())
    expect(ensureOpen).toHaveBeenCalledExactlyOnceWith('remote', 'codex')
    expect(refresh).toHaveBeenCalledExactlyOnceWith('remote', 'codex', 'manual')
    expect(call).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
    useTargets.setState(previousTargets, true)
    useSettings.setState(previousSettings, true)
    useRateLimits.setState(previousLimits, true)
    useCodex.setState(previousCodex, true)
    vi.mocked(call).mockReset()
    if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
