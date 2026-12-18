import { expect, it, vi } from 'vitest'
import type { TerminalChatReadResult } from '../../protocol/src/terminalChat'
import type { CodexRpcLike } from './api'
import type { ThreadView } from './conversation'
import { readConversationMarkdown, readConversationStoragePath, readTerminalConversationMarkdown } from './conversationCopy'

it('把未加载的旧消息按时间顺序和当前消息一起复制，不改变界面历史', async () => {
  const view: ThreadView = {
    id: 'thread', status: 'running', activeTurnId: 'current', pendingApprovals: [], historyCursor: { turns: 'older' },
    items: [
      { kind: 'user', id: 'question', text: '查看附件', files: ['/work/report.md'], images: ['data:image/png;base64,payload'] },
      { kind: 'command', id: 'command', command: 'pwd', output: '/work', status: 'completed' },
      { kind: 'agent', id: 'answer', text: '**正在读取**', streaming: true },
      { kind: 'user', id: 'pending', text: '等待回显的消息', pending: true },
    ],
  }
  const request = vi.fn(async (_method: string, { cursor }: { cursor: string }) => ({
    data: [{ id: cursor, status: 'completed', items: cursor === 'older'
      ? [{ id: 'middle', type: 'agentMessage', text: '较早的回答' }, { id: 'answer', type: 'agentMessage', text: '旧版本' }]
      : [{ id: 'first', type: 'userMessage', content: [{ type: 'text', text: '第一条消息' }] }] }],
    nextCursor: cursor === 'older' ? 'first' : null,
  }))
  const markdown = await readConversationMarkdown({ rpc: { request: request as CodexRpcLike['request'] },
    threadId: view.id, view, title: '检查 [报告]', agent: 'pi', isCurrent: () => true })
  expect(markdown).toBe('# 检查 \\[报告\\]\n\n## 用户\n\n第一条消息\n\n## pi\n\n较早的回答\n\n## 用户\n\n查看附件\n\n- 附件：/work/report.md\n- 图片附件（1）\n\n## pi\n\n**正在读取**\n')
  expect(request.mock.calls.map(([, { cursor }]) => cursor)).toEqual(['older', 'first'])
  expect(view.historyCursor).toEqual({ turns: 'older' })
  expect(view.items).toHaveLength(4)
})

it('更早一页读取失败时，不返回可能被当成完整对话的文本', async () => {
  const rpc: CodexRpcLike = { request: vi.fn().mockRejectedValue(new Error('连接中断')) }
  await expect(readConversationMarkdown({ rpc, threadId: 'thread', title: '报告', agent: 'Codex', isCurrent: () => true,
    view: { id: 'thread', status: 'idle', activeTurnId: null, pendingApprovals: [], historyCursor: { turns: 'older' },
      items: [{ kind: 'agent', id: 'latest', text: '最近一条回复', streaming: false }] },
  })).rejects.toThrow('连接中断')
})

it.each([
  '/home/agent/.codex/sessions/2026/11/30/rollout-thread-a.jsonl',
  '/home/agent/.codex/sessions/2026/11/30/rollout-thread-b.jsonl',
  '/sessions\\with-backslash/pi-session 记录.jsonl',
  '/session.jsonl',
  'C:\\Users\\agent\\sessions\\rollout.jsonl',
  'D:/sessions/current/session.jsonl',
  '\\\\?\\D:\\session.jsonl',
  '\\\\host\\share\\session.jsonl',
])('保留目标机返回的完整会话路径 %s', async (path) => {
  const request = vi.fn().mockResolvedValue({ thread: { id: 'thread', path, cwd: '/work' } })
  await expect(readConversationStoragePath({ request }, 'thread')).resolves.toBe(path)
  expect(request).toHaveBeenCalledExactlyOnceWith('thread/read', { threadId: 'thread', includeTurns: false })
})

it.each([
  { path: null },
  { path: 'relative/session.jsonl' },
  { path: 'D:session.jsonl' },
  { ephemeral: true, path: '/temp/session.jsonl' },
])('没有持久存储绝对路径时不使用工作目录代替（%j）', async (metadata) => {
  const request = vi.fn().mockResolvedValue({ thread: { id: 'thread', cwd: '/work', ...metadata } })
  await expect(readConversationStoragePath({ request }, 'thread')).resolves.toBeNull()
})

it('返回另一个会话时拒绝复制其路径', async () => {
  const request = vi.fn().mockResolvedValue({ thread: { id: 'other', path: '/sessions/other.jsonl' } })
  await expect(readConversationStoragePath({ request }, 'thread')).rejects.toThrow('返回的对话与所选对话不一致')
})

const terminal = { termId: 'pty', sessionId: 'session', title: '报告', agent: 'Claude' }
const page = (value: Partial<TerminalChatReadResult>): TerminalChatReadResult => ({ entries: [], writable: false, revision: '0', ...value })

it('终端聊天按游标读完会话记录，按时间顺序只复制对话正文', async () => {
  const read = vi.fn(async ({ before }: { before?: string }) => before
    ? page({ entries: [{ kind: 'user', id: 'first', text: '第一条', imageCount: 1 }, { kind: 'tool', id: 'tool', toolId: 'tool', name: 'Bash', command: 'pwd' }] })
    : page({ before: 'older', entries: [{ kind: 'thinking', id: 'think', text: '思考' }, { kind: 'assistant', id: 'reply', text: '**回复**' }] }))
  await expect(readTerminalConversationMarkdown({ read, ...terminal })).resolves
    .toBe('# 报告\n\n## 用户\n\n第一条\n\n图片附件（1）\n\n## Claude\n\n**回复**\n')
  expect(read.mock.calls).toEqual([[{ termId: 'pty', sessionId: 'session' }], [{ termId: 'pty', sessionId: 'session', before: 'older' }]])
})

it('终端会话记录短暂读不到时重读，仍失败、游标失效或不前进时不返回部分内容', async () => {
  vi.useFakeTimers()
  try {
    const latest = page({ before: 'older', entries: [{ kind: 'assistant', id: 'reply', text: '回复' }] })
    const retried = vi.fn().mockResolvedValueOnce(page({ unavailable: true })).mockResolvedValue({ ...latest, before: undefined })
    const copied = readTerminalConversationMarkdown({ read: retried, ...terminal })
    await vi.runAllTimersAsync()
    await expect(copied).resolves.toContain('回复')
    for (const [older, message] of [
      [page({ unavailable: true }), '暂时读不到对话记录'], [{ ...latest, reset: true }, '对话记录已变化'], [latest, '分页未前进'],
    ] as const) {
      const failed = expect(readTerminalConversationMarkdown({ read: vi.fn().mockResolvedValue(older).mockResolvedValueOnce(latest), ...terminal }))
        .rejects.toThrow(message)
      await vi.runAllTimersAsync()
      await failed
    }
  } finally {
    vi.useRealTimers()
  }
})

it('终端新会话还没有记录时按空对话处理', async () => {
  const read = vi.fn().mockResolvedValue(page({ unavailable: true, newChat: true }))
  await expect(readTerminalConversationMarkdown({ read, ...terminal })).resolves.toBeNull()
  expect(read).toHaveBeenCalledOnce()
})
