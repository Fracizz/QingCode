// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { chatTimeline } from '../chatGroups'
import { useChatScroll } from './useChatScroll'

it('冷开定位到已保存消息，补齐历史改变条目位置后仍对齐该消息', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const host = document.createElement('div')
  const root = createRoot(host)
  const position = { firstKey: 'message-20', top: 240, anchor: { key: 'message-27', offset: -12 } }
  const base = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
  let anchorTop = 228
  base.mockImplementation(function (this: HTMLElement) {
    const scroller = host.firstElementChild as HTMLDivElement | null
    const top = this.dataset.chatEntry === 'message-27' ? anchorTop - (scroller?.scrollTop ?? 0) : 0
    return new DOMRect(0, top, 100, 18)
  })

  const transcript = (count: number) => chatTimeline(Array.from({ length: count }, (_, index) => ({
    kind: 'user', id: `message-${index}`, text: '消息',
  })), [], false)
  function Conversation({ timeline }: { timeline: ReturnType<typeof chatTimeline> }) {
    const scroll = useChatScroll({
      chatKey: 'a', timeline, historyCursor: null, approvalCount: 0, progress: null,
      interrupted: false, turnError: undefined, pendingSteerCount: 0, loadEarlierHistory: async () => {}, readingPosition: position,
    })
    return <div ref={(node) => {
      scroll.scrollRef.current = node
      if (node) Object.defineProperties(node, { scrollHeight: { value: 4000, configurable: true }, clientHeight: { value: 600, configurable: true } })
    }}><div ref={scroll.contentRef}>
      {timeline.slice(scroll.firstVisible, scroll.lastVisible).map(({ key }) => <div key={key} data-chat-entry={key} />)}
    </div></div>
  }

  try {
    await act(() => root.render(<Conversation timeline={transcript(80)} />))
    const scroller = host.firstElementChild as HTMLDivElement
    expect(scroller.scrollTop).toBe(240)
    anchorTop += 100
    await act(() => root.render(<Conversation timeline={transcript(100)} />))
    expect(scroller.scrollTop).toBe(340)
  } finally {
    await act(() => root.unmount())
    base.mockRestore()
    vi.unstubAllGlobals()
  }
})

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
      <div ref={scroll.scrollRef} onScroll={() => scroll.updateScroll()}>
        <div ref={scroll.contentRef}>
          {timeline.slice(scroll.firstVisible, scroll.lastVisible).map(({ key }) => <div key={key} data-chat-entry={key} />)}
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

it('展开长历史时限制挂载范围，回到末尾后继续跟随新消息', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
  const entries = (count: number) => chatTimeline(Array.from({ length: count }, (_, index) => ({
    kind: 'user' as const, id: String(index), text: '消息',
  })), undefined, false)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let actions!: ReturnType<typeof useChatScroll>
  function History({ count }: { count: number }) {
    const timeline = entries(count)
    actions = useChatScroll({
      chatKey: 'long', timeline, historyCursor: null, approvalCount: 0,
      progress: null, interrupted: false, turnError: undefined, pendingSteerCount: 0, loadEarlierHistory: async () => {},
    })
    return <div ref={actions.scrollRef} onScroll={() => actions.updateScroll(actions.firstVisible > 0)}><div ref={actions.contentRef}>
      {timeline.slice(actions.firstVisible, actions.lastVisible).map(({ key }) => <div key={key} data-chat-entry={key} />)}
    </div></div>
  }
  try {
    await act(() => root.render(<History count={600} />))
    expect(actions.firstVisible).toBe(540)
    const scroller = host.firstElementChild as HTMLDivElement
    Object.defineProperties(scroller, { scrollHeight: { value: 4000 }, clientHeight: { value: 600 } })
    const scrollTo = (top: number) => act(() => {
      scroller.scrollTop = top
      scroller.dispatchEvent(new Event('scroll'))
    })
    await scrollTo(300)
    await scrollTo(140)
    expect(actions.firstVisible).toBe(480)
    await scrollTo(150)
    expect(actions.firstVisible).toBe(480)
    for (let n = 0; n < 5; n++) await act(() => actions.showEarlier())
    expect(actions.firstVisible).toBe(180)
    expect(actions.lastVisible).toBe(360)
    expect(host.querySelectorAll('[data-chat-entry]')).toHaveLength(180)
    await act(() => actions.showNewer())
    expect(actions.firstVisible).toBe(240)
    for (let n = 0; n < 3; n++) await act(() => actions.showNewer())
    expect(actions.lastVisible).toBe(600)
    await act(() => {
      scroller.scrollTop = 3400
      scroller.dispatchEvent(new Event('scroll'))
    })
    await act(() => root.render(<History count={620} />))
    expect(actions.lastVisible).toBe(620)
    await act(() => actions.jumpToLatest())
    expect(actions.firstVisible).toBe(560)
    expect(actions.lastVisible).toBe(620)
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('上翻取回超过挂载上限的一页时，从原首条向前分批显示，不跳到整页开头', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const host = document.createElement('div')
  const root = createRoot(host)
  const load = vi.fn()
  let view!: ReturnType<typeof useChatScroll>
  function Conversation() {
    const [older, setOlder] = useState(0)
    const timeline = chatTimeline(Array.from({ length: 40 + older }, (_, i) =>
      ({ kind: 'user', id: String(i - older), text: '正文' })), [], false)
    view = useChatScroll({
      chatKey: 'a', timeline, historyCursor: older ? null : { turns: 'older' }, approvalCount: 0,
      progress: null, interrupted: false, turnError: undefined, pendingSteerCount: 0,
      loadEarlierHistory: async (beforeApply) => {
        load()
        beforeApply()
        setOlder(220)
      },
    })
    return <div ref={view.scrollRef}><div ref={view.contentRef}>
      {timeline.slice(view.firstVisible, view.lastVisible).map(({ key }) => <div key={key} data-chat-entry={key} />)}
    </div></div>
  }
  try {
    await act(() => root.render(<Conversation />))
    await act(() => view.showEarlier())
    expect(host.querySelector('[data-chat-entry="0"]')).not.toBeNull()
    expect(host.querySelector<HTMLElement>('[data-chat-entry]')?.dataset.chatEntry).toBe('-60')
    await act(() => view.showEarlier())
    expect(host.querySelector<HTMLElement>('[data-chat-entry]')?.dataset.chatEntry).toBe('-120')
    expect(load).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it('查找结果可跳到虚拟窗口以外的旧消息，继续翻页后仍按消息 ID 定位', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  const host = document.createElement('div')
  const root = createRoot(host)
  const base = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
  base.mockImplementation(function (this: HTMLElement) {
    const index = this.dataset.chatEntry ? Array.from(this.parentElement!.children).indexOf(this) : 0
    return new DOMRect(0, index * 24, 100, 24)
  })
  let jump!: (id: string) => void
  function Conversation({ older }: { older: number }) {
    const timeline = chatTimeline(Array.from({ length: 500 + older }, (_, i) =>
      ({ kind: 'user', id: String(i - older), text: '正文' })), [], false)
    const view = useChatScroll({
      chatKey: 'a', timeline, historyCursor: null, approvalCount: 0, progress: null,
      interrupted: false, turnError: undefined, pendingSteerCount: 0, loadEarlierHistory: async () => {},
    })
    jump = view.jumpToEntry
    return <div ref={view.scrollRef}><div ref={view.contentRef}>
      {timeline.slice(view.firstVisible, view.lastVisible).map(({ key }) => <div key={key} data-chat-entry={key} />)}
    </div></div>
  }
  try {
    await act(() => root.render(<Conversation older={0} />))
    expect(host.querySelector('[data-chat-entry="100"]')).toBeNull()
    await act(() => jump('100'))
    expect(host.firstElementChild?.scrollTop).toBe(30 * 24 - 12)
    await act(() => root.render(<Conversation older={200} />))
    expect(host.querySelector('[data-chat-entry="100"]')).not.toBeNull()
    await act(() => jump('490'))
    expect(host.querySelector('[data-chat-entry="490"]')).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    base.mockRestore()
    vi.unstubAllGlobals()
  }
})
