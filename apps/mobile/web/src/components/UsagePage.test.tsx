// @vitest-environment jsdom
import { addEnglishMessages, QUOTA_ACTIVITY_EVENT, CodexRpc, emptySnapshot, emptyState, pickAccountUsage, pickResetCredits, setLocale, t, toModelOptions } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import shared from '../../../../../packages/codex-client/src/i18n/shared.en'
import { BrowserGateway } from '../browserGateway'
import { GatewayClient, setGateway, type Gateway } from '../client'
import { NativeCallbacks, NativeClient } from '../native'
import mobile from '../i18n/mobile.en'
import { useApp } from '../store'
import { MobileCodexTransport } from '../transport'
import type { DirectTarget, SshTarget, TargetState } from '../types'
import { ModelPicker } from './ModelSheet'
import { UsageHome } from './UsagePage'

const initial = useApp.getState()
const dialogPrototype = HTMLDialogElement.prototype
const dialogMethods = {
  showModal(this: HTMLDialogElement) { this.open = true },
  close(this: HTMLDialogElement) { this.open = false },
}
const dialogDescriptors = Object.getOwnPropertyDescriptors(dialogPrototype)

beforeEach(() => {
  for (const [name, value] of Object.entries(dialogMethods)) {
    Object.defineProperty(dialogPrototype, name, { configurable: true, value })
  }
})

afterEach(() => {
  setLocale('zh')
  useApp.setState(initial)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const name of Object.keys(dialogMethods)) {
    const descriptor = dialogDescriptors[name as keyof typeof dialogMethods]
    if (descriptor) Object.defineProperty(dialogPrototype, name, descriptor)
    else Reflect.deleteProperty(dialogPrototype, name)
  }
})

async function selectUsageAgent(host: HTMLElement, label: string) {
  const button = [...host.querySelectorAll('.qn-segment button')].find((item) => item.textContent === label) as HTMLButtonElement
  await act(() => button.click())
  expect(button.getAttribute('aria-pressed')).toBe('true')
  expect(host.querySelectorAll('.qn-usage-card')).toHaveLength(1)
  expect(host.querySelector('.qn-usage-card')?.getAttribute('aria-label')).toBe(label)
}

it('账户节点改名后，用量卡片、详情和离线缓存都跟随名单，远端仍显示自己的名称', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const conn = { id: 'node-a', accountNode: 'a', name: '开发机', desktopName: '开发机', host: 'test', port: 1, fp: 'test', createdAt: 0 }
  const targets = [
    { id: 'local', kind: 'local', name: 'DESKTOP-OLD' } as const,
    { id: 'ssh', kind: 'ssh', name: '构建机', host: 'test', port: 22, username: 'dev', auth: { kind: 'agent' } } as const,
  ]
  useApp.setState({ activeId: conn.id, connections: [conn], cachedQuotaTargets: targets, loadTargets: vi.fn(), loadAgentSettings: vi.fn() })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<UsageHome />))
    expect([...host.querySelectorAll('.qn-usage-host-name')].map((el) => el.textContent)).toEqual(['开发机', '构建机'])
    await act(() => useApp.setState({ targets, connections: [{ ...conn, name: '工作站' }] }))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="查看 工作站 的用量"]')!.click())
    expect(host.textContent).toContain('工作站')
    expect(host.textContent).not.toContain('DESKTOP-OLD')
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it('主机详情每次打开选中该主机默认 Agent，切换和刷新不启动其他 Agent', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const ensureOpen = vi.fn()
  useApp.setState({
    activeId: 'usage-default', eventsConnected: true, targets: [{ id: 'local', kind: 'local', name: '本机' }],
    agentSettings: { defaultAgent: 'codex', defaultAgents: { local: 'claude' }, agents: {} },
    loadTargets: vi.fn(), loadAgentSettings: vi.fn(), ensureOpen,
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const open = () => act(() => host.querySelector<HTMLButtonElement>('.qn-usage-host-open')!.click())
  const selected = () => host.querySelector('.qn-segment [aria-pressed="true"]')?.textContent
  try {
    await act(() => root.render(<UsageHome />))
    await open()
    expect(selected()).toBe('Claude')
    const sheet = host.querySelector<HTMLDialogElement>('dialog[aria-label="本机"]')!
    expect(sheet.dataset.placement).toBe('bottom')
    expect(sheet.open).toBe(true)
    await pullToRefresh(sheet.querySelector('main')!)
    expect(sheet.open).toBe(true)
    expect(ensureOpen).not.toHaveBeenCalled()
    await selectUsageAgent(host, 'Pi')
    await act(() => sheet.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
    await open()
    expect(selected()).toBe('Claude')
    await act(() => useApp.setState({ agentSettings: { defaultAgent: 'pi', agents: {} } }))
    expect(selected()).toBe('Pi')
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it.each([false, true])('手机读取历史报表，仅在确认缺少 ccusage 时给 Claude 和 pi 提示（%s）', async (missing) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 1, 12))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const desktop = {
    id: 'reports-desktop', name: 'Desktop', host: 'example.invalid', port: 38500,
    fp: 'test', token: 'test', desktopName: 'Desktop', createdAt: Date.now(),
  }
  const target: SshTarget = { id: 'reports-target', kind: 'ssh', name: 'Remote', host: 'example.invalid', port: 22, username: 'user', auth: { kind: 'agent' } }
  const day = { date: '2026-12-01', inputTokens: 12, outputTokens: 4, cacheReadTokens: 10, cacheCreationTokens: 1, totalTokens: 27 }
  const report = { importedAt: Date.now(), daily: [
    { ...day, date: '2026-11-15', inputTokens: 20, totalTokens: 35 }, day,
  ] }
  const reports = missing ? { codex: report, claude: report, ccusageMissing: true }
    : { codex: report, claude: report, pi: { source: 'ccusage', readAt: Date.now(), daily: [day] } }
  const rpc = vi.fn().mockResolvedValue(reports)
  setGateway({ rpc } as unknown as Gateway)
  useApp.setState({
    activeId: desktop.id, eventsConnected: true, connections: [desktop], targets: [target],
    targetStates: missing ? { [target.id]: { id: target.id, state: 'ready' } } : {},
    agentSettings: { defaultAgent: 'codex', agents: {} },
    loadTargets: vi.fn().mockResolvedValue(undefined), loadAgentSettings: vi.fn().mockResolvedValue(undefined),
    ensureOpen: vi.fn().mockResolvedValue(false),
    rateLimits: { [target.id]: {
      snapshot: null, account: null, loading: false, error: null, updatedAt: null,
      usage: pickAccountUsage({
        summary: { currentStreakDays: 19, longestStreakDays: 19 },
        dailyUsageBuckets: [{ startDate: '2026-11-30', tokens: 7 }],
      }),
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<UsageHome />))
    await act(() => host.querySelector<HTMLButtonElement>('.qn-usage-host-open')!.click())
    expect(rpc).toHaveBeenCalledWith(desktop, 'usageReports.list', { targetId: target.id, agent: 'codex', preferLive: true, timeZone: expect.any(String) })
    const today = [...host.querySelectorAll('.qn-usage-card[aria-label="Codex"] .qn-usage-stat')]
      .find((tile) => tile.querySelector('dt')?.textContent === '目标机今日用量')
    expect(today?.textContent).toContain('27tokens')
    expect(today?.closest('section')?.textContent).toContain('来源 ccusage 导入报表')
    expect(host.textContent).not.toContain('账号总用量')
    expect(host.textContent).not.toContain('连续使用')
    const codex = host.querySelector('.qn-usage-card[aria-label="Codex"] [aria-label="目标机历史用量"]')!
    const range = [...codex.querySelectorAll('button')].find((item) => item.textContent === '近 30 天')!
    await act(() => range.click())
    expect(range.getAttribute('aria-pressed')).toBe('true')
    expect(codex.textContent).toContain('近 30 天合计62tokens')
    expect(codex.textContent).toContain('输入 token32')
    // 有分类图时不再重复画每日总量图。
    expect(codex.textContent).not.toContain('每日用量')
    const calendar = codex.querySelector('figure[aria-label="用量日历"]')!
    const stack = codex.querySelector('figure[aria-label="每日分类用量"]')!
    expect(calendar.querySelectorAll('button')).toHaveLength(30)
    expect(stack.querySelectorAll('button')).toHaveLength(30)
    const bar = stack.querySelector<HTMLButtonElement>('button[aria-label^="11/15 · 35 tokens"]')!
    await act(() => bar.click())
    expect(calendar.querySelector('button[aria-pressed="true"]')?.getAttribute('aria-label')).toBe('11/15 · 35 tokens')
    expect(bar.getAttribute('aria-label')).toContain('未缓存输入 20')
    expect(rpc.mock.calls.filter(([, method]) => method === 'usageReports.list')).toHaveLength(1)
    if (missing) {
      rpc.mockResolvedValue({ codex: { source: 'ccusage', readAt: Date.now(), daily: [{ ...day, totalTokens: 50 }] } })
      await pullToRefresh(host.querySelector('.qn-usage-detail')!)
      expect(rpc).toHaveBeenLastCalledWith(desktop, 'usageReports.list', { targetId: target.id, agent: 'codex', preferLive: true, refresh: true, timeZone: expect.any(String) })
      expect(today?.textContent).toContain('50tokens')
      expect(codex.textContent).toContain('来源 ccusage')
      expect(codex.textContent).not.toContain('导入报表')
      rpc.mockResolvedValue(reports)
    }
    for (const agent of ['Claude', 'Pi', 'Codex']) {
      await selectUsageAgent(host, agent)
      expect(rpc).toHaveBeenLastCalledWith(desktop, 'usageReports.list', expect.objectContaining({ agent: agent.toLowerCase() }))
      const card = host.querySelector(`.qn-usage-card[aria-label="${agent}"]`)
      expect(card?.textContent).toContain('目标机历史用量')
      if (!missing || agent !== 'Pi') expect(card?.textContent).toContain('27tokens')
      if (missing && agent !== 'Codex') expect(card?.textContent).toContain(`建议优先安装 ccusage，查看 ${agent} 的历史用量`)
      else expect(card?.textContent).not.toContain('建议优先安装 ccusage')
      if (agent === 'Claude') expect(card?.textContent).toContain('来源 ccusage 导入报表')
      if (!missing && agent === 'Pi') expect(card?.textContent).toContain('读取时间')
    }
  } finally {
    await act(() => root.unmount())
    host.remove()
    setGateway(null)
  }
})

it.each(['Web', 'Android'])('%s 本机详情按查看时区读取主机报表，只显示 ccusage，不读取或展示账号总用量', async (platform) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 25, 19, 9, 8))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const desktop = {
    id: 'usage-local-' + platform, name: 'Desktop', desktopName: 'Desktop', host: 'example.invalid', port: 38500,
    fp: 'test', token: 'test', createdAt: Date.now(),
  }
  const day = { date: '2026-12-25', inputTokens: 5984140, outputTokens: 929303, cacheReadTokens: 345245670, cacheCreationTokens: 0, totalTokens: 352159113 }
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const report = { source: 'ccusage', readAt: Date.now(), timeZone, daily: [day] }
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  const rpc = vi.fn(async (_request: unknown): Promise<unknown> => {
    await pending
    return { ok: true, result: { codex: report } }
  })
  const respond = (request: { method: string }) => request.method === 'server.req'
    ? Promise.resolve({ ok: true, result: { status: 'loggedIn', method: 'ChatGPT', email: 'mobile@example.test' } })
    : rpc(request)
  if (platform === 'Web') {
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => Response.json(await respond(JSON.parse(String(init.body)))))
    setGateway(new BrowserGateway(new URL('https://example.invalid')))
  } else {
    const hub = new NativeCallbacks()
    setGateway(new GatewayClient(new NativeClient({
      request(json) {
        const { id, method, params } = JSON.parse(json)
        if (method !== 'rpc') throw new Error(method)
        void respond(params).then((result) => hub.deliver(JSON.stringify({ id, ok: true, result })))
        return '{"queued":true}'
      },
    }, hub)))
  }
  const refreshAccountUsage = vi.fn().mockResolvedValue(undefined)
  const transport = new MobileCodexTransport('local', async () => undefined, 'codex')
  const codex = new CodexRpc(transport)
  useApp.setState({
    activeId: desktop.id, eventsConnected: true, connections: [desktop],
    targets: [{ id: 'local', name: '本机', kind: 'local' }],
    refreshAccountUsage, refreshRateLimits: vi.fn().mockResolvedValue(undefined),
    sessions: { 'codex:local': {
      key: 'codex:local', targetId: 'local', agent: 'codex', rpc: codex, transport, state: emptyState(), opened: true, opening: false,
      openError: null, lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
    } },
    loadTargets: vi.fn().mockResolvedValue(undefined), loadAgentSettings: vi.fn().mockResolvedValue(undefined),
    rateLimits: { local: {
      snapshot: null, account: null, loading: false, error: null, updatedAt: Date.now(),
      usageUpdatedAt: new Date(2026, 11, 25, 18, 56, 18).getTime(),
      usage: pickAccountUsage({ summary: {}, dailyUsageBuckets: [{ startDate: day.date, tokens: 29194700 }] }),
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<UsageHome />))
    await act(() => host.querySelector<HTMLButtonElement>('.qn-usage-host-open')!.click())
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ method: 'usageReports.list', params: { targetId: 'local', agent: 'codex', preferLive: true, timeZone } }))
    expect(host.textContent).toContain('正在读取历史用量…')
    expect(host.textContent).not.toContain('2919.47万')
    await act(() => finish())
    const card = host.querySelector('.qn-usage-card[aria-label="Codex"]')!
    expect([...card.querySelectorAll('h2')].map((node) => node.textContent)).toEqual(['额度', '目标机历史用量'])
    const email = card.querySelector<HTMLButtonElement>('button[aria-label="显示邮箱"]')!
    expect(email.textContent).toBe('m***@example.test')
    expect(card.innerHTML).not.toContain('mobile@example.test')
    await act(() => email.click())
    expect(email.textContent).toBe('mobile@example.test')
    await act(() => email.click())
    expect(email.textContent).toBe('m***@example.test')
    expect([...card.querySelectorAll('.qn-usage-stat-today')].map((node) => node.textContent))
      .toEqual(['目标机今日用量3.52亿tokens'])
    const metadata = card.querySelector('.qn-usage-metadata')!
    expect([...metadata.querySelectorAll('dt')].map((node) => node.textContent)).toEqual(['记录范围', '读取时间', '统计时区'])
    expect(metadata.textContent).toContain(timeZone)
    expect(card.textContent).not.toContain('18:56:18')
    expect(refreshAccountUsage).not.toHaveBeenCalled()

    // 空报表和缺少报表有不同含义。只有后者才回退到账号。
    rpc.mockResolvedValueOnce({ ok: true, result: { codex: { ...report, daily: [] } } })
    await pullToRefresh(host.querySelector('.qn-usage-detail')!)
    expect(card.textContent).toContain('报表中没有用量记录')
    expect(card.querySelector('.qn-usage-metadata')?.textContent).not.toContain('记录范围')
    expect(card.querySelector('.qn-usage-metadata')?.textContent).toContain(timeZone)
    expect(card.textContent).not.toContain('账号总用量')
    expect(refreshAccountUsage).not.toHaveBeenCalled()
    vi.advanceTimersByTime(6000)
    rpc.mockResolvedValueOnce({ ok: true, result: {} })
    await pullToRefresh(host.querySelector('.qn-usage-detail')!)
    expect(card.textContent).toContain('账号今日用量2919.47万tokens')
    expect(card.textContent).toContain('18:56:18')
    expect(card.textContent).not.toContain('目标机历史用量')
    expect(refreshAccountUsage).toHaveBeenCalledExactlyOnceWith('local', 'manual')
    for (const [daily, text] of [
      [[], '暂无记录'],
      [[{ date: day.date, tokens: 0 }], '0tokens'],
    ] as const) {
      await act(() => useApp.setState((state) => {
        const entry = state.rateLimits.local!
        return { rateLimits: { local: { ...entry, usage: { ...entry.usage!, daily: [...daily] } } } }
      }))
      expect(card.querySelector('.qn-usage-stat-today dd')?.textContent).toBe(text)
    }
  } finally {
    await act(() => root.unmount())
    codex.dispose()
    host.remove()
    setGateway(null)
  }
})

it('启动时网关离线也能打开缓存的主机额度详情', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const snapshot = { ...emptySnapshot(), primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: null } }
  const loadTargets = vi.fn()
  useApp.setState({
    activeId: 'offline', eventsConnected: false, targets: [], loadTargets,
    cachedQuotaTargets: [{ id: 'local', kind: 'local', name: '本机' }],
    quotaReadings: { 'codex:local': { snapshot, updatedAt: Date.now() - 60_000 } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<UsageHome />))
    expect(host.textContent).toContain('剩余 58%')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-usage-host-open')!.click())
    expect(host.textContent).toContain('主机未连接，显示的是上次读取的数据。')
    expect(host.textContent).toContain('上次读取：')
    expect(loadTargets).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it.each([
  ['zh', '请在运行 Codex 的设备上执行 codex login，使用 ChatGPT 账号登录后查看额度。', '请在运行 Codex 的设备上执行 codex login，使用 ChatGPT 账号登录后查看总用量。'],
  ['en', 'Run codex login on the device running Codex and sign in with a ChatGPT account to view your quota.', 'Run codex login on the device running Codex and sign in with a ChatGPT account to view total usage.'],
] as const)('用量详情切换 Agent，并按 %s 显示数据状态', async (locale, quotaHint, usageHint) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  addEnglishMessages(shared)
  addEnglishMessages(mobile)
  setLocale(locale)
  useApp.setState({
    activeId: 'desktop',
    targets: [{ id: 'local', kind: 'local', name: 'Local' }],
    agentSettings: { defaultAgent: 'codex', agents: {} },
    claudeRateLimits: { local: {
      ...emptySnapshot(), limitId: 'claude-cli-usage', secondary: { usedPercent: 3, windowDurationMins: 10_080, resetsAt: null },
    } },
    rateLimits: { local: {
      snapshot: null, account: null, loading: false, updatedAt: null,
      error: 'chatgpt authentication required to read rate limits',
      usageError: 'ChatGPT authentication required to read token usage.',
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<UsageHome />))
    expect([...host.querySelectorAll('.qn-usage-meter-name')].map((node) => node.textContent)).toEqual(['Codex', 'Claude', 'Pi'])
    expect(host.querySelector('.qn-usage-meter:last-child .qn-usage-meter-value')?.textContent).toBe(t('查看用量详情'))
    // 主机卡片直接列出每个额度窗口的剩余比例。
    const windows = host.querySelectorAll('.qn-usage-meter-window')
    expect(windows).toHaveLength(1)
    expect(windows[0]!.firstElementChild?.textContent).toBe(t('每周'))
    expect(windows[0]!.querySelector('.qn-usage-meter-percent')?.textContent).toContain('97%')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-usage-host-open')!.click())
    const cards = [...host.querySelectorAll('.qn-usage-card')]
    expect(cards.map((card) => card.getAttribute('aria-label'))).toEqual(['Codex'])
    expect(cards.map((card) => [...card.querySelectorAll('.qn-agent-tag')].map((node) => node.textContent))).toEqual([['Codex']])
    const codexCard = host.querySelector('.qn-usage-card[aria-label="Codex"]')!
    expect([...codexCard.querySelectorAll('h2')].map((node) => node.textContent)).toEqual([t('额度'), t('账号总用量')])
    expect([...codexCard.querySelectorAll('.qn-usage-error')].map((node) => node.textContent)).toEqual([quotaHint, usageHint])
    expect(codexCard.querySelector('h3')?.textContent).toBe(t('账户'))
    await selectUsageAgent(host, 'Claude')
    const claudeCard = host.querySelector('.qn-usage-card[aria-label="Claude"]')!
    expect([...claudeCard.querySelectorAll('.qn-usage-window-label')].map((node) => node.textContent)).toEqual([t('5 小时'), t('每周')])
    expect(claudeCard.querySelector('.qn-usage-window')?.textContent).toContain(t('暂无额度数据'))
    expect(claudeCard.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('97')

    await act(() => useApp.setState({
      agentSettings: { defaultAgent: 'pi', agents: { local: { codex: { enabled: false }, claude: { enabled: false } } } },
    }))
    expect(host.querySelectorAll('.qn-usage-card')).toHaveLength(1)
    const piCard = host.querySelector('.qn-usage-card[aria-label="Pi"]')!
    expect(piCard.querySelector('.qn-usage-empty-text')?.textContent).toBe(t('打开使用 OpenCode Go 的 pi 对话后，可在此查看额度。'))
    expect(piCard.querySelector('[role="meter"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it('模型弹层只显示模型设置，Codex 重置卡在用量详情中经确认后使用', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const targetId = 'local'
  const key = `codex:${targetId}`
  const transport = new MobileCodexTransport(targetId, async () => undefined, 'codex')
  const rpc = new CodexRpc(transport)
  const consumeResetCredit = vi.fn().mockResolvedValue(undefined)
  const refreshRateLimits = vi.fn().mockResolvedValue(undefined)
  const refreshAccountUsage = vi.fn().mockResolvedValue(undefined)
  const weekly = { usedPercent: 91, windowDurationMins: 10_080, resetsAt: Math.floor(Date.now() / 1000) + 3600 }
  useApp.setState({
    activeId: 'usage-reset-desktop', eventsConnected: true, targets: [{ id: targetId, kind: 'local', name: '本机' }],
    loadTargets: vi.fn().mockResolvedValue(undefined), loadAgentSettings: vi.fn().mockResolvedValue(undefined),
    loadModels: vi.fn().mockResolvedValue(undefined), consumeResetCredit, refreshRateLimits, refreshAccountUsage,
    sessions: { [key]: {
      key, targetId, agent: 'codex', rpc, transport, state: emptyState(), opened: true, opening: false,
      openError: null, lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
    } },
    models: { [key]: { models: toModelOptions([{ id: 'test-model', displayName: 'Test Model', isDefault: true }]), loading: false, error: null } },
    rateLimits: { [targetId]: {
      snapshot: { ...emptySnapshot(), secondary: weekly }, account: null, loading: false, error: null, updatedAt: null,
      resetCredits: pickResetCredits({ rateLimitResetCredits: {
        availableCount: 2, credits: [{ id: 'card-1', title: 'Full reset', status: 'available' }],
      } }),
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const button = (label: string) => [...host.querySelectorAll('button')].find((item) =>
    item.getAttribute('aria-label') === label || item.textContent?.trim() === label)
  const click = async (label: string) => {
    const target = button(label)
    expect(target).toBeDefined()
    await act(() => target!.click())
  }
  try {
    await act(() => root.render(<ModelPicker targetId={targetId} agent="codex" />))
    await click('选择模型与推理强度')
    const modelSheet = host.querySelector('dialog')
    expect(modelSheet?.querySelector('[role="option"]')?.textContent).toBe('Test Model')
    expect(modelSheet?.textContent).not.toMatch(/额度|重置卡|刷新/)

    await act(() => root.render(<UsageHome />))
    await click('查看 本机 的用量')
    const quota = host.querySelector('.qn-usage-card[aria-label="Codex"] .qn-usage-section')
    expect(quota?.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('9')
    expect(quota?.textContent).toContain('后重置')
    const toggle = quota?.querySelector<HTMLButtonElement>('[aria-expanded]')
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    await act(() => toggle!.click())
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    await click('使用')
    expect(host.querySelector('dialog[aria-label="使用重置卡？"]')).not.toBeNull()
    expect(consumeResetCredit).not.toHaveBeenCalled()
    await click('确认使用')
    expect(consumeResetCredit).toHaveBeenCalledExactlyOnceWith(targetId, 'card-1')

    await pullToRefresh(host.querySelector('.qn-usage-detail')!)
    expect(refreshRateLimits).toHaveBeenCalledWith(targetId, 'manual')
    expect(refreshAccountUsage).toHaveBeenCalledWith(targetId, 'manual')
    await act(() => useApp.setState({ eventsConnected: false }))
    expect(button('使用')?.disabled).toBe(true)
  } finally {
    await act(() => root.unmount())
    host.remove()
    rpc.dispose()
  }
})

it('用量卡片和详情均可发起目标连接，保留缓存并显示连接进度和失败原因', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const target: SshTarget = {
    id: 'remote', kind: 'ssh', name: '远程主机', host: '192.0.2.10', port: 22, username: 'user', auth: { kind: 'agent' },
  }
  const updateState = (state: TargetState, detail?: string) => {
    useApp.getState().handleGatewayEvent({ name: 'target.state', payload: { id: target.id, state, detail } })
  }
  const connect = vi.fn(async () => { updateState('connecting') })
  const refreshRateLimits = vi.fn()
  const ensureOpen = vi.fn()
  useApp.setState({
    activeId: 'usage-connect', eventsConnected: true, targets: [target], connect, refreshRateLimits, ensureOpen,
    loadTargets: vi.fn().mockResolvedValue(undefined), loadAgentSettings: vi.fn().mockResolvedValue(undefined),
    rateLimits: { [target.id]: {
      snapshot: { ...emptySnapshot(), primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: null } },
      account: null, loading: false, updatedAt: null, error: null,
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const connectButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="连接 远程主机"]')
  const detailConnect = () => host.querySelector<HTMLButtonElement>('.qn-note-action')
  try {
    await act(() => root.render(<UsageHome />))
    expect(host.textContent).toContain('剩余 70%')
    expect(host.querySelector('.qn-dot')?.getAttribute('data-tone')).toBe('muted')
    expect(host.querySelector('.qn-usage-host-open')?.previousElementSibling?.classList.contains('qn-dot')).toBe(true)
    await act(() => connectButton()!.click())
    expect(connect).toHaveBeenCalledExactlyOnceWith(target.id, {})
    expect(connectButton()).toBeNull()
    expect(host.querySelector('[role="status"]')?.textContent).toBe('连接中…')
    expect(host.querySelector('.qn-dot.animate-pulse')?.getAttribute('data-tone')).toBe('warn')
    expect(host.querySelector('.qn-usage-host')).not.toBeNull()

    await act(() => updateState('deploying'))
    expect(host.querySelector('[role="status"]')?.textContent).toBe('部署中…')
    await act(() => updateState('error', 'SSH 连接超时'))
    expect(host.querySelector('.qn-usage-error')?.textContent).toBe('SSH 连接超时')
    expect(host.querySelector('.qn-dot')?.getAttribute('data-tone')).toBe('danger')
    expect(connectButton()).not.toBeNull()

    await act(() => host.querySelector<HTMLButtonElement>('.qn-usage-host-open')!.click())
    expect(host.textContent).toContain('SSH 连接超时')
    expect(host.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('70')

    // 详情入口同样沿用 SSH 密码弹窗；取消后可继续查看缓存和重试。
    await act(() => useApp.setState({ targets: [{ ...target, auth: { kind: 'password' } }] }))
    await act(() => detailConnect()!.click())
    expect(useApp.getState().credential?.targetId).toBe(target.id)
    expect(connect).toHaveBeenCalledTimes(1)
    await act(() => useApp.getState().cancelCredentials())
    await act(() => useApp.setState({ targets: [target], eventsConnected: false }))
    expect(detailConnect()).toBeNull()
    await act(() => useApp.setState({ eventsConnected: true }))
    await act(() => detailConnect()!.click())
    expect(connect).toHaveBeenCalledTimes(2)
    expect(detailConnect()).toBeNull()
    expect(host.textContent).toContain('请在电脑上确认指纹')

    await act(() => updateState('ready'))
    expect(host.querySelector('.qn-note')).toBeNull()
    expect(host.querySelector('[role="meter"]')?.getAttribute('aria-valuenow')).toBe('70')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-usage-sheet button[aria-label="关闭"]')!.click())
    expect(connectButton()).toBeNull()
    expect(host.querySelector('.qn-usage-host-head > .qn-dot:first-child')).not.toBeNull()
    expect(host.textContent).toContain('剩余 70%')
    expect(host.querySelector('.qn-dot[aria-label="就绪"]')?.getAttribute('data-tone')).toBe('ok')
    await act(() => useApp.setState({ eventsConnected: false }))
    expect(host.querySelector('.qn-dot[aria-label="状态未知"]')?.getAttribute('data-tone')).toBe('muted')
    expect(host.textContent).toContain('剩余 70%')
    expect(refreshRateLimits).not.toHaveBeenCalled()
    expect(ensureOpen).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it('主机卡片和详情在进度条上标出剩余时间，详情给出用量预测', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const now = Date.now()
  useApp.setState({
    activeId: 'usage-pace', eventsConnected: true, targets: [{ id: 'local', kind: 'local', name: '本机' }],
    loadTargets: vi.fn().mockResolvedValue(undefined), loadAgentSettings: vi.fn().mockResolvedValue(undefined),
    refreshRateLimits: vi.fn(),
    rateLimits: { local: {
      snapshot: { ...emptySnapshot(), primary: { usedPercent: 60, windowDurationMins: 300, resetsAt: now / 1000 + 3 * 3600 } },
      account: null, loading: false, updatedAt: now, error: null,
    } },
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const tick = () => Math.round(parseFloat(host.querySelector<HTMLElement>('.qn-bar-time')!.style.left))
  try {
    await act(() => root.render(<UsageHome />))
    expect(tick()).toBe(60)
    await act(() => host.querySelector<HTMLButtonElement>('.qn-usage-host-open')!.click())
    expect(tick()).toBe(60)
    expect(host.querySelector('.qn-usage-window')?.textContent).toMatch(/已用 60%剩余时间 60%.*后重置.*按目前用量约 1 小时 (20|19) 分后用完/)
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

async function pullToRefresh(main: HTMLElement) {
  const touch = async (type: string, clientY: number) => {
    const point = { identifier: 1, clientX: 80, clientY }
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(event, { touches: type === 'touchend' ? [] : [point], changedTouches: [point] })
    await act(() => { main.dispatchEvent(event) })
  }
  await touch('touchstart', 60)
  await touch('touchmove', 180)
  await touch('touchend', 180)
}

it('用量页无大标题和刷新按钮，切页与下拉刷新各自防抖', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['Date'] })
  const loadTargets = vi.fn().mockResolvedValue(undefined)
  const loadAgentSettings = vi.fn().mockResolvedValue(undefined)
  useApp.setState({ activeId: 'desktop', eventsConnected: true, targets: [], loadTargets, loadAgentSettings })
  const host = document.createElement('div')
  document.body.append(host)

  async function enter() {
    const root = createRoot(host)
    await act(async () => root.render(<UsageHome />))
    return root
  }
  const pull = () => pullToRefresh(host.querySelector('main')!)

  let root = await enter()
  expect(host.querySelector('h1')).toBeNull()
  expect(host.querySelector('button')).toBeNull()
  expect(loadTargets).toHaveBeenCalledTimes(1)

  // 间隔内切走再切回不重复请求。
  await act(() => root.unmount())
  root = await enter()
  expect(loadTargets).toHaveBeenCalledTimes(1)

  await pull()
  await pull()
  expect(loadTargets).toHaveBeenCalledTimes(2)

  vi.setSystemTime(Date.now() + 6_000)
  await pull()
  expect(loadTargets).toHaveBeenCalledTimes(3)
  await act(() => root.unmount())
  root = await enter()
  expect(loadTargets).toHaveBeenCalledTimes(4)

  await act(() => root.unmount())
  host.remove()
})

it('经 Hub 直连的主机显示 Hub 和实际地址，不显示内部主机名', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useApp.getState()
  const target: DirectTarget = {
    id: 'hub-node', kind: 'direct', name: 'MINI-PC', host: `${'c1'.repeat(16)}.203.0.113.10.qnhub.invalid`, port: 16003,
  }
  useApp.setState({ activeId: 'usage-hub', eventsConnected: false, targets: [target] })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<UsageHome />))
    expect(host.querySelector('.qn-subtitle')?.textContent).toBe('203.0.113.10:16003')
    expect(host.querySelector('.qn-source-tag')?.textContent).toBe('Hub')
  } finally {
    await act(() => root.unmount())
    host.remove()
    useApp.setState(initial, true)
    vi.unstubAllGlobals()
  }
})

it('手机 Pi 活动触发 OpenCode Go 查询，详情复用读数，切换模型后隐藏', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const desktop = {
    id: 'go-desktop', name: 'Desktop', host: 'example.invalid', port: 38500,
    fp: 'test', token: 'test', desktopName: 'Desktop', createdAt: Date.now(),
  }
  setGateway({ rpc: vi.fn().mockResolvedValue({}) } as unknown as Gateway)
  const transport = new MobileCodexTransport('local', async () => undefined, 'pi')
  const rpc = new CodexRpc(transport)
  const request = vi.spyOn(rpc, 'request').mockResolvedValue({ windows: [
    { period: 'monthly', usedPercent: 34, resetsAt: Date.now() / 1000 + 3600, limited: false },
  ] })
  const models = toModelOptions(['opencode-go/hy4', 'other/hy4'].map((model) => ({ id: model, model, displayName: model })), 'pi')
  useApp.setState({
    activeId: desktop.id, eventsConnected: true, connections: [desktop],
    targets: [{ id: 'local', name: '本机', kind: 'local' }],
    agentSettings: { defaultAgent: 'pi', agents: {} },
    models: { 'pi:local': { models, loading: false, error: null } },
    modelPrefs: { pi: { model: 'opencode-go/hy4', effort: null, serviceTier: null } },
    sessions: { 'pi:local': {
      key: 'pi:local', targetId: 'local', agent: 'pi', rpc, transport, state: emptyState(), opened: true, opening: false,
      openError: null, lastSeq: null, resumedCodexThreads: new Set(), loadedThreads: new Set(), queueHistoryPending: new Set(),
    } },
    loadTargets: vi.fn().mockResolvedValue(undefined), loadAgentSettings: vi.fn().mockResolvedValue(undefined),
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    await act(() => root.render(<UsageHome />))
    expect(request).not.toHaveBeenCalled()
    await act(() => useApp.getState().handleGatewayEvent({
      name: 'server.evt', payload: { targetId: 'local', name: QUOTA_ACTIVITY_EVENT,
        payload: { agent: 'pi', active: true, idleForMs: null, attached: false } },
    }))
    expect(request).toHaveBeenCalledTimes(1)
    await act(() => host.querySelector<HTMLButtonElement>('.qn-usage-host-open')!.click())
    expect(request).toHaveBeenCalledExactlyOnceWith('qingcode/pi/quota/read', { provider: 'opencode-go' })
    expect(host.textContent).toContain('每月 · 已用 34%')
    expect(host.textContent).toContain('剩余 66%')
    expect(host.textContent).toContain('后重置')
    await act(() => useApp.setState({ modelPrefs: { pi: { model: 'other/hy4', effort: null, serviceTier: null } } }))
    expect(host.querySelector('[aria-label="OpenCode Go"]')).toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => root.unmount())
    rpc.dispose()
    setGateway(null)
  }
})
