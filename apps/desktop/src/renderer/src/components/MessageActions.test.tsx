// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as clipboard from '../lib/clipboard'
import { MessageItem } from './MessageItem'
import { MessageActions } from './MessageActions'
import { TooltipProvider } from './primitives'

it('复制失败保留复制图标并显示错误，重试成功后显示勾选', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><MessageActions markdown="**原文**" /></TooltipProvider>))
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="复制 Markdown 原文"]')!
    const feedback = host.querySelector('[role="status"]')!
    await act(async () => button.click())
    expect(feedback.textContent).toBe('复制失败')
    expect(feedback.classList.contains('text-qn-danger')).toBe(true)
    expect(button.querySelector('.lucide-copy')).not.toBeNull()
    await act(async () => button.click())
    expect(feedback.textContent).toBe('已复制')
    expect(button.querySelector('.lucide-check')).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
    copy.mockRestore()
    vi.unstubAllGlobals()
  }
})

it.each([
  ['claude-opus-5-5', 'Opus 5.5'], ['claude-sonnet-4-6[1m]', 'Sonnet 4.6 (1M)'], ['gpt-5.4', 'gpt-5.4'],
])('已完成回复只在更多操作里显示该条消息的模型 %s', async (model, label) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><MessageItem item={{
      kind: 'agent', id: 'answer', text: '已完成', streaming: false, model,
    }} /></TooltipProvider>))
    expect(host.textContent).toBe('已完成')
    await act(() => host.querySelector('button[aria-label="更多操作"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
    expect(document.querySelector('[role="menu"]')?.textContent).toContain(`回复模型：${label}`)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
