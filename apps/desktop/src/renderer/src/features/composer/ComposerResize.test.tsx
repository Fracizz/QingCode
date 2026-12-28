// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ComposerResize } from './ComposerResize'

let host: HTMLDivElement
let root: ReturnType<typeof createRoot>
let saved: number | null
let available: number
let notify: () => void

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { notify = callback }
    observe() {}
    disconnect() {}
  })
  available = 800
  // jsdom 不排版：编辑区取 CSS 变量的高度，卡片另加 48px 工具行。
  const editorHeight = (card: Element) => parseFloat((card as HTMLElement).style.getPropertyValue('--qn-composer-height')) || 56
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.className === 'card' ? editorHeight(this) + 48 : editorHeight(this.parentElement!)
  })
  vi.spyOn(window, 'innerHeight', 'get').mockImplementation(() => available)
  HTMLElement.prototype.setPointerCapture = () => {}
  HTMLElement.prototype.hasPointerCapture = () => false
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  Reflect.deleteProperty(HTMLElement.prototype, 'setPointerCapture')
  Reflect.deleteProperty(HTMLElement.prototype, 'hasPointerCapture')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function Harness({ initial, grow }: { initial: number | null; grow?: boolean }) {
  const [height, setHeight] = useState(initial)
  saved = height
  return <div className="card"><ComposerResize grow={grow} height={height} min={56} onChange={setHeight} /><div className="qn-composer-editor" /></div>
}
const card = () => host.querySelector<HTMLElement>('.card')!
const handle = () => host.querySelector<HTMLElement>('[role="separator"]')!
const pointer = (type: string, clientY: number) => act(() => {
  handle().dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientY }))
})

it('向上拖动增高，封顶为对话区一半，双击恢复自动高度', async () => {
  await act(() => root.render(<Harness initial={null} />))
  expect(card().hasAttribute('data-composer-resized')).toBe(false)
  await pointer('pointerdown', 500)
  await pointer('pointermove', 500)
  expect(saved).toBeNull()
  await pointer('pointermove', 400)
  expect(saved).toBe(156)
  expect(card().style.getPropertyValue('--qn-composer-height')).toBe('156px')
  await pointer('pointermove', 0)
  await pointer('pointerup', 0)
  expect(saved).toBe(352)
  expect(card().offsetHeight).toBe(400)
  await act(() => { handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
  expect(saved).toBeNull()
  expect(card().hasAttribute('data-composer-resized')).toBe(false)
  expect(card().style.getPropertyValue('--qn-composer-height')).toBe('')
})

it('空间变小时只收紧显示高度，恢复空间后回到保存的高度', async () => {
  await act(() => root.render(<Harness initial={300} />))
  available = 400
  await act(async () => {
    notify()
    await new Promise(requestAnimationFrame)
  })
  expect(card().style.getPropertyValue('--qn-composer-height')).toBe('152px')
  expect(saved).toBe(300)
  available = 800
  await act(async () => {
    notify()
    await new Promise(requestAnimationFrame)
  })
  expect(card().style.getPropertyValue('--qn-composer-height')).toBe('300px')
})

it('方向键调整高度，回车恢复', async () => {
  await act(() => root.render(<Harness initial={null} />))
  const press = (key: string) => act(() => { handle().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
  await press('ArrowUp')
  expect(saved).toBe(66)
  await press('Enter')
  expect(saved).toBeNull()
})

it('手机保留拖动高度作为下限，键盘弹起时按剩余空间收紧增长上限', async () => {
  await act(() => root.render(<Harness initial={64} grow />))
  expect(card().hasAttribute('data-composer-grow')).toBe(true)
  expect(card().style.getPropertyValue('--qn-composer-height')).toBe('64px')
  expect(card().style.getPropertyValue('--qn-composer-limit')).toBe('352px')
  available = 400
  await act(async () => {
    notify()
    await new Promise(requestAnimationFrame)
  })
  expect(card().style.getPropertyValue('--qn-composer-limit')).toBe('152px')
  expect(saved).toBe(64)
  await act(() => { handle().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  expect(card().style.getPropertyValue('--qn-composer-height')).toBe('')
  expect(card().style.getPropertyValue('--qn-composer-limit')).toBe('152px')
})
