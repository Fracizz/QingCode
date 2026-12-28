import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { publishProjectTerminals, useAgentTerminals } from './agentTerminals'
import { createGateway, setGateway } from './client'
import { mobileAlerts, useApp } from './store'
import { markResultsRead, setThreadUnread, unreadResultThreads } from './threadRead'
import { clearToasts, useToasts } from './toast'
import type { Connection } from './types'
import { useWorkspace, type WorkspaceThread } from './workspace'

const conn: Connection = { id: 'read-desktop', name: '电脑', desktopName: '电脑', host: '127.0.0.1', port: 38500, fp: 'fp', token: '', createdAt: 0 }
const row = (id: string, extra: Partial<WorkspaceThread> = {}): WorkspaceThread => ({
  id, targetId: 'local', projectId: 'p', agent: 'codex', cwd: '/p', title: id, preview: '', updatedAt: 1, activity: 'idle', unread: true, ...extra,
})
const app = useApp.getState()
const workspace = useWorkspace.getState()
const terminals = useAgentTerminals.getState()
const rows = () => useWorkspace.getState().threads[conn.id]!
const unreadIds = () => rows().filter((thread) => thread.unread).map(({ id }) => id)
let rpc: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  const gateway = createGateway()
  rpc = vi.spyOn(gateway, 'rpc').mockResolvedValue({ changed: true } as never)
  setGateway(gateway)
  useApp.setState({ connections: [conn], activeId: conn.id, eventsConnected: true, sessions: {},
    targetStates: { local: { state: 'ready' } } as unknown as typeof app.targetStates })
})
afterEach(() => {
  vi.restoreAllMocks()
  useApp.setState(app)
  useWorkspace.setState(workspace)
  useAgentTerminals.setState(terminals)
  clearToasts()
  setGateway(null)
})
const load = (threads: WorkspaceThread[]) => useWorkspace.setState({ threads: { [conn.id]: threads } })

it('一键已读只处理已连接目标的新结果，并可撤销', async () => {
  load([row('a'), row('b', { agent: 'claude' }), row('failed', { activity: 'failed' }), row('running', { activity: 'running' }),
    row('offline', { targetId: 'remote' }), row('read', { unread: false })])
  expect(unreadResultThreads(conn.id, rows()).map(({ id }) => id)).toEqual(['a', 'b'])
  await markResultsRead(conn.id, rows())
  expect(unreadIds()).toEqual(['failed', 'running', 'offline'])
  expect(rpc.mock.calls.map((call: unknown[]) => call[2])).toEqual([
    { targetId: 'local', method: 'thread.unread.set', params: { agent: 'codex', threadId: 'a', unread: false } },
    { targetId: 'local', method: 'thread.unread.set', params: { agent: 'claude', threadId: 'b', unread: false } },
  ])
  const [item] = useToasts.getState().items
  expect(item).toMatchObject({ message: '已将 2 个对话标为已读', actionLabel: '撤销标记' })
  item!.onAction!()
  expect(unreadIds()).toEqual(['a', 'b', 'failed', 'running', 'offline'])
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(4))
})

it('部分回写失败时恢复失败项，旧 daemon 不支持时保留本地结果', async () => {
  const read = vi.spyOn(mobileAlerts, 'resultRead')
  load([row('a'), row('b'), row('old')])
  rpc.mockImplementation(async (...args: unknown[]) => {
    const { threadId } = (args[2] as { params: { threadId: string } }).params
    if (threadId === 'b') throw Object.assign(new Error('断开'), { code: 'network' })
    if (threadId === 'old') throw Object.assign(new Error('未知方法'), { code: 'method' })
    return {}
  })
  await markResultsRead(conn.id, rows())
  expect(unreadIds()).toEqual(['b'])
  expect(read.mock.calls.map(([address]) => address.threadId).sort()).toEqual(['a', 'old'])
  expect(useToasts.getState().items[0]).toMatchObject({ message: '已将 2 个对话标为已读，1 个失败', tone: 'warn' })
  load([row('b')])
  await markResultsRead(conn.id, rows())
  expect(unreadIds()).toEqual(['b'])
  expect(useToasts.getState().items[0]).toMatchObject({ tone: 'error' })
  expect(useToasts.getState().items[0]?.actionLabel).toBeUndefined()
})

it('终端对话的完成标记一并清除，撤销后恢复', async () => {
  const read = vi.spyOn(mobileAlerts, 'resultRead')
  load([row('term', { agent: 'claude', unread: false })])
  publishProjectTerminals(conn.id, { id: 'p', targetId: 'local' }, [{
    termId: 't1', cwd: '/p', shell: 'sh', args: [], pid: 1, backend: 'python', supportsResize: false, alive: true, lastSeq: 0,
    cols: 80, rows: 20, startedAt: 1, agent: { kind: 'claude', sessionId: 'term' }, status: { state: 'done', at: 1 },
  } as never])
  expect(unreadResultThreads(conn.id, rows())).toHaveLength(1)
  await markResultsRead(conn.id, rows())
  expect(rpc).not.toHaveBeenCalled()
  expect(unreadResultThreads(conn.id, rows())).toHaveLength(0)
  expect(read).toHaveBeenCalledWith({ desktopId: conn.id, targetId: 'local', projectId: 'p', termId: 't1' })
  useToasts.getState().items[0]!.onAction!()
  expect(unreadResultThreads(conn.id, rows())).toHaveLength(1)
  expect(rpc).not.toHaveBeenCalled()
})

it('单条标记可来回切换', async () => {
  load([row('a')])
  await setThreadUnread(conn.id, rows()[0]!, false)
  expect(unreadIds()).toEqual([])
  await setThreadUnread(conn.id, rows()[0]!, true)
  expect(unreadIds()).toEqual(['a'])
  expect(useToasts.getState().items).toEqual([])
})
