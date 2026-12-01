// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { TurnEntry } from '@qn/codex-client'
import { TooltipProvider } from './primitives'
import { TurnNavigation } from './TurnNavigation'

it('长对话轮次栏按窗口挂载，仍能用键盘跳到首尾', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const flow: TurnEntry[] = Array.from({ length: 1000 }, (_, index) => ({
    kind: 'item', key: String(index), item: { id: String(index), text: '消息', kind: 'user' },
  }))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const onJump = vi.fn()
  const buttons = () => host.querySelectorAll<HTMLButtonElement>('nav button')
  const key = (name: string) => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }))
  try {
    await act(() => root.render(<TooltipProvider>
      <TurnNavigation flow={flow} firstVisible={940} hasNewer={false} scrollRef={createRef()} contentRef={createRef()} onJump={onJump} />
    </TooltipProvider>))
    expect(buttons()).toHaveLength(32)
    await act(() => buttons()[31]!.focus())
    await act(() => { key('Home') })
    expect(document.activeElement?.getAttribute('data-turn-position')).toBe('0')
    await act(() => { key('End') })
    expect(document.activeElement?.getAttribute('data-turn-position')).toBe('999')
    await act(() => { (document.activeElement as HTMLButtonElement).click() })
    expect(onJump).toHaveBeenCalledWith('999', 999)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
