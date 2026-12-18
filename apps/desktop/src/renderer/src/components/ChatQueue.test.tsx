// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatQueueCard, ChatQueueRow, type ChatQueueSort } from './ChatQueue'

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const render = (rows: ChatQueueSort['rows'], onMove: ChatQueueSort['onMove'], mobile = false) => act(() => root.render(
  <ChatQueueCard count={rows.length} mobile={mobile} sort={{ rows, onMove }}>
    {rows.map(({ id }) => <ChatQueueRow key={id} sortId={id} mobile={mobile} actions={null}>{id}</ChatQueueRow>)}
  </ChatQueueCard>))
const items = () => [...host.querySelectorAll<HTMLElement>('li')]
const order = () => items().map((item) => item.textContent).join('')
const grip = (index: number) => items()[index]!.querySelector<HTMLElement>('[data-queue-grip]')!
const pointer = (target: EventTarget, type: string, clientY: number) => act(async () => {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY }))
})
function layout() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const index = items().indexOf(this)
    return index < 0 ? new DOMRect(0, 100, 300, 90) : new DOMRect(0, 100 + index * 30, 300, 30)
  })
}

it.each([false, true])('拖到列表外松手按预览落位，确认前保持新顺序，失败时恢复（手机 %s）', async (mobile) => {
  let settle!: (ok: boolean) => void
  const onMove = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve }))
  await render([{ id: 'a' }, { id: 'b' }, { id: 'c' }], onMove, mobile)
  layout()
  const source = items()[0]!
  await pointer(grip(0), 'pointerdown', 115)
  await pointer(window, 'pointermove', 400)
  // 触屏按下时图标先隐式捕获指针，转交给按钮时冒泡的事件不能取消拖动。
  await act(() => grip(0).querySelector('svg')!.dispatchEvent(new MouseEvent('lostpointercapture', { bubbles: true })))
  expect(source.style.transform).toBe('translateY(60px)')
  await pointer(window, 'pointerup', 400)
  expect(onMove).toHaveBeenCalledExactlyOnceWith('a', 'c', 'after')
  expect(order()).toBe('bca')
  expect(grip(0).getAttribute('aria-disabled')).toBe('true')
  await act(async () => settle(false))
  expect(order()).toBe('abc')
  expect(grip(0).getAttribute('aria-disabled')).toBe('false')
})

it('Esc 取消拖动；正在发送的行不能移动，其他行也不能越过', async () => {
  const onMove = vi.fn()
  await render([{ id: 'a', fixed: true }, { id: 'b' }, { id: 'c' }], onMove)
  layout()
  expect(grip(0).getAttribute('aria-disabled')).toBe('true')
  await pointer(grip(2), 'pointerdown', 175)
  await pointer(window, 'pointermove', 100)
  await act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  await pointer(window, 'pointerup', 100)
  expect(onMove).not.toHaveBeenCalled()
  await pointer(grip(2), 'pointerdown', 175)
  await pointer(window, 'pointermove', 100)
  await pointer(window, 'pointerup', 100)
  expect(onMove).toHaveBeenCalledExactlyOnceWith('c', 'b', 'before')
})

it('只有一条消息时不显示拖柄', async () => {
  await render([{ id: 'a' }], vi.fn())
  expect(host.querySelector('[data-queue-grip]')).toBeNull()
})
