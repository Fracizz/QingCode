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
      <TurnNavigation chatKey="chat" flow={flow} firstVisible={940} hasNewer={false} scrollRef={createRef()} contentRef={createRef()} onJump={onJump} />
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

it('轮次不足时清空刻度但保留节点，避免合成层残影', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const one: TurnEntry[] = [{ kind: 'item', key: '0', item: { id: '0', text: '消息', kind: 'user' } }]
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const render = (flow: TurnEntry[], chatKey: string) => root.render(<TooltipProvider>
    <TurnNavigation chatKey={chatKey} flow={flow} firstVisible={0} hasNewer={false}
      scrollRef={createRef()} contentRef={createRef()} onJump={vi.fn()} />
  </TooltipProvider>)
  try {
    await act(() => render([...one, { kind: 'item', key: '1', item: { id: '1', text: '再问', kind: 'user' } }], 'a'))
    const rail = host.querySelector('nav')
    expect(host.querySelectorAll('nav button')).toHaveLength(2)
    // 换到只有一轮的对话：同一个 nav 节点被清空，而不是卸载。
    await act(() => render(one, 'b'))
    expect(host.querySelector('nav')).toBe(rail)
    expect(host.querySelectorAll('nav button')).toHaveLength(0)
    expect(rail?.className).not.toContain('will-change-transform')
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
