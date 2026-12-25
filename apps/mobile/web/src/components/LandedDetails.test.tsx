// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as client from '../client'
import { useApp } from '../store'
import { LandedDetails } from './LandedDetails'

it('手机详情仅查已信任的项目，注明主工作区归属和比较对象，切换电脑丢弃旧结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const project = { id: 'p', targetId: 'ssh', path: '/project', name: 'P', lastOpenedAt: 0 }
  const conn = { id: 'a', fp: 'f', name: 'A', desktopName: 'A', host: 'host', port: 1, createdAt: 0 }
  const rpc = vi.spyOn(client, 'serverRpc').mockResolvedValue({
    status: { state: 'dirty', branch: 'topic', base: 'origin/main', linked: false, count: 0 },
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    useApp.setState({ activeId: conn.id, connections: [conn] })
    await act(() => root.render(<LandedDetails project={project} />))
    expect(rpc).not.toHaveBeenCalled()
    await act(() => root.render(<LandedDetails project={{ ...project, trusted: true }} />))
    expect(rpc).toHaveBeenCalledExactlyOnceWith(conn, { targetId: 'ssh', method: 'git.worktree.landed', params: { cwd: '/project' } })
    expect(host.textContent).toMatch(/项目 · 未提交.*topic.*origin\/main.*更新时间未知.*以上次获取为准/)
    await act(() => useApp.setState({ activeId: 'other' }))
    expect(host.textContent).toBe('')
  } finally {
    await act(() => root.unmount())
    rpc.mockRestore()
    useApp.setState(app)
    vi.unstubAllGlobals()
  }
})
