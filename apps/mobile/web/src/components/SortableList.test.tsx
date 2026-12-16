// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LONG_PRESS_MS } from '../sortable'
import { SortableList } from './SortableList'

function touch(target: Element, type: string, y: number) {
  const point = { identifier: 1, clientX: 80, clientY: y }
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, { touches: type === 'touchstart' || type === 'touchmove' ? [point] : [], changedTouches: [point] })
  target.dispatchEvent(event)
  return event
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function renderList() {
  const onMove = vi.fn()
  const items = Array.from({ length: 13 }, (_, index) => `对话 ${index + 1}`)
  await act(() => root.render(<main className="qn-scroll">
    <SortableList items={items} itemKey={(item) => item} label="对话" onMove={onMove}>
      {(item) => <button>{item}</button>}
    </SortableList>
  </main>))
  const scroller = host.querySelector('main')!
  const rows = [...scroller.querySelectorAll<HTMLElement>('[data-sort-index]')]
  scroller.getBoundingClientRect = () => new DOMRect(0, 100, 320, 200)
  Object.defineProperties(scroller, { scrollHeight: { value: 520 }, clientHeight: { value: 200 } })
  scroller.scrollTop = 160
  rows.forEach((row, index) => {
    row.getBoundingClientRect = () => new DOMRect(0, 100 + index * 40 - scroller.scrollTop, 320, 40)
  })
  const from = 6
  const row = rows[from]!
  return { scroller, from, row, button: row.firstElementChild!, onMove }
}

it.each([
  { position: '上沿内', edge: 102, boundary: 0, to: 0 },
  { position: '上沿外的顶栏', edge: 80, boundary: 0, to: 0 },
  { position: '下沿内', edge: 298, boundary: 320, to: 12 },
])('手指停在$position时连续滚动并更新排序落点', async ({ edge, boundary, to }) => {
  const { scroller, from, row, button, onMove } = await renderList()
  await act(() => {
    touch(button, 'touchstart', 200)
    vi.advanceTimersByTime(LONG_PRESS_MS)
    expect(touch(button, 'touchmove', edge).defaultPrevented).toBe(true)
    vi.advanceTimersToNextFrame()
  })
  const firstScroll = scroller.scrollTop
  expect(firstScroll).not.toBe(160)
  await act(() => { vi.advanceTimersToNextFrame() })
  expect(scroller.scrollTop).not.toBe(firstScroll)
  expect(row.style.transform).toBe(`translateY(${edge - 200 + scroller.scrollTop - 160}px)`)

  await act(() => {
    touch(button, 'touchmove', 200)
    vi.advanceTimersToNextFrame()
  })
  const stoppedScroll = scroller.scrollTop
  await act(() => { vi.advanceTimersByTime(100) })
  expect(scroller.scrollTop).toBe(stoppedScroll)

  await act(() => {
    touch(button, 'touchmove', edge)
    vi.advanceTimersByTime(500)
    touch(button, 'touchend', edge)
  })
  expect(scroller.scrollTop).toBe(boundary)
  expect(onMove).toHaveBeenCalledExactlyOnceWith(from, to)
  expect(row.style.transform).toBe('')

  scroller.scrollTop = 160
  await act(() => {
    touch(button, 'touchstart', 200)
    vi.advanceTimersByTime(LONG_PRESS_MS)
    touch(button, 'touchmove', edge)
    vi.advanceTimersToNextFrame()
    touch(button, 'touchcancel', edge)
  })
  const cancelledScroll = scroller.scrollTop
  await act(() => { vi.advanceTimersByTime(100) })
  expect(scroller.scrollTop).toBe(cancelledScroll)
  expect(onMove).toHaveBeenCalledTimes(1)
})
