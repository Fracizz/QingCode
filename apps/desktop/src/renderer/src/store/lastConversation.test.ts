// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TermInfo } from '@qn/protocol'
import type { ThreadSummary } from '../lib/threads'
import { agentTerminalEntries, useAgentTerminals } from '../features/terminal/agentTerminals'
import { currentTerminalScope, terminalScope, threadTerminalScope, useTerminalDock } from '../features/terminal/dockState'
import { useCodex } from './codex'
import { currentChatKey, newSideChat, threadListKey } from './codexState'
import { useProjects } from './projects'
import { parseLastConversation, readLastConversation, restoreLastConversation, trackLastConversation } from './lastConversation'
import { useTargets } from './targets'
import { useThreadPrefs } from './threadPrefs'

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
  useThreadPrefs.setState({ byTarget: {} })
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
  expect(openThread).toHaveBeenCalledExactlyOnceWith('thread', 'pi', { restoreReadingPosition: true })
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
  useAgentTerminals.setState({ entries: { other: [] } })
  expect(readLastConversation()).toEqual(saved)
  useCodex.getState().startDraft()
  expect(readLastConversation()).toBeNull()
})

it('只记录打开着的持久侧聊，重启后核对本机分支再接回', async () => {
  const thread = { agent: 'pi' as const, threadId: 'main' }
  useCodex.setState({ currentTargetId: targetId, currentCwd: cwd, currentThreadId: thread.threadId, currentAgent: thread.agent })
  const key = currentChatKey(useCodex.getState())
  const side = { ...newSideChat({ targetId, ...thread }, cwd), open: true, threadId: 'branch', draft: '私人草稿' }
  stop = trackLastConversation()
  useCodex.setState({ sideChats: { [key]: side } })
  expect(readLastConversation()?.thread).toEqual(thread)
  useCodex.setState({ sideChats: { [key]: { ...side, forked: true } } })
  const saved = readLastConversation()!
  expect(saved.thread).toEqual({ ...thread, sideThreadId: 'branch' })
  expect(localStorage.getItem(KEY)).not.toContain('私人草稿')
  useCodex.setState({ sideChats: { [key]: { ...side, forked: true, open: false } } })
  expect(readLastConversation()?.thread).toEqual(thread)
  stop()
  const openSideChat = vi.fn()
  useCodex.setState({ currentThreadId: null, sideChats: {}, openSideChat })
  useThreadPrefs.getState().addSideBranch(targetId, 'pi:main', 'other')
  await restoreLastConversation(saved)
  expect(openSideChat).not.toHaveBeenCalled()
  useCodex.setState({ currentThreadId: null })
  useThreadPrefs.getState().addSideBranch(targetId, 'pi:main', 'branch')
  await restoreLastConversation(saved)
  expect(openSideChat).toHaveBeenCalledExactlyOnceWith(undefined, 'branch')
})

it('恢复主聊时并行读取终端，升级换连接后丢弃旧列表，按会话接回新终端', async () => {
  const saved = { targetId, cwd, thread: { agent: 'codex' as const, threadId: 'chat' },
    terminal: { agent: 'claude' as const, termId: 'term', threadId: 'session' } }
  localStorage.setItem(KEY, JSON.stringify(saved))
  let finish!: () => void
  openThread.mockImplementationOnce(async (threadId) => {
    useCodex.setState({ openingThread: { targetId, agent: 'codex', threadId } })
    await new Promise<void>((resolve) => { finish = resolve })
    useCodex.setState({ currentThreadId: threadId, currentAgent: 'codex', openingThread: null })
  })
  terminals = [terminal()]
  const restored = restoreLastConversation(saved)
  stop = trackLastConversation()
  const lists = () => callMock.mock.calls.filter(([, params]) => params?.method === 'term.list')
  expect(lists()).toHaveLength(1)
  expect(readLastConversation()).toEqual(saved)
  expect(useTerminalDock.getState().focusRequest).toBeNull()
  terminals = [{ ...terminal(), termId: 'wrong', cwd: '/other' }, { ...terminal(), termId: 'new' }]
  useTargets.setState({ states: { local: { id: 'local', state: 'ready' } } })
  finish()
  await restored
  expect(lists()).toHaveLength(2)
  expect(useTerminalDock.getState().focusRequest).toMatchObject({ targetId, cwd, termId: 'new' })
  expect(useTerminalDock.getState().owners.local?.new).toBe(JSON.stringify([targetId, cwd, 'codex', 'chat']))
  expect(useCodex.getState().currentThreadId).toBe('chat')
})

it('接回的终端已属于另一个面板时保留当前主聊，不切回项目草稿', async () => {
  terminals = [terminal()]
  const owner = JSON.stringify([targetId, cwd, 'codex', 'other'])
  useTerminalDock.setState({ owners: { local: { term: owner } } })
  await restoreLastConversation({ targetId, cwd, thread: { agent: 'codex', threadId: 'chat' },
    terminal: { agent: 'claude', termId: 'term', threadId: 'session' } })
  expect(useCodex.getState().currentThreadId).toBe('chat')
  expect(useTerminalDock.getState().focusRequest).toBeNull()
  expect(useTerminalDock.getState().owners.local?.term).toBe(owner)
})

it('恢复过程中手动进入同项目新对话，立即清除记录且不被迟到的终端抢回', async () => {
  const saved = { targetId, cwd, thread: { agent: 'pi' as const, threadId: 'chat' },
    terminal: { agent: 'claude' as const, termId: 'term' } }
  localStorage.setItem(KEY, JSON.stringify(saved))
  let finish!: () => void
  openThread.mockImplementationOnce(async () => new Promise<void>((resolve) => { finish = resolve }))
  terminals = [terminal()]
  const restored = restoreLastConversation(saved)
  stop = trackLastConversation()
  useCodex.getState().startDraft()
  expect(readLastConversation()).toBeNull()
  finish()
  await restored
  expect(useTerminalDock.getState().focusRequest).toBeNull()
  expect(useCodex.getState().currentThreadId).toBeNull()
})

it('仍在运行的 Agent 终端直接切过去，不重新启动', async () => {
  terminals = [terminal()]
  await restoreLastConversation({ targetId, cwd, terminal: { agent: 'claude', termId: 'term', threadId: 'session' } })
  const scope = threadTerminalScope(targetId, cwd, 'claude', 'session')
  expect(useTerminalDock.getState().openScopes.has(scope)).toBe(true)
  expect(currentTerminalScope(useCodex.getState())).toBe(scope)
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
