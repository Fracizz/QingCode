// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { motionEnabled, playExitCopy, smoothScroll } from './motion'
import { transitionLayout } from './viewTransition'

afterEach(() => {
  vi.unstubAllGlobals()
  delete document.documentElement.dataset.qnVt
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.replaceChildren()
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

describe('playExitCopy', () => {
  const overlay = () => {
    const node = document.createElement('div')
    node.dataset.state = 'open'
    node.innerHTML = '<div class="qn-dialog" data-state="open"><button id="cancel">取消</button></div>'
    document.body.append(node)
    return node
  }

  it('对话框被直接卸载时用不可交互的副本播完退出动画', async () => {
    allowMotion()
    vi.useFakeTimers()
    const node = overlay()
    playExitCopy(node)
    node.remove()
    await Promise.resolve()
    const copy = document.body.firstElementChild as HTMLElement
    expect(copy).not.toBe(node)
    expect([copy.inert, copy.dataset.state, copy.querySelector<HTMLElement>('.qn-dialog')!.dataset.state]).toEqual([true, 'closed', 'closed'])
    expect(document.getElementById('cancel')).toBeNull()
    vi.advanceTimersByTime(150)
    expect(document.body.childElementCount).toBe(0)
  })

  it('原节点仍在、已在退出或减少动效时不加副本', async () => {
    allowMotion()
    playExitCopy(overlay())
    await Promise.resolve()
    expect(document.body.childElementCount).toBe(1)

    const closing = document.body.firstElementChild as HTMLElement
    closing.dataset.state = 'closed'
    playExitCopy(closing)
    closing.remove()
    await Promise.resolve()
    expect(document.body.childElementCount).toBe(0)

    allowMotion(true)
    const reduced = overlay()
    playExitCopy(reduced)
    reduced.remove()
    await Promise.resolve()
    expect(document.body.childElementCount).toBe(0)
  })
})

describe('transitionLayout', () => {
  it('切换主区内容不截图，立即更新并只淡入新出现的分区', () => {
    allowMotion()
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    const start = vi.fn()
    Object.defineProperty(document, 'startViewTransition', { configurable: true, value: start })
    document.body.innerHTML = '<div class="qn-vt-content"></div><div class="qn-vt-content" hidden></div>'
    const nodes = [...document.querySelectorAll<HTMLElement>('.qn-vt-content')]
    const animate = nodes.map((node) => {
      node.getClientRects = () => (node.hidden ? [] : [{}]) as unknown as DOMRectList
      return node.animate = vi.fn()
    })

    transitionLayout('content', () => {
      nodes[0]!.hidden = true
      nodes[1]!.hidden = false
      // 切换时收起终端等嵌套转场并入本次更新。
      transitionLayout('terminal', () => {})
    })
    expect(nodes[1]!.hidden).toBe(false)
    frames.forEach((frame) => frame(0))
    expect(start).not.toHaveBeenCalled()
    expect(animate[0]).not.toHaveBeenCalled()
    expect(animate[1]).toHaveBeenCalledOnce()
  })

  it.each([
    ['layout', true, true], ['layout', false, false],
    ['settings-open', true, false], ['settings-close', false, true],
  ] as const)('%s：面板消失 %s 时按收起时长播放 %s', async (kind, hides, closing) => {
    allowMotion()
    document.body.innerHTML = '<div class="qn-vt-sidebar"></div>'
    const panel = document.body.firstElementChild as HTMLElement
    panel.hidden = !hides
    panel.getClientRects = () => (panel.hidden ? [] : [{}]) as unknown as DOMRectList
    const finished = Promise.resolve()
    Object.defineProperty(document, 'startViewTransition', { configurable: true, value: (callback: () => void) => {
      callback()
      return { finished, updateCallbackDone: Promise.resolve(), skipTransition: vi.fn() }
    } })
    transitionLayout(kind, () => { panel.hidden = hides })
    expect('qnVtClosing' in document.documentElement.dataset).toBe(closing)
    await finished
    await Promise.resolve()
    expect('qnVtClosing' in document.documentElement.dataset).toBe(false)
  })

  it('转场期间按下鼠标直接到终态', async () => {
    allowMotion()
    let finish!: () => void
    const finished = new Promise<void>((resolve) => { finish = resolve })
    const skipTransition = vi.fn()
    Object.defineProperty(document, 'startViewTransition', { configurable: true, value: (callback: () => void) => {
      callback()
      return { finished, updateCallbackDone: Promise.resolve(), skipTransition }
    } })
    transitionLayout('layout', () => {})
    window.dispatchEvent(new Event('pointerdown'))
    expect(skipTransition).toHaveBeenCalledOnce()
    finish()
    await finished
    await Promise.resolve()

    transitionLayout('layout', () => {})
    await Promise.resolve()
    await Promise.resolve()
    skipTransition.mockClear()
    window.dispatchEvent(new Event('pointerdown'))
    expect(skipTransition).not.toHaveBeenCalled()
  })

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
