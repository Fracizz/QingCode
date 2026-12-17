// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TermInfo } from '@qn/protocol'
import type { ThreadSummary } from '../lib/threads'
import { agentTerminalEntries, useAgentTerminals } from '../features/terminal/agentTerminals'
import { terminalScope, useTerminalDock } from '../features/terminal/dockState'
import { useCodex } from './codex'
import { threadListKey } from './codexState'
import { useProjects } from './projects'
import { parseLastConversation, readLastConversation, restoreLastConversation, trackLastConversation } from './lastConversation'
import { useTargets } from './targets'

const { callMock } = vi.hoisted(() => ({ callMock: vi.fn() }))
vi.mock('../lib/backend', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/backend')>(), call: callMock, on: () => () => {},
}))

const KEY = 'qn-last-conversation'
const targetId = 'local'
const cwd = '/repo'
const terminal = (alive = true): TermInfo => ({
  termId: 'term', cwd, shell: 'claude', cols: 80, rows: 24, backend: 'pty', alive, startedAt: 1,
  agent: { kind: 'claude', sessionId: 'session' },
} as unknown as TermInfo)

const openThread = vi.fn(async (threadId: string, agent?: string) => {
  useCodex.setState({ currentThreadId: threadId, currentAgent: agent as 'codex', openingThread: null })
})
let terminals: TermInfo[] = []
let stop = () => {}

beforeEach(() => {
  localStorage.clear()
  terminals = []
  openThread.mockClear()
  callMock.mockReset().mockImplementation(async (method: string, params?: { method?: string }) => {
    if (method === 'projects.list') return []
    if (method === 'server.req' && params?.method === 'term.list') return { terminals }
    return undefined
  })
  useCodex.setState({ ...useCodex.getInitialState(), openThread, refreshThreads: vi.fn(async () => {}) }, true)
  useTerminalDock.setState({ openScopes: new Set(), preferences: {}, owners: {}, focusRequest: null, newRequest: null, activeUsage: null })
  useAgentTerminals.setState({ entries: {}, bindings: {}, links: {} })
  useProjects.setState(useProjects.getInitialState(), true)
  useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } })
})

afterEach(() => {
  stop()
  stop = () => {}
})

it('丢弃损坏或不含对话的记录', () => {
  expect(parseLastConversation(null)).toBeNull()
  expect(parseLastConversation('{')).toBeNull()
  expect(parseLastConversation(JSON.stringify({ targetId, cwd }))).toBeNull()
  expect(parseLastConversation(JSON.stringify({ targetId, cwd, thread: { agent: 'other', threadId: 'x' } }))).toBeNull()
})

it('记录主区对话，回到新对话后清除', () => {
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd })
  stop = trackLastConversation()
  expect(readLastConversation()).toBeNull()
  useCodex.setState({ currentThreadId: 'thread', currentAgent: 'codex' })
  expect(readLastConversation()).toEqual({ targetId, cwd, thread: { agent: 'codex', threadId: 'thread' } })
  useCodex.getState().startDraft()
  expect(localStorage.getItem(KEY)).toBeNull()
})

it('记录终端里的 Agent 对话，普通 Shell 不算', () => {
  const scope = terminalScope(targetId, cwd)
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd })
  stop = trackLastConversation()
  useTerminalDock.setState({ openScopes: new Set([scope]), preferences: { [scope]: { activeId: 'term' } } })
  expect(readLastConversation()).toBeNull()
  useAgentTerminals.setState({ entries: { [targetId]: agentTerminalEntries([terminal()]) } })
  expect(readLastConversation()).toEqual({ targetId, cwd, terminal: { agent: 'claude', termId: 'term', threadId: 'session' } })
})

it('重启后切到原项目并打开原对话', async () => {
  await restoreLastConversation({ targetId, cwd, thread: { agent: 'pi', threadId: 'thread' } })
  expect(openThread).toHaveBeenCalledExactlyOnceWith('thread', 'pi')
  expect(useCodex.getState()).toMatchObject({ currentTargetId: targetId, currentCwd: cwd, currentThreadId: 'thread' })
})

it('连接失败没能打开时保留记录，下次启动再试', async () => {
  const saved = { targetId, cwd, thread: { agent: 'codex' as const, threadId: 'thread' } }
  localStorage.setItem(KEY, JSON.stringify(saved))
  openThread.mockImplementationOnce(async (threadId) => {
    useCodex.setState({ openingThread: { targetId, agent: 'codex', threadId } })
    await Promise.resolve()
    useCodex.setState({ openingThread: null })
  })
  const restored = restoreLastConversation(saved)
  stop = trackLastConversation()
  await restored
  expect(readLastConversation()).toEqual(saved)
})

it('仍在运行的 Agent 终端直接切过去，不重新启动', async () => {
  terminals = [terminal()]
  await restoreLastConversation({ targetId, cwd, terminal: { agent: 'claude', termId: 'term', threadId: 'session' } })
  expect(useTerminalDock.getState().openScopes.has(terminalScope(targetId, cwd))).toBe(true)
  expect(useTerminalDock.getState().focusRequest).toMatchObject({ targetId, cwd, termId: 'term' })
  expect(openThread).not.toHaveBeenCalled()
})

it('终端已退出时按原会话打开，没有会话记录时停在项目页', async () => {
  terminals = [terminal(false)]
  const saved = { targetId, cwd, terminal: { agent: 'claude' as const, termId: 'term', threadId: 'session' } }
  await restoreLastConversation(saved)
  expect(openThread).not.toHaveBeenCalled()

  const thread = { id: 'session', agent: 'claude', cwd, title: '任务', updatedAt: 1 } as ThreadSummary
  useCodex.setState({ threadLists: { [threadListKey({ targetId, cwd })]: { targetId, cwd, threads: [thread], loading: false, error: null } } })
  await restoreLastConversation(saved)
  expect(openThread).toHaveBeenCalledExactlyOnceWith('session', 'claude')
})

it('等待连接期间用户去了别处时不再抢回主区', async () => {
  terminals = [terminal()]
  useTargets.setState({ states: { local: { id: 'local', state: 'connecting' } }, targets: [] })
  const restored = restoreLastConversation({ targetId, cwd, terminal: { agent: 'claude', termId: 'term' } })
  useCodex.getState().setContext(targetId, '/other')
  useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } })
  await restored
  expect(useTerminalDock.getState().focusRequest).toBeNull()
  expect(useCodex.getState().currentCwd).toBe('/other')
})
