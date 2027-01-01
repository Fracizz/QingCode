// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LONG_PRESS_MS } from '../sortable'
import { SortableList } from './SortableList'
import { Dialog } from './ui'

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

it('行内弹窗不随行换位移动，避免被浏览器移出顶层', async () => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value() {} })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value() {} })
  const render = (items: string[]) => act(() => root.render(
    <SortableList items={items} itemKey={(item) => item} label="项目" onMove={() => {}}>
      {(item) => item === '乙' ? <Dialog title="新建对话" onClose={() => {}}>{item}</Dialog> : item}
    </SortableList>,
  ))
  try {
    await render(['甲', '乙'])
    const dialog = document.querySelector('dialog')!
    expect(dialog.parentElement).toBe(document.body)
    const moved: Node[] = []
    const observer = new MutationObserver(() => {})
    observer.observe(document.body, { childList: true, subtree: true })
    await render(['乙', '甲'])
    for (const record of observer.takeRecords()) moved.push(...record.removedNodes)
    observer.disconnect()
    expect(document.querySelector('dialog')).toBe(dialog)
    expect(moved.some((node) => node.contains(dialog))).toBe(false)
  } finally {
    await act(() => root.render(null))
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
  }
})

async function renderMenus(props: { disabled?: boolean; count?: number }) {
  const onMove = vi.fn()
  const onMenu = vi.fn()
  const onOpen = vi.fn()
  const items = ['甲', '乙', '丙'].slice(0, props.count ?? 3)
  await act(() => root.render(<SortableList items={items} itemKey={(item) => item} label="对话" onMove={onMove} disabled={props.disabled} collapse>
    {(item) => <><button className="row" onClick={() => onOpen(item)}>{item}</button><button data-hold-menu="" onClick={() => onMenu(item)}>⋯</button></>}
  </SortableList>))
  const list = host.querySelector<HTMLElement>('.qn-sortable')!
  const rows = [...list.querySelectorAll<HTMLElement>('[data-sort-index]')]
  rows.forEach((row, index) => { row.getBoundingClientRect = () => new DOMRect(0, index * 40, 320, 40) })
  return { list, button: rows[0]!.querySelector('.row')!, onMove, onMenu, onOpen }
}

const hold = (target: Element) => act(() => { touch(target, 'touchstart', 20); vi.advanceTimersByTime(LONG_PRESS_MS) })
const release = async (target: Element, y = 20) => {
  let event!: Event
  await act(() => { event = touch(target, 'touchend', y) })
  return event
}

it('长按后不移动就松手打开该行菜单，列表不收起', async () => {
  const { list, button, onMove, onMenu } = await renderMenus({})
  await hold(button)
  expect(list.dataset.sorting).toBe('true')
  // Finger jitter within the slop still counts as holding still.
  await act(() => { touch(button, 'touchmove', 25) })
  expect(list.dataset.collapsed).toBeUndefined()
  expect(onMenu).not.toHaveBeenCalled()
  expect((await release(button, 25)).defaultPrevented).toBe(true)
  expect(onMenu).toHaveBeenCalledExactlyOnceWith('甲')
  expect(onMove).not.toHaveBeenCalled()
  expect(list.dataset.sorting).toBe('false')
})

it('长按后移动只排序，移回原处松手也不打开菜单', async () => {
  const { list, button, onMove, onMenu } = await renderMenus({})
  await hold(button)
  await act(() => { touch(button, 'touchmove', 70) })
  expect(list.dataset.collapsed).toBe('true')
  await release(button, 70)
  expect(onMove).toHaveBeenCalledExactlyOnceWith(0, 1)
  await hold(button)
  await act(() => { touch(button, 'touchmove', 70); touch(button, 'touchmove', 20) })
  await release(button)
  expect(onMove).toHaveBeenCalledTimes(1)
  expect(onMenu).not.toHaveBeenCalled()
})

it.each([{ disabled: true }, { count: 1 }])('不能排序时长按立即打开菜单 %o', async (props) => {
  const { list, button, onMove, onMenu, onOpen } = await renderMenus(props)
  await hold(button)
  expect(onMenu).toHaveBeenCalledExactlyOnceWith('甲')
  expect(list.dataset.sorting).toBe('false')
  expect(list.querySelector('[data-held]')).not.toBeNull()
  await act(() => { expect(touch(button, 'touchmove', 90).defaultPrevented).toBe(true) })
  expect((await release(button, 90)).defaultPrevented).toBe(true)
  expect(list.querySelector('[data-held]')).toBeNull()
  expect(onMenu).toHaveBeenCalledTimes(1)
  expect(onMove).not.toHaveBeenCalled()

  // A tap or a scroll never opens the menu.
  await act(() => { touch(button, 'touchstart', 20); touch(button, 'touchend', 20); button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })) })
  expect(onOpen).toHaveBeenCalledExactlyOnceWith('甲')
  await act(() => { touch(button, 'touchstart', 20); touch(button, 'touchmove', 40); vi.advanceTimersByTime(LONG_PRESS_MS) })
  expect(onMenu).toHaveBeenCalledTimes(1)
})
