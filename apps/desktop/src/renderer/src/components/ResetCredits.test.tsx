// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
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
