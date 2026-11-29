// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { chatTimeline } from '../chatGroups'
import { useChatScroll } from './useChatScroll'

it('切回对话时保留正在阅读的历史，即使期间又收到消息和引导', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const host = document.createElement('div')
  const root = createRoot(host)
  const entries = (count: number) => chatTimeline(Array.from({ length: count }, (_, index) => ({
    kind: 'user', id: `message-${index}`, text: `消息 ${index}`,
  })), [], false)

  function Conversation({ id, timeline, steerCount = 0 }: {
    id: string; timeline: ReturnType<typeof chatTimeline>; steerCount?: number
  }) {
    const scroll = useChatScroll({
      chatKey: id, timeline, historyCursor: undefined, approvalCount: 0, progress: null,
      interrupted: false, turnError: undefined, pendingSteerCount: steerCount, loadEarlierHistory: async () => {},
    })
    return (
      <div ref={scroll.scrollRef} onScroll={scroll.updateScroll}>
        <div ref={scroll.contentRef}>
          {timeline.slice(scroll.firstVisible).map(({ key }) => <div key={key} data-chat-entry={key} />)}
        </div>
      </div>
    )
  }

  try {
    await act(() => root.render(<Conversation id="a" timeline={entries(80)} />))
    const scroller = host.firstElementChild as HTMLDivElement
    Object.defineProperties(scroller, { scrollHeight: { value: 4000 }, clientHeight: { value: 600 } })
    await act(() => {
      scroller.scrollTop = 240
      scroller.dispatchEvent(new Event('scroll'))
    })
    await act(() => root.render(<Conversation id="b" timeline={entries(1)} />))
    expect(scroller.scrollTop).toBe(4000)
    await act(() => root.render(<Conversation id="a" timeline={entries(90)} steerCount={1} />))
    expect(host.querySelector<HTMLElement>('[data-chat-entry]')?.dataset.chatEntry).toBe('message-20')
    expect(scroller.scrollTop).toBe(240)
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
