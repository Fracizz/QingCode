import { describe, expect, it, vi } from 'vitest'
import { setGateway, type Gateway } from './client'
import { folderCrumbs, formatFileTime, parentFolder, projectRpc } from './projectApi'
import { useApp } from './store'

describe('项目文件路径与时间', () => {
  it('面包屑逐段给出相对路径', () => {
    expect(folderCrumbs('')).toEqual([])
    expect(folderCrumbs('apps/mobile/web')).toEqual([
      { name: 'apps', path: 'apps' },
      { name: 'mobile', path: 'apps/mobile' },
      { name: 'web', path: 'apps/mobile/web' },
    ])
    expect(parentFolder('apps/mobile')).toBe('apps')
    expect(parentFolder('apps')).toBe('')
  })

  it('今年内的时间省略年份，跨年写全', () => {
    const now = new Date(2026, 10, 28, 14, 0).getTime()
    expect(formatFileTime(new Date(2026, 10, 28, 13, 17).getTime(), 'en-US', now)).toBe('11/28, 13:17')
    expect(formatFileTime(new Date(2025, 0, 2, 9, 5).getTime(), 'en-US', now)).toBe('1/2/2025, 09:05')
    expect(formatFileTime(0, 'en-US', now)).toBe('')
  })
})

it('废弃查询时向原电脑取消对应搜索，完成后移除取消监听', async () => {
  const previous = { activeId: useApp.getState().activeId, connections: useApp.getState().connections }
  const connection = { id: 'a', name: 'a', host: 'localhost', port: 1234, fp: '', desktopName: 'a', createdAt: 0 }
  const project = { id: 'p', targetId: 'local', name: 'p', path: '/p', lastOpenedAt: 0 }
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  const rpc = vi.fn((_conn: unknown, method: string, _params: unknown) =>
    method === 'mobile.files.search' ? pending : Promise.resolve())
  setGateway({ rpc } as unknown as Gateway)
  useApp.setState({ activeId: connection.id, connections: [connection, { ...connection, id: 'b' }] })
  try {
    const obsolete = new AbortController()
    const search = projectRpc(project, 'mobile.files.search', { query: 'src' }, 'a', obsolete.signal)
    const first = rpc.mock.calls[0]![2] as { searchId: string }
    useApp.setState({ activeId: 'b' })
    obsolete.abort()
    expect(rpc).toHaveBeenLastCalledWith(connection, 'mobile.files.searchCancel', {
      projectId: 'p', targetId: 'local', searchId: first.searchId,
    })
    finish()
    await search

    rpc.mockClear()
    const complete = new AbortController()
    await projectRpc(project, 'mobile.files.search', { query: 'src' }, 'b', complete.signal)
    complete.abort()
    expect(rpc).toHaveBeenCalledTimes(1)
  } finally {
    finish()
    setGateway(null)
    useApp.setState(previous)
  }
})
