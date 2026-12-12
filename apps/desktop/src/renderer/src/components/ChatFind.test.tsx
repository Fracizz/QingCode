// @vitest-environment jsdom
import { act, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ItemView } from '@qn/codex-client'
import { ChatFind, FindQuote } from './ChatFind'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('查找原文时补齐历史，重复原文只列候选，查找跳转不发送消息', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const jump = vi.fn()
  const load = vi.fn()
  const rows: ItemView[] = [
    { id: 'first', kind: 'agent', text: '相同原文', streaming: false },
    { id: 'second', kind: 'agent', text: '相同原文', streaming: false },
    { id: 'third', kind: 'user', text: '> 相同原文' },
  ]
  function Conversation({ chatKey }: { chatKey: string }) {
    const scrollRef = useRef<HTMLDivElement>(null)
    const [page, setPage] = useState(2)
    return <main data-chat-find-scope="">
      <ChatFind chatKey={chatKey} scrollRef={scrollRef} items={rows.slice(page)} cursor={page ? String(page) : null}
        loadEarlier={async () => { load(); setPage((old) => old - 1) }} onJump={jump}>
        <div ref={scrollRef}>
          {rows.slice(page).map((row) => <div data-chat-entry={row.id} key={row.id} />)}
          <FindQuote before="third" text="相同原文" />
        </div>
      </ChatFind>
    </main>
  }
  const click = (label: string) => act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click())
  try {
    await act(() => root.render(<Conversation chatKey="a" />))
    await click('查找引用原文')
    await act(() => vi.advanceTimersByTimeAsync(350))
    await act(() => vi.advanceTimersByTimeAsync(100))
    expect(load).toHaveBeenCalledTimes(2)
    expect(host.querySelector('[role=status]')?.textContent).toContain('0/2')
    expect(jump).not.toHaveBeenCalled()
    await click('上条匹配消息')
    expect(jump).toHaveBeenLastCalledWith('second')
    await act(() => vi.advanceTimersByTimeAsync(20))
    expect(host.querySelector('[data-find-result]')?.getAttribute('data-chat-entry')).toBe('second')
    await click('下条匹配消息')
    expect(jump).toHaveBeenLastCalledWith('first')
    await act(() => root.render(<Conversation chatKey="b" />))
    expect(host.querySelector('input')).toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})

it('Ctrl+F 限于当前聊天，关闭时不再继续翻页，游标不变时不反复读取', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const scrollRef = { current: null }
  const loadEarlier = vi.fn(async () => {})
  const key = (target: HTMLElement, key: string) => act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: key === 'f', bubbles: true }))
  })
  try {
    await act(() => root.render(<div data-chat-find-scope="">
      <ChatFind chatKey="c" scrollRef={scrollRef} cursor="one" loadEarlier={loadEarlier} onJump={() => {}}>
        <div ref={scrollRef}><FindQuote before="third" text="内容" /></div>
      </ChatFind>
    </div>))
    const inline = host.querySelector<HTMLButtonElement>('.qn-chat-find button[aria-label="查找对话正文"]')!
    await act(() => inline.click())
    expect(document.activeElement).toBe(host.querySelector('.qn-chat-find input'))
    await key(host.querySelector('input')!, 'Escape')
    expect(document.activeElement).toBe(host.querySelector('.qn-chat-find button[aria-label="查找对话正文"]'))
    await key(document.body, 'f')
    expect(host.querySelector('input')).toBeNull()
    await key(host.firstElementChild as HTMLElement, 'f')
    expect(host.querySelector('input')).not.toBeNull()
    await act(() => host.querySelector<HTMLButtonElement>('.qn-find-quote')!.click())
    await key(host.querySelector('input')!, 'Escape')
    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(loadEarlier).not.toHaveBeenCalled()
    await act(() => host.querySelector<HTMLButtonElement>('.qn-find-quote')!.click())
    await act(() => vi.advanceTimersByTimeAsync(1000))
    expect(loadEarlier).toHaveBeenCalledOnce()
    expect(host.querySelector('button[aria-label="继续查找历史"]')).not.toBeNull()
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})
