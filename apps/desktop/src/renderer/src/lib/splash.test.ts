// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootPhaseText } from './splash'

afterEach(() => {
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([
  { reducedMotion: false, readyAt: 200, delayMs: 550, fadeMs: 750 },
  { reducedMotion: false, readyAt: 900, delayMs: 0, fadeMs: 750 },
  { reducedMotion: true, readyAt: 200, delayMs: 0, fadeMs: 500 },
])('就绪后等待 $delayMs 毫秒入场，淡出 $fadeMs 毫秒', async ({ reducedMotion, readyAt, delayMs, fadeMs }) => {
  vi.resetModules()
  const { dismissSplash } = await import('./splash')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  vi.stubGlobal('matchMedia', () => ({ matches: reducedMotion }))
  document.body.innerHTML = '<div id="qn-splash"><p id="qn-splash-status"></p></div>'
  const splash = document.getElementById('qn-splash')!
  const enter = vi.fn()
  vi.advanceTimersByTime(readyAt)
  const finished = dismissSplash(enter)

  expect(splash.textContent).toBe('准备就绪')
  if (delayMs > 0) {
    vi.advanceTimersByTime(delayMs - 1)
    expect(splash.classList.contains('qn-splash--leave')).toBe(false)
    expect(enter).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
  } else {
    vi.advanceTimersByTime(0)
  }
  expect(splash.classList.contains('qn-splash--leave')).toBe(true)
  expect(enter).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(fadeMs)
  expect(splash.isConnected).toBe(true)
  vi.advanceTimersByTime(40)
  await finished
  expect(splash.isConnected).toBe(false)
})

describe('bootPhaseText', () => {
  it('每个阶段都有中文提示', () => {
    expect(bootPhaseText('backend')).toContain('后台')
    expect(bootPhaseText('targets')).toContain('连接')
    expect(bootPhaseText('ready')).toBe('准备就绪')
  })
})
