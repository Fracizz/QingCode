// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { attachTerminalScrollbar, offsetForThumb, thumbGeometry } from './terminalScrollbar'

describe('终端触摸滚动条', () => {
  it('按内容比例计算滑块，最短不小于手指可按的高度', () => {
    expect(thumbGeometry({ total: 24, visible: 24, offset: 0 }, 400)).toBeNull()
    expect(thumbGeometry({ total: 100, visible: 50, offset: 50 }, 400)).toEqual({ size: 200, top: 200 })
    expect(thumbGeometry({ total: 10_000, visible: 20, offset: 0 }, 400)).toEqual({ size: 48, top: 0 })
  })

  it('滑块位置换算回行号，越界时夹到首尾', () => {
    const metrics = { total: 100, visible: 20, offset: 0 }
    expect(offsetForThumb(metrics, 400, 80, 160)).toBe(40)
    expect(offsetForThumb(metrics, 400, 80, -10)).toBe(0)
    expect(offsetForThumb(metrics, 400, 80, 999)).toBe(80)
  })

  it('只在调用方要求时显示，卸载后移除', () => {
    const host = document.createElement('div')
    const scrollbar = attachTerminalScrollbar(host, { metrics: () => ({ total: 100, visible: 20, offset: 0 }), scrollTo: vi.fn() })
    const bar = host.querySelector<HTMLElement>('.qn-terminal-scrollbar')!
    expect(bar.hidden).toBe(true)
    // jsdom 没有布局，轨道高度为 0 时不显示。
    scrollbar.update(true)
    expect(bar.hidden).toBe(true)
    Object.defineProperty(bar, 'clientHeight', { configurable: true, value: 400 })
    scrollbar.update(true)
    expect(bar.hidden).toBe(false)
    scrollbar.update(false)
    expect(bar.hidden).toBe(true)
    scrollbar.dispose()
    expect(host.querySelector('.qn-terminal-scrollbar')).toBeNull()
  })
})
