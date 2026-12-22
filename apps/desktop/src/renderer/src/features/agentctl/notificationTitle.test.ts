import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptyState } from '@qn/codex-client'
import { sessionKey } from '../../lib/agents'
import { useCodex } from '../../store/codex'
import { threadListKey } from '../../store/codexState'
import { useSettings } from '../settings/settingsStore'
import { useAgentTerminals } from '../terminal/agentTerminals'
import { installAgentUiEvents } from './agentUiEvents'

const listeners = vi.hoisted(() => new Map<string, Array<(event: unknown) => void>>())
vi.mock('../../lib/backend', () => ({
  on: (name: string, listener: (event: unknown) => void) => listeners.set(name, [...listeners.get(name) ?? [], listener]),
}))
vi.mock('../workspace/openers', () => ({ openFile: vi.fn() }))

const showChatNotification = vi.fn()
const request = vi.fn()
const initial = { codex: useCodex.getState(), settings: useSettings.getState(), terminals: useAgentTerminals.getState() }
const list = (threads: Array<{ id: string; title: string }>) => ({
  [threadListKey({ targetId: 'local', cwd: '/p' })]: {
    targetId: 'local', cwd: '/p', loading: false, error: null,
    threads: threads.map((thread) => ({ ...thread, agent: 'codex' as const, preview: '', cwd: '/p', updatedAt: 1 })),
  },
})
const toggle = (chatNotifications: boolean) => useSettings.setState(({ settings }) => ({
  settings: { ...settings, general: { ...settings.general, chatNotifications } },
}))
let seq = 0
const complete = (threadId: string, agent = 'codex') => listeners.get('codex.recv')!.forEach((send) => send({
  targetId: 'local', agent, seq: ++seq, msg: { method: 'turn/completed', params: { threadId, turn: { id: `turn-${seq}`, status: 'completed' } } },
}))
const approve = (threadId: string) => listeners.get('codex.recv')!.forEach((send) => send({
  targetId: 'local', seq: ++seq, msg: { id: seq, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: 't', itemId: 'i' } },
}))
const titles = () => showChatNotification.mock.calls.map(([, title]) => title)

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { qn: { showChatNotification } })
  vi.stubGlobal('document', { hidden: true, hasFocus: () => false })
  toggle(true)
  const session = (threads = {}) => ({ opened: true, rpc: { request }, state: { ...emptyState(), threads } })
  useCodex.setState({
    threadLists: list([{ id: 'main', title: '主对话' }]),
    sessions: {
      [sessionKey('local', 'codex')]: session({ child: { id: 'child', subagent: { parentThreadId: 'main' } } }),
      [sessionKey('local', 'claude')]: session(),
    } as never,
  })
  installAgentUiEvents()
})

afterEach(() => {
  useCodex.setState(initial.codex, true)
  useSettings.setState(initial.settings, true)
  useAgentTerminals.setState(initial.terminals, true)
  showChatNotification.mockReset()
  request.mockReset()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('列表里没有的对话补读标题，未命名时取首条消息', async () => {
  request.mockImplementation(async (_method, { threadId }) => ({
    thread: { id: threadId, name: threadId === 'named' ? '手机新建的对话' : null, preview: '首条消息\n第二行' },
  }))
  complete('named')
  await vi.advanceTimersByTimeAsync(0)
  complete('unnamed', 'claude')
  await vi.advanceTimersByTimeAsync(0)
  expect(titles()).toEqual(['手机新建的对话', '首条消息'])
  expect(request.mock.calls).toEqual([
    ['thread/read', { threadId: 'named', includeTurns: false }],
    ['thread/read', { threadId: 'unnamed', includeTurns: false, qingcodeStoragePathOnly: true }],
  ])
})

it('子代理审批使用主对话标题，来源未知时先读取来源', async () => {
  approve('child')
  expect(titles()).toEqual(['主对话'])
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValue({ thread: { id: 'unknown-child', name: '子任务', parentThreadId: 'main' } })
  approve('unknown-child')
  await vi.advanceTimersByTimeAsync(0)
  expect(titles()).toEqual(['主对话', '主对话'])
})

it('读取失败或超时仍会提醒，等待期间关掉通知则不再发送', async () => {
  request.mockRejectedValueOnce(new Error('offline'))
  complete('failed')
  await vi.advanceTimersByTimeAsync(0)
  expect(titles()).toEqual([undefined])
  request.mockReturnValue(new Promise(() => undefined))
  complete('slow')
  await vi.advanceTimersByTimeAsync(2999)
  expect(titles()).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(titles()).toEqual([undefined, undefined])
  complete('disabled')
  toggle(false)
  await vi.advanceTimersByTimeAsync(3000)
  expect(titles()).toHaveLength(2)
})

it('终端还没关联会话时刷新所在项目的列表后取标题', async () => {
  const refreshThreads = vi.fn(async () => {
    useCodex.setState({ threadLists: list([{ id: 'cli', title: '终端对话' }]) })
    useAgentTerminals.setState({ links: { local: { 'codex:cli': { termId: 'shell', cwd: '/p' } } } })
  })
  useCodex.setState({ refreshThreads })
  useAgentTerminals.setState({ entries: { local: [{ termId: 'shell', cwd: '/p', windows: false, kind: 'codex', startedAt: 1 }] } })
  listeners.get('server.evt')!.forEach((send) => send({
    targetId: 'local', name: 'term.activity', payload: { termId: 'shell', status: { state: 'blocked', kind: 'permission' } },
  }))
  await vi.advanceTimersByTimeAsync(0)
  expect(refreshThreads).toHaveBeenCalledWith({ targetId: 'local', cwd: '/p' }, { quiet: true })
  expect(titles()).toEqual(['终端对话'])
  expect(JSON.parse(showChatNotification.mock.calls[0]![2])).toEqual({ targetId: 'local', termId: 'shell', agent: 'codex', threadId: 'cli' })
})
