// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as client from '../client'
import { useApp } from '../store'
import { PullDetails } from './PullDetails'

it('手机详情仅查已信任的项目，只展示 PR 与 CI，切换电脑丢弃旧结果', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const app = useApp.getState()
  const project = { id: 'p', targetId: 'ssh', path: '/project', name: 'P', lastOpenedAt: 0 }
  const conn = { id: 'a', fp: 'f', name: 'A', desktopName: 'A', host: 'host', port: 1, createdAt: 0 }
  const rpc = vi.spyOn(client, 'serverRpc').mockResolvedValue({
    status: { branch: 'topic', linked: false, pull: { pr: {
      url: 'https://github.com/org/repo/pull/7', number: 7, ci: 'passed', title: 'Fix', state: 'OPEN',
    } } },
  })
  const host = document.createElement('div')
  const root = createRoot(host)
  try {
    useApp.setState({ activeId: conn.id, connections: [conn] })
    await act(() => root.render(<PullDetails project={project} />))
    expect(rpc).not.toHaveBeenCalled()
    await act(() => root.render(<PullDetails project={{ ...project, trusted: true }} />))
    expect(rpc).toHaveBeenCalledExactlyOnceWith(conn, { targetId: 'ssh', method: 'git.pr.status', params: { cwd: '/project' } })
    expect(host.textContent).toBe('#7 · CI 通过 · Fix · OPEN')
    await act(() => useApp.setState({ activeId: 'other' }))
    expect(host.textContent).toBe('')
    rpc.mockResolvedValueOnce({ status: { branch: 'test', linked: false, pull: {} } })
    await act(() => useApp.setState({ activeId: conn.id }))
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(host.childElementCount).toBe(0)
  } finally {
    await act(() => root.unmount())
    rpc.mockRestore()
    useApp.setState(app)
    vi.unstubAllGlobals()
  }
})
