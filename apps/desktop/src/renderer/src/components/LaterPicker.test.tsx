// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LaterPicker } from './LaterPicker'

let host: HTMLElement
let root: ReturnType<typeof createRoot>
const onSave = vi.fn(async () => {})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 30, 21, 20) })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  onSave.mockClear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const render = (at?: number) => act(() => root.render(<LaterPicker at={at} onSave={onSave} />))
const days = () => [...host.querySelectorAll<HTMLButtonElement>('[aria-label="选择日期"] button')]
const day = (value: number) => days()[value - 1]!
const click = (button: HTMLElement) => act(async () => { button.click() })
const time = (column: number, value: string) =>
  [...host.querySelectorAll('[role="radiogroup"]')[column]!.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .find((item) => item.textContent === value)!
const submit = () => [...host.querySelectorAll('button')].find((item) => item.textContent === '确定')!

it('点选日期、小时和分钟后按本地时间保存，不需要输入文字', async () => {
  await render()
  expect(host.querySelector('input[placeholder]')).toBeNull()
  expect(day(30).getAttribute('aria-pressed')).toBe('true')
  expect(time(0, '22').getAttribute('aria-checked')).toBe('true')
  await click(host.querySelector<HTMLElement>('[aria-label="下个月"]')!)
  expect(days()).toHaveLength(31)
  // 2027-01-01 是周五，月历从周一开始。
  expect(day(1).style.gridColumnStart).toBe('5')
  await click(day(3))
  await click(time(0, '08'))
  await click(time(1, '45'))
  await click(submit())
  expect(onSave).toHaveBeenCalledWith(new Date(2027, 0, 3, 8, 45).getTime())
})

it('不能选过去的日期，今天已过的时刻不能保存', async () => {
  await render()
  expect(day(29).disabled).toBe(true)
  expect(host.querySelector<HTMLButtonElement>('[aria-label="上个月"]')!.disabled).toBe(true)
  await click(time(0, '20'))
  expect(submit().disabled).toBe(true)
  expect(host.textContent).toContain('请选择未来的时间')
})

it('从已设置的时间开始，方向键可跨月移动日期', async () => {
  await render(new Date(2026, 11, 31, 9, 5).getTime())
  expect(day(31).getAttribute('aria-pressed')).toBe('true')
  expect(time(1, '05').getAttribute('aria-checked')).toBe('true')
  day(31).focus()
  await act(async () => { day(31).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
  expect(days()).toHaveLength(31)
  expect(day(1).getAttribute('aria-pressed')).toBe('true')
  expect(document.activeElement).toBe(day(1))
  await click(submit())
  expect(onSave).toHaveBeenCalledWith(new Date(2027, 0, 1, 9, 5).getTime())
})
