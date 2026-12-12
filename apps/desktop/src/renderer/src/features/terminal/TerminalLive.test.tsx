// @vitest-environment jsdom
import type { TerminalChatState } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TerminalDeliveryStatus, TerminalLive } from './TerminalLive'

let root: ReturnType<typeof createRoot>
const onTerminal = vi.fn()
function render(patch: Partial<TerminalChatState>) {
  const state: TerminalChatState = {
    items: [], loading: false, hasEarlier: false, sending: false, working: true,
    blocked: false, writable: false, error: null, notice: null, ...patch,
  }
  act(() => root.render(<>
    <TerminalLive state={state} onTerminal={onTerminal} />
    <TerminalDeliveryStatus state={state} />
  </>))
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  onTerminal.mockClear()
})

it('仅当前提问持续等待满一分钟时提示查看终端，预览出现后撤下', () => {
  vi.useFakeTimers()
  const user = { kind: 'user', id: 'u', text: '问题' } as const
  render({ items: [user] })
  act(() => vi.advanceTimersByTime(59_999))
  expect(document.querySelector('button')).toBeNull()
  render({ items: [{ ...user, id: 'next' }] })
  act(() => vi.advanceTimersByTime(1))
  expect(document.querySelector('button')).toBeNull()
  act(() => vi.advanceTimersByTime(59_999))
  expect(document.body.textContent).toContain('已等待 1 分钟')
  expect(onTerminal).not.toHaveBeenCalled()
  act(() => document.querySelector('button')!.click())
  expect(onTerminal).toHaveBeenCalledOnce()
  render({ items: [user], preview: '回复' })
  expect(document.body.textContent).not.toContain('已等待')
})

it('预览收起后保持折叠，正式回复到达后撤掉预览与操作', () => {
  render({ preview: '临时正文' })
  expect(document.body.textContent).toContain('临时正文')
  act(() => document.querySelector('button')!.click())
  render({ preview: '临时正文继续' })
  expect(document.body.textContent).not.toContain('临时正文')
  expect(document.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
  render({})
  expect(document.querySelector('section')).toBeNull()
  expect(onTerminal).not.toHaveBeenCalled()
})

it('审批选项按原文只读展示，唯一的操作是用户主动切换终端', () => {
  const text = '<b>确认？</b>\n❯ 1. Yes\n  2. No'
  render({ blocked: true, preview: '旧回复', panel: { kind: 'permission', text } })
  expect(document.body.textContent).toContain(text)
  expect(document.body.textContent).not.toContain('旧回复')
  expect(document.querySelector('b')).toBeNull()
  expect(document.querySelectorAll('button')).toHaveLength(1)
  expect(onTerminal).not.toHaveBeenCalled()
  act(() => document.querySelector('button')!.click())
  expect(onTerminal).toHaveBeenCalledOnce()
})

it('区分仅确认提交和已核对正文，失败时不显示成功标识', () => {
  render({ delivery: 'accepted' })
  expect(document.querySelector('[role="status"]')?.textContent).toContain('暂无法核对')
  render({ delivery: 'verified' })
  expect(document.querySelector('[role="status"]')?.textContent).toContain('已核对')
  render({ delivery: 'mismatch' })
  expect(document.querySelector('[role="status"]')).toBeNull()
})
