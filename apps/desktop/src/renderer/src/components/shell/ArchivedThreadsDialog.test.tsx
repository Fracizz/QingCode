// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { ThreadSummary } from '../../lib/threads'
import { useCodex } from '../../store/codex'
import { useTargets } from '../../store/targets'
import { ArchivedThreadsDialog } from './ArchivedThreadsDialog'

it('先显示归档首批结果，边加载边恢复，刷新期间保留已有行', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const original = useCodex.getState()
  const { states } = useTargets.getState()
  type Result = Awaited<ReturnType<typeof original.listArchivedThreads>>
  let finishLoad!: (result: Result) => void
  let finishRefresh!: (result: Result) => void
  const threads: ThreadSummary[] = Array.from({ length: 1_000 }, (_, index) => ({
    id: String(index), title: `对话 ${index}`, preview: '', cwd: '/work', updatedAt: 0, agent: 'codex',
  }))
  const listArchivedThreads = vi.fn<typeof original.listArchivedThreads>()
    .mockImplementationOnce(() => new Promise((resolve) => { finishLoad = resolve }))
    .mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve }))
  const restoreThread = vi.fn<typeof original.restoreThread>().mockResolvedValue(undefined)
  useCodex.setState({ listArchivedThreads, restoreThread })
  useTargets.setState({ states: { ...states, local: { id: 'local', state: 'ready' } } })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const dialog = () => document.querySelector('[role="dialog"]')!
  const button = (label: string) => [...dialog().querySelectorAll('button')]
    .find((element) => (element.getAttribute('aria-label') ?? element.textContent?.trim()) === label)!
  const rowCount = () => dialog().querySelectorAll('li').length

  try {
    await act(() => root.render(<ArchivedThreadsDialog targetId="local" onClose={() => {}} />))
    expect(dialog().querySelector('[role="status"]')?.textContent).toBe('正在加载已归档对话…')
    expect(button('刷新').disabled).toBe(true)

    const options = listArchivedThreads.mock.calls[0]?.[1]
    await act(() => options?.onProgress?.(threads.slice(0, 10)))
    expect(rowCount()).toBe(10)
    expect(dialog().querySelector('[role="status"]')).toBeNull()
    expect(button('恢复对话 对话 0').classList.contains('inline-flex')).toBe(true)
    await act(() => button('恢复对话 对话 0').click())
    expect(restoreThread).toHaveBeenCalledWith('local', threads[0])
    expect(rowCount()).toBe(9)

    await act(() => finishLoad({ threads, error: null }))
    expect(rowCount()).toBe(30)
    expect(button('恢复对话 对话 0')).toBeUndefined()
    await act(() => button('加载更多').click())
    expect(rowCount()).toBe(60)

    await act(() => button('刷新').click())
    expect(button('刷新').getAttribute('aria-busy')).toBe('true')
    expect(rowCount()).toBe(60)
    expect(button('刷新').classList.contains('inline-flex')).toBe(true)
    await act(() => finishRefresh({ threads: threads.slice(1, 4), error: null }))
    expect(rowCount()).toBe(3)
    expect(button('刷新').disabled).toBe(false)
  } finally {
    await act(() => root.unmount())
    host.remove()
    useCodex.setState({ listArchivedThreads: original.listArchivedThreads, restoreThread: original.restoreThread })
    useTargets.setState({ states })
    vi.unstubAllGlobals()
  }
})
