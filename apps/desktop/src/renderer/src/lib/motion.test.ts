// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { motionEnabled, smoothScroll } from './motion'
import { transitionLayout } from './viewTransition'

afterEach(() => {
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.qnVt
  Reflect.deleteProperty(document, 'startViewTransition')
})

const allowMotion = (reduce = false) => vi.stubGlobal('matchMedia', () => ({ matches: reduce }))

function scroller(scrollHeight: number, clientHeight: number, scrollTop = 0): HTMLDivElement {
  const element = document.createElement('div')
  Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => scrollHeight })
  Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => clientHeight })
  // jsdom 不做布局，scrollTop 需要可读写的替身。
  let top = scrollTop
  Object.defineProperty(element, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value } })
  return element
}

describe('motionEnabled', () => {
  it('没有 matchMedia（测试环境）或开启减少动效时关闭动画', () => {
    vi.stubGlobal('matchMedia', undefined)
    expect(motionEnabled()).toBe(false)
    allowMotion(true)
    expect(motionEnabled()).toBe(false)
    allowMotion()
    expect(motionEnabled()).toBe(true)
  })
})

describe('smoothScroll', () => {
  it('不播动画时直接定位并同步回调', () => {
    const element = scroller(2000, 500)
    const onDone = vi.fn()
    smoothScroll(element, () => 1500, { onDone })
    expect(element.scrollTop).toBe(1500)
    expect(onDone).toHaveBeenCalledOnce()
  })

  it('距离超过 1.5 屏先跳到附近，再逐帧滑到目标', () => {
    allowMotion()
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const element = scroller(10_000, 400)
    const onDone = vi.fn()
    const start = performance.now()
    smoothScroll(element, () => 9600, { duration: 300, onDone })
    expect(element.scrollTop).toBe(9600 - 600)

    frames.shift()!(start + 150)
    expect(element.scrollTop).toBeGreaterThan(9000)
    expect(element.scrollTop).toBeLessThan(9600)
    expect(onDone).not.toHaveBeenCalled()

    frames.shift()!(start + 400)
    expect(element.scrollTop).toBe(9600)
    expect(onDone).toHaveBeenCalledOnce()
  })

  it('用户滚轮时停止，不再回调', () => {
    allowMotion()
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    vi.stubGlobal('cancelAnimationFrame', () => {})
    const element = scroller(2000, 500, 0)
    const onDone = vi.fn()
    smoothScroll(element, () => 500, { onDone })
    element.dispatchEvent(new Event('wheel'))
    frames.shift()?.(performance.now() + 1000)
    expect(element.scrollTop).toBe(0)
    expect(onDone).not.toHaveBeenCalled()
  })
})

describe('transitionLayout', () => {
  it('不支持 View Transitions 时同步更新', () => {
    allowMotion()
    const update = vi.fn()
    transitionLayout('layout', update)
    expect(update).toHaveBeenCalledOnce()
    expect(document.documentElement.dataset.qnVt).toBeUndefined()
  })

  it('转场期间标记类型，结束后清除', async () => {
    allowMotion()
    let finish!: () => void
    const finished = new Promise<void>((resolve) => { finish = resolve })
    const start = vi.fn((callback: () => void) => {
      callback()
      return { finished, updateCallbackDone: Promise.resolve(), skipTransition: vi.fn() }
    })
    Object.defineProperty(document, 'startViewTransition', { configurable: true, value: start })
    const update = vi.fn()

    transitionLayout('settings-open', update)
    expect(update).toHaveBeenCalledOnce()
    expect(document.documentElement.dataset.qnVt).toBe('settings-open')

    finish()
    await finished
    await Promise.resolve()
    expect(document.documentElement.dataset.qnVt).toBeUndefined()
  })
})
