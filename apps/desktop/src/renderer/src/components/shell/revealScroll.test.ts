// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { revealRowCentered } from './revealScroll'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  document.body.replaceChildren()
})

function setup() {
  const resize: (() => void)[] = []
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize.push(callback) }
    observe() {}
    disconnect() { resize.length = 0 }
  })
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'] })
  const list = document.body.appendChild(document.createElement('div'))
  list.className = 'qn-workspace-project-list'
  const tree = list.appendChild(document.createElement('div'))
  const row = tree.appendChild(document.createElement('button'))
  const scroll = vi.fn()
  row.scrollIntoView = scroll
  const layoutChanged = () => {
    for (const callback of resize) callback()
    vi.advanceTimersToNextFrame()
  }
  return { list, row, scroll, layoutChanged }
}

it('列表高度变化时保持定位行居中，用户滚动后停止跟随', () => {
  const { list, row, scroll, layoutChanged } = setup()
  revealRowCentered(row)
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: 'center', inline: 'nearest' })

  layoutChanged()
  expect(scroll).toHaveBeenCalledTimes(2)

  list.dispatchEvent(new Event('wheel'))
  layoutChanged()
  expect(scroll).toHaveBeenCalledTimes(2)
})

it('超时或行被移除后不再滚动', () => {
  const first = setup()
  revealRowCentered(first.row)
  vi.advanceTimersByTime(3000)
  first.layoutChanged()
  expect(first.scroll).toHaveBeenCalledOnce()

  const second = setup()
  revealRowCentered(second.row)
  second.row.remove()
  second.layoutChanged()
  second.layoutChanged()
  expect(second.scroll).toHaveBeenCalledOnce()
})

it('项目重新排序后重新居中', async () => {
  const { list, row, scroll } = setup()
  revealRowCentered(row)
  list.prepend(document.createElement('div'))
  await Promise.resolve()
  vi.advanceTimersToNextFrame()
  expect(scroll).toHaveBeenCalledTimes(2)
})
