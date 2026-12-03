import { expect, it, vi } from 'vitest'
import { createGateway, setGateway } from './client'
import { MOCK_FP } from './mock'
import { serializeConnections } from './state'
import { useApp } from './store'
import { releaseEventStream } from './store/desktopConnection'

it('冷启动的会话恢复可跨事件流重连，并保留从待处理列表直接打开的会话', async () => {
  const gateway = createGateway()
  const app = useApp.getState
  const conn = {
    id: 'cold-chat-restore', name: '电脑', host: '192.168.1.2', port: 38500,
    fp: MOCK_FP, token: 'mock-token', desktopName: '电脑', createdAt: 0,
  }
  const savedChat = { targetId: 'local', projectId: 'p-local', agent: 'codex', threadId: 't-demo' }
  let rejectOldProjects: ((error: Error) => void) | undefined
  let projectReads = 0
  const rpc = gateway.rpc.bind(gateway)
  vi.spyOn(gateway, 'rpc').mockImplementation(async (...args) => {
    if (args[1] === 'projects.list') {
      if (++projectReads === 1) await new Promise<never>((_, reject) => { rejectOldProjects = reject })
      if (projectReads === 2) throw Object.assign(new Error('暂时无法读取项目'), { code: 'timeout' })
    }
    return rpc(...args)
  })

  vi.useFakeTimers()
  let network = { available: true, revision: 1 }
  vi.stubGlobal('window', Object.assign(new EventTarget(), { QnNative: { networkState: () => JSON.stringify(network) } }))
  setGateway(gateway)
  const advance = async <T>(task: Promise<T>): Promise<T> => {
    await vi.advanceTimersByTimeAsync(500)
    return task
  }
  try {
    await advance(Promise.all([
      gateway.storageSet('connections', serializeConnections([conn])),
      gateway.storageSet('active', conn.id),
      gateway.storageSet('savedChats', JSON.stringify({ [conn.id]: savedChat })),
    ]))
    app().init()
    await vi.advanceTimersByTimeAsync(500)
    expect(app()).toMatchObject({ page: 'workspace', eventsConnected: true, selectedThreadId: null })
    expect(projectReads).toBe(1)

    // 锁屏换网时漏收 online 通知；原生快照仍能唤醒并重试读取项目。
    window.__qnPause?.()
    window.__qnNetworkLost?.(2)
    network = { available: true, revision: 3 }
    window.__qnResume?.(30_000)
    await vi.advanceTimersByTimeAsync(500)
    expect(projectReads).toBe(2)
    expect(app()).toMatchObject({ page: 'workspace', eventsConnected: true })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(projectReads).toBe(3)
    expect(app()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo', selectedProjectId: 'p-local' })
    rejectOldProjects?.(Object.assign(new Error('旧连接已断开'), { code: 'network' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(app()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo', error: null })

    await expect(advance(app().openThread('t-demo', 'codex', undefined, { targetId: 'local' }))).resolves.toBe(true)
    const stored = await advance(gateway.storageGet('savedChats'))
    expect(JSON.parse(stored ?? '{}')[conn.id]).toEqual({ ...savedChat, projectId: null })
    await advance(app().activate(conn.id, 'workspace', { startup: true }))
    expect(app()).toMatchObject({ page: 'chat', selectedThreadId: 't-demo', selectedProjectId: null })
    expect(projectReads).toBe(3)
  } finally {
    rejectOldProjects?.(new Error('测试结束'))
    releaseEventStream()
    setGateway(null)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
