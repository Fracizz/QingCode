// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { pickSnapshot } from '@qn/codex-client'
import { expect, it, vi } from 'vitest'
import { useRateLimits } from '../store/rateLimits'
import { ResetCredits } from './ResetCredits'

it('确认后才使用重置卡，没有明细时由 Codex 选卡', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const initial = useRateLimits.getState()
  const consumeResetCredit = vi.fn(async () => undefined)
  useRateLimits.setState({ consumeResetCredit })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const click = async (label: string) => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent === label)
    if (!button) throw new Error(`缺少按钮 ${label}`)
    await act(() => button.click())
  }
  const entry = {
    snapshot: null, account: null, updatedAt: null, loading: false, error: null, costByThread: {},
    resetCredits: { availableCount: 2, credits: [] },
  }
  try {
    await act(() => root.render(<ResetCredits targetId="local" entry={entry} opened now={0} />))
    expect(host.textContent).toContain('可用 2 张')
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!
    expect(host.textContent).not.toContain('使用一张')
    await act(() => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await click('使用一张')
    await click('取消')
    expect(consumeResetCredit).not.toHaveBeenCalled()
    await click('使用一张')
    await click('确认使用')
    expect(consumeResetCredit).toHaveBeenCalledExactlyOnceWith('local', null)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useRateLimits.setState(initial)
    vi.unstubAllGlobals()
  }
})

it('仅有一张重置卡时直接显示中文文案，确认框也使用译文', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const entry = {
    snapshot: null, account: null, updatedAt: null, loading: false, error: null, costByThread: {},
    resetCredits: { availableCount: 1, credits: [{
      id: 'card-1',
      title: 'Full reset',
      description: "Thanks for using Codex! You've been granted one free rate limit reset.",
      expiresAt: null,
      redeeming: false,
    }] },
  }
  try {
    await act(() => root.render(<ResetCredits targetId="local" entry={entry} opened now={0} />))
    expect(host.querySelector('button[aria-expanded]')).toBeNull()
    expect(host.textContent).toContain('完全重置')
    expect(host.textContent).toContain('感谢使用 Codex！你获得了一次免费重置额度的机会。')
    await act(() => host.querySelector('button')!.click())
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('完全重置')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('缓存的重置卡去掉过期项且不能使用，没有读过时提示刷新', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const card = { title: null, description: null, redeeming: false }
  const entry = {
    snapshot: pickSnapshot({ primary: { usedPercent: 39 } }),
    account: null, updatedAt: 1, loading: false, error: null, costByThread: {},
  }
  const render = (changes: object) => act(() => root.render(
    <ResetCredits targetId="local" entry={{ ...entry, ...changes }} opened now={10_000} />,
  ))
  try {
    await render({})
    expect(host.textContent).toContain('重置卡需刷新后查看')
    const cachedResetCredits = { availableCount: 2, credits: [
      { ...card, id: 'expired', expiresAt: 5 }, { ...card, id: 'valid', expiresAt: 20 },
    ] }
    await render({ cachedResetCredits })
    expect(host.textContent).toContain('可用 1 张')
    expect(host.textContent).toContain('刷新后可使用')
    expect(host.querySelector('button')!.disabled).toBe(true)
    await render({ cachedResetCredits, resetCredits: { availableCount: 1, credits: [cachedResetCredits.credits[1]] } })
    expect(host.textContent).not.toContain('刷新后可使用')
    expect(host.querySelector('button')!.disabled).toBe(false)
    // Codex 明确未提供时仍然隐藏，不回退到旧缓存。
    await render({ cachedResetCredits, resetCredits: null })
    expect(host.textContent).toBe('')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
