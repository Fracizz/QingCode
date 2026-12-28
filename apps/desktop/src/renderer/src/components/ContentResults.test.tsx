// @vitest-environment jsdom
import { act, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { searchJump, type ContentHit, type ItemView } from '@qn/codex-client'
import { ContentResults } from './ContentResults'
import { ChatFind } from './ChatFind'

const project = { id: 'p', targetId: 't', name: 'Project', path: '/test', trusted: true }
const hit: ContentHit = { agent: 'codex', threadId: 'abc', cwd: project.path, title: 'Test', role: 'assistant',
  snippet: 'Hello', archived: false, updatedAt: 1, occurrence: 0 }

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
})
afterEach(() => {
  searchJump.set()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('debounces and cancels jobs, lists offline hosts and confirms archive restore', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const open = vi.fn(async () => {})
  const rpc = vi.fn().mockImplementation((_, request) => {
    if (request.params.query === 'first') return new Promise(() => {})
    return Promise.resolve({ hits: [{ ...hit, archived: true }], done: true, total: 1, scanned: 1 })
  })
  const render = (query: string) => act(() => root.render(<ContentResults desktop={null} query={query} projects={[project]}
    selectedProjectId={project.id} selectedTargetId={project.targetId} targets={[
      { id: 't', name: 'Local', ready: true, supported: true }, { id: 'offline', name: 'Remote', ready: false, supported: true },
    ]} open={open} rpc={rpc} />))
  try {
    await render('ignored')
    await render('first')
    await act(() => vi.advanceTimersByTimeAsync(301))
    expect(rpc).toHaveBeenCalledOnce()
    await render('second')
    expect(rpc).toHaveBeenLastCalledWith('t', expect.objectContaining({ method: 'thread.search.cancel' }))
    await act(() => host.querySelectorAll('button')[2]!.click())
    await act(() => vi.advanceTimersByTimeAsync(301))
    expect(host.textContent).toContain('Remote')
    const button = host.querySelector<HTMLButtonElement>('[data-search-result]')!
    await act(() => button.click())
    expect(open).not.toHaveBeenCalled()
    await act(() => button.click())
    expect(open).toHaveBeenCalledOnce()
    expect(searchJump.get()?.hit.threadId).toBe('abc')
  } finally { await act(() => root.unmount()) }
})
it('高亮多词和特殊字符，缩短命中前的长文本，打开时保留完整定位片段', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const open = vi.fn(async () => {})
  const snippet = '长消息'.repeat(12) + 'NEM 对应 a.b，另有 axb、nem'
  try {
    await act(() => root.render(<ContentResults desktop={null} query="nem a.b" projects={[project]}
      selectedProjectId="p" selectedTargetId="t" targets={[{ id: 't', name: 'Local', ready: true, supported: true }]}
      open={open} rpc={async () => ({ hits: [{ ...hit, snippet }], done: true, scanned: 1, total: 1 })} />))
    await act(() => vi.advanceTimersByTimeAsync(301))
    const button = host.querySelector<HTMLButtonElement>('[data-search-result]')!
    expect(Array.from(button.querySelectorAll('mark'), (el) => el.textContent)).toEqual(['NEM', 'a.b', 'nem'])
    expect(button.textContent).not.toContain(snippet)
    await act(() => button.click())
    expect(searchJump.get()?.hit.snippet).toBe(snippet)
  } finally { await act(() => root.unmount()) }
})

it('reads earlier pages until the requested role and occurrence are visible', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const jump = vi.fn()
  const rows: ItemView[] = [{ kind: 'agent', text: 'Hello', streaming: false, id: 'a' }, { kind: 'user', text: 'Hello', id: 'u' }]
  function Chat() {
    const ref = useRef<HTMLDivElement>(null)
    const [page, setPage] = useState(1)
    return <ChatFind searchKey="address" chatKey="key" items={rows.slice(page)} scrollRef={ref}
      cursor={page ? 'older' : null} loadEarlier={async () => setPage(0)} onJump={jump}>
      <div ref={ref} />
    </ChatFind>
  }
  try {
    searchJump.set({ key: 'address', hit })
    await act(() => root.render(<Chat />))
    expect(jump).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(350))
    expect(jump).toHaveBeenCalledExactlyOnceWith('a')
  } finally { await act(() => root.unmount()) }
})
