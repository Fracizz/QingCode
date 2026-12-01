// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { projectRpc } from '../projectApi'
import { ProjectTools } from './ProjectTools'

vi.mock('../projectApi', { spy: true })
vi.mock('./ui', async (original) => ({
  ...await original<typeof import('./ui')>(),
  Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

it('等价的项目和搜索词复用当前结果，手动刷新重新读取', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const rpc = vi.mocked(projectRpc).mockResolvedValue({ entries: [], truncated: false })
  const project = { id: 'repo', targetId: 'local', name: 'repo', path: '/repo', lastOpenedAt: 0 }
  const host = document.createElement('div')
  const root = createRoot(host)
  const advance = () => act(() => vi.advanceTimersByTimeAsync(250))
  async function search(value: string) {
    const input = host.querySelector('input')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await advance()
  }
  try {
    await act(() => root.render(<ProjectTools project={project} />))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="浏览 repo 的文件"]')!.click())
    await advance()
    expect(rpc).toHaveBeenCalledTimes(1)
    await act(() => root.render(<ProjectTools project={{ ...project, lastOpenedAt: 1 }} />))
    await advance()
    expect(rpc).toHaveBeenCalledTimes(1)
    await search('readme')
    expect(rpc.mock.lastCall?.[1]).toBe('mobile.files.search')
    await search('readme ')
    expect(rpc).toHaveBeenCalledTimes(2)
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="刷新文件"]')!.click())
    await advance()
    expect(rpc).toHaveBeenCalledTimes(3)
  } finally {
    await act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
