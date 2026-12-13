// @vitest-environment jsdom
import type { TerminalChatState } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TerminalDeliveryStatus, TerminalHistoryLoading, TerminalLive } from './TerminalLive'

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

it('聊天记录快速返回时不闪动，长时间读取才提示，结束后立即收起', () => {
  vi.useFakeTimers()
  act(() => root.render(<TerminalHistoryLoading />))
  act(() => vi.advanceTimersByTime(349))
  expect(document.querySelector('[role="status"]')).toBeNull()
  act(() => root.render(null))
  act(() => vi.advanceTimersByTime(350))
  expect(document.querySelector('[role="status"]')).toBeNull()

  act(() => root.render(<TerminalHistoryLoading />))
  act(() => vi.advanceTimersByTime(350))
  expect(document.querySelector('[role="status"]')?.textContent).toBe('正在读取聊天记录…')
  act(() => root.render(null))
  expect(document.querySelector('[role="status"]')).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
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

it('临时正文沿用聊天的流式样式，正式回复到达时即使预览尚未清理也只显示正式回复', () => {
  const user = { kind: 'user', id: 'u', text: '问题' } as const
  render({ items: [user], preview: '临时正文\n**保留屏幕字符**' })
  expect(document.querySelector('.qn-markdown.qn-streaming p')?.textContent).toBe('临时正文\n**保留屏幕字符**')
  expect(document.querySelector('button')).toBeNull()
  render({ items: [user], preview: '临时正文继续' })
  expect(document.querySelector('.qn-streaming p')?.textContent).toBe('临时正文继续')
  render({ items: [user, { kind: 'agent', id: 'a', text: '正式回复', streaming: false }], preview: '旧预览' })
  expect(document.querySelector('.qn-streaming')).toBeNull()
  expect(document.body.textContent).not.toContain('旧预览')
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

it('输入区只提示原生排队和未完整核对的提交', () => {
  render({ delivery: 'accepted' })
  expect(document.querySelector('[role="status"]')?.textContent).toContain('暂无法核对')
  render({ delivery: 'queued' })
  expect(document.querySelector('[role="status"]')?.textContent).toContain('已进入 Claude 队列')
  for (const delivery of ['sending', 'submitted', 'verified', 'mismatch'] as const) {
    render({ delivery })
    expect(document.querySelector('[role="status"]')).toBeNull()
  }
})
