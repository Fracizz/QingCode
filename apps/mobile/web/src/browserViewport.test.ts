// @vitest-environment jsdom

import { afterEach, expect, it, vi } from 'vitest'
import { getCorrectedBrowserWidth, startBrowserViewport } from './browserViewport'

const root = document.documentElement
let stop: (() => void) | undefined

function viewport(width: number, height: number, scale: number, touch: boolean) {
  const metrics = Object.assign(new EventTarget(), { width, height, scale })
  vi.stubGlobal('visualViewport', metrics)
  vi.stubGlobal('navigator', Object.create(navigator, { maxTouchPoints: { value: touch ? 5 : 0 } }))
  vi.spyOn(root, 'clientWidth', 'get').mockReturnValue(width)
  return metrics
}

afterEach(() => {
  stop?.()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('触屏宽视口按窗口宽度恢复字号和布局，键盘弹出时仍能缩短页面', () => {
  const scale = 393 / 980
  const metrics = viewport(980, 772 / scale, scale, true)
  stop = startBrowserViewport()
  expect(getCorrectedBrowserWidth()).toBe(393)
  expect(Number(root.style.zoom)).toBeCloseTo(1 / scale)
  expect(root.hasAttribute('data-qn-compact-viewport')).toBe(true)
  expect(root.hasAttribute('data-qn-narrow-viewport')).toBe(true)

  metrics.height = 512 / scale
  metrics.dispatchEvent(new Event('resize'))
  expect(parseFloat(root.style.getPropertyValue('--qn-viewport-height'))).toBeCloseTo(512)

  metrics.scale = scale * 2
  metrics.width = 490
  metrics.height = 256 / scale
  metrics.dispatchEvent(new Event('resize'))
  expect(getCorrectedBrowserWidth()).toBe(393)
  expect(parseFloat(root.style.getPropertyValue('--qn-viewport-height'))).toBeCloseTo(512)
})

it('手机宽度随旋转更新，并在恢复标准视口时移除补偿', () => {
  const metrics = viewport(980, 1900, 393 / 980, true)
  stop = startBrowserViewport()
  metrics.scale = 760 / 980
  window.dispatchEvent(new Event('resize'))
  expect(getCorrectedBrowserWidth()).toBe(760)
  expect(root.hasAttribute('data-qn-compact-viewport')).toBe(false)

  metrics.scale = 1
  window.dispatchEvent(new Event('pageshow'))
  expect(getCorrectedBrowserWidth()).toBeNull()
  expect(root.style.zoom).toBe('')
})

it('鼠标桌面窗口保留浏览器的原始布局', () => {
  viewport(980, 1900, 393 / 980, false)
  stop = startBrowserViewport()
  expect(getCorrectedBrowserWidth()).toBeNull()
  expect(root.style.zoom).toBe('')
})
