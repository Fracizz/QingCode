// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { TurnEntry } from '@qn/codex-client'
import { expect, it, vi } from 'vitest'
import { useChatHistory } from './useChatHistory'

function messages(start: number, count: number): TurnEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const key = String(start + index)
    return { kind: 'item', key, item: { kind: 'user', id: key, text: key } }
  })
}

it('桌面对话为长历史限制挂载范围，翻页保留阅读位置并能回到最新', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-chat-entry]')]
  const scroller = () => host.firstElementChild as HTMLDivElement
  const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const index = rows().indexOf(this)
    return index < 0 ? new DOMRect() : new DOMRect(0, index * 20 - scroller().scrollTop, 100, 20)
  })
  let history!: ReturnType<typeof useChatHistory>
  let append!: () => void
  function Conversation({ visible = true }: { visible?: boolean }) {
    const [flow, setFlow] = useState(() => messages(0, 600))
    append = () => setFlow((existing) => [...existing, ...messages(600, 5)])
    history = useChatHistory({
      flow, chatKey: 'history', visible, historyCursor: { turns: 'older' },
      loadEarlierHistory: async (beforeApply) => {
        beforeApply()
        setFlow((existing) => [...messages(-100, 100), ...existing])
      },
    })
    return <div ref={history.scrollRef} onScroll={history.onScroll}><div ref={history.contentRef}>
      {history.visibleFlow.map(({ key }) => <div key={key} data-chat-entry={key} data-turn-anchor={key} />)}
      {!history.hasNewer && <div data-chat-attention="latest-approval" tabIndex={-1} />}
    </div></div>
  }

  try {
    await act(() => root.render(<Conversation />))
    Object.defineProperties(scroller(), {
      scrollHeight: { get: () => rows().length * 20 }, clientHeight: { value: 200 },
    })
    expect(history.firstVisible).toBe(540)
    scroller().scrollTop = 120
    await act(() => history.showEarlier())
    expect(scroller().scrollTop).toBe(1320)
    for (let page = 0; page < 5; page++) {
      scroller().scrollTop = 0
      await act(() => history.showEarlier())
    }
    expect(history.firstVisible).toBe(180)
    expect(rows()).toHaveLength(180)
    expect(history.hasNewer).toBe(true)
    await act(() => append())
    expect(rows()[0]?.dataset.chatEntry).toBe('180')
    await act(() => history.showNewer())
    expect(history.firstVisible).toBe(240)
    await act(() => history.jumpToTurn('0', 0))
    expect(rows()[0]?.dataset.chatEntry).toBe('0')
    expect(rows()).toHaveLength(180)
    scroller().scrollTop = 50
    await act(() => history.showEarlier())
    expect(rows()[0]?.dataset.chatEntry).toBe('-60')
    expect(scroller().scrollTop).toBe(1250)
    await act(() => root.render(<Conversation visible={false} />))
    await act(() => root.render(<Conversation />))
    expect(rows()[0]?.dataset.chatEntry).toBe('-60')
    expect(scroller().scrollTop).toBe(1250)
    await act(() => history.scrollToBottom())
    expect(rows()[0]?.dataset.chatEntry).toBe('545')
    expect(rows().at(-1)?.dataset.chatEntry).toBe('604')
    expect(scroller().scrollTop).toBe(1000)
    expect(history.pinned).toBe(true)

    await act(() => history.jumpToTurn('0', 0))
    expect(history.hasNewer).toBe(true)
    expect(host.querySelector('[data-chat-attention]')).toBeNull()
    await act(() => history.jumpToAttention('latest-approval'))
    expect(history.hasNewer).toBe(false)
    expect(document.activeElement).toBe(host.querySelector('[data-chat-attention="latest-approval"]'))
  } finally {
    await act(() => root.unmount())
    host.remove()
    geometry.mockRestore()
    vi.unstubAllGlobals()
  }
})
