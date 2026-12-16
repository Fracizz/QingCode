// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { GitCommit } from '@qn/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../components/primitives'
import { GitHistory } from './GitHistory'
import { useGit } from './gitStore'

const { serverCall, openDiff } = vi.hoisted(() => ({ serverCall: vi.fn(), openDiff: vi.fn() }))
vi.mock('../workspace/serverCall', () => ({ onServerEvt: vi.fn(), serverCall }))
vi.mock('../workspace/openers', () => ({ openDiff }))

const commit = (hash: string, ...parents: string[]): GitCommit => ({
  hash, parents, subject: hash, author: 'Author', email: '', date: 0,
})

afterEach(() => {
  useGit.setState({ repos: {} })
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('分页接通父链时保留提交行焦点，展开后仍可打开提交差异', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const parent = commit('parent-hash')
  const firstPage = [commit('child-hash', parent.hash), ...Array.from({ length: 29 }, (_, i) => commit(`other-${i}`))]
  serverCall.mockImplementation(async (_target, method, params) => {
    if (method === 'git.log') return { commits: params.skip ? [firstPage[29], parent] : firstPage }
    if (method === 'git.status') return { root: '/repo', files: [] }
    if (method === 'git.branches') return { current: 'main', local: [], remote: [] }
    if (method === 'git.commitFiles') return { files: [{ path: 'example.ts', status: 'M' }] }
    throw new Error(method)
  })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await useGit.getState().refresh('local', '/repo')
    await act(() => root.render(<TooltipProvider><GitHistory targetId="local" cwd="/repo" /></TooltipProvider>))
    const child = host.querySelector<HTMLButtonElement>('button[data-qn-tip^="child-hash"]')!
    const graph = child.parentElement!.parentElement!.querySelector('div[aria-hidden="true"]')!
    expect(graph.querySelector('path[stroke-dasharray="2 2"]')).not.toBeNull()
    expect(document.getElementById(child.getAttribute('aria-describedby')!)?.textContent).toContain('父提交 parent-')

    await act(() => { child.focus(); child.click() })
    expect(child.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(child)

    await act(() => useGit.getState().loadMore('local', '/repo'))
    expect(graph.querySelector('path[stroke-dasharray]')).toBeNull()
    expect(document.activeElement).toBe(child)
    expect(child.getAttribute('aria-expanded')).toBe('true')

    const diff = Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('example.ts'))!
    await act(() => diff.click())
    expect(openDiff).toHaveBeenCalledWith(expect.objectContaining({
      targetId: 'local', cwd: '/repo', path: '/repo/example.ts', mode: 'commit', commit: 'child-hash',
    }))
  } finally {
    await act(() => root.unmount())
    host.remove()
  }
})
