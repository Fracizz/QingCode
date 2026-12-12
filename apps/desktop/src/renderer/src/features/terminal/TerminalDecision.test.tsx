// @vitest-environment jsdom
import type { TerminalDecisionView } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TerminalDecision } from './TerminalDecision'

let root: ReturnType<typeof createRoot>
const respond = vi.fn()
const terminal = vi.fn()
const render = (patch: Partial<TerminalDecisionView> = {}, busy = false) => {
  const decision: TerminalDecisionView = {
    kind: 'permission', title: '审批请求', detail: 'echo <b>1</b>\n' + 'x'.repeat(500),
    options: [
      { value: 'allow-once', label: '允许一次', description: '仅此操作', selected: true },
      { value: 'no:2', label: '拒绝' },
    ], revision: 'a', ...patch,
  }
  act(() => root.render(<TerminalDecision decision={decision} busy={busy} onRespond={respond} onTerminal={terminal} />))
}
const click = (label: string) => act(() => [...document.querySelectorAll('button')].find((button) => button.textContent === label)!.click())
const input = () => document.querySelector('input')!
const type = (text: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), text)
  input().dispatchEvent(new Event('input', { bubbles: true }))
})
const enter = (init: KeyboardEventInit = {}) => act(() => {
  input().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter', ...init }))
})

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  respond.mockClear()
  terminal.mockClear()
  vi.unstubAllGlobals()
})

it('完整展示审批原文，光标不预选，点击仅传原值，终端单独打开', () => {
  render()
  expect(document.body.textContent).toContain('echo <b>1</b>\n' + 'x'.repeat(500))
  expect(document.querySelector('b, [aria-checked], [aria-pressed], [autofocus]')).toBeNull()
  expect(respond).not.toHaveBeenCalled()
  click('拒绝')
  expect(respond).toHaveBeenCalledExactlyOnceWith('no:2')
  click('前往终端')
  expect(terminal).toHaveBeenCalledOnce()
  expect(respond).toHaveBeenCalledOnce()
  click('允许一次仅此操作')
  expect(respond).toHaveBeenLastCalledWith('allow-once')
  const old = document.querySelector('button')!
  old.focus()
  render({ revision: 'another' })
  expect(old.isConnected).toBe(false)
  expect(document.activeElement).not.toBe(document.querySelector('button'))
})

it('多选等候 CLI 回读，提交中所有操作禁用，切题和确认取消分别传递', () => {
  const patch = { kind: 'question' as const, multi: true, previous: true, next: true, confirm: '提交选择', cancel: '放弃' }
  render(patch)
  const check = () => document.querySelector('[role="checkbox"]')!.getAttribute('aria-checked')
  click('允许一次仅此操作')
  expect(check()).toBe('false')
  render(patch, true)
  expect(document.querySelector('input')).toBeNull()
  for (const button of document.querySelectorAll('button')) {
    expect(button.disabled).toBe(true)
    button.click()
  }
  expect(terminal).not.toHaveBeenCalled()
  expect(respond).toHaveBeenCalledOnce()
  render({ ...patch, options: [{ value: 'allow-once', label: '允许一次', checked: true }] })
  expect(check()).toBe('true')
  for (const label of ['上一题', '下一题', '提交选择', '放弃']) click(label)
  expect(respond.mock.calls).toEqual([['allow-once'], ['previous'], ['next'], ['confirm'], ['cancel']])
})

it('自定义答案仅主动提交，拒绝空白和超长，输入法选词不提交，切题不带入旧答案', () => {
  render({ kind: 'question', custom: true })
  expect(input().maxLength).toBe(256)
  type('  ')
  click('提交回答')
  type('字'.repeat(257))
  enter()
  type(' 蓝色 ')
  enter({ isComposing: true })
  enter({ repeat: true })
  expect(respond).not.toHaveBeenCalled()
  enter()
  expect(respond).toHaveBeenCalledExactlyOnceWith('text:蓝色')
  render({ kind: 'question', custom: true, revision: 'b' })
  expect(input().value).toBe('')
  type('新答案')
  click('提交回答')
  expect(respond).toHaveBeenLastCalledWith('text:新答案')
})
