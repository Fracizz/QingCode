// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { GitPanel } from './GitPanel'
import { useGit } from './gitStore'

const { serverCall, openDiff } = vi.hoisted(() => ({ serverCall: vi.fn(), openDiff: vi.fn() }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall }))
vi.mock('../workspace/openers', () => ({ openDiff }))
vi.mock('./CopyGitRemoteButton', () => ({ CopyGitRemoteButton: () => null }))

it('暂存重命名后继续修改，只从未暂存组放弃新路径的修改', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const files = [
    { path: 'new.ts', origPath: 'old.ts', index: 'R', worktree: 'M', conflict: false },
    { path: 'added.ts', index: 'A', worktree: '.', conflict: false },
  ]
  serverCall.mockImplementation(async (_target, method) => {
    if (method === 'git.status') return { root: '/repo', files, supportsDiscardUnstaged: true }
    if (method === 'git.log') return { commits: [] }
    if (method === 'git.branches') return { current: 'main', local: [], remote: [] }
    if (method === 'git.discard') return {}
    throw new Error(method)
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(() => root.render(<TooltipProvider><GitPanel targetId="local" cwd="/repo" /></TooltipProvider>))
    // 刚打开面板还没填写时不显示校验错误，原因只在提交按钮的悬停提示里。
    expect(host.textContent).not.toContain('请输入提交信息')
    expect(host.querySelector('[data-qn-tip="请输入提交信息"] button')?.hasAttribute('disabled')).toBe(true)
    const buttons = host.querySelectorAll<HTMLButtonElement>('button[aria-label="放弃更改"]')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.closest('section')?.textContent).toContain('未暂存')
    const diffs = host.querySelectorAll<HTMLButtonElement>('button[data-qn-tip="查看差异"]')
    await act(() => diffs[0]!.click())
    await act(() => diffs[2]!.click())
    expect(openDiff).toHaveBeenNthCalledWith(1, expect.objectContaining({ path: '/repo/new.ts', mode: 'staged' }))
    expect(openDiff).toHaveBeenNthCalledWith(2, expect.objectContaining({ path: '/repo/new.ts', mode: 'unstaged' }))
    await act(() => buttons[0]!.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('new.ts')
    expect(dialog.textContent).not.toContain('old.ts')
    const confirm = [...dialog.querySelectorAll('button')].find((button) => button.textContent?.includes('确认放弃'))
    await act(() => confirm!.click())
    expect(serverCall).toHaveBeenCalledWith('local', 'git.discard', {
      cwd: '/repo', paths: ['new.ts'], includeUntracked: false, source: 'index',
    })
  } finally {
    await act(() => root.unmount())
    host.remove()
    useGit.setState({ repos: {} })
    vi.unstubAllGlobals()
  }
})
