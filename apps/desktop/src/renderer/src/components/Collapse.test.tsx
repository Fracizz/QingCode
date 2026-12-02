// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Collapse } from './Collapse'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const render = (open: boolean) => act(() => root.render(<Collapse id="list" open={open}><p>内容</p></Collapse>))
const wrapper = () => container.querySelector<HTMLDivElement>('#list')!

it('不播动画时与条件渲染一致', () => {
  render(false)
  expect(wrapper().hidden).toBe(true)
  expect(container.textContent).toBe('')
  render(true)
  expect(wrapper().hidden).toBe(false)
  expect(wrapper().classList.contains('qn-collapse-animate')).toBe(false)
  expect(container.textContent).toBe('内容')
  render(false)
  expect(container.textContent).toBe('')
})

it('播动画时收起保留内容到高度过渡结束', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  render(true)
  // 首次挂载不过渡。
  expect(wrapper().classList.contains('qn-collapse-animate')).toBe(false)
  render(false)
  expect(wrapper().classList.contains('qn-collapse-animate')).toBe(true)
  expect(wrapper().hasAttribute('inert')).toBe(true)
  expect(container.textContent).toBe('内容')

  const end = new Event('transitionend', { bubbles: true }) as Event & { propertyName: string }
  Object.defineProperty(end, 'propertyName', { value: 'height' })
  act(() => { wrapper().dispatchEvent(end) })
  expect(wrapper().hidden).toBe(true)
  expect(container.textContent).toBe('')
})
