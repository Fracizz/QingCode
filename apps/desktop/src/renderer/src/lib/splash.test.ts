// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootPhaseText } from './splash'

afterEach(() => {
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each([
  { reducedMotion: false, fadeMs: 750 },
  { reducedMotion: true, fadeMs: 500 },
])('就绪后立即入场，并在 $fadeMs 毫秒淡出后移除启动页', async ({ reducedMotion, fadeMs }) => {
  vi.resetModules()
  const { dismissSplash } = await import('./splash')
  vi.useFakeTimers()
  vi.stubGlobal('matchMedia', () => ({ matches: reducedMotion }))
  document.body.innerHTML = '<div id="qn-splash"><p id="qn-splash-status"></p></div>'
  const splash = document.getElementById('qn-splash')!
  const enter = vi.fn()
  const finished = dismissSplash(enter)

  expect(splash.textContent).toBe('准备就绪')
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
