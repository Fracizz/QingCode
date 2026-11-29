// @vitest-environment jsdom
import { addEnglishMessages, emptySnapshot, setLocale, t } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import shared from '../../../../../packages/codex-client/src/i18n/shared.en'
import mobile from '../i18n/mobile.en'
import { useApp } from '../store'
import type { SshTarget, TargetState } from '../types'
import { UsageHome } from './UsagePage'

const initial = useApp.getState()

afterEach(() => {
  setLocale('zh')
  useApp.setState(initial)
  vi.useRealTimers()
  vi.unstubAllGlobals()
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
] as const)('用量页为三个 Agent 分别成卡，并按 %s 显示数据状态', async (locale, quotaHint, usageHint) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  addEnglishMessages(shared)
  addEnglishMessages(mobile)
  setLocale(locale)
  useApp.setState({
    activeId: 'desktop',
    targets: [{ id: 'local', kind: 'local', name: 'Local' }],
    agentSettings: { defaultAgent: 'codex', agents: {} },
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
    expect([...host.querySelectorAll('.qn-usage-meter-name')].map((node) => node.textContent)).toEqual(['Codex', 'Claude', 'pi'])
    expect(host.querySelector('.qn-usage-meter:last-child .qn-usage-meter-value')?.textContent).toBe(t('不提供额度数据'))
    await act(() => host.querySelector<HTMLButtonElement>('.qn-usage-host-open')!.click())
    const cards = [...host.querySelectorAll('.qn-usage-card')]
    expect(cards.map((card) => card.getAttribute('aria-label'))).toEqual(['Codex', 'Claude', 'pi'])
    expect(cards.map((card) => [...card.querySelectorAll('.qn-agent-tag')].map((node) => node.textContent))).toEqual([['Codex'], ['Claude'], ['pi']])
    const codexCard = host.querySelector('.qn-usage-card[aria-label="Codex"]')!
    expect([...codexCard.querySelectorAll('h2')].map((node) => node.textContent)).toEqual([t('额度'), t('总用量'), t('账号')])
    expect([...codexCard.querySelectorAll('.qn-usage-error')].map((node) => node.textContent)).toEqual([quotaHint, usageHint])
    expect(codexCard.querySelector('.qn-usage-empty-text')?.textContent).toBe(t('账号信息不可用'))

    await act(() => useApp.setState({
      agentSettings: { defaultAgent: 'pi', agents: { local: { codex: { enabled: false }, claude: { enabled: false } } } },
    }))
    expect(host.querySelectorAll('.qn-usage-card')).toHaveLength(1)
    const piCard = host.querySelector('.qn-usage-card[aria-label="pi"]')!
    expect(piCard.querySelector('.qn-usage-empty-text')?.textContent).toBe(t('不提供账号额度数据。会话用量可在对话中查看。'))
    expect(piCard.querySelector('[role="meter"]')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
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
    expect(connectButton()?.nextElementSibling?.classList.contains('qn-dot')).toBe(true)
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
    await act(() => host.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click())
    expect(connectButton()).toBeNull()
    expect(host.querySelector('.qn-usage-host-head > .qn-dot:last-child')).not.toBeNull()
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
  async function pull() {
    const main = host.querySelector('main')!
    const touch = async (type: string, clientY: number) => {
      const point = { identifier: 1, clientX: 80, clientY }
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.assign(event, { touches: type === 'touchend' ? [] : [point], changedTouches: [point] })
      await act(async () => { main.dispatchEvent(event) })
    }
    await touch('touchstart', 60)
    await touch('touchmove', 180)
    await touch('touchend', 180)
  }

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
