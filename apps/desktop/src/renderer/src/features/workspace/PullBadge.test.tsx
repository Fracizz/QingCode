// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { PullBadge } from './PullBadge'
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
  const calls = vi.mocked(serverCall)
  const pull = { pr: { number: 7, state: 'OPEN', mergeable: 'UNKNOWN', title: 'Test',
    url: 'https://github.com/org/repo/pull/7', running: false, ci: 'passed' as const, failures: [] } }
  calls.mockResolvedValueOnce({ status: { branch: 'test', linked: false, pull } })
    .mockResolvedValueOnce({ status: { branch: 'test', linked: true, pull } })
  try {
    const props = { targetId: 'ssh', cwd: '/project' }
    const showBranch = (branch: string) => act(() => root.render(<>
      <div><PullBadge {...props} place="status" git={{ branch, ahead: 0, behind: 0 }} /></div>
      <div><PullBadge {...props} place="thread" /></div>
    </>))
    await showBranch('test')
    expect(calls).not.toHaveBeenCalled()
    await act(() => visible.forEach((show) => show(true)))
    expect(calls).toHaveBeenCalledExactlyOnceWith('ssh', 'git.pr.status', { cwd: '/project' })
    const [footer, thread] = [...rootNode.children]
    expect(footer?.textContent).toBe('#7 · CI 通过')
    expect(thread?.textContent).toBe('')
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(thread?.textContent).toBe('#7 · CI 通过')
    let finish!: () => void
    calls.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ status: { branch: 'next', linked: false, pull: {} } })
    }))
    await showBranch('next')
    expect(footer?.textContent).toBe('')
    await act(async () => finish())
    expect(rootNode.textContent).toBe('')
    await act(() => visible.forEach((show) => show(false)))
    await act(() => vi.advanceTimersByTimeAsync(120_000))
    expect(calls).toHaveBeenCalledTimes(3)
    expect(calls.mock.calls.every(([, method]) => method === 'git.pr.status')).toBe(true)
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
    branch: 'feature', linked: true,
    pull: { checkedAt: 100, pr: { number: 12, state: 'OPEN', mergeable: 'UNKNOWN', title: 'Test', url,
      running: false, ci: 'failed' as const, failures: [{ name: 'Tests', url: url + '/checks' }] } },
  }
  const calls = vi.mocked(serverCall)
  calls.mockResolvedValueOnce({ status }).mockResolvedValueOnce({ status, failureLog: 'error at line 123' })
  const host = document.createElement('div')
  const root = createRoot(host)
  const add = vi.fn()
  try {
    await act(() => root.render(<PullBadge targetId="local" cwd="/repo" place="composer" append={add} />))
    expect(add).not.toHaveBeenCalled()
    expect(calls).toHaveBeenCalledTimes(1)
    await act(() => host.querySelector('button')!.click())
    expect(calls).toHaveBeenLastCalledWith('local', 'git.pr.status', { cwd: '/repo', failureFor: url })
    expect(add).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/不可信[\s\S]*Tests https:[\s\S]*error at line 123/))
  } finally {
    await act(() => root.unmount())
    calls.mockReset()
    vi.unstubAllGlobals()
  }
})
