import { expect, it, vi } from 'vitest'
import { watchGitWorkspace, workspaceCwd, type GitWorkspaceInfo } from './gitWorkspace'

it('preserves equivalent registered paths and uses a different conversation checkout', () => {
  expect(workspaceCwd('D:\\Code\\Example', 'd:/code/example')).toBe('D:\\Code\\Example')
  expect(workspaceCwd('/repo', '')).toBe('/repo')
  expect(workspaceCwd('/repo', '/repo/.worktrees/topic')).toBe('/repo/.worktrees/topic')
})

it('coalesces concurrent reads, refreshes the branch, and ignores abandoned requests', async () => {
  vi.useFakeTimers()
  const checkout = { root: '/repo', linked: false, branch: 'main' }
  let resolve!: (value: GitWorkspaceInfo) => void
  const pending = new Promise<GitWorkspaceInfo>((done) => { resolve = done })
  const read = vi.fn<() => Promise<GitWorkspaceInfo>>().mockReturnValueOnce(pending)
    .mockResolvedValueOnce(checkout).mockResolvedValueOnce({ ...checkout, branch: 'next' })
    .mockRejectedValueOnce(new Error('unsupported'))
  const abandoned = vi.fn()
  const visible = vi.fn()
  const first = watchGitWorkspace('project', read, abandoned)
  const second = watchGitWorkspace('project', read, vi.fn())
  expect(read).toHaveBeenCalledTimes(1)
  first.stop()
  second.stop()
  const current = watchGitWorkspace('project', read, visible)
  try {
    await vi.advanceTimersByTimeAsync(0)
    resolve({ ...checkout, branch: 'old' })
    await vi.advanceTimersByTimeAsync(0)
    expect(visible).toHaveBeenLastCalledWith(checkout)
    expect(abandoned).not.toHaveBeenCalledWith(expect.objectContaining({ branch: 'old' }))
    await current.refresh()
    expect(read).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5000)
    await current.refresh()
    expect(visible).toHaveBeenLastCalledWith({ ...checkout, branch: 'next' })
    await vi.advanceTimersByTimeAsync(5000)
    await current.refresh()
    expect(visible).toHaveBeenLastCalledWith(null)
  } finally {
    current.stop()
    vi.useRealTimers()
  }
})
