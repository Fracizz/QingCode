// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as client from '../client'
import { projectRpc } from '../projectApi'
import { useApp } from '../store'
import { PROJECT_PREVIEW_MAX_BYTES } from '../viewer'
import { FileViewer } from './FileViewer'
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

it('搜索结果打开项目目标上的 Markdown，返回保留搜索，大文件显示下载提示', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const project = { id: 'repo', targetId: 'ssh', name: 'repo', path: 'D:\\repo', lastOpenedAt: 0 }
  vi.mocked(projectRpc).mockResolvedValue({ entries: [
    { name: 'README.md', path: 'docs/README.md', kind: 'file', size: 16, mtimeMs: 0 },
    { name: 'README-large.md', path: 'docs/README-large.md', kind: 'file', size: PROJECT_PREVIEW_MAX_BYTES + 1, mtimeMs: 0 },
  ], truncated: false })
  const read = vi.spyOn(client, 'serverRpc').mockResolvedValue({ content: '# 预览标题' })
  const { activeId, connections, selectedTargetId, viewer } = useApp.getState()
  useApp.setState({
    activeId: 'pc', selectedTargetId: 'local', viewer: null,
    connections: [{ id: 'pc', name: 'PC', desktopName: 'PC', createdAt: 0, host: 'pc.example', port: 38500,
      fp: 'a'.repeat(64), token: 'test-token' }],
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  const findRow = (name: string) => Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes(name))!
  try {
    await act(() => root.render(<><ProjectTools project={project} /><FileViewer /></>))
    await act(() => host.querySelector<HTMLButtonElement>('[aria-label="浏览 repo 的文件"]')!.click())
    const input = host.querySelector('input')!
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'README')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => vi.advanceTimersByTimeAsync(250))
    await act(() => findRow('docs/README.md').click())
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ id: 'pc' }), {
      targetId: 'ssh', method: 'fs.read', params: { path: 'D:\\repo\\docs\\README.md', length: 512 * 1024 },
    })
    expect(host.querySelector('.qn-markdown-file h1')?.textContent).toBe('预览标题')
    await act(() => host.querySelector<HTMLButtonElement>('.qn-viewer button[aria-label="返回"]')!.click())
    expect(host.querySelector('.qn-viewer')).toBeNull()
    expect(input.value).toBe('README')
    await act(() => findRow('docs/README-large.md').click())
    expect(host.textContent).toContain('文件超过 2 MiB，可下载后查看。')
    expect(read).toHaveBeenCalledTimes(1)
  } finally {
    await act(() => root.unmount())
    useApp.setState({ activeId, connections, selectedTargetId, viewer })
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
