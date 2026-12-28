// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LandedBadge } from './LandedBadge'
import { serverCall } from './serverCall'

vi.mock('./serverCall', () => ({ serverCall: vi.fn() }))

it('管理页可见时只读一次，切换合入目标后按新分支查询', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  let visible!: () => void
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      visible = () => callback([{ isIntersecting: true }])
    }
    observe() {}
    disconnect() {}
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const calls = vi.mocked(serverCall)
  const base = { branch: 'feature', linked: true, updatedAt: Date.now() }
  calls.mockResolvedValueOnce({ status: { ...base, base: 'test', state: 'landed', count: 0, remote: false } })
    .mockResolvedValueOnce({ status: { ...base, base: 'origin/master', state: 'ahead', count: 611, remote: true } })
  const render = (targetRef?: string) => act(() => root.render(
    <LandedBadge targetId="ssh" cwd="/repo" id="separate" targetRef={targetRef} />))
  try {
    await render()
    expect(calls).not.toHaveBeenCalled()
    await act(() => visible())
    expect(host.textContent).toBe('已合入 · test')
    expect(host.firstElementChild?.getAttribute('data-qn-tip')).not.toContain('以上次获取为准')
    await act(() => vi.advanceTimersByTimeAsync(180_000))
    expect(calls).toHaveBeenCalledTimes(1)
    await render('refs/remotes/origin/master')
    expect(host.textContent).toBe('')
    await act(() => visible())
    expect(calls).toHaveBeenLastCalledWith('ssh', 'git.worktree.landed', {
      cwd: '/repo', id: 'separate', targetRef: 'refs/remotes/origin/master',
    })
    expect(host.textContent).toBe('未合入 99+ · origin/master')
    expect(host.firstElementChild?.getAttribute('data-qn-tip')).toMatch(/共 611 个提交未合入.*以上次获取为准/)
  } finally {
    await act(() => root.unmount())
    calls.mockReset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
