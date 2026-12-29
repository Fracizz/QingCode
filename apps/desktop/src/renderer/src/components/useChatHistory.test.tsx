// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { TurnEntry } from '@qn/codex-client'
import { expect, it, vi } from 'vitest'
import { hasReadingPosition, readingPosition, rememberReadingPosition } from '../lib/chatReadingPositions'
import { useChatHistory } from './useChatHistory'

function messages(start: number, count: number): TurnEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const key = String(start + index)
    return { kind: 'item', key, item: { kind: 'user', id: key, text: key } }
  })
}

function historyFixture() {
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
  const measure = (extraHeight = () => 0) => Object.defineProperties(scroller(), {
    scrollHeight: { get: () => rows().length * 20 + extraHeight() }, clientHeight: { value: 200 },
  })
  const cleanup = async () => {
    await act(() => root.unmount())
    host.remove()
    geometry.mockRestore()
    vi.unstubAllGlobals()
  }
  return { host, root, rows, scroller, measure, cleanup }
}

it('主聊按消息锚点恢复旧页，等待首批数据且不会在其他主机、缺失消息或回到底部后误恢复', async () => {
  const { host, root, rows, scroller, measure, cleanup } = historyFixture()
  const a = JSON.stringify(['ssh', 'codex', 'thread'])
  const b = JSON.stringify(['local', 'codex', 'thread'])
  let history!: ReturnType<typeof useChatHistory>
  function Conversation({ chat, flow }: { chat: string; flow: TurnEntry[] }) {
    history = useChatHistory({ flow, chatKey: chat, readingKey: chat, loadEarlierHistory: async () => {} })
    return <div ref={history.scrollRef} onScroll={history.onScroll}><div ref={history.contentRef}>
      {history.visibleFlow.map(({ key }) => <div key={key} data-chat-entry={key}>不应保存的正文</div>)}
    </div></div>
  }
  const show = (chat: string, flow: TurnEntry[]) => act(() => root.render(<Conversation chat={chat} flow={flow} />))
  try {
    await show(a, messages(0, 600))
    measure()
    await act(() => history.jumpToEntry('77'))
    scroller().scrollTop = 605
    await act(() => { scroller().dispatchEvent(new Event('scroll')) })
    expect(readingPosition(a)).toEqual({ key: '77', offset: -5 })
    window.dispatchEvent(new Event('pagehide'))
    expect(JSON.parse(localStorage.getItem('qn-chat-reading-positions')!)).toEqual([[a, '77', -5]])

    await show(b, messages(0, 600))
    expect(history.pinned).toBe(true)
    expect(scroller().scrollTop).toBe(1000)
    await show(a, [])
    expect(hasReadingPosition(a)).toBe(true)
    await show(a, messages(-20, 660))
    expect(history.pinned).toBe(false)
    expect(history.hasNewer).toBe(true)
    expect(rows().length).toBeLessThanOrEqual(180)
    expect(host.querySelector('[data-chat-entry="77"]')?.getBoundingClientRect().top).toBe(-5)

    await act(() => history.scrollToBottom())
    expect(hasReadingPosition(a)).toBe(false)
    await show(b, messages(0, 600))
    rememberReadingPosition(a, { key: '77', offset: -5 })
    await show(a, messages(300, 600))
    expect(history.pinned).toBe(true)
    expect(scroller().scrollTop).toBe(1000)
    expect(hasReadingPosition(a)).toBe(false)
  } finally {
    await cleanup()
  }
})

it('切换后图片先于滚动事件撑高正文时继续贴底，手动上翻后停止跟随', async () => {
  const { root, scroller, measure, cleanup } = historyFixture()
  let resize!: () => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe() {}
    disconnect() {}
  })
  let history!: ReturnType<typeof useChatHistory>
  function Conversation({ chat }: { chat: string }) {
    history = useChatHistory({ flow: messages(0, 60), chatKey: chat, loadEarlierHistory: async () => {} })
    return <div ref={history.scrollRef} onScroll={history.onScroll}><div ref={history.contentRef}>
      {history.visibleFlow.map(({ key }) => <div key={key} data-chat-entry={key} />)}
    </div></div>
  }
  try {
    await act(() => root.render(<Conversation chat="a" />))
    let imageHeight = 0
    measure(() => imageHeight)
    await act(() => root.render(<Conversation chat="b" />))
    expect(scroller().scrollTop).toBe(1000)
    imageHeight = 100
    await act(() => { scroller().dispatchEvent(new Event('scroll')) })
    resize()
    expect(history.pinned).toBe(true)
    expect(scroller().scrollTop).toBe(1100)
    scroller().scrollTop = 800
    await act(() => { scroller().dispatchEvent(new Event('scroll')) })
    resize()
    expect(history.pinned).toBe(false)
    expect(scroller().scrollTop).toBe(800)
  } finally {
    await cleanup()
  }
})

it('桌面对话为长历史限制挂载范围，翻页保留阅读位置并能回到最新', async () => {
  const { host, root, rows, scroller, measure, cleanup } = historyFixture()
  let history!: ReturnType<typeof useChatHistory>
  let append!: () => void
  function Conversation({ visible = true }: { visible?: boolean }) {
    const [flow, setFlow] = useState(() => messages(0, 600))
    append = () => setFlow((existing) => [...existing, ...messages(600, 5)])
    history = useChatHistory({
      flow, chatKey: 'history', visible, hasEarlier: true,
      loadEarlierHistory: async (beforeApply) => {
        beforeApply()
        setFlow((existing) => [...messages(-100, 100), ...existing])
      },
    })
    return <div ref={history.scrollRef} onScroll={history.onScroll}><div ref={history.contentRef}>
      <button ref={history.earlierButtonRef} disabled={history.historyLoading} />
      {history.visibleFlow.map(({ key }) => <div key={key} data-chat-entry={key} data-turn-anchor={key} />)}
      {!history.hasNewer && <div data-chat-attention="latest-approval" tabIndex={-1} />}
    </div></div>
  }

  try {
    await act(() => root.render(<Conversation />))
    measure()
    expect(history.firstVisible).toBe(540)
    const scrollTo = (top: number) => act(() => {
      scroller().scrollTop = top
      scroller().dispatchEvent(new Event('scroll'))
    })
    await scrollTo(400)
    expect(history.firstVisible).toBe(540)
    await scrollTo(120)
    expect(history.firstVisible).toBe(480)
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
    await scrollTo(250)
    await scrollTo(50)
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
    await cleanup()
  }
})

it('整页不足一屏时在顶部向上滚轮可翻页，只有少量溢出时滚到顶也能继续翻页', async () => {
  const { root, rows, scroller, measure, cleanup } = historyFixture()
  const load = vi.fn()
  function Conversation() {
    const [flow, setFlow] = useState(() => messages(0, 10))
    const history = useChatHistory({
      flow, chatKey: 'short', hasEarlier: true,
      loadEarlierHistory: async (reveal) => {
        load()
        reveal()
        setFlow((rows) => [...messages(-rows.length, 1), ...rows])
      },
    })
    return <div ref={history.scrollRef} onScroll={history.onScroll}>
      <button ref={history.earlierButtonRef} />
      <div ref={history.contentRef}>{flow.map(({ key }) => <div key={key} data-chat-entry={key} />)}</div>
    </div>
  }
  try {
    await act(() => root.render(<Conversation />))
    measure()
    const wheel = (deltaY: number) => act(() => { scroller().dispatchEvent(new WheelEvent('wheel', { deltaY })) })
    await wheel(100)
    const inner = rows()[0]!
    inner.scrollTop = 20
    await act(() => {
      inner.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -10 }))
      scroller().dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: -10 }))
    })
    expect(load).not.toHaveBeenCalled()
    await wheel(-100)
    expect(load).toHaveBeenCalledTimes(1)
    expect(scroller().scrollTop).toBe(20)
    await act(() => {
      scroller().scrollTop = 0
      scroller().dispatchEvent(new Event('scroll'))
    })
    expect(load).toHaveBeenCalledTimes(2)
    expect(scroller().scrollTop).toBe(20)
  } finally {
    await cleanup()
  }
})

it('上滚接近顶部只请求一次，失败后等待用户手动重试', async () => {
  const { root, scroller, measure, cleanup } = historyFixture()
  const flow = messages(0, 60)
  const load = vi.fn(async () => { throw new Error('offline') })
  let history!: ReturnType<typeof useChatHistory>
  function Conversation() {
    history = useChatHistory({ flow, chatKey: 'retry', hasEarlier: true, loadEarlierHistory: load })
    return <div ref={history.scrollRef} onScroll={history.onScroll}>
      <button ref={history.earlierButtonRef} disabled={history.historyLoading} />
      <div ref={history.contentRef}>{flow.map(({ key }) => <div key={key} data-chat-entry={key} />)}</div>
    </div>
  }
  const scrollTo = (top: number) => {
    scroller().scrollTop = top
    scroller().dispatchEvent(new Event('scroll'))
  }
  try {
    await act(() => root.render(<Conversation />))
    measure()
    await act(() => {
      scrollTo(500)
      scrollTo(150)
      scrollTo(60)
    })
    expect(load).toHaveBeenCalledTimes(1)
    expect(history.historyError).toBeTruthy()
    await act(() => scrollTo(0))
    expect(load).toHaveBeenCalledTimes(1)
    await act(() => history.showEarlier())
    expect(load).toHaveBeenCalledTimes(2)
  } finally {
    await cleanup()
  }
})

it('拖选和保留选区时暂停自动贴底，清除选区后继续跟随新消息', async () => {
  const { root, rows, scroller, measure, cleanup } = historyFixture()
  function Conversation({ flow }: { flow: TurnEntry[] }) {
    const history = useChatHistory({ flow, chatKey: 'selection', loadEarlierHistory: async () => {} })
    return <div ref={history.scrollRef}><div ref={history.contentRef}>
      {history.visibleFlow.map(({ key }) => <div key={key} data-chat-entry={key}>消息正文</div>)}
    </div></div>
  }
  const show = (count: number) => act(() => root.render(<Conversation flow={messages(0, count)} />))
  const selection = document.getSelection()!
  try {
    await show(10)
    measure()
    scroller().setAttribute('data-qn-select-scope', '')
    await show(11)
    expect(scroller().scrollTop).toBe(0)
    selection.selectAllChildren(rows()[2]!)
    scroller().removeAttribute('data-qn-select-scope')
    await show(12)
    expect(scroller().scrollTop).toBe(0)
    selection.removeAllRanges()
    await show(13)
    expect(scroller().scrollTop).toBe(60)
  } finally {
    selection.removeAllRanges()
    await cleanup()
  }
})
