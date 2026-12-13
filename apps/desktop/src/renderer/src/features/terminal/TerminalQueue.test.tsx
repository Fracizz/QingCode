// @vitest-environment jsdom
import type { TerminalChatController, TerminalChatState } from '@qn/codex-client'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { TerminalQueue } from './TerminalQueue'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('排队消息可移到新终端对话或分支，带图片的消息不提供', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const replaceQueue = vi.fn(async () => true)
  const controller = { current: { replaceQueue } as unknown as TerminalChatController }
  const open = vi.fn()
  const state = {
    queueItems: [{ text: '另起一题', images: [] }, { text: '看图', images: ['/tmp/a.png'] }],
    queueVersion: 'v1', working: true, writable: true,
  } as unknown as TerminalChatState
  const more = (index: number) => host.querySelectorAll<HTMLButtonElement>('[aria-label="更多操作"]')[index]!
  const items = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
  const openMenu = (index: number) => act(() => more(index).dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })))
  try {
    await act(() => root.render(<TooltipProvider>
      <TerminalQueue state={state} controller={controller} draft="" canAdd={false} hasAttachments={false}
        onSend={vi.fn()} setDraft={vi.fn()} disabled={false}
        newThread={{ modes: ['start', 'continue'], open }} />
    </TooltipProvider>))
    await openMenu(1)
    expect(items().map((item) => item.textContent)).not.toContain('新对话开始')
    await act(() => document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' })))
    await openMenu(0)
    expect(items().map((item) => item.textContent)).toEqual(expect.arrayContaining(['新对话开始', '新对话继续']))
    await act(() => items().find((item) => item.textContent === '新对话继续')!.click())
    expect(replaceQueue).toHaveBeenCalledWith([{ text: '看图', images: ['/tmp/a.png'] }], 'v1')
    expect(open).toHaveBeenCalledExactlyOnceWith('continue', '另起一题')
  } finally {
    act(() => root.unmount())
    host.remove()
  }
})
