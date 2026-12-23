// @vitest-environment jsdom
import { trackPointerFocus } from '@qn/codex-client/browser/focusOrigin'
import { beforeAll, beforeEach, expect, it } from 'vitest'

const pointerFocus = () => document.documentElement.hasAttribute('data-qn-pointer-focus')
const press = (id: string, key: string) =>
  document.getElementById(id)!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))

beforeAll(() => trackPointerFocus(document))

beforeEach(() => {
  document.body.innerHTML = '<div id="region" role="region" tabindex="0"><button id="button"></button></div>'
  document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
})

it.each(['PageDown', 'ArrowDown', 'End', ' '])('点按滚动区域后按 %j 滚动，不显示焦点框', (key) => {
  press('region', key)
  expect(pointerFocus()).toBe(true)
})

it('Tab 导航仍显示焦点框', () => {
  press('region', 'Tab')
  expect(pointerFocus()).toBe(false)
})

it('区域内的控件响应方向键时仍显示焦点框', () => {
  press('button', 'ArrowDown')
  expect(pointerFocus()).toBe(false)
})
