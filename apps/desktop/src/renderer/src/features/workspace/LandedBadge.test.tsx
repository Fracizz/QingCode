// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LandedBadge } from './LandedBadge'
import { serverCall } from './serverCall'

vi.mock('./serverCall', () => ({ serverCall: vi.fn() }))

it('仅查询可见行，同项目共用请求，按工作区归属展示状态，移出视口后停止轮询', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const visible: ((value: boolean) => void)[] = []
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      visible.push((isIntersecting) => callback([{ isIntersecting }]))
    }
    observe() {}
    disconnect() {}
  })
  const rootNode = document.createElement('div')
  const root = createRoot(rootNode)
  const base = { branch: 'feature', base: 'origin/master', count: 0, updatedAt: Date.now() }
  const calls = vi.mocked(serverCall)
  calls.mockResolvedValueOnce({ status: { ...base, linked: false, state: 'dirty' } })
    .mockResolvedValueOnce({ status: { ...base, linked: true, state: 'ahead', count: 3 } })
    .mockResolvedValueOnce({ status: { ...base, linked: true, state: 'landed' } })
  try {
    const props = { targetId: 'ssh', cwd: '/project' }
    await act(() => root.render(<>
      <div><LandedBadge {...props} place="project" /></div>
      <div><LandedBadge {...props} place="thread" /></div>
      <div><LandedBadge {...props} place="worktree" id="separate" /></div>
    </>))
    expect(calls).not.toHaveBeenCalled()
    await act(() => visible.forEach((show) => show(true)))
    expect(calls).toHaveBeenCalledTimes(2)
    expect(calls).toHaveBeenCalledWith('ssh', 'git.worktree.landed', { cwd: '/project', id: 'separate' })
    const [project, thread, worktree] = [...rootNode.children]
    expect(project?.textContent).toBe('未提交')
    expect(thread?.textContent).toBe('')
    expect(worktree?.textContent).toBe('未合入 3')
    expect(worktree?.firstElementChild?.getAttribute('data-qn-tip')).toMatch(/feature.*origin\/master.*本地引用更新于.*以上次获取为准/)
    await act(() => visible[2]!(false))
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(calls).toHaveBeenCalledTimes(3)
    expect(project?.textContent).toBe('')
    expect(thread?.textContent).toBe('已合入')
    await act(() => visible.forEach((show) => show(false)))
    await act(() => vi.advanceTimersByTimeAsync(120_000))
    expect(calls).toHaveBeenCalledTimes(3)
  } finally {
    await act(() => root.unmount())
    calls.mockReset()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('失败检查只在确认后读取对应 PR 的日志并追加到草稿', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { this.callback([{ isIntersecting: true }]) }
    disconnect() {}
  })
  const url = 'https://github.com/org/repo/pull/12'
  const status = {
    branch: 'feature', base: 'origin/master', state: 'ahead' as const, linked: true, count: 1,
    pull: { checkedAt: 100, pr: { number: 12, state: 'OPEN', mergeable: 'UNKNOWN', title: 'Test', url,
      running: false, ci: 'failed' as const, failures: [{ name: 'Tests', url: url + '/checks' }] } },
  }
  const calls = vi.mocked(serverCall)
  calls.mockResolvedValueOnce({ status }).mockResolvedValueOnce({ status, failureLog: 'error at line 123' })
  const host = document.createElement('div')
  const root = createRoot(host)
  const add = vi.fn()
  try {
    await act(() => root.render(<LandedBadge targetId="local" cwd="/repo" place="composer" append={add} />))
    expect(add).not.toHaveBeenCalled()
    expect(calls).toHaveBeenCalledTimes(1)
    await act(() => host.querySelector('button')!.click())
    expect(calls).toHaveBeenLastCalledWith('local', 'git.worktree.landed', { cwd: '/repo', failureFor: url })
    expect(add).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/不可信[\s\S]*Tests https:[\s\S]*error at line 123/))
  } finally {
    await act(() => root.unmount())
    calls.mockReset()
    vi.unstubAllGlobals()
  }
})
