// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useMobilePreferences } from '../mobilePreferences'
import { MobileComposerResize } from './MobileComposerResize'

let card: HTMLDivElement
let editor: HTMLElement
let root: Root
const original = useMobilePreferences.getState()
const vibrate = vi.fn()
const height = () => card.style.getPropertyValue('--qn-composer-height')
const saved = () => useMobilePreferences.getState().composerHeight
const active = () => !!card.querySelector('[data-holding]')

function touch(type: string, y = 505, x = 150, target: Element = editor, count = 1) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  const touches = Array.from({ length: count }, (_, identifier) => ({ identifier, clientX: x, clientY: y }))
  Object.assign(event, { touches: type === 'touchend' || type === 'touchcancel' ? [] : touches })
  target.dispatchEvent(event)
  return event.defaultPrevented
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('navigator', { vibrate: vibrate.mockClear() })
  vi.useFakeTimers()
  useMobilePreferences.setState({ composerHeight: null, update: vi.fn((values) => {
    useMobilePreferences.setState(values)
    return true
  }) })
  card = document.body.appendChild(document.createElement('div'))
  root = createRoot(card)
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return (parseFloat(height()) || 42) + (this === card ? 48 : 0)
  })
  await act(() => root.render(<><MobileComposerResize /><div className="qn-composer-editor" /></>))
  editor = card.querySelector('.qn-composer-editor')!
  card.querySelector('.qn-composer-resizer')!.getBoundingClientRect = () => new DOMRect(102, 500, 96, 11)
})

afterEach(async () => {
  await act(() => root.unmount())
  card.remove()
  useMobilePreferences.setState(original, true)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('起点在边缘外、短按或长按前滑动超过 8px，均保留原生滚动', async () => {
  await act(() => {
    for (const y of [499, 511]) {
      touch('touchstart', y)
      vi.advanceTimersByTime(1100)
      expect(touch('touchmove', 400)).toBe(false)
      touch('touchend')
    }
    touch('touchstart')
    vi.advanceTimersByTime(999)
    touch('touchend')
    touch('touchstart')
    vi.advanceTimersByTime(999)
    expect(touch('touchmove', 496)).toBe(false)
    vi.advanceTimersByTime(1100)
    expect(touch('touchmove', 400)).toBe(false)
    touch('touchend')
  })
  expect(vibrate).not.toHaveBeenCalled()
  expect(saved()).toBeNull()
  expect(height()).toBe('')
})

it('长按 1 秒后高亮，拖动只预览，松手保存一次并重新锁定', async () => {
  await act(() => {
    touch('touchstart')
    expect(touch('touchmove', 505, 158)).toBe(false)
    vi.advanceTimersByTime(999)
    expect(active()).toBe(false)
    vi.advanceTimersByTime(1)
    expect(active()).toBe(true)
    expect(touch('touchmove', 425)).toBe(true)
  })
  expect(vibrate).toHaveBeenCalledExactlyOnceWith(12)
  expect(height()).toBe('122px')
  expect(saved()).toBeNull()
  await act(() => { touch('touchmove', 0) })
  expect(height()).toBe('352px')
  await act(() => { touch('touchend') })
  expect(active()).toBe(false)
  expect(saved()).toBe(352)
  await act(() => {
    touch('touchstart')
    expect(touch('touchmove', 570)).toBe(false)
    touch('touchend')
  })
  expect(useMobilePreferences.getState().update).toHaveBeenCalledTimes(1)
  expect(height()).toBe('352px')
})

it('长按不动保留自动高度，系统取消或增加第二指时回滚预览', async () => {
  await act(() => {
    touch('touchstart')
    vi.advanceTimersByTime(1000)
    touch('touchend')
  })
  expect(saved()).toBeNull()
  await act(() => useMobilePreferences.setState({ composerHeight: 120 }))
  for (const interrupt of [() => touch('touchcancel'), () => touch('touchstart', 300, 40, document.body, 2)]) {
    await act(() => {
      touch('touchstart')
      vi.advanceTimersByTime(1000)
      touch('touchmove', 640)
    })
    expect(height()).toBe('42px')
    await act(() => { interrupt() })
    expect(active()).toBe(false)
    expect(height()).toBe('120px')
    expect(saved()).toBe(120)
  }
  expect(useMobilePreferences.getState().update).not.toHaveBeenCalled()
})

it('切换草稿时清除未到期的长按', async () => {
  touch('touchstart')
  await act(() => root.render(null))
  vi.advanceTimersByTime(1100)
  expect(vibrate).not.toHaveBeenCalled()
})
